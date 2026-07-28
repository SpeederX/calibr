/**
 * Pure selection policy for optional target-workload bundles at limited
 * placements.  A caller owns constructing and running the bundle; this
 * module only determines which already-measured baseline placements qualify.
 */
export type LimitedPlacementTargetPolicy =
  | "off"
  | "fastest"
  | "fastest-with-slower-retry"
  | "all";

export interface LimitedPlacementBaseline {
  /** Stable baseline/run-config identity used to build a matching bundle. */
  id: string;
  ok: boolean | null | undefined;
  eval_tps: number | null | undefined;
  prompt_tps: number | null | undefined;
  limited: boolean;
  /** Original placement-plan order; final deterministic tie-breaker. */
  originalOrder: number;
}

export type LimitedPlacementExclusionReason =
  | "not_limited"
  | "baseline_not_successful"
  | "missing_positive_eval"
  | "policy_off"
  | "not_fastest_limited"
  | "not_faster_than_best_safe";

export interface LimitedPlacementExclusion {
  id: string;
  reason: LimitedPlacementExclusionReason;
}

export interface LimitedPlacementTargetSelection {
  policy: LimitedPlacementTargetPolicy;
  /** Ranked fastest to slowest. In retry mode this is the retry chain. */
  selected: LimitedPlacementBaseline[];
  /** Every omitted baseline has one explicit, deterministic reason. */
  excluded: LimitedPlacementExclusion[];
  reason: string;
}

function finitePositive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function promptRank(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function rank(
  placements: readonly LimitedPlacementBaseline[],
): LimitedPlacementBaseline[] {
  return placements
    .map((placement, inputIndex) => ({ placement, inputIndex }))
    .sort((left, right) => (
      right.placement.eval_tps! - left.placement.eval_tps!
      || promptRank(right.placement.prompt_tps) - promptRank(left.placement.prompt_tps)
      || left.placement.originalOrder - right.placement.originalOrder
      || left.inputIndex - right.inputIndex
    ))
    .map(({ placement }) => placement);
}

/**
 * Select optional limited placements after baseline measurements are known.
 * No percentage or inferred safety cutoff is used: retry eligibility compares
 * raw measured eval throughput strictly against the supplied safe anchor.
 */
export function selectLimitedPlacementTargets(input: {
  placements: readonly LimitedPlacementBaseline[];
  policy: LimitedPlacementTargetPolicy;
  bestSafeEval?: number | null;
}): LimitedPlacementTargetSelection {
  const excluded: LimitedPlacementExclusion[] = [];
  const limitedSuccessful: LimitedPlacementBaseline[] = [];

  for (const placement of input.placements) {
    if (!placement.limited) {
      excluded.push({ id: placement.id, reason: "not_limited" });
    } else if (placement.ok !== true) {
      excluded.push({ id: placement.id, reason: "baseline_not_successful" });
    } else if (!finitePositive(placement.eval_tps)) {
      excluded.push({ id: placement.id, reason: "missing_positive_eval" });
    } else {
      limitedSuccessful.push(placement);
    }
  }

  const ranked = rank(limitedSuccessful);
  if (input.policy === "off") {
    excluded.push(...ranked.map((placement) => ({ id: placement.id, reason: "policy_off" as const })));
    return { policy: input.policy, selected: [], excluded, reason: "limited target bundles are disabled" };
  }

  if (input.policy === "all") {
    return { policy: input.policy, selected: ranked, excluded, reason: "all successful limited placements selected" };
  }

  if (input.policy === "fastest") {
    const safeExists = finitePositive(input.bestSafeEval);
    const faster = safeExists
      ? ranked.filter((placement) => placement.eval_tps! > input.bestSafeEval!)
      : ranked;
    const [fastest, ...slower] = faster;
    if (safeExists) {
      excluded.push(...ranked
        .filter((placement) => placement.eval_tps! <= input.bestSafeEval!)
        .map((placement) => ({ id: placement.id, reason: "not_faster_than_best_safe" as const })));
    }
    excluded.push(...slower.map((placement) => ({ id: placement.id, reason: "not_fastest_limited" as const })));
    return {
      policy: input.policy,
      selected: fastest ? [fastest] : [],
      excluded,
      reason: fastest
        ? "fastest successful limited placement faster than the safe baseline selected"
        : safeExists
          ? "no successful limited placement is faster than the safe baseline"
          : "no successful limited placement available",
    };
  }

  const safeExists = finitePositive(input.bestSafeEval);
  const retryChain = safeExists
    ? ranked.filter((placement) => placement.eval_tps! > input.bestSafeEval!)
    : ranked;
  if (safeExists) {
    excluded.push(...ranked
      .filter((placement) => placement.eval_tps! <= input.bestSafeEval!)
      .map((placement) => ({ id: placement.id, reason: "not_faster_than_best_safe" as const })));
  }
  return {
    policy: input.policy,
    selected: retryChain,
    excluded,
    reason: safeExists
      ? "limited retry chain contains only placements faster than the best safe baseline"
      : "no successful safe baseline was supplied; all successful limited placements form the retry chain",
  };
}
