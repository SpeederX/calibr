// Config read/merge/set. readJsonSafe is a small shared JSON-file reader
// used well beyond config (catalog, presets, recommendation, results all
// read through it) — it lives here because "read a JSON file that might
// not exist or might be BOM-prefixed legacy/imported output" is fundamentally a
// config-reading concern, and every other reader in engineHost/* imports it
// from this module rather than duplicating it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CALIBR_DEFAULT_CFG, CALIBR_LOCAL_CFG } from "./paths.js";

export function readJsonSafe<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    let raw = readFileSync(path, "utf8");
    // Some legacy/imported JSON carries a UTF-8 BOM; JSON.parse rejects it.
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class ConfigFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigFileError";
  }
}

/**
 * Read a config object without turning malformed user input into defaults.
 * Missing optional files are normal; existing invalid files fail closed.
 */
export function readConfigJson(path: string, optional = false): Config {
  if (!existsSync(path)) {
    if (optional) return {};
    throw new ConfigFileError(`Config file not found: '${path}'.`);
  }
  let parsed: unknown;
  try {
    let raw = readFileSync(path, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigFileError(`Invalid JSON in config file '${path}': ${detail}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigFileError(`Config file '${path}' must contain one JSON object.`);
  }
  return parsed as Config;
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
  /** Optional external destination for immutable V2 evidence bundles. */
  archive_dir?: string;
  hardware?: {
    auto_detect?: boolean;
    vram_total_mib?: number;
    vram_budget_mib?: number;
    vram_driver_usable_mib?: number;
    vram_budget_source?: string;
    fb_reserved_mib?: number;
    gpu_name?: string;
    gpu_compute_cap?: string;
    gpu_backend_hint?: string;
    memory_unified?: boolean;
    unified_memory_total_mib?: number;
    cpu_cores_physical?: number;
    cpu_threads_logical?: number;
  };
  [k: string]: any;
}

export function loadConfig(): Config {
  const def = readConfigJson(CALIBR_DEFAULT_CFG);
  const loc = readConfigJson(CALIBR_LOCAL_CFG, true);
  return deepMerge(def, loc);
}

/**
 * Set a single top-level field on the LOCAL config.json without touching
 * any other key. Used by the config-edit screens (e.g. LlamaConfigurationMenuView).
 * Creates config.json with just this field if it doesn't exist yet —
 * the engine's deepMerge with config.default.json fills the rest at
 * read time, so the file stays minimal.
 *
 * Two-space indentation keeps app writes friendly to manual edits.
 */
export function updateLocalConfigField(key: string, value: unknown): void {
  const parsed = readConfigJson(CALIBR_LOCAL_CFG, true);
  parsed[key] = value;
  writeFileSync(CALIBR_LOCAL_CFG, JSON.stringify(parsed, null, 2), "utf8");
}
