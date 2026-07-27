import type { GgufBlockTensorBytes } from "./offloadEstimator.js";
import { inferRowRole, type RowRole } from "../rowRole.js";
import { freemem } from "node:os";
import { resolve } from "node:path";
import {
  adaptivePlacementValues,
  applyAdaptiveCalibrationProvenance,
  type AdaptivePlanProvenance,
} from "./adaptiveCalibrationPlan.js";

export interface PlanMeta {
  path: string;
  model: string;
  variant: string;
  series: string;
  size_mib: number;
  model_size_bytes?: number | null;
  is_moe: boolean;
  mmproj?: string | null;
  mmproj_mib?: number | null;
  reasoning_mode?: string | null;
  template_note?: string | null;
  gguf_context_length?: number | null;
  gguf_architecture?: string | null;
  gguf_block_count?: number | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: "gguf-tensor-shapes" | null;
  gguf_active_parameter_count?: number | null;
  gguf_active_parameter_count_source?: "gguf-gemma4-moe-v1" | null;
  gguf_tensor_count?: number | null;
  gguf_tensor_data_offset?: number | null;
  gguf_tensor_bytes?: number | null;
  gguf_global_tensor_bytes?: number | null;
  gguf_expert_tensor_bytes?: number | null;
  gguf_block_tensor_bytes?: GgufBlockTensorBytes[] | null;
}

export interface PlanConfig {
  hardware?: {
    vram_budget_mib?: number | null;
    vram_driver_usable_mib?: number | null;
    cpu_cores_physical?: number | null;
    cpu_threads_logical?: number | null;
    system_ram_available_mib?: number | null;
    gpu_name?: string | null;
    vram_total_mib?: number | null;
    vram_budget_source?: string | null;
  };
  planning?: {
    overhead_mib?: number | null;
    moecpu_sweep?: number[] | null;
    offload_sweep?: number[] | null;
    offload_planning?: Record<string, unknown> | null;
    moe_planning?: Record<string, unknown> | null;
    kv_rescue?: {
      enabled?: boolean | null;
      min_context_tokens?: number | null;
      kv_k?: string | null;
      kv_v?: string | null;
    } | null;
    workload_sweeps?: {
      prefill_micro_tokens?: number[] | null;
      prefill_ratios?: number[] | null;
      prefill_tokens?: number[] | null;
      kv_fill_ratios?: number[] | null;
      context_reserve_tokens?: number | null;
    } | null;
  };
  bench?: { n_predict?: number | null; wait_sec_ready?: number | null };
  wddm_detection?: { shared_delta_confirm_mib?: number | null };
  llama_server_exe?: string | null;
  context_candidates?: ContextCandidate[] | null;
  max_context_cap?: number | null;
  base_args?: string | null;
}

interface ContextCandidate {
  ctx: number;
  kv?: string;
  kv_k?: string;
  kv_v?: string;
  rescue?: boolean;
  fromModelMax?: boolean;
}

export interface CatalogEntry {
  id?: string;
  hf_file?: string;
  max_context?: number | null;
}

export interface Preset {
  label?: string;
  models?: "*" | string[];
  max_ctx?: number | null;
  context_sizes?: number[] | null;
}

export interface PlanOptions {
  model?: string | null;
  /** One exact local GGUF path, used by optimize-model and local planning. */
  modelPath?: string | null;
  /** Exact local GGUF paths, available only to compare-models planning. */
  modelPaths?: string[] | null;
  level?: string | null;
  contextSizes?: number[] | null;
  presetMaxCtx?: number | null;
  presetCtxSizes?: number[] | null;
  workloadSweep?: "baseline" | "prefill" | "kv-fill" | "all";
  benchmarkScope?: "baseline" | "load-curves" | "exhaustive" | "optimize-model" | "compare-models";
  optimizeTarget?: OptimizeModelPlanTarget | null;
  compareTarget?: CompareModelsPlanTarget | null;
  limitedPlacementTargetPolicy?: "off" | "fastest" | "fastest-with-slower-retry" | "all";
  q4RescueSupported?: boolean;
  /** Resolved by the live planner before this pure function is called. */
  adaptiveCalibrations?: Record<string, AdaptivePlanProvenance>;
  adaptiveSupportsFit?: boolean;
  /** When supplied by the live capability check, applies the MoE capability gate. */
  adaptiveSupportsMoe?: boolean;
}

function exactModelPaths(opts: PlanOptions, compareMode: boolean): string[] {
  const modelPath = opts.modelPath?.trim() ?? "";
  const modelPaths = (opts.modelPaths ?? []).map((path) => path.trim()).filter(Boolean);
  if (modelPath && modelPaths.length > 0) {
    throw new Error("modelPath and modelPaths cannot be used together");
  }
  if (modelPaths.length > 0 && !compareMode) {
    throw new Error("modelPaths is available only for compare-models planning");
  }
  return modelPath ? [modelPath] : modelPaths;
}

function hasSelectedModelPath(meta: PlanMeta, exactPaths: readonly string[]): boolean {
  if (exactPaths.length === 0) return true;
  try {
    const candidate = resolve(meta.path);
    return exactPaths.some((path) => {
      const requested = resolve(path);
      return process.platform === "win32"
        ? candidate.toLowerCase() === requested.toLowerCase()
        : candidate === requested;
    });
  } catch {
    return false;
  }
}

/**
 * Apply the model gates that precede adaptive calibration:
 * model-name regex, exact local path(s), then the catalog-backed level gate.
 * Both live calibration and final plan expansion must consume this selection.
 */
