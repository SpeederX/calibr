import type { Result, TraceContext } from "../api.js";
import type { LimitedPlacementTargetPolicy } from "./guidedRunReducer.js";
import {
  EVAL_FLOOR_PROFILES,
  GUIDED_CAPABILITY_CLASSES,
  evalTpsMeetsFloor,
  normalizeExactModelPath,
  evaluateGuidedLayer2Policy,
  type GuidedCapabilityClass,
  type GuidedLayer2PolicyDecision,
  type GuidedLayer2PolicyInput,
  type EvalFloorProfile,
  type GuidedWinnerCandidate,
} from "../../engine/results/winnerPolicy.js";

export const CAPABILITY_CLASSES = GUIDED_CAPABILITY_CLASSES;
export type CapabilityClass = GuidedCapabilityClass;
export type CapabilityClassFilter = CapabilityClass | null;

export interface MultiModelTarget {
  contextTokens: number;
  parallelism: number;
  workloadKind: "kv-fill" | "prefill";
  targetTokens: number;
  targetTokensProvenance?: string;
  minimumObservedTokens: number;
  minimumObservedTokensProvenance?: string;
  primaryKvProfile: "f16" | "q8_0";
}

export interface MultiModelCampaignSpec {
  shallowArgs: string[];
  shallowLabel: string;
  shallowTrace?: TraceContext;
  modelFolder: string;
  capabilityClassFilter: CapabilityClassFilter;
  target: MultiModelTarget;
  evalFloorProfile: EvalFloorProfile;
  evalFloorTps: number;
  runs: number;
  vramUsageWarningPct: number | null;
  limitedPlacementTargetPolicy: LimitedPlacementTargetPolicy;
}

export interface MultiModelShortlistCandidate {
  capabilityClass: CapabilityClass;
  model: string;
  variant: string;
  modelPath: string;
  sourceRunConfigIds: string[];
  shallowResultIds: string[];
}

export interface MultiModelCapabilityGroup {
  capabilityClass: CapabilityClass;
  candidates: MultiModelShortlistCandidate[];
}

export type MultiModelShortlistReason =
  | "shortlist_ready"
  | "no_shallow_session"
  | "no_eligible_candidates"
  | "incomplete_capability_coverage";

export interface MultiModelShortlistDecision {
  status: "ready" | "no-candidates" | "incomplete";
  reason: MultiModelShortlistReason;
  benchSessionId: string | null;
  benchSessionStartedAt: string | null;
  groups: MultiModelCapabilityGroup[];
  issues: string[];
}

export interface MultiModelDeepStage {
  capabilityClass: CapabilityClass;
  candidate: MultiModelShortlistCandidate;
  args: string[];
  label: string;
}

export interface MultiModelShallowSessionCapture {
  status: "captured" | "missing" | "ambiguous";
  benchSessionId: string | null;
  benchSessionStartedAt: string | null;
  rows: Result[] | null;
  issue: string | null;
}

export interface MultiModelDeepSession {
  stage: MultiModelDeepStage;
  benchSessionId: string;
  benchSessionStartedAt: string;
  rows: Result[];
  policyCandidates: Array<GuidedWinnerCandidate<Result>>;
}

export interface MultiModelDeepSessionCapture {
  status: "captured" | "missing" | "ambiguous" | "invalid-policy";
  session: MultiModelDeepSession | null;
  issue: string | null;
}

export interface MultiModelLayer2Artifacts {
  input: GuidedLayer2PolicyInput;
  decision: GuidedLayer2PolicyDecision;
}

const TARGET_PROVENANCE = "guided-run-explicit";

