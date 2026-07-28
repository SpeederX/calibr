import { spawn } from "node:child_process";
import { CALIBR_ASSET_ROOT, CALIBR_LOCAL_CFG, CALIBR_NODE_GUIDED_WORKFLOW } from "../../engine/bootstrap/paths.js";
import { buildNodeEngineEnv } from "../../engine/bootstrap/environment.js";
import { traceAction, type TraceContext } from "../../engine/logging/trace.js";
import {
  redactEngineArgsForTrace,
  type EngineRun,
} from "./processCommon.js";

function inferred(args: string[]): TraceContext {
  const action = args[0] ?? "guided-workflow";
  return { flow: "node engine command", action, message: `node engine command > ${action}`, details: { args } };
}

export function withWorkflowDefaults(args: string[]): string[] {
  const [verb, ...rest] = args;
  const configured = args.includes("-Config")
    ? [verb, ...rest]
    : [verb, "-Config", CALIBR_LOCAL_CFG, ...rest];
  return configured.includes("-NonInteractive")
    ? configured
    : [...configured, "-NonInteractive"];
}

export function nodeWorkflowProcessArgs(args: string[]): string[] {
  const entrypoint = CALIBR_NODE_GUIDED_WORKFLOW.toLowerCase().endsWith(".ts")
    ? ["--import", "tsx", CALIBR_NODE_GUIDED_WORKFLOW]
    : [CALIBR_NODE_GUIDED_WORKFLOW];
  return [...entrypoint, ...withWorkflowDefaults(args)];
}

/** Node-owned runner for Guided Run, report publication, and exact reruns. */
export function runNodeEngine(args: string[], trace?: TraceContext): EngineRun {
  const context = trace ?? inferred(args);
  const traceArgs = redactEngineArgsForTrace(args);
  traceAction({ ...context, status: "started", details: { ...(context.details ?? {}), args: traceArgs } });
  const proc = spawn(process.execPath, nodeWorkflowProcessArgs(args), {
    cwd: CALIBR_ASSET_ROOT, windowsHide: true, detached: process.platform !== "win32", env: buildNodeEngineEnv(context),
  });
  const done = new Promise<number>((resolve) => {
    proc.once("close", (code) => {
      const exitCode = code ?? -1;
      traceAction({ ...context, status: exitCode === 0 ? "completed" : "failed", details: { ...(context.details ?? {}), args: traceArgs, exitCode } });
      resolve(exitCode);
    });
    proc.once("error", (error) => {
      traceAction({ ...context, status: "failed", message: `${context.flow} > ${context.action} failed to launch engine`, details: { ...(context.details ?? {}), args: traceArgs, error: error.message } });
      resolve(-1);
    });
  });
  return { proc, done };
}
