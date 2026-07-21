// planning.moe-calibration <- moeCalibrationCli, planning.offload-calibration
// <- offloadCalibrationCli. Both are mechanical moves of each former CLI
// wrapper's validate*Payload + main-logic (unchanged); only the CLI
// entrypoint (argv/--json-file reading, direct stdout write) was dropped in
// favor of the bridge op wiring. Both ops return their own bare
// {calibrated, mode, ...} result object directly (matching the old CLIs'
// stdout shape exactly - same single-wrap contract as gguf.metadata), never
// throwing: a structural validation failure becomes a normal
// {calibrated:false, mode:"fallback", reason} value, exactly as it did
// before, so PS callers that only ever inspected that shape keep working
// unchanged.
import { calibrateMoe, type MoeCalibrationPayload } from "../planning/moeCalibration.js";
import {
  calibrateOffload,
  type OffloadCalibrationPayload,
  type OffloadCalibrationResult,
} from "../planning/offloadCalibration.js";
import { stopActiveLoadProbeServers } from "../planning/offloadProbe.js";
import { BridgePayloadError, type OpHandler } from "./contract.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateMoeCalibrationPayload(payload: Partial<MoeCalibrationPayload>): string | null {
  if (!payload.executable) return "missing executable";
  if (!payload.modelPath) return "missing modelPath";
  if (!Array.isArray(payload.baseArgs)) return "baseArgs must be an array";
  if (!Number.isFinite(payload.contextSize) || Number(payload.contextSize) <= 0) return "contextSize must be positive";
  if (!payload.kvType) return "missing kvType";
  if (!Number.isFinite(payload.vramTotalMib) || Number(payload.vramTotalMib) <= 0) return "vramTotalMib must be positive";
  if (!Number.isFinite(payload.vramBudgetMib) || Number(payload.vramBudgetMib) <= 0) {
    return "vramBudgetMib must be positive";
  }
  if (Number.isFinite(payload.vramTotalMib) && Number(payload.vramBudgetMib) > Number(payload.vramTotalMib)) {
    return "vramBudgetMib must not exceed vramTotalMib";
  }
  return null;
}

async function moeCalibrationOp(payload: unknown): Promise<unknown> {
  if (!isRecord(payload)) {
    throw new BridgePayloadError("planning.moe-calibration requires an object payload");
  }
  const typed = payload as Partial<MoeCalibrationPayload>;
  const validation = validateMoeCalibrationPayload(typed);
  if (validation) {
    return { calibrated: false, mode: "fallback", reason: validation };
  }
  return calibrateMoe(typed as MoeCalibrationPayload, {
    onProbe: (event) => {
      const outcome = event.result
        ? ` ${event.result.fit_under_vram_budget ? "fit" : "spill/fail"} vram=${event.result.vram_ready_mib ?? "?"}MiB`
        : "";
      process.stderr.write(
        `[planning-probe] MoE ${event.current}/${event.total} n-cpu-moe=${event.nCpuMoe}${outcome}\n`,
      );
    },
  });
}

