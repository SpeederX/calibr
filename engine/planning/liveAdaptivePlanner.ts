// Live, async owner for adaptive planning. The pure planner only
// receives completed calibrations; this module performs capability checks,
// cache identity/reuse, and probe execution before it is called.
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compatibleCacheType, supportsOption, type LlamaCapabilities } from "../bench/llamaCompatibility.js";
import { calibrateMoe, type MoeCalibrationResult } from "./moeCalibration.js";
import { calibrateOffload, type OffloadCalibrationResult } from "./offloadCalibration.js";
import type { AdaptiveCalibration, AdaptivePlanProvenance } from "./adaptiveCalibrationPlan.js";
import type { PlanConfig, PlanMeta } from "./planCore.js";

type CalibrationResult = (OffloadCalibrationResult | MoeCalibrationResult) & AdaptiveCalibration;
interface FileStamp { size: number; mtimeUtc: string; }
interface CacheRecord {
  schema_version: 1; calibration_id: string; created_at: string;
  model_path: string; model_size_mib: number; llama_server_exe: string;
  gpu_name: string; vram_total_mib: number; vram_budget_mib: number;
  vram_budget_source: string; context_size: number; kv_type: string;
  base_args: string; result: CalibrationResult;
}

export interface LiveAdaptivePlannerRuntime {
  /** Exact post-mmap-policy argv for this model; no shell-string parsing occurs here. */
  baseArgsForModel: (meta: PlanMeta) => string[];
  executable: string;
  capabilities: LlamaCapabilities;
  calibrationDir: string;
  /** Required by the calibration cache's baseline-VRAM reuse guard. */
  currentBaselineVramMib: number | null;
  fileStamp?: (path: string) => Promise<FileStamp>;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface ResolvedAdaptiveCalibrations {
  calibrations: Record<string, AdaptivePlanProvenance>;
  supportsFit: boolean;
  supportsMoe: boolean;
}

function integer(value: unknown, fallback = 0): number { return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback; }
function canonical(value: unknown): string { return JSON.stringify(value ?? {}); }
function identity(parts: unknown[]): string { return createHash("sha256").update(parts.join("|"), "utf8").digest("hex").slice(0, 16); }
async function stamp(path: string): Promise<FileStamp> { const info = await stat(path); return { size: info.size, mtimeUtc: info.mtime.toISOString() }; }
function planningValue(cfg: PlanConfig, name: "offload_planning" | "moe_planning"): Record<string, unknown> {
  return cfg.planning?.[name] ?? {};
}
function cacheSettings(cfg: PlanConfig, kind: "offload_planning" | "moe_planning") {
  const settings = planningValue(cfg, kind);
  return { maxAgeHours: integer(settings.cache_max_age_hours, 168), toleranceMib: integer(settings.cache_baseline_tolerance_mib, 128) };
}
async function readReusable(path: string, current: number | null, maxAgeHours: number, toleranceMib: number, now: Date): Promise<CalibrationResult | null> {
  try {
    const record = JSON.parse(await readFile(path, "utf8")) as CacheRecord;
    const result = record.result;
    const ageHours = (now.getTime() - new Date(record.created_at).getTime()) / 3_600_000;
    const baseline = typeof result.baseline_vram_mib === "number" ? result.baseline_vram_mib : null;
    if (record.schema_version !== 1 || result.calibrated !== true || !Number.isFinite(ageHours) || ageHours >= maxAgeHours
      || current === null || baseline === null || Math.abs(current - baseline) > toleranceMib) return null;
    return { ...result, cache_hit: true, cache_age_hours: Math.round(ageHours * 100) / 100 };
  } catch { return null; }
}
async function saveCache(path: string, record: CacheRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/** Resolve all per-model calibrations exactly once, before pure plan generation. */
export async function resolveLiveAdaptiveCalibrations(
  catalog: readonly PlanMeta[], cfg: PlanConfig, runtime: LiveAdaptivePlannerRuntime,
  options: { reuseCache?: boolean } = {},
): Promise<ResolvedAdaptiveCalibrations> {
  const cal: Record<string, AdaptivePlanProvenance> = {};
  const supportsAdaptiveProbe = supportsOption(runtime.capabilities, "--fit", "-fit")
    && supportsOption(runtime.capabilities, "--cache-type-k", "-ctk")
    && supportsOption(runtime.capabilities, "--cache-type-v", "-ctv")
    && supportsOption(runtime.capabilities, "--cache-ram")
    && supportsOption(runtime.capabilities, "--no-warmup");
  const supportsMoe = supportsOption(runtime.capabilities, "--n-cpu-moe", "-ncmoe");
  if (!supportsAdaptiveProbe) return { calibrations: cal, supportsFit: false, supportsMoe };
  const fileStamp = runtime.fileStamp ?? stamp;
  const exe = await fileStamp(runtime.executable);
  const gpuTotal = integer(cfg.hardware?.vram_total_mib);
  const gpuBudget = integer(cfg.hardware?.vram_budget_mib);
  const timeoutMs = Math.max(1, integer(cfg.bench?.wait_sec_ready, 60) * 1000);
  const now = runtime.now ?? (() => new Date());
  for (const meta of catalog) {
    if (runtime.signal?.aborted) throw runtime.signal.reason ?? new Error("adaptive planning aborted");
    if (meta.is_moe && !supportsMoe) continue;
    const baseArgs = runtime.baseArgsForModel(meta);
    const model = await fileStamp(meta.path);
    const mmproj = meta.mmproj ? await fileStamp(meta.mmproj) : null;
    const kind = meta.is_moe ? "moe_planning" : "offload_planning";
    const planSettings = planningValue(cfg, kind);
    const requestedKv = typeof planSettings.kv_type === "string" ? planSettings.kv_type : "q8_0";
    // PS applies this compatibility resolution to the MoE probe path only.
    const kvType = meta.is_moe
      ? (compatibleCacheType(requestedKv, runtime.capabilities.cacheTypesK) ?? requestedKv)
      : requestedKv;
    const idParts = meta.is_moe
      ? ["adaptive-moe-v2", meta.path, model.size, model.mtimeUtc, runtime.executable, exe.size, exe.mtimeUtc, cfg.hardware?.gpu_name ?? "", gpuTotal, gpuBudget, baseArgs.join(" "), integer(planSettings.context_size, 16384), kvType, canonical(planSettings)]
      : [meta.path, model.size, model.mtimeUtc, runtime.executable, exe.size, exe.mtimeUtc, cfg.hardware?.gpu_name ?? "", gpuTotal, gpuBudget, meta.mmproj ?? "", mmproj?.size ?? 0, mmproj?.mtimeUtc ?? "", baseArgs.join(" "), integer(planSettings.context_size, 16384), kvType, canonical(planSettings)];
    const id = identity(idParts);
    const cachePath = join(runtime.calibrationDir, `${id}.json`);
    const settings = cacheSettings(cfg, kind);
    let result = options.reuseCache === false ? null
      : await readReusable(cachePath, runtime.currentBaselineVramMib, settings.maxAgeHours, settings.toleranceMib, now());
    if (!result) {
      const common = { executable: runtime.executable, modelPath: meta.path, baseArgs, contextSize: integer(planSettings.context_size, 16384), kvType, timeoutMs, vramTotalMib: gpuTotal, vramBudgetMib: gpuBudget, metadata: meta, signal: runtime.signal };
      result = meta.is_moe
        ? await calibrateMoe({ ...common, planning: planSettings })
        : await calibrateOffload({ ...common, mmprojPath: meta.mmproj, mmprojMib: meta.mmproj_mib ?? 0, planning: planSettings });
      result = { ...result, cache_hit: false, cache_age_hours: null };
      await saveCache(cachePath, {
        schema_version: 1, calibration_id: id, created_at: now().toISOString(),
        model_path: meta.path, model_size_mib: integer(meta.size_mib), llama_server_exe: runtime.executable,
        gpu_name: cfg.hardware?.gpu_name ?? "", vram_total_mib: gpuTotal, vram_budget_mib: gpuBudget,
        vram_budget_source: cfg.hardware?.vram_budget_source ?? "", context_size: integer(planSettings.context_size, 16384),
        kv_type: kvType, base_args: baseArgs.join(" "), result,
      });
    }
    cal[meta.path] = { calibration: result, calibrationId: id };
  }
  return { calibrations: cal, supportsFit: supportsOption(runtime.capabilities, "--fit", "-fit"), supportsMoe };
}