export function selectPlanCatalog(
  catalog: readonly PlanMeta[],
  modelsCatalog: readonly CatalogEntry[],
  presets: Readonly<Record<string, Preset>>,
  opts: PlanOptions = {},
): PlanMeta[] {
  const selectedPaths = exactModelPaths(opts, opts.benchmarkScope === "compare-models");
  const modelPattern = opts.model ? new RegExp(opts.model, "i") : null;
  const levelMap = getCatalogLevelMap([...modelsCatalog], { ...presets });
  return catalog.filter((meta) => {
    if (modelPattern && !modelPattern.test(meta.model)) return false;
    if (!hasSelectedModelPath(meta, selectedPaths)) return false;
    const name = baseName(meta.path).toLowerCase();
    const level = name && levelMap[name] ? levelMap[name] : null;
    return !opts.level || level === opts.level;
  });
}

export interface CompareModelsPlanTarget {
  contextTokens: number;
  contextProvenance: string;
  parallelism: number;
  parallelismProvenance: string;
  primaryKvProfile: "f16" | "q8_0";
  primaryKvProfileProvenance: string;
}

export interface OptimizeModelPlanTarget extends CompareModelsPlanTarget {
  contextTokens: number;
  contextProvenance: string;
  parallelism: number;
  parallelismProvenance: string;
  workloadKind: "prefill" | "kv-fill";
  targetTokens: number;
  targetTokensProvenance: string;
  minimumObservedTokens: number;
  minimumObservedTokensProvenance: string;
  primaryKvProfile: "f16" | "q8_0";
  primaryKvProfileProvenance: string;
}

export interface PlanItem {
  id: string;
  run_config_id: string;
  workload_id: string;
  model_path: string;
  mmproj_path: string | null | undefined;
  model: string;
  variant: string;
  series: string;
  sweep: "context" | "moe-cpu" | "offload";
  level: string | null;
  reasoning_mode: string | null | undefined;
  template_note: string | null | undefined;
  model_size_bytes: number | null | undefined;
  gguf_context_length: number | null | undefined;
  gguf_architecture: string | null | undefined;
  gguf_total_parameter_count: number | null | undefined;
  gguf_total_parameter_count_source: "gguf-tensor-shapes" | null | undefined;
  gguf_active_parameter_count: number | null | undefined;
  gguf_active_parameter_count_source: "gguf-gemma4-moe-v1" | null | undefined;
  workload_kind: "baseline" | "prefill" | "kv-fill";
  control_kind?: "vanilla" | "vanilla-matched" | "vanilla-adjacent" | null;
  row_role: RowRole;
  fair_control_target_id?: string | null;
  fair_control_matched_dims?: string[] | null;
  fair_control_reason?: string | null;
  conditional_kind?: "kv_rescue" | null;
  conditional_source_id?: string | null;
  prefill_target_tokens: number;
  kv_fill_target_tokens: number;
  label: string;
  extra_args: string;
  mmap_mode?: "mmap-disabled" | "mmap-default" | "mmap-forced-after-oom" | "not-measured";
  mmap_policy_reason?: string | null;
  nommap_required_mib?: number | null;
  ram_available_before_load_mib?: number | null;
  benchmark_scope?: "optimize-model" | "compare-models" | null;
  target_context_tokens?: number | null;
  target_context_provenance?: string | null;
  target_parallelism?: number | null;
  target_parallelism_provenance?: string | null;
  target_workload_kind?: "prefill" | "kv-fill" | null;
  target_tokens?: number | null;
  target_tokens_provenance?: string | null;
  target_minimum_observed_tokens?: number | null;
  target_minimum_observed_tokens_provenance?: string | null;
  target_primary_kv_profile?: string | null;
  target_primary_kv_profile_provenance?: string | null;
  placement_kv_profile?: string | null;
  limited_placement_target_policy?: "off" | "fastest" | "fastest-with-slower-retry" | "all" | null;
  target_selection_kind?: "safe-placement" | "limited-fastest" | "limited-retry" | "limited-all" | null;
  target_selection_rank?: number | null;
  target_selection_source_id?: string | null;
  target_shared_threshold_mib?: number | null;
  planning_mode?: string | null;
  calibration_id?: string | null;
  predicted_fit_layers?: number | null;
  verified_fit_layers?: number | null;
  first_spill_layers?: number | null;
  structural_n_cpu_moe?: number | null;
  predicted_n_cpu_moe?: number | null;
  verified_n_cpu_moe?: number | null;
  first_spill_n_cpu_moe?: number | null;
  fit_offset?: number | null;
  probe_count?: number | null;
  calibration_cache_hit?: boolean | null;
  calibration_cache_age_hours?: number | null;
}

function asInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || "";
}

function removeFlag(args: string, flag: string): string {
  return args.split(/\s+/).filter((arg) => arg && arg !== flag).join(" ");
}

function hasFlag(args: string, flag: string): boolean {
  return args.split(/\s+/).includes(flag);
}

export interface MmapPlanPolicy {
  baseArgs: string;
  mode: PlanItem["mmap_mode"];
  reason: string | null;
  nommapRequiredMib: number | null;
  ramAvailableBeforeLoadMib: number | null;
}

