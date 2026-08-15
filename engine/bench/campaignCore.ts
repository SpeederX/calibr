// Pure, one-item-at-a-time campaign policy. This deliberately contains no
// filesystem, process, cache, or result-writing code: benchCampaign supplies
// those effects and feeds each observed outcome back here.
import type { PlanItem } from "../planning/planCore.js";

export type CampaignItem = PlanItem & {
  requested_context_size?: number | null;
  diagnostic_source_id?: string | null;
  structural_n_cpu_moe?: number | null;
  verified_n_cpu_moe?: number | null;
  dynamic_plan_reason?: string | null;
};

export interface CampaignFailure { cause?: string | null; action?: string | null; evidence?: string | null }
export interface CampaignOutcome {
  ok: boolean;
  eval_tps?: number | null;
  prompt_n?: number | null;
  eval_n?: number | null;
  workload_reused_tokens?: number | null;
  cuda_buffer_headroom_mib?: number | null;
  failure?: CampaignFailure | null;
  gguf_context_length?: number | null;
  effective_context_size?: number | null;
  effective_parallel_slots?: number | null;
  effective_n_parallel?: number | null;
  requested_n_cpu_moe?: number | null;
}
export interface CampaignOptions {
  model?: string | null; modelPath?: string | null; level?: string | null; ids?: string[] | null;
  declineTolerancePct?: number; descendingPointsToStop?: number; fullSpeedCurve?: boolean;
  supportsQ40Kv?: boolean; exactRerun?: boolean;
  /** Run configs whose successful baseline was observed in an earlier phase of this session. */
  initialBaselineReadyRunConfigIds?: readonly string[];
  /** Conditional source IDs activated by an earlier phase of this session. */
  initialConditionalSourceIds?: readonly string[];
  /** Primary baseline identity for target-only run configs carried from an earlier phase. */
  initialPrimarySourceByRunConfig?: Readonly<Record<string, string>>;
}
export type CampaignCommand =
  | { kind: "run"; item: CampaignItem; index: number; total: number }
  | { kind: "skip"; item: CampaignItem; reason: string }
  | { kind: "enqueue-q4-rescue"; source: CampaignItem; contexts: number[]; template: CampaignItem }
  | { kind: "complete"; counts: CampaignCounts };
export interface CampaignCounts { ok: number; fail: number; skip: number; total: number }
interface SpeedState { best: number | null; bestId: string | null; below: number }
export interface CampaignSpeedObservation {
  relation: "first" | "new_peak" | "below_peak" | "near_peak";
  bestEvalTps: number;
  bestConfigId: string;
  belowPeakCount: number;
  stopTriggered: boolean;
}
export interface CampaignState {
  queue: CampaignItem[]; cursor: number; pending: CampaignItem | null;
  exactRerun: boolean;
  abandoned: Map<string, string>; dynamicSkips: Map<string, string>; conditional: Map<string, boolean>;
  baselineReady: Map<string, boolean>; primarySource: Map<string, string>; speed: Map<string, SpeedState>;
  speedObservations: Map<string, CampaignSpeedObservation>;
  counts: CampaignCounts;
}

const workload = (item: CampaignItem) => item.workload_kind || "baseline";
export const isConfigurationControl = (item: CampaignItem): boolean =>
  workload(item) === "baseline" || item.workload_mode === "capacity-control";
const contextOf = (item: CampaignItem): number => {
  const match = /--ctx-size\s+(\d+)/.exec(item.extra_args || "");
  return match ? Number(match[1]) : Number(item.requested_context_size || 0);
};
const kvOf = (item: CampaignItem): string => {
  const k = /--cache-type-k\s+(\S+)/.exec(item.extra_args || "")?.[1] || "default";
  const v = /--cache-type-v\s+(\S+)/.exec(item.extra_args || "")?.[1] || "default";
  return `${k}|${v}`;
};
const capacityFailure = (outcome: CampaignOutcome) => !outcome.ok
  && (outcome.failure?.cause === "load_oom" || outcome.failure?.cause === "cuda_kv_cache_oom");
const validCapacityControlOutcome = (
  item: CampaignItem,
  outcome: CampaignOutcome,
): boolean =>
  item.workload_mode === "capacity-control"
  && item.workload_target_tokens === 2_048
  && item.workload_eval_target_tokens === 128
  && outcome.ok === true
  && outcome.workload_reused_tokens === 0
  && outcome.prompt_n === 2_048
  && outcome.eval_n === 128
  && typeof outcome.cuda_buffer_headroom_mib === "number"
  && Number.isFinite(outcome.cuda_buffer_headroom_mib);