function sessionKey(id: string, startedAt: string): string {
  return `${startedAt}\u0000${id}`;
}
function resultSessions(results: Result[]): Array<{
  key: string;
  id: string;
  startedAt: string;
  rows: Result[];
}> {
  const grouped = new Map<string, { id: string; startedAt: string; rows: Result[] }>();
  for (const row of results) {
    const id = nonEmptyString(row.bench_session_id);
    const startedAt = nonEmptyString(row.bench_session_started_at);
    if (!id || id === "unknown" || !startedAt) continue;

    const key = sessionKey(id, startedAt);
    const current = grouped.get(key);
    if (current) current.rows.push(row);
    else grouped.set(key, { id, startedAt, rows: [row] });
  }
  return [...grouped.entries()].map(([key, value]) => ({ key, ...value }));
}

export function multiModelResultSessionKeys(results: Result[]): string[] {
  return resultSessions(results).map((session) => session.key).sort();
}

/**
 * Capture the one result session created by the shallow stage. Historical
 * sessions are excluded using a snapshot taken immediately before the run.
 */
export function captureMultiModelShallowSession(
  results: Result[],
  existingSessionKeys: ReadonlySet<string>,
): MultiModelShallowSessionCapture {
  const matches = resultSessions(results)
    .filter((session) => !existingSessionKeys.has(session.key));
  if (matches.length === 0) {
    return {
      status: "missing",
      benchSessionId: null,
      benchSessionStartedAt: null,
      rows: null,
      issue: "The shallow scan completed without one new result session.",
    };
  }
  if (matches.length > 1) {
    return {
      status: "ambiguous",
      benchSessionId: null,
      benchSessionStartedAt: null,
      rows: null,
      issue: `${matches.length} new shallow result sessions were found; the campaign did not guess which one to use.`,
    };
  }
  const match = matches[0]!;
  return {
    status: "captured",
    benchSessionId: match.id,
    benchSessionStartedAt: match.startedAt,
    rows: match.rows,
    issue: null,
  };
}

/**
 * Capture the one result session created by a deep stage. Existing session
 * keys are supplied from immediately before the engine command, so stale
 * historical rows can never be mistaken for the just-completed candidate.
 */
function policyCandidatesForDeepSession(
  value: unknown,
  benchSessionId: string,
  benchSessionStartedAt: string,
  stage: MultiModelDeepStage,
): Array<GuidedWinnerCandidate<Result>> | null {
  if (!value || typeof value !== "object") return null;
  const decision = value as Record<string, unknown>;
  const persistedSession = decision.session && typeof decision.session === "object"
    ? decision.session as Record<string, unknown>
    : null;
  if (decision.category !== "best-balanced-config"
    || persistedSession?.bench_session_id !== benchSessionId
    || persistedSession?.bench_session_started_at !== benchSessionStartedAt
    || !Array.isArray(decision.candidates)) return null;

  const candidates: Array<GuidedWinnerCandidate<Result>> = [];
  for (const item of decision.candidates) {
    if (!item || typeof item !== "object") return null;
    const candidate = (item as Record<string, unknown>).candidate;
    if (!candidate || typeof candidate !== "object") return null;
    const linked = candidate as GuidedWinnerCandidate<Result>;
    if (!nonEmptyString(linked.runConfigId)
      || nonEmptyString(linked.model) !== stage.candidate.model
      || !linked.inventoryStatusByWorkload
      || typeof linked.inventoryStatusByWorkload !== "object"
      || !nonEmptyString(linked.inventoryStatusByWorkload.baseline)) return null;
    candidates.push(linked);
  }
  const ids = candidates.map((candidate) => candidate.runConfigId);
  return candidates.length > 0 && new Set(ids).size === ids.length ? candidates : null;
}

