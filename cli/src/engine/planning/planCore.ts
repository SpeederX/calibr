import type { GgufBlockTensorBytes } from "./offloadEstimator.js";
import { inferRowRole, type RowRole } from "../rowRole.js";

export interface PlanMeta {
  path: string;
  model: string;
  variant: string;
  series: string;
  size_mib: number;
  is_moe: boolean;
  mmproj?: string | null;
  mmproj_mib?: number | null;
  reasoning_mode?: string | null;
  template_note?: string | null;
  gguf_context_length?: number | null;
  gguf_architecture?: string | null;
  gguf_block_count?: number | null;
  gguf_tensor_count?: number | null;
  gguf_tensor_data_offset?: number | null;
  gguf_tensor_bytes?: number | null;
  gguf_global_tensor_bytes?: number | null;
  gguf_expert_tensor_bytes?: number | null;
  gguf_block_tensor_bytes?: GgufBlockTensorBytes[] | null;
}

export interface PlanConfig {
  hardware?: {
    vram_safety_budget_mib?: number | null;
    cpu_cores_physical?: number | null;
    cpu_threads_logical?: number | null;
  };
  planning?: {
    overhead_mib?: number | null;
    moecpu_sweep?: number[] | null;
    offload_sweep?: number[] | null;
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
  bench?: { n_predict?: number | null };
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
  level?: string | null;
  contextSizes?: number[] | null;
  presetMaxCtx?: number | null;
  presetCtxSizes?: number[] | null;
  workloadSweep?: "baseline" | "prefill" | "kv-fill" | "all";
}

export interface PlanItem {
  id: string;
  model_path: string;
  mmproj_path: string | null | undefined;
  model: string;
  variant: string;
  series: string;
  sweep: "context" | "moe-cpu" | "offload";
  level: string | null;
  reasoning_mode: string | null | undefined;
  template_note: string | null | undefined;
  gguf_context_length: number | null | undefined;
  gguf_architecture: string | null | undefined;
  workload_kind: "baseline" | "prefill" | "kv-fill";
  control_kind?: "vanilla" | "vanilla-matched" | "vanilla-adjacent" | null;
  row_role: RowRole;
  conditional_kind?: "kv_rescue" | null;
  conditional_source_id?: string | null;
  prefill_target_tokens: number;
  kv_fill_target_tokens: number;
  label: string;
  extra_args: string;
}

function asInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || "";
}

function isMultiShardGguf(path: string): boolean {
  return /-\d{5}-of-\d{5}\.gguf$/i.test(baseName(path));
}

function modelBaseArgs(meta: Pick<PlanMeta, "is_moe" | "path">, base: string): string {
  // Multi-shard MoE/frontier models can require very large CUDA_Host
  // allocations when --no-mmap is forced. Keep the normal default elsewhere,
  // but let llama.cpp mmap shards for these cases; the effective args remain
  // recorded in each plan row.
  if (!meta.is_moe || !isMultiShardGguf(meta.path)) return base;
  return base.split(/\s+/).filter((arg) => arg && arg !== "--no-mmap").join(" ");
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
  const budget = asInt(cfg.hardware?.vram_safety_budget_mib);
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
): PlanItem {
  const sanitizedModel = `${meta.model}_${meta.variant}`.replace(/[^\w]/g, "_").slice(0, 40);
  const workloadKind = workload.kind ?? "baseline";
  const workloadIdentity = planWorkloadIdentity(workload);
  const identityLabel = workloadIdentity ? `${label}_${workloadIdentity}` : label;
  const sanitizedLabel = identityLabel.replace(/[^\w]/g, "_").slice(0, 80);
  return {
    id: `${sanitizedModel}__${sanitizedLabel}`,
    model_path: meta.path,
    mmproj_path: meta.mmproj,
    model: meta.model,
    variant: meta.variant,
    series: meta.series,
    sweep,
    level,
    reasoning_mode: meta.reasoning_mode,
    template_note: meta.template_note,
    gguf_context_length: meta.gguf_context_length,
    gguf_architecture: meta.gguf_architecture,
    workload_kind: workloadKind,
    control_kind: controlKind,
    row_role: inferRowRole({ control_kind: controlKind, workload_kind: workloadKind }),
    prefill_target_tokens: asInt(workload.prefillTokens),
    kv_fill_target_tokens: asInt(workload.kvFillTokens),
    label: `${meta.model} ${meta.variant} @ ${identityLabel}`,
    extra_args: extraArgs,
  };
}

function matchedVanillaBaselines(
  meta: PlanMeta,
  sweep: PlanItem["sweep"],
  level: string | null,
  ctx: number,
  cacheType = "q8_0",
): PlanItem[] {
  return [
    newPlanItem(meta, sweep, level, `--ctx-size ${ctx}`, `llama_cpp_matched_ctx=${ctx}_default`, {}, "vanilla-matched"),
    newPlanItem(meta, sweep, level, `--ctx-size ${ctx} --parallel 1`, `llama_cpp_matched_ctx=${ctx}_parallel1`, {}, "vanilla-matched"),
    newPlanItem(
      meta,
      sweep,
      level,
      `--ctx-size ${ctx} --parallel 1 --cache-type-k ${cacheType} --cache-type-v ${cacheType}`,
      `llama_cpp_matched_ctx=${ctx}_parallel1_kv=${cacheType}`,
      {},
      "vanilla-matched",
    ),
  ];
}

