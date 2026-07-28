import {
  selectLimitedPlacementTargets,
  type LimitedPlacementTargetPolicy,
} from "./limitedPlacementTargets.js";
import {
  type PlanConfig,
  type PlanItem,
  type PlanOptions,
  type PlanWorkload,
} from "../planning/planCore.js";

export type MoeDiagnosticWorkloadSweep = NonNullable<PlanOptions["workloadSweep"]>;

export interface MoeDiagnosticResultRow {
  id: string;
  ok?: boolean | null;
  eval_tps?: number | null;
  prompt_tps?: number | null;
  /** Peak WDDM shared-memory delta above the pre-run baseline, in MiB. */
  shared_peak_mib?: number | null;
  measurement_confidence?: string | null;
}

export type MoeDiagnosticPlanRow = PlanItem & {
  diagnostic_source_id?: string | null;
};

export interface MoeDiagnosticInput {
  plan: readonly MoeDiagnosticPlanRow[];
  results: readonly MoeDiagnosticResultRow[];
  config: PlanConfig;
  workloadSweep?: MoeDiagnosticWorkloadSweep | null;
  benchmarkScope?: string | null;
  /** Optional exploration after the required safe source bundle. */
  limitedPlacementTargets?: LimitedPlacementTargetPolicy | null;
}

export interface MoeDiagnosticOutput {
  /** Original rows followed by the diagnostic rows; callers own persistence. */
  plan: MoeDiagnosticPlanRow[];
  appended: MoeDiagnosticPlanRow[];
  ids: string[];
}

/** Backward-compatible names for callers that still import the old seam. */
export type LegacyMoeDiagnosticInput = MoeDiagnosticInput;
export type LegacyMoeDiagnosticOutput = MoeDiagnosticOutput;

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numberOrZero(value: unknown): number { return finite(value) ?? 0; }
function integerOr(value: unknown, fallback: number): number {
  const number = finite(value);
  return number === null ? fallback : Math.trunc(number);
}

function sourceContext(source: MoeDiagnosticPlanRow, config: PlanConfig): number {
  const match = /--ctx-size\s+(\d+)/.exec(source.extra_args || "");
  if (match) return Number(match[1]);
  const configured = config.planning?.moe_planning?.context_size;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? Math.trunc(configured) : 16384;
}

function isCandidateBaselineMoe(row: MoeDiagnosticPlanRow): boolean {
  if (row.sweep !== "moe-cpu") return false;
  return row.row_role === "candidate"
    || (!row.row_role && !row.control_kind && (!row.workload_kind || row.workload_kind === "baseline"));
}

function workloadProfilesForDiagnosticContext(
  contextSize: number, config: PlanConfig, mode: MoeDiagnosticWorkloadSweep,
): PlanWorkload[] {
  if (mode === "baseline") return [];
  const settings = config.planning?.workload_sweeps;
  const maxTarget = Math.max(0, contextSize - integerOr(settings?.context_reserve_tokens, 512)
    - integerOr(config.bench?.n_predict, 128));
  const profiles: PlanWorkload[] = [];
  const seen = new Set<string>();
  const add = (profile: PlanWorkload): void => {
    const target = profile.kind === "prefill" ? numberOrZero(profile.prefillTokens) : numberOrZero(profile.kvFillTokens);
    const key = `${profile.kind}:${target}`;
    if (target > 0 && target <= maxTarget && !seen.has(key)) { seen.add(key); profiles.push(profile); }
  };
  if (mode === "prefill" || mode === "all") {
    const micro = settings?.prefill_micro_tokens?.length ? settings.prefill_micro_tokens
      : settings?.prefill_ratios?.length ? [2048]
        : settings?.prefill_tokens?.length ? settings.prefill_tokens : [2048];
    for (const value of micro) add({ kind: "prefill", prefillTokens: numberOrZero(value) });
    for (const value of settings?.prefill_ratios ?? []) {
      const ratio = finite(value) ?? 0;
      if (ratio > 0 && ratio < 1) add({ kind: "prefill", prefillTokens: Math.floor(contextSize * ratio) });
    }
  }
  if (mode === "kv-fill" || mode === "all") for (const value of settings?.kv_fill_ratios ?? []) {
    const ratio = finite(value) ?? 0;
    if (ratio > 0 && ratio < 1) add({ kind: "kv-fill", kvFillTokens: Math.floor(contextSize * ratio) });
  }
  return profiles;
}

