import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const moduleSearchRoot = resolve(moduleDirectory, "..", "..");

export interface PackagePaths {
  root: string;
  bundled: boolean;
  configDefault: string;
  catalog: string;
  defaultPresets: string;
  reportTemplate: string;
  reportV2Template: string;
  metricsAdapter: string;
  dialogAdapter: string;
  resource(...segments: string[]): string;
}

export interface RuntimePaths {
  state: string;
  cache: string;
  results: string;
  log: string;
  config: string;
  archive: string | null;
  runs: string;
  decisions: string;
  current: string;
  launchers: string;
}

function hasRequiredPackageResources(root: string): boolean {
  return existsSync(join(root, "config", "config.default.json"))
    && existsSync(join(root, "config", "models_catalog.json"))
    && existsSync(join(root, "config", "default_bench_presets.json"))
    && existsSync(join(root, "templates", "reports", "v1", "template.html"))
    && existsSync(join(root, "templates", "reports", "v2", "generated-template.html"));
}

function packageCandidate(root: string): { root: string; bundled: boolean } | null {
  const absolute = resolve(root);
  if (!hasRequiredPackageResources(absolute)) return null;
  return { root: absolute, bundled: !existsSync(join(absolute, ".git")) };
}

function findPackageLocation(): { root: string; bundled: boolean } {
  if (process.env.CALIBR_ROOT) {
    const explicit = packageCandidate(process.env.CALIBR_ROOT);
    if (explicit) return explicit;
  }

  let directory = moduleSearchRoot;
  for (let depth = 0; depth < 8; depth++) {
    const candidate = packageCandidate(directory);
    if (candidate) return candidate;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  const cwd = packageCandidate(process.cwd());
  if (cwd) return cwd;
  throw new Error(
    "Could not locate calibr package resources. Set CALIBR_ROOT to the package root, run from the project directory, or reinstall calibr.",
  );
}

const location = findPackageLocation();
export const CALIBR_DIST_DIR = join(location.root, "dist");
export const packagePaths: PackagePaths = {
  root: location.root,
  bundled: location.bundled,
  configDefault: join(location.root, "config", "config.default.json"),
  catalog: join(location.root, "config", "models_catalog.json"),
  defaultPresets: join(location.root, "config", "default_bench_presets.json"),
  reportTemplate: join(location.root, "templates", "reports", "v1", "template.html"),
  reportV2Template: join(location.root, "templates", "reports", "v2", "generated-template.html"),
  metricsAdapter: join(location.root, "adapters", "windows", "bin", "win32-x64", "calibr-metrics-adapter.exe"),
  dialogAdapter: join(location.root, "adapters", "windows", "bin", "win32-x64", "calibr-dialog-adapter.exe"),
  resource: (...segments: string[]) => join(location.root, ...segments),
};

function installedBase(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || process.env.USERPROFILE;
    if (!base) {
      throw new Error("Cannot determine runtime directory: LOCALAPPDATA, APPDATA, and USERPROFILE are all unset.");
    }
    return join(base, "calibr");
  }
  if (process.env.XDG_DATA_HOME) return join(process.env.XDG_DATA_HOME, "calibr");
  if (process.env.HOME) return join(process.env.HOME, ".local", "share", "calibr");
  throw new Error("Cannot determine runtime directory: XDG_DATA_HOME and HOME are both unset.");
}

const runtimeBase = packagePaths.bundled ? installedBase() : packagePaths.root;
const state = resolve(process.env.CALIBR_STATE_DIR || join(runtimeBase, "state"));
const cache = resolve(process.env.CALIBR_CACHE_DIR || join(runtimeBase, "cache"));
const results = resolve(process.env.CALIBR_RESULTS_DIR || join(runtimeBase, "results"));
const log = resolve(process.env.CALIBR_LOG_DIR || join(runtimeBase, "log"));
const config = resolve(
  process.env.CALIBR_CONFIG
    || (packagePaths.bundled ? join(runtimeBase, "config", "config.json") : join(packagePaths.root, "config", "config.json")),
);

export const runtimePaths: RuntimePaths = {
  state,
  cache,
  results,
  log,
  config,
  archive: process.env.CALIBR_ARCHIVE_DIR ? resolve(process.env.CALIBR_ARCHIVE_DIR) : null,
  runs: join(results, "runs"),
  decisions: join(results, "decisions"),
  current: join(results, "current"),
  launchers: join(results, "current", "launchers"),
};

for (const directory of [
  runtimePaths.state,
  runtimePaths.cache,
  runtimePaths.results,
  runtimePaths.log,
  runtimePaths.runs,
  runtimePaths.decisions,
  runtimePaths.current,
  runtimePaths.launchers,
  dirname(runtimePaths.config),
]) {
  mkdirSync(directory, { recursive: true });
}

export function resolveArchiveDir(configValue?: Record<string, unknown> | null): string | null {
  if (runtimePaths.archive) return runtimePaths.archive;
  const configured = configValue?.archive_dir;
  return typeof configured === "string" && configured.trim() ? resolve(configured) : null;
}

export const CALIBR_ROOT = packagePaths.root;
export const CALIBR_ASSET_ROOT = packagePaths.root;
export const CALIBR_BUNDLED = packagePaths.bundled;
export const CALIBR_STATE_DIR = runtimePaths.state;
export const CALIBR_CACHE_DIR = runtimePaths.cache;
export const CALIBR_CATALOG = join(runtimePaths.state, "catalog.json");
export const CALIBR_PLAN = join(runtimePaths.state, "plan.json");
/** Runtime results root. Raw benchmark rows are stored under CALIBR_RUNS_DIR. */
export const CALIBR_RESULTS_DIR = runtimePaths.results;
export const CALIBR_RUNS_DIR = runtimePaths.runs;
export const CALIBR_LOGS_DIR = runtimePaths.log;
export const CALIBR_ACTION_TRACE = join(runtimePaths.log, "action-trace.jsonl");
export const CALIBR_ACTION_TRACE_LOG = join(runtimePaths.log, "action-trace.log");
export const CALIBR_REPORT = join(runtimePaths.current, "report.html");
export const CALIBR_REPORT_V2 = join(runtimePaths.current, "report-v2.html");
export const CALIBR_RECOMMENDATION = join(runtimePaths.current, "recommendation.json");
export const CALIBR_DEFAULT_CFG = packagePaths.configDefault;
export const CALIBR_LOCAL_CFG = runtimePaths.config;
const sourceGuidedWorkflow = join(
  location.root,
  "engine",
  "workflow",
  "guidedWorkflowCli.ts",
);
const compiledGuidedWorkflow = join(
  CALIBR_DIST_DIR,
  "engine",
  "workflow",
  "guidedWorkflowCli.js",
);
const runningFromSource =
  resolve(moduleDirectory)
  === resolve(location.root, "engine", "bootstrap");
export const CALIBR_NODE_GUIDED_WORKFLOW =
  runningFromSource && existsSync(sourceGuidedWorkflow)
    ? sourceGuidedWorkflow
    : compiledGuidedWorkflow;
export const CALIBR_TRACE_SESSION_ID = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
