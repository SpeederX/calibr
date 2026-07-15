import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve, parse as parsePath } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReportRows } from "./engine/results/resultCore.js";
import {
  evaluateGuidedLayer2Policy,
  normalizeExactModelPath,
  type GuidedLayer2PolicyInput,
  type GuidedWinnerCandidate,
  type GuidedWinnerConstraints,
  type WinnerPolicyResult,
} from "./engine/results/winnerPolicy.js";
import { planCatalogIntake } from "./engine/catalog/modelIntake.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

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
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "calibr.ps1"))) return { root: dir, bundled: false };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const bundled = resolve(__dirname, "..", "engine");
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

export type TraceStatus = "started" | "selected" | "completed" | "failed" | "cancelled" | "skipped";

export interface TraceContext {
  flow: string;
  action: string;
  message?: string;
  details?: Record<string, unknown>;
}

export interface TraceEvent extends TraceContext {
  status: TraceStatus;
  source?: "cli" | "engine";
  details?: Record<string, unknown>;
}

function replaceAllLiteral(value: string, search: string, replacement: string): string {
  if (!search) return value;
  return value.split(search).join(replacement);
}

function redactTraceString(value: string): string {
  let out = value;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  const appData = process.env.APPDATA || "";
  const replacements: Array<[string, string]> = [
    [CALIBR_DATA_DIR, "<CALIBR_DATA_DIR>"],
    [CALIBR_ROOT, "<CALIBR_ROOT>"],
    [home, process.platform === "win32" ? "%USERPROFILE%" : "$HOME"],
    [localAppData, "%LOCALAPPDATA%"],
    [appData, "%APPDATA%"],
  ];
  for (const [needle, label] of replacements.sort((a, b) => b[0].length - a[0].length)) {
    if (!needle) continue;
    out = replaceAllLiteral(out, needle, label);
    if (process.platform === "win32") out = replaceAllLiteral(out, needle.replace(/\\/g, "/"), label);
  }
  return out;
}

function sanitizeTraceValue(value: unknown): unknown {
  if (typeof value === "string") return redactTraceString(value);
  if (Array.isArray(value)) return value.map(sanitizeTraceValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeTraceValue(item);
    }
    return out;
  }
  return value;
}

function detailsToText(details: Record<string, unknown>): string {
  const parts = Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      const rendered = typeof value === "object" ? JSON.stringify(value) : String(value);
      return `${key}=${rendered}`;
    });
  return parts.join(", ");
}

function appendHumanTraceLine(event: {
  ts: string;
  source: string;
  sessionId: string;
  flow: string;
  action: string;
  status: string;
  message: string;
  details: Record<string, unknown>;
}): void {
  const time = event.ts.slice(11, 19);
  const row = [
    time.padEnd(10),
    event.source.padEnd(8).slice(0, 8),
    event.flow.padEnd(22).slice(0, 22),
    event.action.padEnd(30).slice(0, 30),
    event.status.padEnd(10).slice(0, 10),
    (detailsToText(event.details) || event.message),
  ].join(" | ");
  appendFileSync(CALIBR_ACTION_TRACE_LOG, row + "\n", "utf8");
}

export function traceSessionStart(): void {
  try {
    mkdirSync(CALIBR_LOGS_DIR, { recursive: true });
    const now = new Date().toISOString();
    const line = "=".repeat(110);
    const header = [
      "",
      line,
      `SESSION ${CALIBR_TRACE_SESSION_ID} | ${now} | ${process.platform} | data=<CALIBR_DATA_DIR>`,
      line,
      "TIME       | SOURCE   | FLOW                   | ACTION                         | STATUS     | DETAILS",
      "-".repeat(110),
    ].join("\n");
    appendFileSync(CALIBR_ACTION_TRACE_LOG, header + "\n", "utf8");
    traceAction({
      flow: "session",
      action: "start",
      status: "started",
      message: "session > start",
      details: { sessionId: CALIBR_TRACE_SESSION_ID, platform: process.platform, dataDir: CALIBR_DATA_DIR },
    });
  } catch {
    // Trace logging must never break app startup.
  }
}

export function traceSessionEnd(reason = "user exit"): void {
  traceAction({
    flow: "session",
    action: "end",
    status: "completed",
    message: "session > end",
    details: { sessionId: CALIBR_TRACE_SESSION_ID, reason },
  });
}

export function traceAction(event: TraceEvent): void {
  try {
    mkdirSync(CALIBR_LOGS_DIR, { recursive: true });
    const details = sanitizeTraceValue(event.details ?? {}) as Record<string, unknown>;
    const line = {
      ts: new Date().toISOString(),
      source: event.source ?? "cli",
      sessionId: CALIBR_TRACE_SESSION_ID,
      flow: event.flow,
      action: event.action,
      status: event.status,
      message: redactTraceString(event.message ?? `${event.flow} > ${event.action} ${event.status}`),
      details,
    };
    appendFileSync(CALIBR_ACTION_TRACE, JSON.stringify(line) + "\n", "utf8");
    appendHumanTraceLine(line);
  } catch {
    // Trace logging must never break the app path it is trying to observe.
  }
}

function readJsonSafe<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    let raw = readFileSync(path, "utf8");
    // PowerShell writes JSON with a UTF-8 BOM; JSON.parse rejects it.
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function deepMerge<T extends Record<string, any>>(base: T, over: any): T {
  if (!over || typeof over !== "object") return base;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...base };
  for (const k of Object.keys(over)) {
    const bv = (base as any)[k];
    const ov = over[k];
    if (
      bv && ov &&
      typeof bv === "object" && typeof ov === "object" &&
      !Array.isArray(bv) && !Array.isArray(ov)
    ) {
      out[k] = deepMerge(bv, ov);
    } else {
      out[k] = ov;
    }
  }
  return out;
}

export interface Config {
  llama_server_exe?: string;
  scan_paths?: string[];
  hardware?: {
    vram_total_mib?: number;
    vram_budget_mib?: number;
    vram_driver_usable_mib?: number;
    vram_budget_source?: string;
    fb_reserved_mib?: number;
    gpu_name?: string;
    gpu_backend_hint?: string;
    memory_unified?: boolean;
    unified_memory_total_mib?: number;
  };
  [k: string]: any;
}

export function loadConfig(): Config {
  const def = readJsonSafe<Config>(CALIBR_DEFAULT_CFG, {});
  const loc = readJsonSafe<Config>(CALIBR_LOCAL_CFG, {});
  return deepMerge(def, loc);
}

export interface LlamaServerCandidate {
  path: string;
  label: string;
  version?: string;
}

export function normalizeLlamaBuildInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (/^\d{1,4}$/.test(trimmed)) return `b${trimmed}`;
  if (/^b\d{1,4}$/i.test(trimmed)) return `b${trimmed.slice(1)}`;
  return null;
}

function findFileUnder(root: string, filename: string, maxDepth: number): string[] {
  if (!root || maxDepth < 0 || !existsSync(root)) return [];
  const out: string[] = [];
  let entries: Array<{ name: string; isFile: () => boolean; isDirectory: () => boolean }> = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === filename.toLowerCase()) {
      out.push(full);
    } else if (entry.isDirectory() && maxDepth > 0) {
      out.push(...findFileUnder(full, filename, maxDepth - 1));
    }
  }
  return out;
}