function appendSourceBundle(
  source: MoeDiagnosticPlanRow,
  config: PlanConfig,
  mode: MoeDiagnosticWorkloadSweep,
  existingIds: Set<string>,
  kind: NonNullable<PlanItem["target_selection_kind"]>,
  rank: number,
  policy: LimitedPlacementTargetPolicy,
  thresholdMib: number,
): MoeDiagnosticPlanRow[] {
  const appended: MoeDiagnosticPlanRow[] = [];
  for (const profile of workloadProfilesForDiagnosticContext(sourceContext(source, config), config, mode)) {
    const target = profile.kind === "prefill" ? numberOrZero(profile.prefillTokens) : numberOrZero(profile.kvFillTokens);
    const suffix = profile.kind === "prefill" ? `prefill_${target}` : `kvfill_${target}`;
    const id = `${source.id}__${suffix}`;
    if (existingIds.has(id)) continue;
    appended.push({
      ...source, id, label: `${source.label} [${profile.kind}=${target}]`,
      workload_kind: profile.kind ?? "baseline",
      workload_id: profile.kind === "prefill" ? `prefill:${target}` : `kv-fill:${target}`,
      row_role: "diagnostic",
      prefill_target_tokens: numberOrZero(profile.prefillTokens),
      kv_fill_target_tokens: numberOrZero(profile.kvFillTokens),
      diagnostic_source_id: source.id,
      limited_placement_target_policy: policy,
      target_selection_kind: kind,
      target_selection_rank: rank,
      target_selection_source_id: source.id,
      target_shared_threshold_mib: thresholdMib,
    });
    existingIds.add(id);
  }
  return appended;
}

/**
 * Placement-aware diagnostic expansion. Every model receives the configured
 * complete workload ladder from its fastest successful safe baseline. Optional
 * limited bundles are explicit and ranked, so the campaign layer can later
 * implement retry behaviour without rediscovering the source order.
 */
export function appendMoeWorkloadDiagnostics(input: MoeDiagnosticInput): MoeDiagnosticOutput {
  const mode = input.workloadSweep ?? "baseline";
  if (input.benchmarkScope === "optimize-model" || mode === "baseline") return { plan: [...input.plan], appended: [], ids: [] };
  const configuredThreshold = finite((input.config as PlanConfig & {
    wddm_detection?: { shared_delta_confirm_mib?: number | null };
  }).wddm_detection?.shared_delta_confirm_mib);
  const threshold = configuredThreshold !== null && configuredThreshold >= 0
    ? configuredThreshold : 500;
  const policy = input.limitedPlacementTargets ?? "off";
  const existingIds = new Set(input.plan.map((row) => row.id));
  const results = new Map(input.results.map((row) => [row.id, row]));
  const groups = new Map<string, Array<{ item: MoeDiagnosticPlanRow; result: MoeDiagnosticResultRow; order: number }>>();
  input.plan.forEach((item, order) => {
    const result = results.get(item.id);
    if (!isCandidateBaselineMoe(item) || result?.ok !== true || !(numberOrZero(result.eval_tps) > 0)) return;
    const group = groups.get(item.model_path) ?? [];
    group.push({ item, result, order }); groups.set(item.model_path, group);
  });

  const appended: MoeDiagnosticPlanRow[] = [];
  for (const group of groups.values()) {
    const rankBySpeed = (left: typeof group[number], right: typeof group[number]) =>
      numberOrZero(right.result.eval_tps) - numberOrZero(left.result.eval_tps)
      || numberOrZero(right.result.prompt_tps) - numberOrZero(left.result.prompt_tps)
      || left.order - right.order;
    const safe = group.filter(({ item, result }) => {
      const shared = finite(result.shared_peak_mib);
      return shared !== null
        && shared < threshold
        && result.measurement_confidence !== "limited"
        && item.conditional_kind !== "kv_rescue";
    }).sort(rankBySpeed);
    const source = safe[0];
    if (source) {
      appended.push(...appendSourceBundle(
        source.item, input.config, mode, existingIds,
        "safe-placement", 1, policy, threshold,
      ));
    }

    const limited = selectLimitedPlacementTargets({
      policy,
      bestSafeEval: source ? source.result.eval_tps : null,
      placements: group.map(({ item, result, order }) => ({
        id: item.id, ok: result.ok, eval_tps: result.eval_tps, prompt_tps: result.prompt_tps,
        limited: !safe.some((entry) => entry.item.id === item.id), originalOrder: order,
      })),
    });
    const selected = limited.selected;
    const selectionKind: NonNullable<PlanItem["target_selection_kind"]> = policy === "fastest"
      ? "limited-fastest"
      : policy === "all"
        ? "limited-all"
        : "limited-retry";
    for (const [index, selectedPlacement] of selected.entries()) {
      const entry = group.find(({ item }) => item.id === selectedPlacement.id);
      if (entry) {
        appended.push(...appendSourceBundle(
          entry.item, input.config, mode, existingIds,
          selectionKind, index + 1, policy, threshold,
        ));
      }
    }
  }
  return { plan: [...input.plan, ...appended], appended, ids: appended.map((row) => row.id) };
}

/** @deprecated compatibility alias for the former highest-eval selector. */
export const appendLegacyMoeWorkloadDiagnostics = appendMoeWorkloadDiagnostics;
