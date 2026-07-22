// Doctor (sanity check). Mirrors the engine's JSON contract (schemaVersion 1).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CALIBR_DATA_DIR } from "./paths.js";
import { captureEngine } from "./psProcess.js";

export type DoctorCheck = "ok" | "warning" | "fail" | "missing" | "skipped";

export interface DoctorDep {
  name: string;
  kind: string;
  required: boolean;
  present: boolean;
  version?: string | null;
  command?: string | null;
  log?: string;
  check: DoctorCheck;
  detail?: string | null;
  remediation?: string | null;
}

export interface DoctorReport {
  schemaVersion: number;
  calibrVersion?: string | null;
  generatedAt: string;
  extended: boolean;
  overallStatus: "ok" | "degraded" | "unable-to-start";
  inference: { gpuOffloadPossible: boolean; recommendedBackend: string; reason: string };
  systemInfo: {
    os: { platform: string; name: string; kernel?: string | null };
    cpu: { model?: string | null; arch?: string | null; coresPhysical?: number | null; threadsLogical?: number | null; flags?: Record<string, boolean> | null };
    ram: { totalMib?: number | null; availableMib?: number | null };
    gpus: Array<{
      name: string;
      vendor?: string | null;
      vramTotalMib?: number | null;
      memoryUnified?: boolean | null;
      unifiedMemoryTotalMib?: number | null;
      backendHint?: string | null;
      kernelDriver?: string | null;
      powerW?: number | null;
      metalSupported?: boolean | null;
      vulkanDevice?: string | null;
    }>;
  };
  deps: DoctorDep[];
}

export const DOCTOR_ISSUE_URL = "https://github.com/SpeederX/calibr/issues/new";

// Exported (was file-private in engine.ts): systemOpeners.ts's browserOpener
// also uses this to prefer real browser launchers over xdg-open on Linux.
export function hasCommand(cmd: string): boolean {
  try {
    return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/** Run `doctor -Json` and parse the contract. Resolves with an error string on failure. */
export async function runDoctor(extended: boolean): Promise<{ report?: DoctorReport; error?: string }> {
  const args = ["doctor", "-Json"];
  if (extended) args.push("-Extended");
  const { code, stdout, stderr } = await captureEngine(args);
  const text = stdout.trim();
  if (!text) return { error: stderr.trim() || `doctor exited with code ${code} and no output` };
  try {
    return { report: JSON.parse(text) as DoctorReport };
  } catch {
    // The JSON is the last contiguous {...} block; salvage it if a stray
    // line slipped onto stdout ahead of it.
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { return { report: JSON.parse(text.slice(start, end + 1)) as DoctorReport }; } catch { /* fall through */ }
    }
    return { error: `could not parse doctor output: ${text.slice(0, 200)}` };
  }
}

/** Run `doctor -Export` (always extended) to a known path and return it. */
export async function exportDoctor(extended: boolean): Promise<{ path?: string; error?: string }> {
  const path = join(CALIBR_DATA_DIR, "doctor-report.json");
  const args = ["doctor", "-Export", "-ExportPath", path];
  if (extended) args.push("-Extended");
  const { code, stderr } = await captureEngine(args);
  if (existsSync(path)) return { path };
  return { error: stderr.trim() || `export failed (exit ${code})` };
}