export function modelBaseArgs(
  meta: Pick<PlanMeta, "path" | "size_mib" | "mmproj_mib">,
  base: string,
  ramAvailableBeforeLoadMib: number,
  vramDriverUsableMib: number,
): MmapPlanPolicy {
  const nommapRequiredMib = asInt(meta.size_mib) + asInt(meta.mmproj_mib);
  const plausibleSplitMemoryMib = Math.max(0, asInt(ramAvailableBeforeLoadMib)) + Math.max(0, asInt(vramDriverUsableMib));
  if (!hasFlag(base, "--no-mmap")) {
    return {
      baseArgs: base.trim(),
      mode: "mmap-default",
      reason: "base_args_allow_mmap",
      nommapRequiredMib,
      ramAvailableBeforeLoadMib,
    };
  }
  if (nommapRequiredMib > 0 && plausibleSplitMemoryMib > 0 && nommapRequiredMib > plausibleSplitMemoryMib) {
    return {
      baseArgs: removeFlag(base, "--no-mmap"),
      mode: "mmap-default",
      reason: "model_size_exceeds_plausible_ram_vram_before_load",
      nommapRequiredMib,
      ramAvailableBeforeLoadMib,
    };
  }
  return {
    baseArgs: base.trim(),
    mode: "mmap-disabled",
    reason: "model_size_within_plausible_ram_vram_before_load",
    nommapRequiredMib,
    ramAvailableBeforeLoadMib,
  };
}

/**
 * The base string used by invokePlan before its per-model mmap policy.
 * Keeping this public lets live calibration use precisely the argv that the
 * generated plan will later run, including the automatic thread settings.
 */
export function plannerBaseArgs(cfg: PlanConfig): string {
  const threads = cfg.hardware?.cpu_cores_physical
    ? ` --threads ${cfg.hardware.cpu_cores_physical} --threads-batch ${cfg.hardware.cpu_threads_logical ?? cfg.hardware.cpu_cores_physical}`
    : "";
  return `${cfg.base_args ?? ""}${threads}`;
}

/** The contemporaneous host-RAM input shared by planning and live calibration. */
export function plannerRamAvailableBeforeLoadMib(cfg: PlanConfig): number {
  return asInt(cfg.hardware?.system_ram_available_mib)
    || Math.trunc(freemem() / 1024 / 1024);
}

export function contextCandidateKv(candidate: {
  kv?: string;
  kv_k?: string;
  kv_v?: string;
}): { k: string; v: string; label: string } {
  const fallback = candidate.kv ?? "q8_0";
  const k = candidate.kv_k ?? fallback;
  const v = candidate.kv_v ?? fallback;
  return { k, v, label: k === v ? `kv=${k}` : `kvk=${k}_kvv=${v}` };
}

export function getSweepKind(meta: Pick<PlanMeta, "is_moe" | "size_mib" | "mmproj_mib">, cfg: PlanConfig): PlanItem["sweep"] {
  if (meta.is_moe) return "moe-cpu";
  const budget = asInt(cfg.hardware?.vram_budget_mib) || asInt(cfg.hardware?.vram_driver_usable_mib);
  const overhead = asInt(cfg.planning?.overhead_mib);
  const needed = asInt(meta.size_mib) + asInt(meta.mmproj_mib) + overhead;
  return needed < budget ? "context" : "offload";
}

export function getCatalogLevelMap(catalog: CatalogEntry[], presets: Record<string, Preset>): Record<string, string> {
  const byId: Record<string, string> = {};
  for (const entry of catalog) {
    if (entry.id && entry.hf_file) byId[entry.id] = entry.hf_file;
  }
  const out: Record<string, string> = {};
  for (const level of ["low", "middle", "high", "ultra"]) {
    const preset = presets[level];
    if (!preset || preset.models === "*" || !Array.isArray(preset.models)) continue;
    for (const id of preset.models) {
      const file = byId[id];
      if (file) out[file.toLowerCase()] = level;
    }
  }
  return out;
}

export function getCatalogMaxContextMap(catalog: CatalogEntry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of catalog) {
    if (entry.hf_file && entry.max_context != null && entry.max_context > 0) {
      out[entry.hf_file.toLowerCase()] = asInt(entry.max_context);
    }
  }
  return out;
}

export function testCtxAllowedForModel(ctx: number, globalCap: number, perModelCap: number): boolean {
  if (globalCap > 0 && ctx > globalCap) return false;
  if (perModelCap > 0 && ctx > perModelCap) return false;
  return true;
}
function strategyContextCandidates(
  ctxCandidates: ContextCandidate[],
  ctxOverride: number[] | null,
  perModelCap: number,
  globalCtxCap: number,
  fallbackCtx = 16384,
): ContextCandidate[] {
  const source = ctxOverride ? ctxCandidates : [{ ctx: fallbackCtx, kv: "q8_0" }];
  return source.filter((candidate) => testCtxAllowedForModel(candidate.ctx, globalCtxCap, perModelCap));
}

export interface PlanWorkload {
  kind?: PlanItem["workload_kind"];
  prefillTokens?: number;
  kvFillTokens?: number;
}

export function planWorkloadIdentity(workload: PlanWorkload = {}): string {
  const kind = workload.kind ?? "baseline";
  if (kind === "prefill") return `prefill=${asInt(workload.prefillTokens)}`;
  if (kind === "kv-fill") return `kvfill=${asInt(workload.kvFillTokens)}`;
  return "";
}

export function planWorkloadId(workload: PlanWorkload = {}): string {
  const kind = workload.kind ?? "baseline";
  if (kind === "prefill") return `prefill:${asInt(workload.prefillTokens)}`;
  if (kind === "kv-fill") return `kv-fill:${asInt(workload.kvFillTokens)}`;
  return "baseline";
}