function candidateLabel(path: string): { label: string; version?: string } {
  const version = path.match(/\b(b\d{1,5})\b/i)?.[1];
  const dir = basename(dirname(path));
  return {
    version,
    label: `${version ?? dir} - ${path}`,
  };
}

export function findLlamaServerCandidates(): LlamaServerCandidate[] {
  const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const paths: string[] = [];
  const rootsOnly = process.env.CALIBR_LLAMA_SCAN_ROOTS_ONLY === "1";

  if (!rootsOnly) {
    for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const candidate = join(dir, binName);
      if (existsSync(candidate)) paths.push(candidate);
    }

    paths.push(...findFileUnder(join(CALIBR_DATA_DIR, "llama-bin"), binName, 5));
  }

  const extraRoots = (process.env.CALIBR_LLAMA_SCAN_ROOTS ?? "")
    .split(delimiter)
    .map(s => s.trim())
    .filter(Boolean);
  for (const root of extraRoots) paths.push(...findFileUnder(root, binName, 5));

  if (!rootsOnly) {
    let parent = CALIBR_ROOT;
    for (let i = 0; i < 3; i++) {
      parent = dirname(parent);
      if (!parent) break;
      paths.push(...findFileUnder(parent, binName, 2));
    }
  }

  const seen = new Set<string>();
  return paths
    .filter(path => {
      const key = process.platform === "win32" ? path.toLowerCase() : path;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(path => ({ path, ...candidateLabel(path) }));
}

export interface CachedLlamaBuild {
  tag: string;
  flavor: string;
  path: string;
  label: string;
}

export function listCachedLlamaBuilds(): CachedLlamaBuild[] {
  const root = join(CALIBR_DATA_DIR, "llama-bin");
  if (!existsSync(root)) return [];
  const out: CachedLlamaBuild[] = [];
  const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  for (const tagEntry of readdirSync(root, { withFileTypes: true })) {
    if (!tagEntry.isDirectory() || tagEntry.name === "archives") continue;
    const tagDir = join(root, tagEntry.name);
    for (const flavorEntry of readdirSync(tagDir, { withFileTypes: true })) {
      if (!flavorEntry.isDirectory()) continue;
      const flavorDir = join(tagDir, flavorEntry.name);
      const servers = findFileUnder(flavorDir, binName, 4);
      for (const server of servers) {
        const label = `${tagEntry.name} ${flavorEntry.name} - ${server}`;
        out.push({ tag: tagEntry.name, flavor: flavorEntry.name, path: server, label });
      }
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

export function deleteCachedLlamaBuild(build: CachedLlamaBuild): void {
  const root = join(CALIBR_DATA_DIR, "llama-bin");
  const dir = join(root, build.tag, build.flavor);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

/**
 * Set a single top-level field on the LOCAL config.json without touching
 * any other key. Used by the config-edit screens (e.g. LlamaConfigurationMenuView).
 * Creates config.json with just this field if it doesn't exist yet —
 * the engine's deepMerge with config.default.json fills the rest at
 * read time, so the file stays minimal.
 *
 * Two-space indent matches PowerShell's ConvertTo-Json default so a hand
 * edit of the file doesn't look out of place next to an engine-init write.
 */
export function updateLocalConfigField(key: string, value: unknown): void {
  let parsed: Record<string, unknown> = {};
  if (existsSync(CALIBR_LOCAL_CFG)) {
    try {
      let raw = readFileSync(CALIBR_LOCAL_CFG, "utf8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const data = JSON.parse(raw);
      if (data && typeof data === "object" && !Array.isArray(data)) {
        parsed = data as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }
  parsed[key] = value;
  writeFileSync(CALIBR_LOCAL_CFG, JSON.stringify(parsed, null, 2), "utf8");
}

/**
 * Open a native Windows file picker (System.Windows.Forms.OpenFileDialog)
 * and return the selected absolute path, or null on cancel / error.
 *
 * Shells out to PowerShell because Node has no built-in file dialog and
 * Ink runs in the terminal. PS -STA is required: OpenFileDialog needs
 * a single-threaded apartment and PS defaults to MTA. The dialog pops
 * over the terminal; the TUI is frozen while it's up because spawnSync
 * blocks the event loop, which is the behavior we want (user picks,
 * dialog closes, render resumes).
 *
 * filter syntax: "Label|*.ext|Other|*.foo" — same as the native one.
 */
export function pickFileSync(opts: {
  title?: string;
  filter?: string;
  initialDir?: string;
} = {}): string | null {
  // Single-quote PS string escaping: ' → ''.
  const esc = (s: string) => s.replace(/'/g, "''");
  const lines = [
    "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
    "$dlg = New-Object System.Windows.Forms.OpenFileDialog",
    "$dlg.CheckFileExists = $true",
    "$dlg.Multiselect = $false",
  ];
  if (opts.title)  lines.push(`$dlg.Title = '${esc(opts.title)}'`);
  if (opts.filter) lines.push(`$dlg.Filter = '${esc(opts.filter)}'`);
  if (opts.initialDir) {
    lines.push(`if (Test-Path -LiteralPath '${esc(opts.initialDir)}') { $dlg.InitialDirectory = '${esc(opts.initialDir)}' }`);
  }
  lines.push("if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }");

  const res = spawnSync(
    "powershell",
    ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", lines.join("; ")],
    { encoding: "utf8", windowsHide: true },
  );
  if (res.status !== 0) return null;
  const out = (res.stdout || "").trim();
  return out.length > 0 ? out : null;
}

export function pickFolderSync(opts: {
  description?: string;
  initialDir?: string;
} = {}): string | null {
  const esc = (s: string) => s.replace(/'/g, "''");
  const lines = [
    "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
    "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dlg.ShowNewFolderButton = $true",
  ];
  if (opts.description) lines.push(`$dlg.Description = '${esc(opts.description)}'`);
  if (opts.initialDir) {
    lines.push(`if (Test-Path -LiteralPath '${esc(opts.initialDir)}') { $dlg.SelectedPath = '${esc(opts.initialDir)}' }`);
  }
  lines.push("if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }");

  const res = spawnSync(
    "powershell",
    ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", lines.join("; ")],
    { encoding: "utf8", windowsHide: true },
  );
  if (res.status !== 0) return null;
  const out = (res.stdout || "").trim();
  return out.length > 0 ? out : null;
}

export interface Status {
  config: Config;
  catalogCount: number;
  planCount: number;
  resultsCount: number;
  hasReport: boolean;
  hasLocalConfig: boolean;
  bundled: boolean;
  dataDir: string;
}

export function readStatus(): Status {
  const config = loadConfig();
  const catalog = readJsonSafe<any[]>(CALIBR_CATALOG, []);
  const plan = readJsonSafe<any[]>(CALIBR_PLAN, []);
  // Count only entries whose model file is still on disk, so the menu card
  // never advertises a model that was rotated/deleted (the engine prunes the
  // JSON on its next run; this keeps the UI honest before that happens).
  // Coerce to array: a single-model catalog is serialized as a bare object.
  const catArr = Array.isArray(catalog) ? catalog : (catalog ? [catalog] : []);
  const planArr = Array.isArray(plan) ? plan : (plan ? [plan] : []);
  const liveCatalog = catArr.filter(m => m?.path && existsSync(m.path));
  const livePlan = planArr.filter(p => p?.model_path && existsSync(p.model_path));
  let resultsCount = 0;
  if (existsSync(CALIBR_RESULTS_DIR) && statSync(CALIBR_RESULTS_DIR).isDirectory()) {
    resultsCount = readdirSync(CALIBR_RESULTS_DIR).filter(f => f.endsWith(".json")).length;
  }
  return {
    config,
    catalogCount: liveCatalog.length,
    planCount: livePlan.length,
    resultsCount,
    hasReport: existsSync(CALIBR_REPORT),
    hasLocalConfig: existsSync(CALIBR_LOCAL_CFG),
    bundled: IS_BUNDLED,
    dataDir: CALIBR_DATA_DIR,
  };
}

export interface Result {
  id: string;
  label: string;
  level?: "low" | "middle" | "high" | "ultra" | string | null;
  sweep?: "context" | "moe-cpu" | "offload" | string | null;
  control_kind?: "vanilla" | "vanilla-matched" | "vanilla-adjacent" | null;
  row_role?: "candidate" | "raw_control" | "fair_control" | "diagnostic" | string | null;
  fair_control_target_id?: string | null;
  fair_control_matched_dims?: string[] | null;
  fair_control_reason?: string | null;
  conditional_kind?: "kv_rescue" | null;
  conditional_source_id?: string | null;
  model: string;
  variant: string;
  series?: string;
  ok: boolean;
  ready?: boolean;
  error?: string | null;
  prompt_tps?: number;
  eval_tps?: number;
  vram_peak_mib?: number;
  shared_peak_mib?: number | null;
  wddm_vram_saturation?: number;
  wddm_flag_shared_pos?: boolean;
  model_size_bytes?: number | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: string | null;
  gguf_active_parameter_count?: number | null;
  gguf_active_parameter_count_source?: string | null;
  total_params_b?: number | null;
  total_params_source?: string | null;
  active_params_b?: number | null;
  active_params_source?: string | null;
  capability_params_b?: number | null;
  capability_params_source?: string | null;
  capability_class?: string | null;
  residency?: string | null;
  residency_reason?: string | null;
  vram_available_for_run_mib?: number | null;
  vram_driver_usable_mib?: number | null;
  vram_budget_source?: string | null;
  vram_run_headroom_mib?: number | null;
  vram_pressure_ratio?: number | null;
  context_growth_mib_per_1k?: number | null;
  context_growth_confidence?: "measured" | "unavailable" | string | null;
  context_growth_source?: string | null;
  next_context_step_headroom_mib?: number | null;
  next_context_step_cost_mib?: number | null;
  next_context_step_risk?: "ok" | "imminent" | "unknown" | "not-applicable" | string | null;
  next_context_step_reason?: string | null;
  resource_fit?: string | null;
  decode_usability?: string | null;
  response_usability?: string | null;
  response_usability_ms?: number | null;
  usability?: string | null;
  degradation?: string | null;
  measurement_confidence?: string | null;
  recommendation?: string | null;
  recommendation_reason?: string | null;
  kv_configured_residence?: "gpu-kv" | "cpu-kv" | string | null;
  kv_effective_residence?: "gpu-kv" | "gpu-cpu-kv" | "cpu-kv" | "cpu-disk-kv" | string | null;
  kv_pressure?: "low" | "ram-pressure" | "paging-correlated" | "expected-oom" | "allocation-failed" | "not-measured" | string | null;
  kv_pressure_reason?: string | null;
  kv_eval_drop_pct?: number | null;
  kv_allocation_failure_domain?: "gpu" | "host" | "unknown" | null;
  fit_status?: string;
  fit_status_source?: string | null;
  fit_observation_delta?: string | null;
  failure_reason?: string | null;
  failure?: {
    phase: string;
    cause: string;
    evidence: string;
    action: string;
    retryable: boolean;
    attempts: number;
    retry_exhausted: boolean;
  } | null;
  unsupported_architecture?: string | null;
  extra_args?: string;
  mmap_mode?: "mmap-disabled" | "mmap-default" | "mmap-forced-after-oom" | "not-measured" | string | null;
  mmap_policy_reason?: string | null;
  nommap_required_mib?: number | null;
  ram_available_before_load_mib?: number | null;
  mmap_rescue_reason?: string | null;
  mmap_rescue_alloc_bytes?: number | null;
  mmap_original_extra_args?: string | null;
  timestamp?: string;
  bench_session_id?: string | null;
  bench_session_started_at?: string | null;
  run_started_at?: string | null;
  run_ended_at?: string | null;
  run_duration_ms?: number | null;
  run_duration_median_ms?: number | null;
  gpu_energy_wh?: number | null;
  gpu_energy_j?: number | null;
  // Extended metrics (v0.1.3+). Null when not collected (failure before
  // bench POST, or pre-extended-metrics legacy result JSONs).
  ttft_sec?: number | null;
  load_ms?: number | null;
  prompt_ms?: number | null;
  ttfr_ms?: number | null;
  e2e_ttft_ms?: number | null;
  ttfh_ms?: number | null;
  stream_open_ms?: number | null;
  client_ttft_ms?: number | null;
  e2e_first_reasoning_ms?: number | null;
  e2e_first_content_ms?: number | null;
  reasoning_delay_ms?: number | null;
  e2e_latency_ms?: number | null;
  server_prefill_ms?: number | null;
  server_ttft_ms?: number | null;
  tpot_ms?: number | null;
  itl_p95_ms?: number | null;
  delivery_gap_median_ms?: number | null;
  delivery_gap_p95_ms?: number | null;
  delivery_gap_max_ms?: number | null;
  workload_prepare_ms?: number | null;
  workload_prompt_tokens?: number | null;
  workload_target_error_tokens?: number | null;
  kv_fill_ms?: number | null;
  kv_fill_cached_tokens?: number | null;
  total_request_ms?: number | null;
  latency_total_request_ms?: number | null;
  latency_error?: string | null;
  planning_mode?: string | null;
  calibration_id?: string | null;
  predicted_fit_layers?: number | null;
  verified_fit_layers?: number | null;
  first_spill_layers?: number | null;
  probe_count?: number | null;
  fit_offset?: number | null;
  calibration_cache_hit?: boolean | null;
  calibration_cache_age_hours?: number | null;
  predicted_n_cpu_moe?: number | null;
  verified_n_cpu_moe?: number | null;
  first_spill_n_cpu_moe?: number | null;
  dynamic_plan_reason?: string | null;
  gpu_power_peak_w?: number;
  gpu_temp_peak_c?: number;
  gpu_util_avg_pct?: number;
  cpu_util_avg_pct?: number;
  ram_baseline_mib?: number;
  ram_used_peak_mib?: number;
  process_working_set_peak_mib?: number | null;
  process_private_bytes_peak_mib?: number | null;
  process_virtual_bytes_peak_mib?: number | null;
  process_disk_read_bytes_delta?: number | null;
  process_disk_read_peak_mb_s?: number | null;
  model_storage?: string | null;
  paging_state?: string | null;
  storage_diagnostic_reason?: string | null;
  process_virtual_headroom_gap_mib?: number | null;
  disk_read_peak_mb_s?: number;
  [k: string]: any;
}

export function cachedResultsCount(): number {
  // Number of result JSON files currently in data/results/. Used by the
  // form footers to warn the user that some configs will be skipped unless
  // -Force is set. We intentionally don't try to match each file against a
  // would-be plan — for the user this rough count answers the actually
  // useful question 'is there any cache state on disk?'.
  if (!existsSync(CALIBR_RESULTS_DIR)) return 0;
  try {
    return readdirSync(CALIBR_RESULTS_DIR).filter(f => f.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

export function readResults(): Result[] {
  if (!existsSync(CALIBR_RESULTS_DIR)) return [];
  const out: Result[] = [];
  for (const f of readdirSync(CALIBR_RESULTS_DIR)) {
    if (!f.endsWith(".json")) continue;
    const r = readJsonSafe<Result | null>(join(CALIBR_RESULTS_DIR, f), null);
    if (r && typeof r === "object") out.push(r);
  }
  const cfg = loadConfig();
  return buildReportRows(out as unknown as Array<Record<string, unknown>>, cfg.hardware?.vram_total_mib ?? 0, {
    vramBudgetMib: cfg.hardware?.vram_budget_mib ?? null,
    vramDriverUsableMib: cfg.hardware?.vram_driver_usable_mib ?? null,
    vramBudgetSource: cfg.hardware?.vram_budget_source ?? null,
    sharedThresholdMib: cfg.wddm_detection?.shared_delta_confirm_mib ?? null,
  }) as unknown as Result[];
}

// Display-only pressure threshold. The canonical winner policy does not use
// this classifier or treat shared allocation as autonomous safety evidence.
function sharedConfirmMib(cfg: Config): number {
  const v = cfg?.wddm_detection?.shared_delta_confirm_mib;
  return typeof v === "number" ? v : 500;
}

export type ResultStatus = "clear" | "shared" | "correlated" | "pressure" | "fail" | "noload" | "na";

export function classifyResult(r: Result, threshold: number): ResultStatus {
  if (r.ok) {
    if (r.kv_pressure === "paging-correlated" || r.kv_pressure === "expected-oom") return "correlated";
    if (r.residency === "vram-pressure"
      || r.residency === "spill-risk"
      || r.residency === "spill-confirmed"
      || r.kv_pressure === "ram-pressure"
      || r.resource_fit === "max-usage"
      || r.resource_fit === "stretch") return "pressure";
    if ((r.shared_peak_mib ?? 0) >= threshold) return "shared";
    return "clear";
  }
  if (r.unsupported_architecture) return "na";
  if (r.ready === false) return "noload";
  return "fail";
}

export interface ModelGroup {
  identityKey: string;
  model: string;
  series?: string;
  winner: Result | null;
  reference: Result;
  configs: Result[];
  successCount: number;
  totalCount: number;
}

export type RecommendationBalancedAxisId =
  | "targetEvalTps"
  | "targetPreparationMs"
  | "attributableVramMib"
  | "ramUsedPeakMib"
  | "sharedClass";

export interface RecommendationBalancedAxes {
  targetEvalTps: number;
  targetPreparationMs: number;
  targetPreparationSource: "server_prefill_ms" | "kv_fill_ms";
  attributableVramMib: number;
  attributableVramSource: "vram_process_peak_mib" | "vram_total_peak_mib_minus_baseline";
  ramUsedPeakMib: number;
  sharedPeakMib: number;
  sharedClass: "below-material-shared" | "shared-allocated" | "pressure-evidence";
}

export interface RecommendationBalancedTradeoff {
  againstRunConfigId: string;
  betterOn: RecommendationBalancedAxisId[];
  worseOn: RecommendationBalancedAxisId[];
  equalOn: RecommendationBalancedAxisId[];
}

export interface RecommendationCandidate {
  runConfigId?: string;
  model?: string;
  baseline?: Result | null;
  workloads?: Record<string, Result | null | undefined>;
  capabilityTotalParams?: number | null;
  capabilitySource?: string | null;
  inventoryStatusByWorkload?: Record<string, "observed" | "failed" | "planned" | "skipped" | "missing">;
}

export interface RecommendationCandidateDecision {
  candidate?: RecommendationCandidate;
  balancedAxes?: RecommendationBalancedAxes | null;
  tradeoffs?: RecommendationBalancedTradeoff[];
  dominatedByRunConfigIds?: string[];
}

export interface RecommendationLayer2ModelFrontier {
  exactModelId?: string;
  model?: string;
  variant?: string | null;
  modelPath?: string | null;
  capabilityClass?: string;
  capabilityTotalParams?: number | null;
  capabilitySource?: string | null;
  evidenceIssues?: string[];
  candidateCount?: number;
  primaryKvIdentities?: string[];
  targetKvIdentities?: string[];
  localDecision?: RecommendationDecision;
  frontier?: RecommendationCandidateDecision[];
}

export interface RecommendationLayer2CapabilityGroup {
  capabilityClass?: string;
  status?: "winner" | "no-winner";
  reason?: string;
  candidateCount?: number;
  modelCount?: number;
  winnerModel?: string | null;
  winnerVariant?: string | null;
  winnerModelPath?: string | null;
  winnerExactModelId?: string | null;
  primaryKvIdentities?: string[];
  targetKvIdentities?: string[];
  modelFrontiers?: RecommendationLayer2ModelFrontier[];
  evaluatedCandidates?: RecommendationCandidateDecision[];
  frontier?: RecommendationCandidateDecision[];
}

export interface RecommendationDecision {
  status?: "winner" | "no-winner" | "evaluated" | "invalid" | "not-evaluated";
  reason?: string;
  category?: string | null;
  grouping?: "capability-class";
  capabilityClassFilter?: string[] | null;
  availableCapabilityClasses?: string[];
  constraintErrors?: string[];
  constraints?: Partial<GuidedWinnerConstraints>;
  winner?: {
    candidate?: RecommendationCandidate;
  } | null;
  candidates?: RecommendationCandidateDecision[];
  balancedFrontier?: RecommendationCandidateDecision[];
  groups?: RecommendationLayer2CapabilityGroup[];
  session?: {
    bench_session_id?: string | null;
    bench_session_started_at?: string | null;
    selection_mode?: "latest" | "guided-inventory" | null;
  } | null;
}

function latestBenchSession(results: Result[]): { id: string; startedAt: string } | null {
  const startedRows = results.filter((result) =>
    typeof result.bench_session_started_at === "string" && result.bench_session_started_at.trim().length > 0);
  const startedAt = startedRows.reduce((latest, result) => {
    const current = String(result.bench_session_started_at).trim();
    return current.localeCompare(latest) > 0 ? current : latest;
  }, "");
  if (!startedAt) return null;
  const latestRows = startedRows.filter((result) => String(result.bench_session_started_at).trim() === startedAt);
  const ids = latestRows.map((result) =>
    typeof result.bench_session_id === "string" ? result.bench_session_id.trim() : "");
  if (ids.some((id) => !id || id === "unknown")) return null;
  const uniqueIds = new Set(ids);
  return uniqueIds.size === 1 ? { id: ids[0]!, startedAt } : null;
}

function rejectPersistedRecommendation(
  decision: RecommendationDecision,
  reason: string,
): RecommendationDecision {
  const status = decision.category === "best-balanced-model" ? "invalid" : "no-winner";
  return { ...decision, status, reason, winner: null };
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function recommendationCandidateIsLinked(
  candidate: RecommendationCandidate | undefined,
  rows: Result[],
): boolean {
  const runConfigId = nonEmptyString(candidate?.runConfigId);
  if (!candidate || !runConfigId) return false;
  const measuredRows = [
    candidate.baseline ?? null,
    ...Object.values(candidate.workloads ?? {}),
  ].filter((result): result is Result => Boolean(result));
  if (measuredRows.length === 0) return false;

  return measuredRows.every((result) => {
    const resultId = nonEmptyString(result.id);
    if (!resultId) return false;
    return rows.some((row) =>
      row.id === resultId && nonEmptyString(row.run_config_id) === runConfigId);
  });
}

function guidedRecommendationCandidatesAreLinked(
  decision: RecommendationDecision,
  rows: Result[],
): boolean {
  const candidates: Array<RecommendationCandidate | undefined> = [];
  for (const entry of decision.candidates ?? []) candidates.push(entry.candidate);
  if (decision.status === "winner") candidates.push(decision.winner?.candidate);
  for (const entry of decision.balancedFrontier ?? []) candidates.push(entry.candidate);
  return candidates.every((candidate) => recommendationCandidateIsLinked(candidate, rows));
}

const LAYER2_POLICY_ROW_FIELDS = [
  "ok",
  "workload_kind",
  "row_role",
  "control_kind",
  "conditional_kind",
  "conditional_source_id",
  "eval_tps",
  "server_prefill_ms",
  "kv_fill_ms",
  "vram_process_peak_mib",
  "vram_total_peak_mib",
  "vram_baseline_mib",
  "ram_used_peak_mib",
  "shared_peak_mib",
  "headroom_mib",
  "kv_pressure",
  "ctx_size",
  "requested_context_size",
  "requested_parallel",
  "requested_gpu_layers",
  "requested_n_cpu_moe",
  "requested_cache_type_k",
  "requested_cache_type_v",
  "extra_args",
  "prefill_target_tokens",
  "kv_fill_target_tokens",
  "workload_prompt_tokens",
  "kv_fill_cached_tokens",
  "benchmark_scope",
  "target_context_tokens",
  "target_parallelism",
  "target_workload_kind",
  "target_tokens",
  "target_minimum_observed_tokens",
  "target_primary_kv_profile",
  "placement_kv_profile",
  "gguf_total_parameter_count",
  "gguf_total_parameter_count_source",
  "failure",
  "failure_reason",
  "error",
] as const;

function canonicalRecommendationExactModelId(value: string): string {
  if (value.startsWith("unverified :: ")) return value;
  const separator = " :: ";
  const boundary = value.lastIndexOf(separator);
  if (boundary < 1) return value;
  const path = normalizeExactModelPath(value.slice(0, boundary));
  const variant = normalizedRecommendationVariant(value.slice(boundary + separator.length));
  return path && variant ? `${path}${separator}${variant}` : value;
}

function canonicalRecommendationValue(value: unknown, field: string | null = null): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map((entry) => canonicalRecommendationValue(entry));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalRecommendationValue(entry, key)]));
  }
  if (typeof value === "string") {
    if (field === "model_path" || field === "modelPath" || field === "winnerModelPath") {
      return normalizeExactModelPath(value);
    }
    if (field === "variant" || field === "winnerVariant") {
      return normalizedRecommendationVariant(value);
    }
    if (field === "exactModelId" || field === "winnerExactModelId") {
      return canonicalRecommendationExactModelId(value);
    }
  }
  if (typeof value === "number" && Object.is(value, -0)) return 0;
  return value;
}

function canonicalRecommendationEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalRecommendationValue(left))
    === JSON.stringify(canonicalRecommendationValue(right));
}

function normalizedRecommendationPath(value: unknown): string | null {
  const path = nonEmptyString(value);
  return normalizeExactModelPath(path);
}

function normalizedRecommendationVariant(value: unknown): string | null {
  return nonEmptyString(value)?.toLowerCase() ?? null;
}

function layer2RowIsLinked(
  embedded: Result,
  rows: Result[],
  candidate: RecommendationCandidate,
  runConfigId: string,
  workloadId: string,
  resourceFields: string[],
): boolean {
  const id = nonEmptyString(embedded.id);
  const candidateModel = nonEmptyString(candidate.model);
  if (!id || !candidateModel || !workloadId) return false;
  const matches = rows.filter((row) =>
    row.id === id
    && nonEmptyString(row.run_config_id) === runConfigId
    && nonEmptyString(row.workload_id) === workloadId);
  if (matches.length !== 1) return false;
  const current = matches[0]!;

  if (nonEmptyString(embedded.run_config_id) !== runConfigId
    || nonEmptyString(embedded.workload_id) !== workloadId
    || nonEmptyString(embedded.model) !== candidateModel
    || nonEmptyString(current.model) !== candidateModel) {
    return false;
  }
  const embeddedPath = normalizedRecommendationPath(embedded.model_path);
  const currentPath = normalizedRecommendationPath(current.model_path);
  const embeddedVariant = normalizedRecommendationVariant(embedded.variant);
  const currentVariant = normalizedRecommendationVariant(current.variant);
  if (!embeddedPath || embeddedPath !== currentPath
    || !embeddedVariant || embeddedVariant !== currentVariant) {
    return false;
  }

  for (const field of ["bench_session_id", "bench_session_started_at", "target_fingerprint", "llama_server_version"]) {
    const embeddedValue = nonEmptyString(embedded[field]);
    const currentValue = nonEmptyString(current[field]);
    if (!embeddedValue || embeddedValue !== currentValue
      || ((field === "bench_session_id" || field === "llama_server_version") && embeddedValue === "unknown")) {
      return false;
    }
  }

  const comparedFields = new Set<string>([...LAYER2_POLICY_ROW_FIELDS, ...resourceFields]);
  for (const field of comparedFields) {
    if (!canonicalRecommendationEqual(embedded[field], current[field])) return false;
  }
  return true;
}

function layer2CandidateIsLinked(
  candidate: RecommendationCandidate | undefined,
  rows: Result[],
  requiredWorkloadIds: string[],
  resourceFields: string[],
): boolean {
  const runConfigId = nonEmptyString(candidate?.runConfigId);
  const model = nonEmptyString(candidate?.model);
  if (!candidate || !runConfigId || !model) return false;
  const inventory = candidate.inventoryStatusByWorkload;
  if (!inventory || typeof inventory !== "object" || !nonEmptyString(inventory.baseline)) return false;
  for (const workloadId of requiredWorkloadIds) {
    if (!nonEmptyString(inventory[workloadId])) return false;
  }

  const measuredRows: Array<{ result: Result; workloadId: string }> = [];
  if (candidate.baseline) measuredRows.push({ result: candidate.baseline, workloadId: "baseline" });
  for (const [workloadId, result] of Object.entries(candidate.workloads ?? {})) {
    if (result) measuredRows.push({ result, workloadId });
  }
  if (measuredRows.length === 0) return false;
  return measuredRows.every(({ result, workloadId }) => {
    const status = inventory[workloadId];
    return (status === "observed" || status === "failed")
      && layer2RowIsLinked(result, rows, candidate, runConfigId, workloadId, resourceFields);
  });
}

function layer2RecommendationCandidatesAreLinked(
  decision: RecommendationDecision,
  rows: Result[],
): boolean {
  if (!decision.constraints || !Array.isArray(decision.constraints.requiredWorkloads)
    || !Array.isArray(decision.groups)) return false;
  const requiredWorkloadIds = decision.constraints.requiredWorkloads
    .map((workload) => nonEmptyString(workload.id))
    .filter((id): id is string => id !== null);
  const resourceFields = (decision.constraints.resourceConstraints ?? [])
    .map((constraint) => nonEmptyString(constraint.field))
    .filter((field): field is string => field !== null);
  const candidates: Array<GuidedWinnerCandidate<WinnerPolicyResult>> = [];
  const runConfigIds = new Set<string>();

  for (const group of decision.groups) {
    const modelFrontiers = group.modelFrontiers ?? [];
    if (typeof group.modelCount !== "number" || group.modelCount !== modelFrontiers.length) return false;
    const groupedCandidateCount = modelFrontiers.reduce((total, model) =>
      total + (model.candidateCount ?? -1), 0);
    if (typeof group.candidateCount !== "number" || group.candidateCount !== groupedCandidateCount) return false;

    for (const model of modelFrontiers) {
      const localDecision = model.localDecision;
      const exactModelId = nonEmptyString(model.exactModelId);
      const modelName = nonEmptyString(model.model);
      const modelPath = normalizedRecommendationPath(model.modelPath);
      const variant = normalizedRecommendationVariant(model.variant);
      if (!localDecision || !exactModelId || !modelName || !modelPath || !variant
        || !Array.isArray(model.evidenceIssues)) {
        return false;
      }
      const localCandidates = localDecision.candidates ?? [];
      if (typeof model.candidateCount !== "number" || model.candidateCount !== localCandidates.length) return false;
      for (const entry of localCandidates) {
        const candidate = entry.candidate;
        const runConfigId = nonEmptyString(candidate?.runConfigId);
        if (!candidate || !runConfigId || runConfigIds.has(runConfigId)
          || nonEmptyString(candidate.model) !== modelName
          || !layer2CandidateIsLinked(candidate, rows, requiredWorkloadIds, resourceFields)) {
          return false;
        }
        const identityRow = candidate.baseline
          ?? Object.values(candidate.workloads ?? {}).find((row): row is Result => Boolean(row))
          ?? null;
        if (!identityRow
          || normalizedRecommendationPath(identityRow.model_path) !== modelPath
          || normalizedRecommendationVariant(identityRow.variant) !== variant
          || candidate.capabilityTotalParams !== model.capabilityTotalParams
          || candidate.capabilitySource !== model.capabilitySource) {
          return false;
        }
        runConfigIds.add(runConfigId);
        candidates.push(candidate as GuidedWinnerCandidate<WinnerPolicyResult>);
      }
    }
  }

  const input: GuidedLayer2PolicyInput<WinnerPolicyResult> = {
    category: "best-balanced-model",
    constraints: decision.constraints as GuidedWinnerConstraints,
    candidates,
    capabilityClassFilter: (decision.capabilityClassFilter ?? null) as GuidedLayer2PolicyInput["capabilityClassFilter"],
  };
  const recomputed = evaluateGuidedLayer2Policy(input);
  const { session: _session, ...persistedCore } = decision;
  return canonicalRecommendationEqual(persistedCore, recomputed);
}
export function validateRecommendationSession(
  decision: RecommendationDecision,
  results: Result[],
): RecommendationDecision {
  if (decision.reason === "recommendation_not_generated"
      || decision.reason === "recommendation_not_requested") return decision;
  if (decision.category === "best-balanced-model") {
    return layer2RecommendationCandidatesAreLinked(decision, results)
      ? decision
      : rejectPersistedRecommendation(decision, "recommendation_candidate_provenance_mismatch");
  }
  const persistedId = typeof decision.session?.bench_session_id === "string"
    ? decision.session.bench_session_id.trim()
    : "";
  const persistedStartedAt = typeof decision.session?.bench_session_started_at === "string"
    ? decision.session.bench_session_started_at.trim()
    : "";
  if (!persistedId || !persistedStartedAt) {
    return rejectPersistedRecommendation(decision, "recommendation_session_provenance_missing");
  }
  if (decision.session?.selection_mode === "guided-inventory") {
    const exactRows = results.filter((result) =>
      result.bench_session_id === persistedId
      && result.bench_session_started_at === persistedStartedAt);
    return exactRows.length > 0 && guidedRecommendationCandidatesAreLinked(decision, exactRows)
      ? decision
      : rejectPersistedRecommendation(decision, "recommendation_session_mismatch");
  }
  const latest = latestBenchSession(results);
  if (!latest) return rejectPersistedRecommendation(decision, "latest_session_provenance_missing");
  if (persistedId !== latest.id || persistedStartedAt !== latest.startedAt) {
    return rejectPersistedRecommendation(decision, "recommendation_session_mismatch");
  }
  return decision;
}

export function readRecommendationDecision(results: Result[] = readResults()): RecommendationDecision {
  const decision = readJsonSafe<RecommendationDecision>(CALIBR_RECOMMENDATION, {
    status: "no-winner",
    reason: "recommendation_not_generated",
    category: null,
    constraintErrors: [],
    winner: null,
  });
  return validateRecommendationSession(decision, results);
}

export function groupByModel(
  results: Result[],
  decision: RecommendationDecision = readRecommendationDecision(results),
): ModelGroup[] {
  const recommendedId = decision.status === "winner"
    ? decision.winner?.candidate?.baseline?.id ?? decision.winner?.candidate?.runConfigId ?? null
    : null;
  const groups = new Map<string, { model: string; configs: Result[] }>();
  for (const result of results) {
    const model = nonEmptyString(result.model) ?? result.id;
    const modelPath = normalizeExactModelPath(result.model_path);
    const variant = normalizedRecommendationVariant(result.variant);
    const identityKey = modelPath && variant
      ? `exact\u0000${modelPath}\u0000${variant}`
      : `legacy\u0000${model}`;
    const current = groups.get(identityKey);
    if (current) current.configs.push(result);
    else groups.set(identityKey, { model, configs: [result] });
  }
  const out: ModelGroup[] = [];
  for (const [identityKey, { model, configs }] of groups) {
    const oks = configs.filter(c => c.ok);
    if (oks.length === 0) continue;
    const reference = oks.slice().sort((a, b) => (b.eval_tps ?? -1) - (a.eval_tps ?? -1))[0]!;
    const winner = recommendedId ? oks.find((result) => result.id === recommendedId) ?? null : null;
    out.push({
      identityKey,
      model,
      series: winner?.series ?? reference.series ?? configs.find(c => c.series)?.series,
      winner,
      reference,
      configs: configs.sort((a, b) => (b.eval_tps ?? -1) - (a.eval_tps ?? -1)),
      successCount: oks.length,
      totalCount: configs.length,
    });
  }
  return out.sort((a, b) => {
    if (Boolean(a.winner) !== Boolean(b.winner)) return a.winner ? -1 : 1;
    return (b.reference.eval_tps ?? 0) - (a.reference.eval_tps ?? 0);
  });
}

export function getSharedThreshold(cfg?: Config): number {
  return sharedConfirmMib(cfg ?? loadConfig());
}

export interface EngineRun {
  proc: ChildProcess;
  // Resolves to exit code.
  done: Promise<number>;
}

// Inject data dir + local config path so the engine writes to the same
// place the CLI reads from. Without these, a bundled install would read
// from %LOCALAPPDATA%\calibr but the PowerShell engine would still write
// next to its own script (inside node_modules).
function buildEngineEnv(trace?: TraceContext): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: "1",
    CALIBR_DATA_DIR: CALIBR_DATA_DIR,
    CALIBR_TRACE_SESSION_ID,
    // Default-on from the CLI: wire the compiled TS bench runner so
    // engine/bench.ps1 can delegate chat/completions to it. Opt out with
    // CALIBR_TS_BENCH=0. Standalone calibr.ps1 keeps using PowerShell unless
    // these adapter-owned vars are provided.
    ...(process.env.CALIBR_TS_BENCH !== "0"
      ? {
          CALIBR_TS_BENCH: "1",
          CALIBR_TS_BENCH_SCRIPT: join(__dirname, "benchRunnerCli.js"),
          CALIBR_TS_COORDINATOR: "1",
          CALIBR_TS_COORDINATOR_SCRIPT: join(__dirname, "benchCoordinatorCli.js"),
          CALIBR_TS_RESULT_CORE: "1",
          CALIBR_TS_RESULT_CORE_SCRIPT: join(__dirname, "resultCoreCli.js"),
          CALIBR_TS_LIFECYCLE: "1",
          CALIBR_TS_LIFECYCLE_SCRIPT: join(__dirname, "serverLifecycleCli.js"),
          CALIBR_TS_OFFLOAD_CALIBRATION: "1",
          CALIBR_TS_OFFLOAD_CALIBRATION_SCRIPT: join(__dirname, "offloadCalibrationCli.js"),
          CALIBR_TS_MOE_CALIBRATION: "1",
          CALIBR_TS_MOE_CALIBRATION_SCRIPT: join(__dirname, "moeCalibrationCli.js"),
          CALIBR_NODE: process.execPath,
        }
      : {}),
    ...(trace ? { CALIBR_TRACE_PARENT: JSON.stringify(trace) } : {}),
  };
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
    cwd: ENGINE_ROOT,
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
    const proc = spawn(shell, psArgs, { cwd: ENGINE_ROOT, windowsHide: true, env: buildEngineEnv() });
    let stdout = "", stderr = "";
    proc.stdout?.on("data", (d) => { stdout += d.toString(); });
    proc.stderr?.on("data", (d) => { stderr += d.toString(); });
    proc.on("close", (code) => res({ code: code ?? -1, stdout, stderr }));
    proc.on("error", (e) => res({ code: -1, stdout, stderr: stderr + String(e) }));
  });
}

// ---------------------------------------------------------------------------
// Doctor (sanity check). Mirrors the engine's JSON contract (schemaVersion 1).
// ---------------------------------------------------------------------------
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

function hasCommand(cmd: string): boolean {
  try {
    return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/**
 * Pick a command that opens `target` (a local file path or a URL) in a web
 * browser. On Linux we deliberately prefer real browser launchers
 * (`$BROWSER`, x-www-browser, sensible-browser) over `xdg-open`: xdg-open
 * dispatches a local .html by its text/html MIME association, which a
 * non-browser app can hijack (seen in the wild: a password manager grabbing
 * text/html, so the report opened there instead of Firefox). Browser
 * launchers and Windows `start` / macOS `open` use the browser association.
 */
function browserOpener(target: string): [string, string[]] {
  if (process.platform === "win32") return ["cmd", ["/c", "start", "", target]];
  if (process.platform === "darwin") return ["open", [target]];
  const envBrowser = process.env.BROWSER?.trim();
  if (envBrowser) return [envBrowser, [target]];
  for (const c of ["x-www-browser", "sensible-browser"]) {
    if (hasCommand(c)) return [c, [target]];
  }
  return ["xdg-open", [target]];
}

function launchDetached(cmd: string, args: string[]): boolean {
  try {
    const child = spawn(cmd, args, { windowsHide: true, detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function systemOpener(target: string): [string, string[]] {
  if (process.platform === "win32") return ["cmd", ["/c", "start", "", target]];
  if (process.platform === "darwin") return ["open", [target]];
  return ["xdg-open", [target]];
}

export interface BenchmarkLog {
  name: string;
  path: string;
  configId: string | null;
  kind: "config" | "campaign";
  sizeBytes: number;
  modifiedAt: string;
  runCount: number;
}

export function listBenchmarkLogs(): BenchmarkLog[] {
  if (!existsSync(CALIBR_LOGS_DIR)) return [];
  return readdirSync(CALIBR_LOGS_DIR)
    .filter((name) => name.endsWith(".log") && !name.startsWith("action-trace."))
    .map((name): BenchmarkLog | null => {
      const path = join(CALIBR_LOGS_DIR, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile()) return null;
        const content = readFileSync(path, "utf8");
        const runCount = [...content.matchAll(/^===== RUN \d+ =====$/gm)].length;
        const isCampaign = /\.out\.log$/i.test(name);
        return {
          name,
          path,
          configId: isCampaign ? null : name.replace(/\.log$/i, ""),
          kind: isCampaign ? "campaign" : "config",
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          runCount,
        };
      } catch {
        return null;
      }
    })
    .filter((entry): entry is BenchmarkLog => entry !== null)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

export function readBenchmarkLogTail(path: string, maxLines = 40): string[] {
  const absolute = resolve(path);
  const logsRoot = resolve(CALIBR_LOGS_DIR);
  if (absolute !== logsRoot && !absolute.startsWith(`${logsRoot}${process.platform === "win32" ? "\\" : "/"}`)) {
    return [];
  }
  try {
    return readFileSync(absolute, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-Math.max(1, maxLines));
  } catch {
    return [];
  }
}

export function openBenchmarkLog(path: string): boolean {
  if (!existsSync(path)) return false;
  const [cmd, args] = systemOpener(path);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "results",
    action: "open benchmark log",
    status: ok ? "completed" : "failed",
    message: `results > benchmark run logs > open ${ok ? "launched" : "failed"}`,
    details: { log: path },
  });
  return ok;
}

export function openBenchmarkLogsFolder(): boolean {
  mkdirSync(CALIBR_LOGS_DIR, { recursive: true });
  const [cmd, args] = systemOpener(CALIBR_LOGS_DIR);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "results",
    action: "open benchmark logs folder",
    status: ok ? "completed" : "failed",
    message: `results > benchmark run logs > open folder ${ok ? "launched" : "failed"}`,
    details: { folder: CALIBR_LOGS_DIR },
  });
  return ok;
}

/** Open a URL in the OS default browser. */
export function openUrl(url: string): void {
  const [cmd, args] = browserOpener(url);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "help",
    action: "open url",
    status: ok ? "completed" : "failed",
    message: `help > open url ${ok ? "launched" : "failed"}`,
    details: { url, command: cmd },
  });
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

/**
 * Open the generated HTML report with the OS default browser.
 * Returns true if the report exists and the open command was launched,
 * false if the report has not been generated yet.
 */
export function openReport(): boolean {
  const report = preferredReportPath();
  if (!report) {
    traceAction({
      flow: "results",
      action: "open report",
      status: "failed",
      message: "results > open report failed: no generated report is available",
      details: { preferred: CALIBR_REPORT_V2, fallback: CALIBR_REPORT },
    });
    return false;
  }
  const [cmd, args] = browserOpener(report);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "results",
    action: "open report",
    status: ok ? "completed" : "failed",
    message: `results > open report ${ok ? "launched" : "failed"}`,
    details: { report, command: cmd, args },
  });
  return ok;
}

export function preferredReportPath(): string | null {
  if (existsSync(CALIBR_REPORT_V2)) return CALIBR_REPORT_V2;
  if (existsSync(CALIBR_REPORT)) return CALIBR_REPORT;
  return null;
}

// ---------------------------------------------------------------------------
// Model catalog (curated GGUF download list shipped with the engine).
// The 'Sample' / 'samples' naming was retired in v0.1.3 because it
// overloaded 'sample' (which has a separate meaning in ML — token sampling
// from a distribution). CatalogEntry / readModelCatalog / filterCatalog
// make the intent explicit.
// ---------------------------------------------------------------------------
export interface CatalogEntry {
  id: string;
  model: string;
  series?: string;
  variant?: string;
  sweep_hint?: "context" | "moe-cpu" | "offload" | string;
  hf_repo: string;
  hf_file: string;
  target_dir: string;
  mmproj_file?: string;
  size_bytes: number;
  sha256?: string | null;
  gguf_metadata_catalog_sha256?: string | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: "gguf-tensor-shapes" | null;
  gguf_expert_count?: number | null;
  gguf_expert_tensor_bytes?: number | null;
  max_context?: number;
  notes?: string;
}

export function readModelCatalog(): CatalogEntry[] {
  const path = join(ENGINE_ROOT, "models_catalog.json");
  const parsed = readJsonSafe<{ models?: CatalogEntry[] }>(path, {});
  return Array.isArray(parsed.models) ? parsed.models : [];
}

function catalogIdGlobs(catalogId: string): RegExp[] {
  return catalogId
    .split(",")
    .map(s => s.trim())
    .filter(Boolean)
    .map(glob => {
      const pattern = "^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
      return new RegExp(pattern, "i");
    });
}

export function filterCatalog(entries: CatalogEntry[], opts: { catalogId?: string; model?: string }): CatalogEntry[] {
  return entries.filter(e => {
    if (opts.catalogId) {
      // Mirror PowerShell -like (case-insensitive glob), including the
      // engine's comma-separated -CatalogId list.
      const patterns = catalogIdGlobs(opts.catalogId);
      if (patterns.length > 0 && !patterns.some(pattern => pattern.test(e.id))) return false;
    }
    if (opts.model) {
      // Mirror PowerShell -match (case-insensitive regex).
      try { if (!new RegExp(opts.model, "i").test(e.model)) return false; }
      catch { return false; }
    }
    return true;
  });
}

export function downloadFootprintBytes(entries: CatalogEntry[]): { totalBytes: number; maxFileBytes: number } {
  let total = 0;
  let max = 0;
  for (const e of entries) {
    const b = Number(e.size_bytes) || 0;
    total += b;
    if (b > max) max = b;
  }
  return { totalBytes: total, maxFileBytes: max };
}

export function catalogDownloadPlanBytes(entries: CatalogEntry[], destRoot: string): {
  totalBytes: number;
  maxFileBytes: number;
  cachedCount: number;
  toDownload: number;
} {
  const summary = planCatalogIntake(entries, destRoot, {
    exists: existsSync,
    sizeBytes: (path) => {
      try { return statSync(path).size; } catch { return 0; }
    },
    join,
  });
  return {
    totalBytes: summary.transferBytes,
    maxFileBytes: summary.items.reduce((max, item) => Math.max(max, item.transferBytes), 0),
    cachedCount: summary.total - summary.toDownload,
    toDownload: summary.toDownload,
  };
}

// ---------------------------------------------------------------------------
// Bench presets (default + user-saved)
// ---------------------------------------------------------------------------
export interface Preset {
  label: string;
  hardware_target?: string;
  models: "*" | string[];
  max_ctx?: number | null;
  context_sizes?: number[];
}

export const CALIBR_USER_PRESETS = join(CALIBR_DATA_DIR, "user_bench_presets.json");

/**
 * Save (or replace) a named preset in data/user_bench_presets.json. Used by
 * CustomScopeView v2 to persist a model selection (+ optional ctx-size set) for
 * reuse via `all -Preset <name>`. Returns the destination path.
 */
export function saveUserPreset(name: string, ids: string[], contextSizes?: number[]): string {
  let doc: { $schema_version?: number; presets?: Record<string, Preset> } = {};
  if (existsSync(CALIBR_USER_PRESETS)) {
    try {
      let raw = readFileSync(CALIBR_USER_PRESETS, "utf8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") doc = parsed;
    } catch { /* corrupt file: overwrite with a fresh doc */ }
  }
  if (!doc.presets || typeof doc.presets !== "object") doc.presets = {};
  if (doc.$schema_version == null) doc.$schema_version = 1;
  const preset: Preset = {
    label: `${name} — user-saved (${ids.length} model${ids.length === 1 ? "" : "s"})`,
    models: ids,
  };
  if (contextSizes && contextSizes.length > 0) {
    preset.context_sizes = [...contextSizes].sort((a, b) => a - b);
    preset.max_ctx = Math.max(...contextSizes);
  }
  doc.presets[name] = preset;
  mkdirSync(CALIBR_DATA_DIR, { recursive: true });
  writeFileSync(CALIBR_USER_PRESETS, JSON.stringify(doc, null, 2), "utf8");
  return CALIBR_USER_PRESETS;
}

export function readPresetCatalog(): Record<string, Preset> {
  // Merge default_bench_presets.json (shipped, at ENGINE_ROOT) with
  // data/user_bench_presets.json (user-saved). Same-name user presets
  // override defaults (replace, not merge).
  const merged: Record<string, Preset> = {};
  const paths = [
    join(ENGINE_ROOT, "default_bench_presets.json"),
    join(CALIBR_DATA_DIR, "user_bench_presets.json"),
  ];
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      let raw = readFileSync(p, "utf8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const parsed = JSON.parse(raw);
      if (parsed?.presets && typeof parsed.presets === "object") {
        for (const [name, preset] of Object.entries(parsed.presets)) {
          merged[name] = preset as Preset;
        }
      }
    } catch {
      // skip unreadable preset file; the engine will warn at runtime
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Disk-space probing for the download destination
// ---------------------------------------------------------------------------
export function downloadDestination(cfg?: Config): string {
  const c = cfg ?? loadConfig();
  if (Array.isArray(c.scan_paths) && c.scan_paths.length > 0) return c.scan_paths[0]!;
  return join(CALIBR_DATA_DIR, "downloaded-models");
}

// Walks up the path until it finds a directory that exists, then statfs's
// that. statfsSync errors out on a non-existent path, but the destination
// folder may legitimately not exist yet (e.g. first-time download into a
// scan_paths[0] that the user just configured).
export function freeBytesOn(path: string): number {
  let probe = path;
  while (probe && !existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!probe || !existsSync(probe)) {
    // Fall back to the filesystem root so we at least report something.
    probe = parsePath(path).root || (process.platform === "win32" ? "C:\\" : "/");
    if (!existsSync(probe)) return -1;
  }
  try {
    const stat = statfsSync(probe);
    // bavail = blocks free for non-superuser. Multiply by block size for bytes.
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return -1;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 0) return "?";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024)       return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
