// Production composition for live adaptive planning. It intentionally only
// assembles existing planner/calibrator dependencies; policy stays in the
// TypeScript planning modules.
import { join } from "node:path";
import { collectGpuMemoryUsedMib, type MetricSample } from "../bench/metricsPoller.js";
import { inspectLlamaServer, type LlamaCapabilities } from "../bench/llamaCompatibility.js";
import { CALIBR_DATA_DIR } from "../../engineHost/paths.js";
import { splitArgs } from "../bench/benchCoordinator.js";
import { modelBaseArgs, plannerBaseArgs, plannerRamAvailableBeforeLoadMib, type PlanConfig, type PlanMeta } from "./planCore.js";
import type { LiveAdaptivePlannerRuntime } from "./liveAdaptivePlanner.js";

export interface LiveAdaptivePlannerRuntimeOptions {
  /** Resolved by llama setup; this is the executable probes will run. */
  executable: string;
  cfg: PlanConfig;
  /** Defaults to the canonical data/calibrations directory. */
  calibrationDir?: string;
  /** Test/embedding seams; production uses the Node capability and metric owners. */
  inspectLlama?: (executable: string) => LlamaCapabilities;
  collectBaseline?: () => Promise<Pick<MetricSample, "gpu_mem_mib">>;
  signal?: AbortSignal;
}

function finiteMib(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value) : null;
}

/**
 * Creates the complete runtime required by resolveLiveAdaptiveCalibrations.
 * It must be called after llama setup, before invokePlan/plan artifact output.
 */
export async function createLiveAdaptivePlannerRuntime(
  options: LiveAdaptivePlannerRuntimeOptions,
): Promise<LiveAdaptivePlannerRuntime> {
  const executable = options.executable.trim();
  if (!executable) throw new Error("live adaptive planning requires a resolved llama-server executable");
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("adaptive planning aborted");

  const capabilities = (options.inspectLlama ?? inspectLlamaServer)(executable);
  const baseline = await (options.collectBaseline
    ?? (async () => ({ gpu_mem_mib: await collectGpuMemoryUsedMib() })))();
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("adaptive planning aborted");
  const currentBaselineVramMib = finiteMib(baseline.gpu_mem_mib);
  const ramAvailableBeforeLoadMib = plannerRamAvailableBeforeLoadMib(options.cfg);
  const vramDriverUsableMib = finiteMib(options.cfg.hardware?.vram_driver_usable_mib)
    ?? finiteMib(options.cfg.hardware?.vram_budget_mib)
    ?? 0;
  const base = plannerBaseArgs(options.cfg);

  return {
    executable,
    capabilities,
    currentBaselineVramMib,
    calibrationDir: options.calibrationDir ?? join(CALIBR_DATA_DIR, "calibrations"),
    signal: options.signal,
    // splitArgs is the runner's authoritative lexer, not a calibration-local
    // approximation. modelBaseArgs is also what invokePlan uses per model.
    baseArgsForModel(meta: PlanMeta): string[] {
      const policy = modelBaseArgs(meta, base, ramAvailableBeforeLoadMib, vramDriverUsableMib);
      return splitArgs(policy.baseArgs);
    },
  };
}