const abandonmentKeys = (item: CampaignItem) => {
  const base = item.model_path;
  const sweep = item.sweep === "context" ? `${base}|context|${kvOf(item)}` : `${base}|${item.sweep}`;
  return { all: `${base}|all`, sweep, profile: `${base}|profile|${kvOf(item)}`,
    workload: `${base}|workload|${workload(item)}|${item.diagnostic_source_id || item.extra_args}` };
};

export function selectCampaignPlan(items: CampaignItem[], options: Pick<CampaignOptions, "model" | "modelPath" | "level" | "ids"> = {}): CampaignItem[] {
  const ids = options.ids?.length ? new Set(options.ids) : null;
  return items.filter((item) => (!options.model || item.model === options.model)
    && (!options.modelPath || item.model_path === options.modelPath)
    && (!options.level || item.level === options.level) && (!ids || ids.has(item.id)));
}

export function createCampaignState(plan: CampaignItem[], options: CampaignOptions = {}): CampaignState {
  const queue = selectCampaignPlan(plan, options);
  const primarySource = new Map(Object.entries(options.initialPrimarySourceByRunConfig ?? {}));
  for (const item of queue) {
    if (
      item.benchmark_scope === "optimize-model"
      && !item.conditional_kind
      && isConfigurationControl(item)
    ) {
      primarySource.set(item.run_config_id, item.id);
    }
  }
  return {
    queue,
    cursor: 0,
    pending: null,
    exactRerun: options.exactRerun === true,
    abandoned: new Map(),
    dynamicSkips: new Map(),
    conditional: new Map((options.initialConditionalSourceIds ?? []).map((id) => [id, true])),
    baselineReady: new Map((options.initialBaselineReadyRunConfigIds ?? []).map((id) => [id, true])),
    primarySource,
    speed: new Map(),
    speedObservations: new Map(),
    counts: { ok: 0, fail: 0, skip: 0, total: queue.length },
  };
}

export function nextCampaignCommand(state: CampaignState): CampaignCommand {
  if (state.pending) throw new Error(`outcome required for ${state.pending.id}`);
  while (state.cursor < state.queue.length) {
    const item = state.queue[state.cursor++];
    if (!state.exactRerun && item.conditional_kind === "kv_rescue" && !state.conditional.get(item.conditional_source_id || "")) {
      state.counts.skip++; return { kind: "skip", item, reason: "same-context KV rescue not needed" };
    }
    if (!state.exactRerun && item.benchmark_scope === "optimize-model" && !isConfigurationControl(item) && !state.baselineReady.get(item.run_config_id)) {
      state.counts.skip++; return { kind: "skip", item, reason: "paired baseline was not observed successfully" };
    }
    const dynamic = state.dynamicSkips.get(item.id);
    if (dynamic) { state.counts.skip++; return { kind: "skip", item, reason: dynamic }; }
    const keys = abandonmentKeys(item);
    const reason = [keys.all, keys.profile, keys.workload, keys.sweep].map((key) => state.abandoned.get(key)).find(Boolean);
    if (reason && item.conditional_kind !== "kv_rescue") { state.counts.skip++; return { kind: "skip", item, reason }; }
    state.pending = item;
    return { kind: "run", item, index: state.cursor, total: state.queue.length };
  }
  return { kind: "complete", counts: { ...state.counts, total: state.queue.length } };
}

function markLowerContexts(state: CampaignState, item: CampaignItem, outcome: CampaignOutcome): void {
  if (item.control_kind !== "vanilla" || item.sweep !== "context") return;
  const max = outcome.gguf_context_length || item.gguf_context_length || 0;
  const used = outcome.effective_context_size || 0;
  if (max <= 0 || used < max) return;
  const parallel = outcome.effective_parallel_slots ?? outcome.effective_n_parallel ?? 1;
  for (const candidate of state.queue) {
    if (candidate.model_path !== item.model_path) continue;
    if (candidate.control_kind) {
      if (parallel <= 1 && /parallel1/.test(candidate.label)) {
        state.dynamicSkips.set(candidate.id, "vanilla already uses one slot; parallel1 control is redundant");
      }
      continue;
    }
    if (
      candidate.benchmark_scope !== "compare-models"
      && candidate.sweep === "context"
      && candidate.workload_mode !== "capacity-control"
      && contextOf(candidate) > 0
      && contextOf(candidate) < max
    ) {
      state.dynamicSkips.set(candidate.id, `vanilla already loaded model max context (${max}); lower context anchor skipped in baseline`);
    }
  }
}

