// Environment construction for Node-owned workflows and the narrow portable
// Doctor host. Neither path accepts retired bridge controls.
import type { TraceContext } from "./trace.js";
import { CALIBR_DATA_DIR, CALIBR_TRACE_SESSION_ID } from "./paths.js";

function commonChildEnv(trace?: TraceContext): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: "1",
    CALIBR_DATA_DIR,
    CALIBR_TRACE_SESSION_ID,
    ...(trace ? { CALIBR_TRACE_PARENT: JSON.stringify(trace) } : {}),
  };
}

/**
 * Node workflows and Doctor must not inherit retired bridge switches. This
 * keeps old CALIBR_TS_* shell overrides from changing current behavior.
 */
export function buildNodeEngineEnv(trace?: TraceContext): NodeJS.ProcessEnv {
  const env = commonChildEnv(trace);
  for (const key of Object.keys(env)) {
    if (key.startsWith("CALIBR_TS_")) delete env[key];
  }
  delete env.CALIBR_NODE;
  return env;
}
