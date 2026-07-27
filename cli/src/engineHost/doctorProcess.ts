// Captured invocation for the narrow portable Doctor host. Guided Run never
// enters this boundary.
import { spawn } from "node:child_process";
import { CALIBR_DOCTOR_PS1, CALIBR_LOCAL_CFG, CALIBR_ROOT } from "./paths.js";
import { buildNodeEngineEnv } from "./engineEnv.js";

function injectConfigArg(args: string[]): string[] {
  if (args.includes("-Config")) return args;
  return ["-Config", CALIBR_LOCAL_CFG, ...args];
}

/**
 * Run Doctor and capture its structured stdout/stderr. Resolves, never rejects.
 */
export function captureDoctor(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const isWin = process.platform === "win32";
  const shell = isWin ? "powershell" : "pwsh";
  const psArgs = [
    "-NoProfile",
    ...(isWin ? ["-ExecutionPolicy", "Bypass"] : []),
    "-File", CALIBR_DOCTOR_PS1,
    ...injectConfigArg(args),
  ];
  return new Promise((res) => {
    const proc = spawn(shell, psArgs, {
      cwd: CALIBR_ROOT,
      windowsHide: true,
      env: buildNodeEngineEnv({ flow: "doctor", action: "run", message: "doctor" }),
    });
    let stdout = "", stderr = "";
    proc.stdout?.on("data", (d) => { stdout += d.toString(); });
    proc.stderr?.on("data", (d) => { stderr += d.toString(); });
    proc.on("close", (code) => res({ code: code ?? -1, stdout, stderr }));
    proc.on("error", (e) => res({ code: -1, stdout, stderr: stderr + String(e) }));
  });
}