function offloadFailure(message: string): OffloadCalibrationResult {
  return {
    mode: "fallback", calibrated: false, block_count: 0,
    baseline_vram_mib: null, vram_budget_cap_mib: 0, available_mib: 0,
    structural_estimate_layers: 0, predicted_fit_layers: 0,
    verified_fit_layers: null, first_spill_layers: null,
    benchmark_layers: [], probe_count: 0, probes: [], reason: message,
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function validateOffloadCalibrationPayload(payload: Partial<OffloadCalibrationPayload>): string | null {
  if (!payload.executable) return "missing executable";
  if (!payload.modelPath) return "missing modelPath";
  if (!Array.isArray(payload.baseArgs)) return "baseArgs must be an array";
  if (!Number.isFinite(payload.contextSize) || Number(payload.contextSize) <= 0) return "contextSize must be positive";
  if (!payload.kvType) return "missing kvType";
  if (!Number.isFinite(payload.timeoutMs) || Number(payload.timeoutMs) <= 0) return "timeoutMs must be positive";
  if (!Number.isFinite(payload.vramTotalMib) || Number(payload.vramTotalMib) <= 0) return "vramTotalMib must be positive";
  if (!Number.isFinite(payload.vramBudgetMib) || Number(payload.vramBudgetMib) <= 0) {
    return "vramBudgetMib must be positive";
  }
  if (Number.isFinite(payload.vramTotalMib) && Number(payload.vramBudgetMib) > Number(payload.vramTotalMib)) {
    return "vramBudgetMib must not exceed vramTotalMib";
  }
  if (!payload.metadata || !Number.isFinite(payload.metadata.gguf_block_count) || Number(payload.metadata.gguf_block_count) <= 0) {
    return "metadata.gguf_block_count must be positive";
  }
  return null;
}

// offload-calibration probes multiple llama-server loads and can run for a
// while; the former CLI process watched its own parent (the PS engine) and
// SIGINT/SIGTERM so an interrupted/orphaned run still tears down any probe
// servers it started, writing whatever partial result it has before exiting
// the whole process immediately (exit 130). That is a deliberate bypass of
// the normal one-response-per-request bridge contract - preserved exactly
// here since dispatcherCli.js is a fresh, single-op process per invocation,
// so registering process-level handlers inside this op is scoped exactly
// like it was in the standalone offloadCalibrationCli.js process.
async function offloadCalibrationOp(payload: unknown): Promise<unknown> {
  if (!isRecord(payload)) {
    throw new BridgePayloadError("planning.offload-calibration requires an object payload");
  }
  const typed = payload as Partial<OffloadCalibrationPayload>;

  // `settled` marks the moment this op has committed to a final outcome
  // (validation failure, success, or a caught calibration error) - the same
  // points where the old CLI's writeResult() ran. It exists so a SIGINT/
  // SIGTERM/parent-death that lands after that moment force-exits without
  // clobbering a result that is already on its way back through the normal
  // return -> dispatch() -> single enveloped stdout write path, instead of
  // writing a second, competing line to stdout itself.
  let shuttingDown = false;
  let settled = false;
  let parentTimer: NodeJS.Timeout | null = null;
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (parentTimer) clearInterval(parentTimer);
    stopActiveLoadProbeServers();
    if (!settled) {
      settled = true;
      // Deliberate bypass of the normal envelope: this is an emergency
      // shutdown, not a delivered response, exactly as it was before there
      // was a bridge to deliver one through.
      process.stdout.write(`${JSON.stringify(offloadFailure(reason))}\n`, () => process.exit(130));
    } else {
      process.exit(130);
    }
  };
  process.once("SIGINT", () => shutdown("offload calibration interrupted by SIGINT"));
  process.once("SIGTERM", () => shutdown("offload calibration interrupted by SIGTERM"));

  const parentPid = Number(typed.parentPid);
  if (Number.isFinite(parentPid) && parentPid > 0) {
    parentTimer = setInterval(() => {
      if (!isProcessAlive(parentPid)) shutdown(`offload calibration parent process ${parentPid} exited`);
    }, 1000);
    parentTimer.unref?.();
  }

  const validation = validateOffloadCalibrationPayload(typed);
  if (validation) {
    if (parentTimer) clearInterval(parentTimer);
    settled = true;
    return offloadFailure(validation);
  }
  try {
    const result = await calibrateOffload(typed as OffloadCalibrationPayload, {
      onProbe: (event) => {
        const outcome = event.result
          ? ` ${event.result.fit_under_vram_budget ? "fit" : "spill/fail"} vram=${event.result.vram_ready_mib ?? "?"}MiB`
          : "";
        process.stderr.write(
          `[planning-probe] dense ${event.current}/${event.total} gpu-layers=${event.requestedLayers}${outcome}\n`,
        );
      },
    });
    if (parentTimer) clearInterval(parentTimer);
    settled = true;
    return result;
  } catch (error) {
    if (parentTimer) clearInterval(parentTimer);
    settled = true;
    return offloadFailure(error instanceof Error ? error.message : String(error));
  }
}

export const planningOpsRegistry: Record<string, OpHandler> = {
  "planning.moe-calibration": moeCalibrationOp,
  "planning.offload-calibration": offloadCalibrationOp,
};
