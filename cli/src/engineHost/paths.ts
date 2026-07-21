// Engine/data location bootstrap. Everything else in engineHost/* and the
// engine.ts barrel builds on these constants, so this module has no
// dependencies on its siblings.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This file lives one directory below where engine.ts used to compute its
// own __dirname (cli/dist/engineHost/ vs. cli/dist/). CALIBR_CLI_DIST_DIR
// corrects for that extra nesting so every path derived from "where is this
// compiled package" still resolves exactly as it did before the split
// (e.g. the bundled engine root, and engineEnv.ts's bridge dispatcher path).
const hostDirname = dirname(fileURLToPath(import.meta.url));
export const CALIBR_CLI_DIST_DIR = resolve(hostDirname, "..");

// Locate the PowerShell engine. Two modes:
//   bundled: running from an npm install — calibr.ps1 sits next to dist/
//            inside our own package (cli/engine/calibr.ps1).
//   dev:     running from the repo — walk up until we find calibr.ps1 at
//            the project root.
// Dev mode takes priority so a developer with a checkout sees their own
// engine + data even if an older bundled copy exists.
function findEngineLocation(): { root: string; bundled: boolean } {
  const envRoot = process.env.CALIBR_ROOT;
  if (envRoot && existsSync(join(envRoot, "calibr.ps1"))) {
    return { root: envRoot, bundled: false };
  }

  // Walk up first so a repo checkout always wins over the bundled copy.
  let dir = CALIBR_CLI_DIST_DIR;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "calibr.ps1"))) return { root: dir, bundled: false };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const bundled = resolve(CALIBR_CLI_DIST_DIR, "..", "engine");
  if (existsSync(join(bundled, "calibr.ps1"))) return { root: bundled, bundled: true };

  if (existsSync(join(process.cwd(), "calibr.ps1"))) {
    return { root: process.cwd(), bundled: false };
  }

  throw new Error(
    "Could not locate calibr.ps1. Set CALIBR_ROOT, run from the project directory, or reinstall calibr."
  );
}

const { root: ENGINE_ROOT, bundled: IS_BUNDLED } = findEngineLocation();

function defaultDataDir(): string {
  if (process.env.CALIBR_DATA_DIR) return process.env.CALIBR_DATA_DIR;
  if (IS_BUNDLED) {
    if (process.platform === "win32") {
      const base = process.env.LOCALAPPDATA || process.env.APPDATA || process.env.USERPROFILE;
      if (!base) {
        throw new Error("Cannot determine data directory: LOCALAPPDATA, APPDATA, and USERPROFILE are all unset.");
      }
      return join(base, "calibr");
    }
    // POSIX: XDG Base Directory spec, defaulting to ~/.local/share.
    const xdg = process.env.XDG_DATA_HOME;
    const home = process.env.HOME;
    if (xdg) return join(xdg, "calibr");
    if (home) return join(home, ".local", "share", "calibr");
    throw new Error("Cannot determine data directory: XDG_DATA_HOME and HOME are both unset.");
  }
  return join(ENGINE_ROOT, "data");
}

export const CALIBR_ROOT = ENGINE_ROOT;
export const CALIBR_BUNDLED = IS_BUNDLED;
export const CALIBR_DATA_DIR = defaultDataDir();
mkdirSync(CALIBR_DATA_DIR, { recursive: true });

function defaultConfigPath(): string {
  if (process.env.CALIBR_CONFIG) return process.env.CALIBR_CONFIG;
  if (IS_BUNDLED) return join(CALIBR_DATA_DIR, "config.json");
  return join(ENGINE_ROOT, "config.json");
}

export const CALIBR_CATALOG = join(CALIBR_DATA_DIR, "catalog.json");
export const CALIBR_PLAN = join(CALIBR_DATA_DIR, "plan.json");
export const CALIBR_RESULTS_DIR = join(CALIBR_DATA_DIR, "results");
export const CALIBR_LOGS_DIR = join(CALIBR_DATA_DIR, "logs");
export const CALIBR_ACTION_TRACE = join(CALIBR_LOGS_DIR, "action-trace.jsonl");
export const CALIBR_ACTION_TRACE_LOG = join(CALIBR_LOGS_DIR, "action-trace.log");
export const CALIBR_REPORT = join(CALIBR_DATA_DIR, "report.html");
export const CALIBR_REPORT_V2 = join(CALIBR_DATA_DIR, "report-v2.html");
export const CALIBR_RECOMMENDATION = join(CALIBR_DATA_DIR, "recommendation.json");
export const CALIBR_DEFAULT_CFG = join(ENGINE_ROOT, "config.default.json");
export const CALIBR_LOCAL_CFG = defaultConfigPath();
export const CALIBR_PS1 = join(ENGINE_ROOT, "calibr.ps1");
export const CALIBR_TRACE_SESSION_ID = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