export function workloadProfilesForContext(
  contextSize: number,
  cfg: PlanConfig,
  mode: NonNullable<PlanOptions["workloadSweep"]> = "baseline",
): PlanWorkload[] {
  if (mode === "baseline") return [];
  const settings = cfg.planning?.workload_sweeps;
  const reserve = asInt(settings?.context_reserve_tokens, 512);
  const nPredict = asInt(cfg.bench?.n_predict, 128);
  const maxTarget = Math.max(0, contextSize - reserve - nPredict);
  const out: PlanWorkload[] = [];
  const seen = new Set<string>();
  const add = (workload: PlanWorkload): void => {
    const target = workload.kind === "prefill" ? workload.prefillTokens : workload.kvFillTokens;
    const key = `${workload.kind}:${asInt(target)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(workload);
  };

  if (mode === "prefill" || mode === "all") {
    const microTargets = settings?.prefill_micro_tokens
      ?? (settings?.prefill_ratios ? [2048] : settings?.prefill_tokens ?? [2048]);
    for (const value of microTargets) {
      const tokens = asInt(value);
      if (tokens > 0 && tokens <= maxTarget) add({ kind: "prefill", prefillTokens: tokens });
    }
    for (const value of settings?.prefill_ratios ?? []) {
      const ratio = typeof value === "number" && Number.isFinite(value) ? value : 0;
      const tokens = Math.floor(contextSize * ratio);
      if (ratio > 0 && ratio < 1 && tokens > 0 && tokens <= maxTarget) {
        add({ kind: "prefill", prefillTokens: tokens });
      }
    }
  }
  if (mode === "kv-fill" || mode === "all") {
    for (const value of settings?.kv_fill_ratios ?? [0.25, 0.5, 0.75, 0.9]) {
      const ratio = typeof value === "number" && Number.isFinite(value) ? value : 0;
      const tokens = Math.floor(contextSize * ratio);
      if (ratio > 0 && ratio < 1 && tokens > 0 && tokens <= maxTarget) {
        add({ kind: "kv-fill", kvFillTokens: tokens });
      }
    }
  }
  return out;
}

export function newPlanItem(
  meta: PlanMeta,
  sweep: PlanItem["sweep"],
  level: string | null,
  extraArgs: string,
  label: string,
  workload: PlanWorkload = {},
  controlKind: PlanItem["control_kind"] = null,
  mmapPolicy?: MmapPlanPolicy,
  targetContract?: OptimizeModelPlanTarget | null,
): PlanItem {
  const sanitizedModel = `${meta.model}_${meta.variant}`.replace(/[^\w]/g, "_").slice(0, 40);
  const workloadKind = workload.kind ?? "baseline";
  const workloadIdentity = planWorkloadIdentity(workload);
  const identityLabel = workloadIdentity ? `${label}_${workloadIdentity}` : label;
  const sanitizedRunConfigLabel = label.replace(/[^\w]/g, "_").slice(0, 80);
  const sanitizedLabel = identityLabel.replace(/[^\w]/g, "_").slice(0, 80);
  return {
    id: `${sanitizedModel}__${sanitizedLabel}`,
    run_config_id: `${sanitizedModel}__${sanitizedRunConfigLabel}`,
    workload_id: planWorkloadId(workload),
    model_path: meta.path,
    mmproj_path: meta.mmproj,
    model: meta.model,
    variant: meta.variant,
    series: meta.series,
    sweep,
    level,
    reasoning_mode: meta.reasoning_mode,
    template_note: meta.template_note,
    model_size_bytes: meta.model_size_bytes,
    gguf_context_length: meta.gguf_context_length,
    gguf_architecture: meta.gguf_architecture,
    gguf_total_parameter_count: meta.gguf_total_parameter_count,
    gguf_total_parameter_count_source: meta.gguf_total_parameter_count_source,
    gguf_active_parameter_count: meta.gguf_active_parameter_count,
    gguf_active_parameter_count_source: meta.gguf_active_parameter_count_source,
    workload_kind: workloadKind,
    control_kind: controlKind,
    row_role: inferRowRole({ control_kind: controlKind, workload_kind: workloadKind }),
    prefill_target_tokens: asInt(workload.prefillTokens),
    kv_fill_target_tokens: asInt(workload.kvFillTokens),
    label: `${meta.model} ${meta.variant} @ ${identityLabel}`,
    extra_args: extraArgs,
    mmap_mode: mmapPolicy?.mode ?? (hasFlag(extraArgs, "--no-mmap") ? "mmap-disabled" : "mmap-default"),
    mmap_policy_reason: mmapPolicy?.reason ?? null,
    nommap_required_mib: mmapPolicy?.nommapRequiredMib ?? null,
    ram_available_before_load_mib: mmapPolicy?.ramAvailableBeforeLoadMib ?? null,
    benchmark_scope: targetContract ? "optimize-model" : null,
    target_context_tokens: targetContract?.contextTokens ?? null,
    target_context_provenance: targetContract?.contextProvenance ?? null,
    target_parallelism: targetContract?.parallelism ?? null,
    target_parallelism_provenance: targetContract?.parallelismProvenance ?? null,
    target_workload_kind: targetContract?.workloadKind ?? null,
    target_tokens: targetContract?.targetTokens ?? null,
    target_tokens_provenance: targetContract?.targetTokensProvenance ?? null,
    target_minimum_observed_tokens: targetContract?.minimumObservedTokens ?? null,
    target_minimum_observed_tokens_provenance: targetContract?.minimumObservedTokensProvenance ?? null,
    target_primary_kv_profile: targetContract?.primaryKvProfile ?? null,
    target_primary_kv_profile_provenance: targetContract?.primaryKvProfileProvenance ?? null,
    placement_kv_profile: null,
  };
}

function validateCompareTarget(target: CompareModelsPlanTarget | null | undefined): CompareModelsPlanTarget {
  if (!target) throw new Error("compare-models requires an explicit target contract");
  if (!Number.isSafeInteger(target.contextTokens) || target.contextTokens <= 0
    || !Number.isSafeInteger(target.parallelism) || target.parallelism <= 0) {
    throw new Error("compare-models context and parallelism must be positive integers");
  }
  if (target.primaryKvProfile !== "f16" && target.primaryKvProfile !== "q8_0") {
    throw new Error("compare-models primary KV profile must be f16 or q8_0");
  }
  if (![target.contextProvenance, target.parallelismProvenance, target.primaryKvProfileProvenance]
    .every((value) => value.trim().length > 0)) {
    throw new Error("compare-models target provenance is required");
  }
  return target;
}

function validateOptimizeTarget(
  target: OptimizeModelPlanTarget | null | undefined,
  cfg: PlanConfig,
): OptimizeModelPlanTarget {
  if (!target) throw new Error("optimize-model requires an explicit target contract");
  const positive = [target.contextTokens, target.parallelism, target.targetTokens, target.minimumObservedTokens]
    .every((value) => Number.isSafeInteger(value) && value > 0);
  if (!positive) throw new Error("optimize-model target values must be positive integers");
  if (target.minimumObservedTokens > target.targetTokens) {
    throw new Error("minimum observed tokens cannot exceed target tokens");
  }
  const contextReserveTokens = asInt(cfg.planning?.workload_sweeps?.context_reserve_tokens, 512);
  const generatedTokens = asInt(cfg.bench?.n_predict, 128);
  if (contextReserveTokens < 0 || generatedTokens < 0) {
    throw new Error("context reserve and generated tokens cannot be negative");
  }
  const maximumTargetTokens = target.contextTokens - contextReserveTokens - generatedTokens;
  if (maximumTargetTokens <= 0) {
    throw new Error("target context leaves no validation budget after reserve and generated tokens");
  }
  if (target.targetTokens > maximumTargetTokens) {
    throw new Error(
      `target tokens cannot exceed ${maximumTargetTokens} for this context `
      + `(${contextReserveTokens} reserved + ${generatedTokens} generated)`,
    );
  }
  if (target.workloadKind !== "prefill" && target.workloadKind !== "kv-fill") {
    throw new Error("optimize-model workload kind must be prefill or kv-fill");
  }
  if (target.primaryKvProfile !== "f16" && target.primaryKvProfile !== "q8_0") {
    throw new Error("optimize-model primary KV profile must be f16 or q8_0");
  }
  const provenances = [
    target.contextProvenance,
    target.parallelismProvenance,
    target.targetTokensProvenance,
    target.minimumObservedTokensProvenance,
    target.primaryKvProfileProvenance,
  ];
  if (provenances.some((value) => !value.trim())) throw new Error("optimize-model target provenance is required");
  return target;
}

function optimizePlacementItems(
  meta: PlanMeta,
  sweep: PlanItem["sweep"],
  level: string | null,
  args: string,
  label: string,
  target: OptimizeModelPlanTarget,
  placementKvProfile: string,
  mmapPolicy: MmapPlanPolicy,
  conditionalSourceId: string | null = null,
): PlanItem[] {
  const baseline = newPlanItem(meta, sweep, level, args, label, {}, null, mmapPolicy, target);
  // The selected target workload remains the ranking workload, but every
  // placement carries the complete target bundle.  This keeps context,
  // prefill, and KV-fill evidence on exactly the same allocation.
  const prefill = newPlanItem(
    meta, sweep, level, args, label,
    { kind: "prefill", prefillTokens: target.targetTokens }, null, mmapPolicy, target,
  );
  const kvFill = newPlanItem(
    meta, sweep, level, args, label,
    { kind: "kv-fill", kvFillTokens: target.targetTokens }, null, mmapPolicy, target,
  );
  for (const item of [baseline, prefill, kvFill]) {
    item.placement_kv_profile = placementKvProfile;
    if (conditionalSourceId) {
      item.conditional_kind = "kv_rescue";
      item.conditional_source_id = conditionalSourceId;
    }
  }
  return [baseline, prefill, kvFill];
}

function matchedVanillaBaselines(
  meta: PlanMeta,
  sweep: PlanItem["sweep"],
  level: string | null,
  anchor: { ctx: number; kvK: string; kvV: string },
  targetId: string,
): PlanItem[] {
  const { ctx, kvK, kvV } = anchor;
  const rows: Array<{ args: string; label: string; dims: string[]; reason: string }> = [
    {
      args: `--ctx-size ${ctx}`,
      label: `llama_cpp_matched_ctx=${ctx}_default`,
      dims: ["ctx"],
      reason: "raw llama.cpp constrained to the anchor candidate context",
    },
    {
      args: `--ctx-size ${ctx} --parallel 1`,
      label: `llama_cpp_matched_ctx=${ctx}_parallel1`,
      dims: ["ctx", "parallel"],
      reason: "anchor context plus single-slot parallelism matching the candidate profile",
    },
    {
      args: `--ctx-size ${ctx} --parallel 1 --cache-type-k ${kvK} --cache-type-v ${kvV}`,
      label: kvK === kvV
        ? `llama_cpp_matched_ctx=${ctx}_parallel1_kv=${kvK}`
        : `llama_cpp_matched_ctx=${ctx}_parallel1_kvk=${kvK}_kvv=${kvV}`,
      dims: ["ctx", "parallel", "ctk", "ctv"],
      reason: "anchor context, single slot, and candidate KV cache profile",
    },
  ];
  return rows.map((row) => {
    const item = newPlanItem(meta, sweep, level, row.args, row.label, {}, "vanilla-matched");
    item.fair_control_target_id = targetId;
    item.fair_control_matched_dims = row.dims;
    item.fair_control_reason = row.reason;
    item.row_role = inferRowRole({
      control_kind: "vanilla-matched",
      workload_kind: "baseline",
      fair_control_target_id: targetId,
    });
    return item;
  });
}

function applyCompareTarget(item: PlanItem, target: CompareModelsPlanTarget): void {
  if (item.row_role !== "candidate") return;
  const identityArgs = [
    `--ctx-size ${target.contextTokens}`,
    `--parallel ${target.parallelism}`,
    `--cache-type-k ${target.primaryKvProfile}`,
    `--cache-type-v ${target.primaryKvProfile}`,
  ].join(" ");
  item.extra_args = `${item.extra_args} ${identityArgs}`.trim();
  item.benchmark_scope = "compare-models";
  item.target_context_tokens = target.contextTokens;
  item.target_context_provenance = target.contextProvenance;
  item.target_parallelism = target.parallelism;
  item.target_parallelism_provenance = target.parallelismProvenance;
  item.target_primary_kv_profile = target.primaryKvProfile;
  item.target_primary_kv_profile_provenance = target.primaryKvProfileProvenance;
  item.placement_kv_profile = target.primaryKvProfile;
}

export function invokePlan(
  catalog: PlanMeta[],
  cfg: PlanConfig,
  modelsCatalog: CatalogEntry[],
  presets: Record<string, Preset>,
  opts: PlanOptions = {},
): PlanItem[] {
  const optimizeMode = opts.benchmarkScope === "optimize-model";
  const compareMode = opts.benchmarkScope === "compare-models";
  const optimizeTarget = optimizeMode ? validateOptimizeTarget(opts.optimizeTarget, cfg) : null;
  const compareTarget = compareMode ? validateCompareTarget(opts.compareTarget) : null;
  const selectedCatalog = selectPlanCatalog(catalog, modelsCatalog, presets, opts);
  if (optimizeMode) {
    if (!opts.model && !opts.modelPath && !(opts.modelPaths?.length)) {
      throw new Error("optimize-model requires one selected model");
    }
    const targets = new Set(selectedCatalog.map((meta) => `${meta.path}\u0000${meta.variant}`));
    if (targets.size !== 1) {
      throw new Error(`optimize-model requires exactly one model path/variant; resolved ${targets.size}`);
    }
  }
  const absoluteCtxCap = asInt(cfg.max_context_cap);
  let globalCtxCap = absoluteCtxCap;
  if (opts.presetMaxCtx && opts.presetMaxCtx > 0 && (globalCtxCap === 0 || opts.presetMaxCtx < globalCtxCap)) {
    globalCtxCap = opts.presetMaxCtx;
  }

  const base = plannerBaseArgs(cfg);
  const ramAvailableBeforeLoadMib = plannerRamAvailableBeforeLoadMib(cfg);
  const levelMap = getCatalogLevelMap(modelsCatalog, presets);
  const contextMap = getCatalogMaxContextMap(modelsCatalog);

  let ctxCandidates = cfg.context_candidates ?? [];
  let ctxOverride = opts.contextSizes?.length ? opts.contextSizes : (opts.presetCtxSizes?.length ? opts.presetCtxSizes : null);
  if (ctxOverride) {
    const kvByCtx: Record<number, { kv_k: string; kv_v: string }> = {};
    for (const candidate of cfg.context_candidates ?? []) {
      const kv = contextCandidateKv(candidate);
      kvByCtx[candidate.ctx] = { kv_k: kv.k, kv_v: kv.v };
    }
    ctxCandidates = ctxOverride.map((ctx) => ({ ctx, ...(kvByCtx[ctx] ?? { kv: "q8_0" }) }));
  }
  if (compareTarget) {
    ctxOverride = [compareTarget.contextTokens];
    ctxCandidates = [{
      ctx: compareTarget.contextTokens,
      kv_k: compareTarget.primaryKvProfile,
      kv_v: compareTarget.primaryKvProfile,
    }];
  }

  const plan: PlanItem[] = [];
  for (const meta of selectedCatalog) {
    let sweep = getSweepKind(meta, cfg);
    const adaptive = opts.adaptiveCalibrations?.[meta.path];
    const unsupportedMoe = meta.is_moe && opts.adaptiveSupportsMoe === false;
    // The offload calibration can prove that full residency is safe, in which
    // case the live planner changes the sweep to context.
    if (!meta.is_moe && adaptive?.calibration?.calibrated === true
      && (adaptive.calibration.mode === "context" || adaptive.calibration.mode === "offload")) {
      sweep = adaptive.calibration.mode;
    }
    const name = baseName(meta.path).toLowerCase();
    const level = name && levelMap[name] ? levelMap[name] : null;

    const perModelCap = name && contextMap[name] ? contextMap[name] : asInt(meta.gguf_context_length);
    const mmapPolicy = modelBaseArgs(meta, base, ramAvailableBeforeLoadMib, asInt(cfg.hardware?.vram_driver_usable_mib ?? cfg.hardware?.vram_budget_mib));
    const perModelBase = mmapPolicy.baseArgs;
    const fitArg = adaptive?.calibration?.calibrated === true && opts.adaptiveSupportsFit === true ? " --fit off" : "";
    const suffix = `${perModelBase ? ` ${perModelBase}` : ""}${fitArg}`;
    const modelPlanStart = plan.length;
    if (optimizeTarget) {
      if (unsupportedMoe) throw new Error("optimize-model requires llama-server --n-cpu-moe support for MoE models");
      if (!testCtxAllowedForModel(optimizeTarget.contextTokens, globalCtxCap, perModelCap)) {
        throw new Error(`target context ${optimizeTarget.contextTokens} exceeds the selected model or session cap`);
      }
      const placementSpecs: Array<{ args: string; label: string }> = [];
      if (sweep === "context") {
        placementSpecs.push({ args: "--gpu-layers 99", label: "resident_ngl_99" });
      } else if (sweep === "moe-cpu") {
        for (const value of (adaptive
          ? adaptivePlacementValues("moe-cpu", adaptive.calibration)
          : (cfg.planning?.moecpu_sweep ?? [28, 30, 32, 34, 36]))) {
          placementSpecs.push({ args: `--gpu-layers 99 --n-cpu-moe ${value}`, label: `ncpumoe_${value}` });
        }
      } else {
        for (const value of (adaptive
          ? adaptivePlacementValues("offload", adaptive.calibration)
          : (cfg.planning?.offload_sweep ?? [20, 24, 28, 32, 36]))) {
          placementSpecs.push({ args: `--gpu-layers ${value}`, label: `ngl_${value}` });
        }
      }
      const addPlacement = (spec: { args: string; label: string }): void => {
        const prefix = `--ctx-size ${optimizeTarget.contextTokens} --parallel ${optimizeTarget.parallelism} ${spec.args}`;
        const targetIdentity = `--ctx-size ${optimizeTarget.contextTokens} --parallel ${optimizeTarget.parallelism} --cache-type-k ${optimizeTarget.primaryKvProfile} --cache-type-v ${optimizeTarget.primaryKvProfile}`;
        const primaryArgs = `${prefix} --cache-type-k ${optimizeTarget.primaryKvProfile} --cache-type-v ${optimizeTarget.primaryKvProfile}${suffix} ${targetIdentity}`;
        const primaryLabel = `ctx=${optimizeTarget.contextTokens}_${spec.label}_kv=${optimizeTarget.primaryKvProfile}`;
        const primaryItems = optimizePlacementItems(
          meta, sweep, level, primaryArgs, primaryLabel, optimizeTarget,
          optimizeTarget.primaryKvProfile, mmapPolicy,
        );
        plan.push(...primaryItems);
        const rescueEnabled = cfg.planning?.kv_rescue?.enabled !== false && opts.q4RescueSupported !== false;
        if (!rescueEnabled) return;
        const rescueArgs = `${prefix} --cache-type-k q4_0 --cache-type-v q4_0${suffix} --ctx-size ${optimizeTarget.contextTokens} --parallel ${optimizeTarget.parallelism} --cache-type-k q4_0 --cache-type-v q4_0`;
        const rescueLabel = `ctx=${optimizeTarget.contextTokens}_${spec.label}_kv=q4_0_rescue`;
        plan.push(...optimizePlacementItems(
          meta, sweep, level, rescueArgs, rescueLabel, optimizeTarget,
          "q4_0", mmapPolicy, primaryItems[0].id,
        ));
      };
      for (const spec of placementSpecs) addPlacement(spec);
      if (adaptive) for (const item of plan.slice(modelPlanStart)) {
        applyAdaptiveCalibrationProvenance(item, adaptive);
      }
      continue;
    }
    plan.push(newPlanItem(meta, sweep, level, "", "vanilla_llama_cpp", {}, "vanilla"));
    // Retain only the vanilla control when the selected
    // llama-server cannot express MoE CPU-expert placement.
    if (unsupportedMoe) continue;
    if (sweep === "context") {
      let modelCandidates = !ctxOverride && perModelCap > 0
        ? ctxCandidates.map((candidate) => candidate.ctx === perModelCap
          ? { ...candidate, fromModelMax: true }
          : candidate)
        : ctxCandidates;
      if (!ctxOverride && perModelCap > 0 && testCtxAllowedForModel(perModelCap, absoluteCtxCap, perModelCap)
        && !modelCandidates.some((candidate) => candidate.ctx === perModelCap)) {
        const next = ctxCandidates.find((candidate) => candidate.ctx > perModelCap);
        const fallback = ctxCandidates.at(-1);
        const inherited = contextCandidateKv(next ?? fallback ?? { kv: "q8_0" });
        modelCandidates = [...ctxCandidates, {
          ctx: perModelCap,
          kv_k: inherited.k,
          kv_v: inherited.v,
          fromModelMax: true,
        }].sort((a, b) => a.ctx - b.ctx);
      }
      const validCandidates = modelCandidates.filter((candidate) =>
        testCtxAllowedForModel(candidate.ctx, candidate.fromModelMax ? absoluteCtxCap : globalCtxCap, perModelCap));
      let anchorPrimaryId = "";
      for (const candidate of validCandidates) {
        const kv = contextCandidateKv(candidate);
        const label = `ctx=${candidate.ctx}_${kv.label}`;
        const args = `--ctx-size ${candidate.ctx} --gpu-layers 99 --cache-type-k ${kv.k} --cache-type-v ${kv.v}${suffix}`;
        const primary = newPlanItem(meta, sweep, level, args, label, {}, null, mmapPolicy);
        plan.push(primary);
        // validCandidates is ctx-ascending, so the last primary written is the
        // anchor candidate the matched baselines compare against.
        anchorPrimaryId = primary.id;
        const rescue = cfg.planning?.kv_rescue;
        const rescueK = rescue?.kv_k ?? "q4_0";
        const rescueV = rescue?.kv_v ?? "q4_0";
        const rescueMinCtx = asInt(rescue?.min_context_tokens, 65536);
        if (!compareMode && rescue?.enabled !== false && candidate.ctx >= rescueMinCtx
          && (kv.k !== rescueK || kv.v !== rescueV)) {
          const rescueKv = contextCandidateKv({ kv_k: rescueK, kv_v: rescueV });
          const rescueLabel = `ctx=${candidate.ctx}_${rescueKv.label}_rescue`;
          const rescueArgs = `--ctx-size ${candidate.ctx} --gpu-layers 99 --cache-type-k ${rescueK} --cache-type-v ${rescueV}${suffix}`;
          const rescueItem = newPlanItem(meta, sweep, level, rescueArgs, rescueLabel, {}, null, mmapPolicy);
          rescueItem.conditional_kind = "kv_rescue";
          rescueItem.conditional_source_id = primary.id;
          plan.push(rescueItem);
        }
      }
      const anchor = validCandidates.at(-1);
      if (anchor) {
        const kv = contextCandidateKv(anchor);
        for (const probe of matchedVanillaBaselines(
          meta,
          sweep,
          level,
          { ctx: anchor.ctx, kvK: kv.k, kvV: kv.v },
          anchorPrimaryId,
        )) {
          plan.push(probe);
        }
        const args = `--ctx-size ${anchor.ctx} --gpu-layers 99 --cache-type-k ${kv.k} --cache-type-v ${kv.v}${suffix}`;
        for (const workload of workloadProfilesForContext(anchor.ctx, cfg, opts.workloadSweep ?? "baseline")) {
          const target = workload.kind === "prefill" ? workload.prefillTokens : workload.kvFillTokens;
          const label = `ctx=${anchor.ctx}_${kv.label}`;
          plan.push(newPlanItem(meta, sweep, level, args, label, workload, null, mmapPolicy));
        }
      }
    } else if (sweep === "moe-cpu") {
      const strategyContexts = strategyContextCandidates(ctxCandidates, ctxOverride, perModelCap, globalCtxCap);
      const includeCtxInLabel = Boolean(ctxOverride) || strategyContexts.length > 1;
      for (const candidate of strategyContexts) {
        const kv = contextCandidateKv(candidate);
        for (const n of (adaptive
          ? adaptivePlacementValues("moe-cpu", adaptive.calibration)
          : (cfg.planning?.moecpu_sweep ?? [28, 30, 32, 34, 36]))) {
          const label = `${includeCtxInLabel ? `ctx=${candidate.ctx}_` : ""}ncpumoe_${n}`;
          const args = `--ctx-size ${candidate.ctx} --gpu-layers 99 --n-cpu-moe ${n} --cache-type-k ${kv.k} --cache-type-v ${kv.v}${suffix}`;
          plan.push(newPlanItem(meta, sweep, level, args, label, {}, null, mmapPolicy));
        }
      }
    } else {
      const strategyContexts = strategyContextCandidates(ctxCandidates, ctxOverride, perModelCap, globalCtxCap);
      const includeCtxInLabel = Boolean(ctxOverride) || strategyContexts.length > 1;
      for (const candidate of strategyContexts) {
        const kv = contextCandidateKv(candidate);
        for (const n of (adaptive
          ? adaptivePlacementValues("offload", adaptive.calibration)
          : (cfg.planning?.offload_sweep ?? [20, 24, 28, 32, 36]))) {
          const label = `${includeCtxInLabel ? `ctx=${candidate.ctx}_` : ""}ngl_${n}`;
          const args = `--ctx-size ${candidate.ctx} --gpu-layers ${n} --cache-type-k ${kv.k} --cache-type-v ${kv.v}${suffix}`;
          plan.push(newPlanItem(meta, sweep, level, args, label, {}, null, mmapPolicy));
        }
      }
    }
    if (compareTarget) {
      for (const item of plan.slice(modelPlanStart)) applyCompareTarget(item, compareTarget);
    }
    if (adaptive) {
      for (const item of plan.slice(modelPlanStart)) applyAdaptiveCalibrationProvenance(item, adaptive);
    }
  }
  if (optimizeMode) {
    const configuredThreshold = cfg.wddm_detection?.shared_delta_confirm_mib;
    const threshold = typeof configuredThreshold === "number"
      && Number.isFinite(configuredThreshold)
      && configuredThreshold >= 0
      ? configuredThreshold : 500;
    for (const item of plan) {
      item.limited_placement_target_policy = opts.limitedPlacementTargetPolicy ?? "off";
      item.target_shared_threshold_mib = threshold;
    }
  }
  return plan;
}