export function captureMultiModelDeepSession(
  results: Result[],
  existingSessionKeys: ReadonlySet<string>,
  stage: MultiModelDeepStage,
  localRecommendation: unknown,
): MultiModelDeepSessionCapture {
  const expectedPath = normalizeExactModelPath(stage.candidate.modelPath);
  if (!expectedPath) {
    return {
      status: "missing",
      session: null,
      issue: `${stage.candidate.model}: the exact model path is unavailable.`,
    };
  }
  const matches = resultSessions(results).filter((session) => {
    if (existingSessionKeys.has(session.key)) return false;
    const observedPaths = new Set(session.rows
      .map((row) => normalizeExactModelPath(row.model_path))
      .filter((path): path is string => path !== null));
    return observedPaths.size === 1 && observedPaths.has(expectedPath);
  });
  if (matches.length === 0) {
    return {
      status: "missing",
      session: null,
      issue: `${stage.candidate.model}: the deep run completed without one new exact result session.`,
    };
  }
  if (matches.length > 1) {
    return {
      status: "ambiguous",
      session: null,
      issue: `${stage.candidate.model}: ${matches.length} new exact result sessions were found; Layer 2 input was not guessed.`,
    };
  }
  const match = matches[0]!;
  const policyCandidates = policyCandidatesForDeepSession(
    localRecommendation,
    match.id,
    match.startedAt,
    stage,
  );
  if (!policyCandidates) {
    return {
      status: "invalid-policy",
      session: null,
      issue: `${stage.candidate.model}: the canonical optimize-model inventory decision is missing or does not match the deep session.`,
    };
  }
  return {
    status: "captured",
    issue: null,
    session: {
      stage,
      benchSessionId: match.id,
      benchSessionStartedAt: match.startedAt,
      rows: match.rows,
      policyCandidates,
    },
  };
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function capabilityClass(value: unknown): CapabilityClass | null {
  return typeof value === "string" && CAPABILITY_CLASSES.includes(value as CapabilityClass)
    ? value as CapabilityClass
    : null;
}

function latestSessionRows(results: Result[]): {
  id: string;
  startedAt: string;
  rows: Result[];
} | null {
  const dated = results.filter((row) => nonEmptyString(row.bench_session_started_at));
  if (dated.length === 0) return null;
  const startedAt = dated.reduce((latest, row) => {
    const current = nonEmptyString(row.bench_session_started_at)!;
    return current.localeCompare(latest) > 0 ? current : latest;
  }, "");
  const rows = dated.filter((row) => nonEmptyString(row.bench_session_started_at) === startedAt);
  const ids = new Set(rows.map((row) => nonEmptyString(row.bench_session_id)).filter(Boolean));
  if (ids.size !== 1) return null;
  return { id: [...ids][0]!, startedAt, rows };
}

function isShallowBaselineEvidence(row: Result): boolean {
  const workloadId = nonEmptyString(row.workload_id);
  const workloadKind = nonEmptyString(row.workload_kind);
  const role = nonEmptyString(row.row_role);
  const linkedFairControl = role === "fair_control" && nonEmptyString(row.fair_control_target_id) !== null;
  return (workloadId === "baseline" || (!workloadId && (!workloadKind || workloadKind === "baseline")))
    && (!role || role === "candidate" || linkedFairControl);
}

function normalizedKvProfile(row: Result): "f16" | "q8_0" | null {
  const explicit = nonEmptyString(row.target_primary_kv_profile) ?? nonEmptyString(row.placement_kv_profile);
  if (explicit === "f16" || explicit === "q8_0") return explicit;
  const k = nonEmptyString(row.requested_cache_type_k);
  const v = nonEmptyString(row.requested_cache_type_v);
  if (!k && !v) return "f16";
  if (k === "q8_0" && v === "q8_0") return "q8_0";
  if ((k === "f16" || !k) && (v === "f16" || !v)) return "f16";
  return null;
}

function matchesShallowTarget(row: Result, target: MultiModelTarget): boolean {
  const context = finiteNumber(row.target_context_tokens)
    ?? finiteNumber(row.requested_context_size)
    ?? finiteNumber(row.ctx_size);
  const parallel = finiteNumber(row.target_parallelism) ?? finiteNumber(row.requested_parallel);
  return context === target.contextTokens
    && parallel === target.parallelism
    && normalizedKvProfile(row) === target.primaryKvProfile;
}
function exactCandidateKey(row: Result): string | null {
  const path = normalizeExactModelPath(row.model_path);
  const variant = nonEmptyString(row.variant);
  if (!path || !variant) return null;
  return `${path}\u0000${variant.toLowerCase()}`;
}

/**
 * Convert one fresh shallow session into capability groups. Every exact model
 * with at least one successful baseline at the approved eval floor survives;
 * this adapter deliberately performs no ranking or per-class pruning.
 */
export function buildMultiModelShortlist(
  results: Result[],
  options: {
    evalFloorProfile: EvalFloorProfile;
    evalFloorTps: number;
    target: MultiModelTarget;
    capabilityClassFilter?: CapabilityClassFilter;
  },
): MultiModelShortlistDecision {
  const session = latestSessionRows(results);
  if (!session) {
    return {
      status: "incomplete",
      reason: "no_shallow_session",
      benchSessionId: null,
      benchSessionStartedAt: null,
      groups: [],
      issues: ["A unique shallow benchmark session could not be identified."],
    };
  }

  const baselineRows = session.rows.filter(isShallowBaselineEvidence);
  const floorEligibleRows = baselineRows.filter((row) => {
    const evalTps = finiteNumber(row.eval_tps);
    return row.ok && evalTps !== null
      && evalTpsMeetsFloor(evalTps, options.evalFloorTps, options.evalFloorProfile);
  });
  const issues: string[] = [];
  const eligibleByExactModel = new Map<string, Result[]>();

  for (const row of floorEligibleRows) {
    const key = exactCandidateKey(row);
    const cls = capabilityClass(row.capability_class);
    if (!key || !cls || cls === "unknown") {
      const label = nonEmptyString(row.model) ?? nonEmptyString(row.id) ?? "unknown row";
      issues.push(`${label}: eligible baseline is missing an exact model path, variant, or measured capability class.`);
      continue;
    }
    eligibleByExactModel.set(key, [...(eligibleByExactModel.get(key) ?? []), row]);
  }

  const byExactModel = new Map<string, Result[]>();
  for (const [key, linkedRows] of eligibleByExactModel) {
    const comparable = linkedRows.filter((row) => matchesShallowTarget(row, options.target));
    if (comparable.length === 0) {
      issues.push(`${nonEmptyString(linkedRows[0]?.model) ?? "unknown model"}: no shallow baseline matches target context, parallelism, and KV profile.`);
      continue;
    }
    byExactModel.set(key, comparable);
  }
  const grouped = new Map<CapabilityClass, MultiModelShortlistCandidate[]>();
  for (const linkedRows of byExactModel.values()) {
    const classes = new Set(linkedRows.map((row) => capabilityClass(row.capability_class)).filter(Boolean));
    if (classes.size !== 1) {
      issues.push(`${nonEmptyString(linkedRows[0]?.model) ?? "unknown model"}: shallow rows disagree on capability class.`);
      continue;
    }
    const cls = [...classes][0]!;
    if (options.capabilityClassFilter && cls !== options.capabilityClassFilter) continue;
    const first = linkedRows[0]!;
    const modelPath = nonEmptyString(first.model_path)!;
    const candidate: MultiModelShortlistCandidate = {
      capabilityClass: cls,
      model: nonEmptyString(first.model) ?? modelPath,
      variant: nonEmptyString(first.variant)!,
      modelPath,
      sourceRunConfigIds: [...new Set(linkedRows
        .map((row) => nonEmptyString(row.run_config_id))
        .filter((id): id is string => id !== null))].sort(),
      shallowResultIds: [...new Set(linkedRows
        .map((row) => nonEmptyString(row.id))
        .filter((id): id is string => id !== null))].sort(),
    };
    grouped.set(cls, [...(grouped.get(cls) ?? []), candidate]);
  }

  const groups = CAPABILITY_CLASSES
    .filter((cls) => grouped.has(cls))
    .map((cls) => ({
      capabilityClass: cls,
      candidates: grouped.get(cls)!.sort((left, right) =>
        left.model.localeCompare(right.model) || left.modelPath.localeCompare(right.modelPath)),
    }));

  if (issues.length > 0) {
    return {
      status: "incomplete",
      reason: "incomplete_capability_coverage",
      benchSessionId: session.id,
      benchSessionStartedAt: session.startedAt,
      groups,
      issues,
    };
  }
  if (groups.length === 0) {
    return {
      status: "no-candidates",
      reason: "no_eligible_candidates",
      benchSessionId: session.id,
      benchSessionStartedAt: session.startedAt,
      groups: [],
      issues: [],
    };
  }
  return {
    status: "ready",
    reason: "shortlist_ready",
    benchSessionId: session.id,
    benchSessionStartedAt: session.startedAt,
    groups,
    issues: [],
  };
}

function appendTargetArgs(args: string[], target: MultiModelTarget): void {
  const targetTokensProvenance = target.targetTokensProvenance ?? TARGET_PROVENANCE;
  const minimumObservedTokensProvenance = target.minimumObservedTokensProvenance ?? TARGET_PROVENANCE;
  args.push(
    "-BenchmarkScope", "optimize-model",
    "-TargetContextTokens", String(target.contextTokens),
    "-TargetContextProvenance", TARGET_PROVENANCE,
    "-TargetParallelism", String(target.parallelism),
    "-TargetParallelismProvenance", TARGET_PROVENANCE,
    "-TargetWorkloadKind", target.workloadKind,
    "-TargetTokens", String(target.targetTokens),
    "-TargetTokensProvenance", targetTokensProvenance,
    "-TargetMinimumObservedTokens", String(target.minimumObservedTokens),
    "-TargetMinimumObservedTokensProvenance", minimumObservedTokensProvenance,
    "-TargetPrimaryKvProfile", target.primaryKvProfile,
    "-TargetPrimaryKvProfileProvenance", TARGET_PROVENANCE,
  );
}

export function buildMultiModelDeepStages(
  shortlist: MultiModelShortlistDecision,
  campaign: Pick<MultiModelCampaignSpec,
    "modelFolder" | "target" | "evalFloorProfile" | "runs" | "vramUsageWarningPct" | "limitedPlacementTargetPolicy">,
): MultiModelDeepStage[] {
  if (shortlist.status !== "ready") return [];
  const stages: MultiModelDeepStage[] = [];
  for (const group of shortlist.groups) {
    for (const candidate of group.candidates) {
      const args = [
        "all",
        "-ScanPath", campaign.modelFolder,
        "-ModelPath", candidate.modelPath,
        "-DownloadRetention", "keep-all",
        "-FullSpeedCurve",
      ];
      appendTargetArgs(args, campaign.target);
      args.push("-LimitedPlacementTargets", campaign.limitedPlacementTargetPolicy);
      if (campaign.runs > 0) args.push("-Runs", String(campaign.runs));
      args.push(
        "-RecommendationCategory", "best-balanced-config",
        "-EvalFloorProfile", campaign.evalFloorProfile,
        "-Force",
      );
      if (typeof campaign.vramUsageWarningPct === "number" && Number.isFinite(campaign.vramUsageWarningPct)) {
        args.push("-VramUsageWarningPct", String(campaign.vramUsageWarningPct));
      }
      stages.push({
        capabilityClass: group.capabilityClass,
        candidate,
        args,
        label: `optimize ${candidate.model} [${group.capabilityClass}]`,
      });
    }
  }
  return stages;
}

export function buildMultiModelLayer2Artifacts(
  sessions: MultiModelDeepSession[],
  campaign: Pick<MultiModelCampaignSpec,
    "target" | "evalFloorProfile" | "evalFloorTps" | "capabilityClassFilter">,
): MultiModelLayer2Artifacts {
  if (sessions.length === 0) {
    throw new Error("Layer 2 input requires at least one captured deep session.");
  }
  const canonicalFloor = EVAL_FLOOR_PROFILES[campaign.evalFloorProfile];
  if (campaign.evalFloorTps !== canonicalFloor.evalFloorTps) {
    throw new Error(
      `The ${campaign.evalFloorProfile} floor must be ${canonicalFloor.evalFloorTps} tokens/s; received ${campaign.evalFloorTps}.`,
    );
  }

  const capturedPaths = new Set<string>();
  const candidates = sessions.flatMap((session) => {
    const path = normalizeExactModelPath(session.stage.candidate.modelPath);
    if (!path || capturedPaths.has(path)) {
      throw new Error(`${session.stage.candidate.model}: the deep-session model path is missing or duplicated.`);
    }
    capturedPaths.add(path);
    const exactRows = session.rows.filter((row) =>
      nonEmptyString(row.bench_session_id) === session.benchSessionId
      && nonEmptyString(row.bench_session_started_at) === session.benchSessionStartedAt
      && normalizeExactModelPath(row.model_path) === path);
    if (exactRows.length !== session.rows.length) {
      throw new Error(`${session.stage.candidate.model}: deep-session rows do not share exact session and model provenance.`);
    }
    if (session.policyCandidates.length === 0
      || session.policyCandidates.some((candidate) => candidate.model !== session.stage.candidate.model)) {
      throw new Error(`${session.stage.candidate.model}: canonical inventory candidates are missing or linked to another model.`);
    }
    const capability = session.policyCandidates.find((candidate) =>
      candidate.capabilitySource === "gguf-tensor-shapes"
      && typeof candidate.capabilityTotalParams === "number"
      && Number.isFinite(candidate.capabilityTotalParams));
    return session.policyCandidates.map((candidate) => ({
      ...candidate,
      capabilityTotalParams: candidate.capabilityTotalParams ?? capability?.capabilityTotalParams ?? null,
      capabilitySource: candidate.capabilitySource ?? capability?.capabilitySource ?? null,
    }));
  });
  const runConfigIds = candidates.map((candidate) => candidate.runConfigId);
  if (new Set(runConfigIds).size !== runConfigIds.length) {
    throw new Error("Deep sessions contain duplicate run_config_id values; Layer 2 input was not merged implicitly.");
  }

  const workloadId = `${campaign.target.workloadKind}:${campaign.target.targetTokens}`;
  const input: GuidedLayer2PolicyInput = {
    category: "best-balanced-model",
    constraints: {
      evalFloorTps: campaign.evalFloorTps,
      evalFloorProfile: campaign.evalFloorProfile,
      evalFloorProvenance: canonicalFloor.provenance,
      contextTokens: campaign.target.contextTokens,
      contextProvenance: TARGET_PROVENANCE,
      parallelism: campaign.target.parallelism,
      parallelismProvenance: TARGET_PROVENANCE,
      requiredWorkloads: [{
        id: workloadId,
        kind: campaign.target.workloadKind,
        targetTokens: campaign.target.targetTokens,
        provenance: campaign.target.targetTokensProvenance ?? TARGET_PROVENANCE,
        minimumObservedTokens: campaign.target.minimumObservedTokens,
        minimumObservedTokensProvenance:
          campaign.target.minimumObservedTokensProvenance ?? TARGET_PROVENANCE,
      }],
      rankingWorkloadId: workloadId,
      resourceConstraints: [],
    },
    candidates,
    capabilityClassFilter: campaign.capabilityClassFilter
      ? [campaign.capabilityClassFilter]
      : null,
  };
  return { input, decision: evaluateGuidedLayer2Policy(input) };
}

export function multiModelCandidateCount(shortlist: MultiModelShortlistDecision): number {
  return shortlist.groups.reduce((total, group) => total + group.candidates.length, 0);
}
