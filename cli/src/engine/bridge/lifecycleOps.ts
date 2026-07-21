// bench.coordinate <- benchCoordinatorCli, bench.metrics-poll <-
// metricsPollerCli, server.lifecycle <- serverLifecycleCli. The three
// long-running (P2/P3) ops: invoked via Start-TsBridgeProcess
// (engine/bridge.ps1), which keeps building the same envelope + spawning
// the same kind of redirected, windowless child process these call sites
// always used - only the target script collapses onto the shared
// dispatcher. Every file-based side protocol these already relied on
// (--result-file, the coordinator's eventFile echo loop, the poller's
// sampled .jsonl output file, the lifecycle status/stop files) is
// unchanged; this module only owns the thin per-op wiring that used to
// live in each CLI's own main().
import {
  runBenchCoordinator,
  stopActiveBenchServers,
  type BenchCoordinatorOutput,
  type BenchCoordinatorPayload,
} from "../bench/benchCoordinator.js";
import { METRIC_SCHEMA_VERSION } from "../results/resultCore.js";
import { startMetricPoller, type MetricPollerOptions } from "../bench/metricsPoller.js";
import { superviseServer, type ServerLifecyclePayload } from "../bench/serverLifecycle.js";
import { BridgePayloadError, type OpHandler } from "./contract.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

export function coordinatorFailure(error: string): BenchCoordinatorOutput {
  return {
    ok: false,
    result: {
      ok: false,
      error,
      metric_schema_version: METRIC_SCHEMA_VERSION,
      model_storage: "not-measured",
      paging_state: "not-measured",
      storage_diagnostic_reason:
        "No successful measured run is available for storage diagnostics.",
      process_virtual_headroom_gap_mib: null,
    },
    runs: [],
    attempts: [],
    error,
  };
}

// bench.coordinate: repeated-run coordination. The old CLI wrote its own
// direct-to-result-file emergency response and hard-exited (130) on SIGINT/
// SIGTERM/parent-death, bypassing even its own normal completion path
// (guarded by a single writeOutputOnce so whichever path won only wrote
// once). Nothing downstream ever inspected that exit code -
// Invoke-TsBenchCoordinator only checks whether the result file exists and
// parses its content - so this op resolves the pending call normally with
// the same failure shape instead of hard-exiting the process;
// stopActiveBenchServers() still runs first so orphaned probe/bench
// servers are torn down either way. Deviation from the original recorded
// in the S4 commit/report: exit code and the "write the file myself"
// mechanic are not reproduced, only the observable result content and the
// server cleanup are.
function benchCoordinateOp(payload: unknown): Promise<unknown> {
  if (!isRecord(payload)) {
    throw new BridgePayloadError("bench.coordinate requires an object payload");
  }
  const typed = payload as unknown as BenchCoordinatorPayload;
  return new Promise((resolve) => {
    let settled = false;
    let parentTimer: NodeJS.Timeout | null = null;
    const finish = (value: unknown): void => {
      if (settled) return;
      settled = true;
      if (parentTimer) clearInterval(parentTimer);
      resolve(value);
    };
    const shutdown = (reason: string): void => {
      if (settled) return;
      stopActiveBenchServers();
      finish(coordinatorFailure(reason));
    };
    process.once("SIGINT", () => shutdown("bench coordinator interrupted by SIGINT"));
    process.once("SIGTERM", () => shutdown("bench coordinator interrupted by SIGTERM"));
    const parentPid = Number(typed.parentPid);
    if (Number.isFinite(parentPid) && parentPid > 0) {
      parentTimer = setInterval(() => {
        if (!isProcessAlive(parentPid)) shutdown(`bench coordinator parent process ${parentPid} exited`);
      }, 1000);
      parentTimer.unref?.();
    }
    runBenchCoordinator(typed)
      .then((output) => finish(output))
      .catch((error) => finish(coordinatorFailure(errorMessage(error))));
  });
}

function isValidMetricsPollPayload(payload: Record<string, unknown>): boolean {
  return Number.isInteger(payload.pid) && Number(payload.pid) > 0
    && typeof payload.outFile === "string" && payload.outFile.length > 0
    && (payload.intervalMs === undefined || (Number.isFinite(payload.intervalMs) && Number(payload.intervalMs) > 0));
}

// bench.metrics-poll: samples until stopped. The old CLI took bare --pid/
// --out-file/--interval-ms flags with no --json-file envelope at all (it
// predates that convention, like llama.compatibility); the bridge
// normalizes the invocation to a payload while keeping the exact same
// "opaque running process + .jsonl output file" handle the caller
// (Start-TsBenchMetricPoller / Stop-BenchMetricPoller) already manages.
// That caller only ever hard-kills this process (Process.Kill(), i.e. a
// SIGKILL-equivalent on every platform, which Node cannot intercept), so
// this op's own graceful-stop path is preserved for completeness but is
// not expected to run in practice - same as before the bridge existed.
function benchMetricsPollOp(payload: unknown): Promise<unknown> {
  if (!isRecord(payload) || !isValidMetricsPollPayload(payload)) {
    throw new BridgePayloadError("bench.metrics-poll requires payload.pid and payload.outFile");
  }
  const stop = startMetricPoller(payload as unknown as MetricPollerOptions);
  return new Promise((resolve) => {
    const shutdown = (): void => {
      stop();
      resolve({ ok: true });
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  });
}

// server.lifecycle: superviseServer owns the entire status/stop-file
// protocol and the supervised llama-server child; this op is a direct,
// unmodified passthrough exactly like the old CLI's main() was. The old
// CLI had no try/catch around this call either (an exception would have
// been an unhandled rejection); letting it propagate to dispatch()'s own
// generic catch is strictly more graceful and changes nothing observable,
// since Start-TsServerLifecycle/Get-TsServerLifecycleStatus never read
// this process's stdout at all - they poll payload.statusFile on disk.
function serverLifecycleOp(payload: unknown): Promise<unknown> {
  if (!isRecord(payload)) {
    throw new BridgePayloadError("server.lifecycle requires an object payload");
  }
  return superviseServer(payload as unknown as ServerLifecyclePayload);
}

export const lifecycleOpsRegistry: Record<string, OpHandler> = {
  "bench.coordinate": benchCoordinateOp,
  "bench.metrics-poll": benchMetricsPollOp,
  "server.lifecycle": serverLifecycleOp,
};
