// Spawn/capture lifecycle for the calibr.ps1 engine process itself (arg
// injection, trace redaction, streamed vs. captured invocation). No
// kill/tree-cleanup logic lives in engine.ts today - that responsibility
// (reaping the pwsh + llama-server process group on cancel) lives in the
// guidedRun campaign views that own the run, not here.
import { spawn, type ChildProcess } from "node:child_process";
import { CALIBR_LOCAL_CFG, CALIBR_PS1, CALIBR_ROOT } from "./paths.js";
import { traceAction, type TraceContext } from "./trace.js";
import { buildEngineEnv } from "./engineEnv.js";

export interface EngineRun {
  proc: ChildProcess;
  // Resolves to exit code.
  done: Promise<number>;
}

function injectConfigArg(args: string[]): string[] {
  if (args.includes("-Config")) return args;
  // First arg is the verb (status / bench / etc.) — keep it leading.
  const [verb, ...rest] = args;
  return [verb, "-Config", CALIBR_LOCAL_CFG, ...rest];
}

// All engine invocations from the CLI are non-interactive: the CLI has no
// way to forward keystrokes to a Read-Host prompt in the child PowerShell
// (stdin isn't wired through Ink), so a prompt would hang forever. Any
// confirmation the engine would have asked for is collected by the CLI
// up front (see GuidedRunView's pre-flight gate). Idempotent so callers
// that pre-set the flag don't double it.
function injectNonInteractive(args: string[]): string[] {
  if (args.includes("-NonInteractive")) return args;
  return [...args, "-NonInteractive"];
}

export function redactEngineArgsForTrace(args: string[]): string[] {
  const redacted = [...args];
  for (let i = 0; i < redacted.length - 1; i++) {
    if (redacted[i] === "-ScanPath" || redacted[i] === "-Destination") {
      redacted[i + 1] = "<model_folder_dir>";
      i++;
    } else if (redacted[i] === "-ModelPath") {
      redacted[i + 1] = "<model_file>";
      i++;
    } else if (redacted[i] === "-ModelPathsJson") {
      redacted[i + 1] = "<model_files_json>";
      i++;
    }
  }
  return redacted;
}

/**
 * Shell out to calibr.ps1 with the given engine arguments.
 * stdout/stderr are streamed to the caller via the child process.
 */
function inferTraceContext(args: string[]): TraceContext {
  const verb = args[0] ?? "unknown";
  return {
    flow: "engine command",
    action: verb,
    message: `engine command > ${verb}`,
    details: { args },
  };
}

export function runEngine(args: string[], trace?: TraceContext): EngineRun {
  const isWin = process.platform === "win32";
  // Windows PowerShell needs -ExecutionPolicy Bypass to run an unsigned .ps1;
  // pwsh on Linux has no execution policy, so we omit it there.
  const shell = isWin ? "powershell" : "pwsh";
  const psArgs = [
    "-NoProfile",
    ...(isWin ? ["-ExecutionPolicy", "Bypass"] : []),
    "-File", CALIBR_PS1,
    ...injectNonInteractive(injectConfigArg(args)),
  ];
  const traceContext = trace ?? inferTraceContext(args);
  const traceArgs = redactEngineArgsForTrace(args);
  traceAction({
    ...traceContext,
    status: "started",
    details: { ...(traceContext.details ?? {}), args: traceArgs },
  });
  const proc = spawn(shell, psArgs, {
    cwd: CALIBR_ROOT,
    windowsHide: true,
    // On POSIX, give the engine its own process group so killTree can reap
    // the whole tree (pwsh + the llama-server it spawns) with kill(-pgid).
    detached: !isWin,
    env: buildEngineEnv(traceContext),
  });
  const done = new Promise<number>((res) => {
    proc.on("close", (code) => {
      const exitCode = code ?? -1;
      traceAction({
        ...traceContext,
        status: exitCode === 0 ? "completed" : "failed",
        details: { ...(traceContext.details ?? {}), args: traceArgs, exitCode },
      });
      res(exitCode);
    });
    proc.on("error", (error) => {
      traceAction({
        ...traceContext,
        status: "failed",
        message: `${traceContext.flow} > ${traceContext.action} failed to launch engine`,
        details: { ...(traceContext.details ?? {}), args: traceArgs, error: error.message },
      });
      res(-1);
    });
  });
  return { proc, done };
}

/**
 * Run an engine verb and capture its full stdout/stderr (vs runEngine, which
 * streams). Used for verbs whose stdout is structured data the CLI parses
 * (today: `doctor -Json`). Resolves, never rejects.
 */
export function captureEngine(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const isWin = process.platform === "win32";
  const shell = isWin ? "powershell" : "pwsh";
  const psArgs = [
    "-NoProfile",
    ...(isWin ? ["-ExecutionPolicy", "Bypass"] : []),
    "-File", CALIBR_PS1,
    ...injectNonInteractive(injectConfigArg(args)),
  ];
  return new Promise((res) => {
    const proc = spawn(shell, psArgs, { cwd: CALIBR_ROOT, windowsHide: true, env: buildEngineEnv() });
    let stdout = "", stderr = "";
    proc.stdout?.on("data", (d) => { stdout += d.toString(); });
    proc.stderr?.on("data", (d) => { stderr += d.toString(); });
    proc.on("close", (code) => res({ code: code ?? -1, stdout, stderr }));
    proc.on("error", (e) => res({ code: -1, stdout, stderr: stderr + String(e) }));
  });
}
