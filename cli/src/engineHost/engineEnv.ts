// Environment construction for the spawned calibr.ps1 process: data dir /
// local config path, and (default-on) the compiled TS bridge dispatcher
// wiring so engine/*.ps1 modules can delegate bench/lifecycle/calibration
// work to the TypeScript implementation instead of PowerShell.
import { join } from "node:path";
import type { TraceContext } from "./trace.js";
import { CALIBR_CLI_DIST_DIR, CALIBR_DATA_DIR, CALIBR_TRACE_SESSION_ID } from "./paths.js";

// Inject data dir + local config path so the engine writes to the same
// place the CLI reads from. Without these, a bundled install would read
// from %LOCALAPPDATA%\calibr but the PowerShell engine would still write
// next to its own script (inside node_modules).
export function buildEngineEnv(trace?: TraceContext): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: "1",
    CALIBR_DATA_DIR: CALIBR_DATA_DIR,
    CALIBR_TRACE_SESSION_ID,
    // Default-on from the CLI: wire the compiled bridge dispatcher (one
    // build, every op - see cli/src/engine/bridge/dispatcherCli.ts) so
    // engine/*.ps1 modules can delegate to it. Opt out with
    // CALIBR_TS_BENCH=0. Standalone calibr.ps1 keeps using PowerShell unless
    // these adapter-owned vars are provided; Resolve-CalibrTsDispatcher
    // (engine/bridge.ps1) also finds cli/dist next to a standalone repo
    // checkout without needing CALIBR_TS_DISPATCHER at all.
    ...(process.env.CALIBR_TS_BENCH !== "0"
      ? {
          CALIBR_TS_BENCH: "1",
          CALIBR_TS_COORDINATOR: "1",
          CALIBR_TS_RESULT_CORE: "1",
          CALIBR_TS_LIFECYCLE: "1",
          CALIBR_TS_OFFLOAD_CALIBRATION: "1",
          CALIBR_TS_MOE_CALIBRATION: "1",
          CALIBR_TS_DISPATCHER: join(CALIBR_CLI_DIST_DIR, "engine", "bridge", "dispatcherCli.js"),
          CALIBR_NODE: process.execPath,
        }
      : {}),
    ...(trace ? { CALIBR_TRACE_PARENT: JSON.stringify(trace) } : {}),
  };
}
