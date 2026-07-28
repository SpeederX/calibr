import type { TraceContext } from "../../engine/logging/trace.js";
import { runNodeEngine } from "./nodeProcess.js";
import type { EngineRun } from "./processCommon.js";

export type GuidedEngineOwner = "node";

/**
 * Guided Run has exactly one implementation. Supported workflows are
 * Node-owned; backend compatibility is checked inside that workflow and an
 * unsupported backend fails explicitly instead of selecting a second engine.
 * Doctor remains a separate diagnostic boundary; it is not an execution
 * fallback for Guided Run.
 */
export function guidedEngineOwner(args: readonly string[]): GuidedEngineOwner {
  const command = args[0] ?? "";
  if (command !== "all" && command !== "report" && command !== "rerun") {
    throw new Error(
      `'${command || "<missing>"}' is not a Guided Run command; only all, report, and exact rerun are supported here.`,
    );
  }
  return "node";
}

export function guidedRerunArgs(id: string): string[] {
  const exact = id.trim();
  if (!exact) throw new Error("Guided rerun requires one exact result ID.");
  return ["rerun", "-Id", exact, "-Force"];
}

export function runGuidedEngine(
  args: string[],
  trace?: TraceContext,
): EngineRun {
  guidedEngineOwner(args);
  return runNodeEngine(args, trace);
}
