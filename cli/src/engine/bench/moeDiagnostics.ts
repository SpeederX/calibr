// Current implementation of the second MoE workload pass. The highest-eval
// anchor remains unchanged pending the separate methodology decision.
//
// This intentionally retains the current anchor policy: the successful
// baseline MoE row with the highest eval_tps (then prompt_tps).  It is named
// `legacy` so a later, approved placement-aware policy can replace this seam
// without changing the mechanics that construct or run diagnostic rows.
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
}

export type MoeDiagnosticPlanRow = PlanItem & {
  diagnostic_source_id?: string | null;
};

export interface LegacyMoeDiagnosticInput {
  plan: readonly MoeDiagnosticPlanRow[];
  results: readonly MoeDiagnosticResultRow[];
  config: PlanConfig;
  workloadSweep?: MoeDiagnosticWorkloadSweep | null;
  benchmarkScope?: string | null;
}

export interface LegacyMoeDiagnosticOutput {
  /** Original rows followed by the diagnostic rows; callers own persistence. */
  plan: MoeDiagnosticPlanRow[];
  appended: MoeDiagnosticPlanRow[];
  ids: string[];
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function integerOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function sourceContext(source: MoeDiagnosticPlanRow, config: PlanConfig): number {
  const match = /--ctx-size\s+(\d+)/.exec(source.extra_args || "");
  if (match) return Number(match[1]);
  const configured = config.planning?.moe_planning?.context_size;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? Math.trunc(configured)
    : 16384;
}

function isCandidateBaselineMoe(row: MoeDiagnosticPlanRow): boolean {
  if (row.sweep !== "moe-cpu") return false;
  if (row.row_role === "candidate") return true;
  // Kept for plans emitted before row_role was introduced.
  return !row.row_role && !row.control_kind && (!row.workload_kind || row.workload_kind === "baseline");
}

// This deliberately does not call workloadProfilesForContext.  Its normal
// defaults are useful to the planner, but differ from the persisted workload
// contract when an explicitly empty/missing KV-ratio list is supplied. This
// compatibility pass must retain the established construction exactly.
function legacyWorkloadProfilesForContext(
  contextSize: number,
  config: PlanConfig,
  mode: MoeDiagnosticWorkloadSweep,
): PlanWorkload[] {
  if (mode === "baseline") return [];
  const settings = config.planning?.workload_sweeps;
  const reserve = integerOr(settings?.context_reserve_tokens, 512);
  const nPredict = integerOr(config.bench?.n_predict, 128);
  const maxTarget = Math.max(0, contextSize - reserve - nPredict);
  const profiles: PlanWorkload[] = [];
  const seen = new Set<string>();
  const add = (profile: PlanWorkload): void => {
    const target = profile.kind === "prefill" ? numberOrZero(profile.prefillTokens) : numberOrZero(profile.kvFillTokens);
    const key = `${profile.kind}:${target}`;
    if (!seen.has(key)) {
      seen.add(key);
      profiles.push(profile);
    }
  };
  const positiveTarget = (target: number): boolean => target > 0 && target <= maxTarget;

  if (mode === "prefill" || mode === "all") {
    // Empty configured arrays mean "use the established defaults", hence the
    // explicit length checks.
    const micro = settings?.prefill_micro_tokens?.length
      ? settings.prefill_micro_tokens
      : settings?.prefill_ratios?.length
        ? [2048]
        : settings?.prefill_tokens?.length
          ? settings.prefill_tokens
          : [2048];
    for (const value of micro) {
      const tokens = numberOrZero(value);
      if (positiveTarget(tokens)) add({ kind: "prefill", prefillTokens: tokens });
    }
    for (const value of settings?.prefill_ratios ?? []) {
      const ratio = typeof value === "number" && Number.isFinite(value) ? value : 0;
      const tokens = Math.floor(contextSize * ratio);
      if (ratio > 0 && ratio < 1 && positiveTarget(tokens)) add({ kind: "prefill", prefillTokens: tokens });
    }
  }
  if (mode === "kv-fill" || mode === "all") {
    for (const value of settings?.kv_fill_ratios ?? []) {
      const ratio = typeof value === "number" && Number.isFinite(value) ? value : 0;
      const tokens = Math.floor(contextSize * ratio);
      if (ratio > 0 && ratio < 1 && positiveTarget(tokens)) add({ kind: "kv-fill", kvFillTokens: tokens });
    }
  }
  return profiles;
}

/**
 * Append diagnostic prefill/KV-fill rows for the current (legacy) fastest
 * successful MoE baseline per model path.  This is pure: it neither reads
 * result files nor writes the amended plan.
 */
export function appendLegacyMoeWorkloadDiagnostics(input: LegacyMoeDiagnosticInput): LegacyMoeDiagnosticOutput {
  const mode = input.workloadSweep ?? "baseline";
  if (input.benchmarkScope === "optimize-model" || mode === "baseline") {
    return { plan: [...input.plan], appended: [], ids: [] };
  }

  const existingIds = new Set(input.plan.map((row) => row.id));
  const results = new Map(input.results.map((row) => [row.id, row]));
  const byModelPath = new Map<string, MoeDiagnosticPlanRow[]>();
  for (const row of input.plan) {
    if (!isCandidateBaselineMoe(row)) continue;
    const group = byModelPath.get(row.model_path) ?? [];
    group.push(row);
    byModelPath.set(row.model_path, group);
  }

  const appended: MoeDiagnosticPlanRow[] = [];
  for (const group of byModelPath.values()) {
    const measured = group
      .map((item) => ({ item, result: results.get(item.id) }))
      .filter((entry) => entry.result?.ok === true && numberOrZero(entry.result.eval_tps) > 0);
    if (!measured.length) continue;

    // Array.sort is stable: an exact tie retains the plan's original order.
    measured.sort((left, right) => numberOrZero(right.result?.eval_tps) - numberOrZero(left.result?.eval_tps)
      || numberOrZero(right.result?.prompt_tps) - numberOrZero(left.result?.prompt_tps));
    const source = measured[0].item;
    const contextSize = sourceContext(source, input.config);

    for (const profile of legacyWorkloadProfilesForContext(contextSize, input.config, mode)) {
      const target = profile.kind === "prefill"
        ? numberOrZero(profile.prefillTokens)
        : numberOrZero(profile.kvFillTokens);
      const suffix = profile.kind === "prefill" ? `prefill_${target}` : `kvfill_${target}`;
      const id = `${source.id}__${suffix}`;
      if (existingIds.has(id)) continue;

      const row: MoeDiagnosticPlanRow = {
        ...source,
        id,
        label: `${source.label} [${profile.kind}=${target}]`,
        workload_kind: profile.kind ?? "baseline",
        workload_id: profile.kind === "prefill" ? `prefill:${target}` : `kv-fill:${target}`,
        row_role: "diagnostic",
        prefill_target_tokens: numberOrZero(profile.prefillTokens),
        kv_fill_target_tokens: numberOrZero(profile.kvFillTokens),
        diagnostic_source_id: source.id,
      };
      appended.push(row);
      existingIds.add(id);
    }
  }
  return { plan: [...input.plan, ...appended], appended, ids: appended.map((row) => row.id) };
}