function stopBeyondObservedCapacity(
  state: CampaignState,
  item: CampaignItem,
  outcome: CampaignOutcome,
): void {
  const headroomMib = outcome.cuda_buffer_headroom_mib;
  if (
    !validCapacityControlOutcome(item, outcome)
    || !item.capacity_sweep_id
    || headroomMib == null
    || headroomMib >= 0
  ) {
    return;
  }
  const boundary = Number(item.configured_context_tokens ?? 0);
  if (!(boundary > 0)) return;
  for (const candidate of state.queue) {
    if (
      candidate.workload_mode === "capacity-control"
      && candidate.capacity_sweep_id === item.capacity_sweep_id
      && Number(candidate.configured_context_tokens ?? 0) > boundary
    ) {
      state.dynamicSkips.set(
        candidate.id,
        `capacity control at ${boundary} tokens observed `
          + `${Math.abs(headroomMib).toFixed(2)} MiB `
          + "declared CUDA-buffer deficit; larger controls in this lane are unnecessary",
      );
    }
  }
}

function updateSpeed(
  state: CampaignState,
  item: CampaignItem,
  outcome: CampaignOutcome,
  options: CampaignOptions,
): CampaignSpeedObservation | null {
  if (outcome.eval_tps == null || !isConfigurationControl(item) || item.control_kind || (item.sweep !== "offload" && item.sweep !== "moe-cpu")) return null;
  const key = `${item.model_path}|speed|${item.sweep}`;
  const prior = state.speed.get(key) || { best: null, bestId: null, below: 0 };
  const tolerance = Math.max(0, Math.min(.5, options.declineTolerancePct ?? .02));
  const required = Math.max(1, Math.trunc(options.descendingPointsToStop ?? 2));
  let relation: CampaignSpeedObservation["relation"];
  if (prior.best == null || outcome.eval_tps > prior.best) {
    relation = prior.best == null ? "first" : "new_peak";
    prior.best = outcome.eval_tps;
    prior.bestId = item.id;
    prior.below = 0;
  } else if (outcome.eval_tps < prior.best * (1 - tolerance)) {
    relation = "below_peak";
    prior.below++;
  } else {
    relation = "near_peak";
    prior.below = 0;
  }
  state.speed.set(key, prior);
  // MoE placements are intentionally traversed CPU-heavy -> GPU-heavy. The
  // generic "two points below the peak" rule was designed for the opposite
  // direction and can abandon the curve before reaching the verified/load-fit
  // anchor. MoE already has load-failure pruning, so keep every surviving
  // calibrated candidate and reserve adaptive speed abandonment for dense
  // offload curves.
  const stopTriggered = item.sweep !== "moe-cpu"
    && prior.below >= required
    && !options.fullSpeedCurve;
  if (stopTriggered) {
    state.abandoned.set(
      abandonmentKeys(item).sweep,
      `adaptive speed sweep passed its peak (${prior.best!.toFixed(2)} t/s); ${required} descending points confirmed`,
    );
  }
  const observation: CampaignSpeedObservation = {
    relation,
    bestEvalTps: prior.best!,
    bestConfigId: prior.bestId!,
    belowPeakCount: prior.below,
    stopTriggered,
  };
  state.speedObservations.set(item.id, observation);
  return observation;
}

