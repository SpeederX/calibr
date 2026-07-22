// Curated model catalog + bench presets (default + user-saved), plus the
// disk-space math that gates a catalog download: how big is the transfer,
// how much is already cached, and is there room on the destination.
import { existsSync, mkdirSync, readFileSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join, parse as parsePath } from "node:path";
import { planCatalogIntake } from "../engine/catalog/modelIntake.js";
import { CALIBR_DATA_DIR, CALIBR_ROOT } from "./paths.js";
import { loadConfig, readJsonSafe, type Config } from "./engineConfig.js";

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
  const path = join(CALIBR_ROOT, "models_catalog.json");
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
  // Merge default_bench_presets.json (shipped, at CALIBR_ROOT) with
  // data/user_bench_presets.json (user-saved). Same-name user presets
  // override defaults (replace, not merge).
  const merged: Record<string, Preset> = {};
  const paths = [
    join(CALIBR_ROOT, "default_bench_presets.json"),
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