export function invokePlan(
  catalog: PlanMeta[],
  cfg: PlanConfig,
  modelsCatalog: CatalogEntry[],
  presets: Record<string, Preset>,
  opts: PlanOptions = {},
): PlanItem[] {
  const absoluteCtxCap = asInt(cfg.max_context_cap);
  let globalCtxCap = absoluteCtxCap;
  if (opts.presetMaxCtx && opts.presetMaxCtx > 0 && (globalCtxCap === 0 || opts.presetMaxCtx < globalCtxCap)) {
    globalCtxCap = opts.presetMaxCtx;
  }

  const threads = cfg.hardware?.cpu_cores_physical
    ? ` --threads ${cfg.hardware.cpu_cores_physical} --threads-batch ${cfg.hardware.cpu_threads_logical ?? cfg.hardware.cpu_cores_physical}`
    : "";
  const base = `${cfg.base_args ?? ""}${threads}`;
  const levelMap = getCatalogLevelMap(modelsCatalog, presets);
  const contextMap = getCatalogMaxContextMap(modelsCatalog);

  let ctxCandidates = cfg.context_candidates ?? [];
  const ctxOverride = opts.contextSizes?.length ? opts.contextSizes : (opts.presetCtxSizes?.length ? opts.presetCtxSizes : null);
  if (ctxOverride) {
    const kvByCtx: Record<number, { kv_k: string; kv_v: string }> = {};
    for (const candidate of cfg.context_candidates ?? []) {
      const kv = contextCandidateKv(candidate);
      kvByCtx[candidate.ctx] = { kv_k: kv.k, kv_v: kv.v };
    }
    ctxCandidates = ctxOverride.map((ctx) => ({ ctx, ...(kvByCtx[ctx] ?? { kv: "q8_0" }) }));
  }

  const plan: PlanItem[] = [];
  for (const meta of catalog) {
    if (opts.model && !new RegExp(opts.model, "i").test(meta.model)) continue;

    const sweep = getSweepKind(meta, cfg);
    const name = baseName(meta.path).toLowerCase();
    const level = name && levelMap[name] ? levelMap[name] : null;
    if (opts.level && level !== opts.level) continue;

    const perModelCap = name && contextMap[name] ? contextMap[name] : asInt(meta.gguf_context_length);
    const perModelBase = modelBaseArgs(meta, base);
    const suffix = perModelBase ? ` ${perModelBase}` : "";
    plan.push(newPlanItem(meta, sweep, level, "", "vanilla_llama_cpp", {}, "vanilla"));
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
      for (const candidate of validCandidates) {
        const kv = contextCandidateKv(candidate);
        const label = `ctx=${candidate.ctx}_${kv.label}`;
        const args = `--ctx-size ${candidate.ctx} --gpu-layers 99 --cache-type-k ${kv.k} --cache-type-v ${kv.v}${suffix}`;
        const primary = newPlanItem(meta, sweep, level, args, label);
        plan.push(primary);
        const rescue = cfg.planning?.kv_rescue;
        const rescueK = rescue?.kv_k ?? "q4_0";
        const rescueV = rescue?.kv_v ?? "q4_0";
        const rescueMinCtx = asInt(rescue?.min_context_tokens, 65536);
        if (rescue?.enabled !== false && candidate.ctx >= rescueMinCtx
          && (kv.k !== rescueK || kv.v !== rescueV)) {
          const rescueKv = contextCandidateKv({ kv_k: rescueK, kv_v: rescueV });
          const rescueLabel = `ctx=${candidate.ctx}_${rescueKv.label}_rescue`;
          const rescueArgs = `--ctx-size ${candidate.ctx} --gpu-layers 99 --cache-type-k ${rescueK} --cache-type-v ${rescueV}${suffix}`;
          const rescueItem = newPlanItem(meta, sweep, level, rescueArgs, rescueLabel);
          rescueItem.conditional_kind = "kv_rescue";
          rescueItem.conditional_source_id = primary.id;
          plan.push(rescueItem);
        }
      }
      const anchor = validCandidates.at(-1);
      if (anchor) {
        const kv = contextCandidateKv(anchor);
        for (const probe of matchedVanillaBaselines(meta, sweep, level, anchor.ctx, kv.k)) {
          plan.push(probe);
        }
        const args = `--ctx-size ${anchor.ctx} --gpu-layers 99 --cache-type-k ${kv.k} --cache-type-v ${kv.v}${suffix}`;
        for (const workload of workloadProfilesForContext(anchor.ctx, cfg, opts.workloadSweep ?? "baseline")) {
          const target = workload.kind === "prefill" ? workload.prefillTokens : workload.kvFillTokens;
          const label = `ctx=${anchor.ctx}_${kv.label}`;
          plan.push(newPlanItem(meta, sweep, level, args, label, workload));
        }
      }
    } else if (sweep === "moe-cpu") {
      for (const n of cfg.planning?.moecpu_sweep ?? [28, 30, 32, 34, 36]) {
        const args = `--ctx-size 16384 --gpu-layers 99 --n-cpu-moe ${n} --cache-type-k q8_0 --cache-type-v q8_0${suffix}`;
        plan.push(newPlanItem(meta, sweep, level, args, `ncpumoe_${n}`));
      }
    } else {
      for (const n of cfg.planning?.offload_sweep ?? [20, 24, 28, 32, 36]) {
        const args = `--ctx-size 16384 --gpu-layers ${n} --cache-type-k q8_0 --cache-type-v q8_0${suffix}`;
        plan.push(newPlanItem(meta, sweep, level, args, `ngl_${n}`));
      }
    }
  }
  return plan;
}