export function recordCampaignOutcome(state: CampaignState, outcome: CampaignOutcome, options: CampaignOptions = {}): CampaignCommand[] {
  const item = state.pending;
  if (!item) throw new Error("no pending campaign item");
  state.pending = null;
  if (item.benchmark_scope === "optimize-model" && isConfigurationControl(item)) state.baselineReady.set(item.run_config_id, outcome.ok);
  // A capacity fallback can itself be the source for a lower-precision
  // fallback (F16 -> q8_0 -> q4_0), so conditional rows must publish their
  // own capacity outcome as well.
  const source = isConfigurationControl(item)
    ? item.id
    : state.primarySource.get(item.run_config_id);
  const beyondObservedBudget =
    validCapacityControlOutcome(item, outcome)
    && outcome.cuda_buffer_headroom_mib! < 0;
  if (source) {
    state.conditional.set(
      source,
      Boolean(
        state.conditional.get(source)
        || capacityFailure(outcome)
        || beyondObservedBudget
      ),
    );
  }
  if (outcome.ok) {
    state.counts.ok++;
    if (options.exactRerun) return [];
    stopBeyondObservedCapacity(state, item, outcome);
    markLowerContexts(state, item, outcome);
    updateSpeed(state, item, outcome, options);
    return [];
  }
  state.counts.fail++;
  if (options.exactRerun) return [];
  const action = outcome.failure?.action;
  const message = `${outcome.failure?.cause || "failure"}: ${outcome.failure?.evidence || "benchmark failed"}`;
  const keys = abandonmentKeys(item);
  if (action === "abandon_model") state.abandoned.set(keys.all, message);
  else if (action === "abandon_profile") state.abandoned.set(keys.profile, message);
  else if (action === "abandon_heavier" && (item.sweep === "context" || item.sweep === "offload")) state.abandoned.set(keys.sweep, message);
  else if (action === "reduce_kv_cache_or_context" && item.sweep === "context") state.abandoned.set(keys.sweep, message);
  else if (action === "skip_larger_targets") state.abandoned.set(keys.workload, message);
  if (options.supportsQ40Kv && item.benchmark_scope !== "optimize-model" && item.control_kind === "vanilla" && item.sweep === "context" && capacityFailure(outcome)) {
    const max = outcome.gguf_context_length || item.gguf_context_length || 0;
    const template = state.queue
      .filter((candidate) => candidate.model_path === item.model_path && !candidate.control_kind
        && candidate.sweep === "context" && !candidate.workload_mode
        && kvOf(candidate) === "q8_0|q8_0")
      .sort((left, right) => Math.abs(contextOf(left) - max) - Math.abs(contextOf(right) - max))[0];
    if (max > 0 && template) return [{ kind: "enqueue-q4-rescue", source: item, contexts: [...new Set([max, Math.max(1024, Math.floor(max / 2))])].sort((a, b) => b - a), template }];
  }
  return [];
}

/** Runner-only seam: inserts a prepared rescue row without changing its metadata. */
export function enqueueCampaignItem(state: CampaignState, item: CampaignItem): boolean {
  if (state.queue.some((candidate) => candidate.id === item.id)) return false;
  state.queue.push(item); state.counts.total = state.queue.length; return true;
}

export function campaignSpeedObservation(
  state: CampaignState,
  itemId: string,
): CampaignSpeedObservation | null {
  return state.speedObservations.get(itemId) ?? null;
}

function replaceOrAppendArg(args: string, flag: string, value: string): string {
  const pattern = new RegExp(`${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+\\S+`);
  return pattern.test(args)
    ? args.replace(pattern, `${flag} ${value}`)
    : `${args} ${flag} ${value}`.trim();
}

/** Creates the established runtime q4 context-rescue row. */
export function createDynamicQ4RescueItem(
  template: CampaignItem,
  contextSize: number,
): CampaignItem {
  let args = template.extra_args || "";
  args = /--ctx-size\s+\d+/.test(args)
    ? args.replace(/--ctx-size\s+\d+/, `--ctx-size ${contextSize}`)
    : `--ctx-size ${contextSize} ${args}`;
  args = replaceOrAppendArg(args, "--cache-type-k", "q4_0");
  args = replaceOrAppendArg(args, "--cache-type-v", "q4_0");
  const labelSuffix = `ctx=${contextSize}_kv=q4_0`;
  const sanitizedModel = `${template.model}_${template.variant}`.replace(/[^\w]/g, "_").slice(0, 40);
  const sanitizedLabel = labelSuffix.replace(/[^\w]/g, "_").slice(0, 80);
  const id = `${sanitizedModel}__${sanitizedLabel}`;
  return {
    ...template,
    id,
    run_config_id: id,
    workload_id: "baseline",
    label: `${template.model} ${template.variant} @ ${labelSuffix}`,
    extra_args: args.trim(),
    control_kind: null,
    conditional_kind: null,
    conditional_source_id: null,
    workload_kind: "baseline",
    workload_mode: null,
    workload_target_tokens: 0,
    workload_eval_target_tokens: null,
    workload_start_tokens: null,
    configured_context_tokens: null,
    capacity_sweep_id: null,
    capacity_selected_source_id: null,
    capacity_relation: null,
    capacity_selection_kind: null,
    row_role: "candidate",
    prefill_target_tokens: 0,
    kv_fill_target_tokens: 0,
    dynamic_plan_reason: "vanilla_capacity_rescue",
  };
}
