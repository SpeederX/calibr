// Single source of truth for every Layer 1 guided-winner category. Derive
// GuidedWinnerCategory from this array (instead of hand-listing the same
// literals twice) so a bridge/CLI-boundary guard can check membership
// without re-declaring the set. "best-balanced-model" (Layer 2) is
// deliberately excluded -- see evaluateGuidedLayer2Policy.
export const GUIDED_WINNER_CATEGORY_VALUES = [
  "fastest-usable-eval",
  "right-sized",
  "best-balanced-config",
  "best-long-context",
  "lowest-memory-usable-chat",
  "experimental-frontier",
] as const;

export type GuidedWinnerCategory = typeof GUIDED_WINNER_CATEGORY_VALUES[number];

export function isGuidedWinnerCategory(value: unknown): value is GuidedWinnerCategory {
  return typeof value === "string"
    && GUIDED_WINNER_CATEGORY_VALUES.includes(value as GuidedWinnerCategory);
}

export const GUIDED_CAPABILITY_CLASSES = [
  "micro",
  "small",
  "medium",
  "large",
  "xlarge",
  "frontier",
  "unknown",
] as const;

export type GuidedCapabilityClass = typeof GUIDED_CAPABILITY_CLASSES[number];

export function capabilityClassForTotalParamsB(paramsB: number | null): GuidedCapabilityClass {
  if (paramsB === null || !Number.isFinite(paramsB) || paramsB <= 0) return "unknown";
  if (paramsB < 3) return "micro";
  if (paramsB < 7) return "small";
  if (paramsB < 14) return "medium";
  if (paramsB < 35) return "large";
  if (paramsB < 70) return "xlarge";
  return "frontier";
}

export const EVAL_FLOOR_PROFILE_VALUES = [
  "crawl",
  "slow",
  "chat",
  "fast-chat",
  "coding-agent",
  "ultra-fast",
] as const;

export type EvalFloorProfile = typeof EVAL_FLOOR_PROFILE_VALUES[number];

export const EVAL_FLOOR_PROFILES: Readonly<Record<EvalFloorProfile, {
  evalFloorTps: number;
  unit: "tokens/s";
  provenance: "maintainer-approved-v1-absolute-constraint";
}>> = {
  crawl: {
    evalFloorTps: 0,
    unit: "tokens/s",
    provenance: "maintainer-approved-v1-absolute-constraint",
  },
  slow: {
    evalFloorTps: 3,
    unit: "tokens/s",
    provenance: "maintainer-approved-v1-absolute-constraint",
  },
  chat: {
    evalFloorTps: 7,
    unit: "tokens/s",
    provenance: "maintainer-approved-v1-absolute-constraint",
  },
  "fast-chat": {
    evalFloorTps: 15,
    unit: "tokens/s",
    provenance: "maintainer-approved-v1-absolute-constraint",
  },
  "coding-agent": {
    evalFloorTps: 40,
    unit: "tokens/s",
    provenance: "maintainer-approved-v1-absolute-constraint",
  },
  "ultra-fast": {
    evalFloorTps: 100,
    unit: "tokens/s",
    provenance: "maintainer-approved-v1-absolute-constraint",
  },
};

export function isEvalFloorProfile(value: unknown): value is EvalFloorProfile {
  return typeof value === "string"
    && EVAL_FLOOR_PROFILE_VALUES.includes(value as EvalFloorProfile);
}

export function evalTpsMeetsFloor(
  observedEvalTps: number,
  floor: number,
  profile: EvalFloorProfile | "custom",
): boolean {
  if (!Number.isFinite(observedEvalTps) || !Number.isFinite(floor)) return false;
  return profile === "crawl" ? observedEvalTps > 0 : observedEvalTps >= floor;
}

export interface WinnerPolicyResult {
  id?: string;
  run_config_id?: string | null;
  workload_id?: string | null;
  model?: string;
  variant?: string | null;
  model_path?: string | null;
  ok?: boolean;
  eval_tps?: number | null;
  gpu_power_peak_w?: number | null;
  shared_peak_mib?: number | null;
  vram_process_peak_mib?: number | null;
  vram_total_peak_mib?: number | null;
  vram_baseline_mib?: number | null;
  ram_used_peak_mib?: number | null;
  server_prefill_ms?: number | null;
  kv_fill_ms?: number | null;
  sweep?: string | null;
  fit_status?: string | null;
  fit_status_source?: string | null;
  vram_peak_mib?: number | null;
  ctx_size?: number | null;
  extra_args?: string | null;
  workload_kind?: string | null;
  conditional_kind?: string | null;
  conditional_source_id?: string | null;
  control_kind?: string | null;
  row_role?: string | null;
  fair_control_target_id?: string | null;
  measurement_confidence?: string | null;
  decode_usability?: string | null;
  kv_pressure?: string | null;
  kv_effective_residence?: string | null;
  requested_context_size?: number | null;
  requested_parallel?: number | null;
  requested_gpu_layers?: number | null;
  requested_n_cpu_moe?: number | null;
  requested_cache_type_k?: string | null;
  requested_cache_type_v?: string | null;
  prefill_target_tokens?: number | null;
  kv_fill_target_tokens?: number | null;
  workload_prompt_tokens?: number | null;
  kv_fill_cached_tokens?: number | null;
  headroom_mib?: number | null;
  failure?: {
    cause?: string | null;
    phase?: string | null;
    evidence?: string | null;
  } | null;
  failure_reason?: string | null;
  error?: string | null;
  bench_session_id?: string | null;
  bench_session_started_at?: string | null;
  target_fingerprint?: string | null;
  llama_server_version?: string | null;
  [key: string]: unknown;
}

export interface GuidedRequiredWorkload {
  id: string;
  kind: "prefill" | "kv-fill";
  targetTokens: number | null;
  provenance: string | null;
  minimumObservedTokens: number | null;
  minimumObservedTokensProvenance: string | null;
}

export interface GuidedAbsoluteResourceConstraint {
  id: string;
  workloadId: "baseline" | string;
  field: string;
  operator: ">=" | "<=" | "=";
  value: number | null;
  unit: string;
  provenance: string | null;
}

export interface GuidedWinnerConstraints {
  evalFloorTps: number | null;
  evalFloorProfile?: EvalFloorProfile | "custom" | null;
  evalFloorProvenance: string | null;
  contextTokens: number | null;
  contextProvenance: string | null;
  parallelism: number | null;
  parallelismProvenance: string | null;
  requiredWorkloads: GuidedRequiredWorkload[];
  rankingWorkloadId: string | null;
  resourceConstraints?: GuidedAbsoluteResourceConstraint[];
  contextFloorTokens?: number | null;
  contextFloorProvenance?: string | null;
}

export interface GuidedWinnerCandidate<T extends WinnerPolicyResult = WinnerPolicyResult> {
  runConfigId: string;
  model: string;
  capabilityTotalParams: number | null;
  capabilitySource: string | null;
  baseline: T | null;
  workloads: Record<string, T | null | undefined>;
  inventoryStatusByWorkload?: Record<string, "observed" | "failed" | "planned" | "skipped" | "missing">;
}

export type WorkloadObservationStatus = "observed" | "missing" | "failed" | "invalid" | "unconfirmed";

export interface GuidedWorkloadDecision<T extends WinnerPolicyResult = WinnerPolicyResult> {
  definition: GuidedRequiredWorkload;
  status: WorkloadObservationStatus;
  evalTps: number | null;
  observedTokens: number | null;
  result: T | null;
  failure: string | null;
}

export type GuidedBalancedAxisId =
  | "targetEvalTps"
  | "targetPreparationMs"
  | "attributableVramMib"
  | "ramUsedPeakMib"
  | "sharedClass";

export type GuidedBalancedSharedClass =
  | "below-material-shared"
  | "shared-allocated"
  | "pressure-evidence";

export interface GuidedBalancedAxes {
  targetEvalTps: number;
  targetPreparationMs: number;
  targetPreparationSource: "server_prefill_ms" | "kv_fill_ms";
  attributableVramMib: number;
  attributableVramSource: "vram_process_peak_mib" | "vram_total_peak_mib_minus_baseline";
  ramUsedPeakMib: number;
  sharedPeakMib: number;
  sharedClass: GuidedBalancedSharedClass;
}

export interface MemoryAxes {
  attributableVramMib: number;
  attributableVramSource: GuidedBalancedAxes["attributableVramSource"];
  ramUsedPeakMib: number;
  sharedPeakMib: number;
  sharedClass: GuidedBalancedSharedClass;
}

export interface GuidedBalancedTradeoff {
  againstRunConfigId: string;
  betterOn: GuidedBalancedAxisId[];
  worseOn: GuidedBalancedAxisId[];
  equalOn: GuidedBalancedAxisId[];
}

export type GuidedWinnerIneligibilityReason =
  | "run_config_id_missing"
  | "model_missing"
  | "capability_total_missing"
  | "capability_provenance_missing"
  | "capability_provenance_invalid"
  | "candidate_coverage_incomplete"
  | "baseline_missing"
  | "baseline_failed"
  | "baseline_invalid"
  | "baseline_eval_missing"
  | "baseline_below_eval_floor"
  | "baseline_eval_unusable"
  | "context_missing"
  | "context_mismatch"
  | "parallelism_missing"
  | "parallelism_mismatch"
  | "required_workload_missing"
  | "required_workload_failed"
  | "required_workload_invalid"
  | "required_workload_cache_unconfirmed"
  | "required_workload_eval_missing"
  | "required_workload_below_eval_floor"
  | "ranking_workload_unavailable"
  | "kv_profile_unknown"
  | "q4_requires_rescue_evidence"
  | "q4_primary_available"
  | "balanced_model_mismatch"
  | "balanced_target_identity_mismatch"
  | `balanced_metric_missing:${GuidedBalancedAxisId}`
  | `memory_metric_missing:${GuidedBalancedAxisId}`
  | `resource_constraint_missing:${string}`
  | `resource_constraint_failed:${string}`
  | "context_below_floor";

export interface GuidedWinnerEvidence {
  code:
    | "shared_allocation"
    | "baseline_shared_pressure"
    | "workload_shared_pressure"
    | "paging_correlated"
    | "headroom_observed"
    | "workload_failure"
    | "resource_constraint_observed";
  source: "baseline" | string;
  value: number | string | null;
  unit: string | null;
  detail: string | null;
}

export type WinnerKvProfile = "f16-bf16" | "q8" | "q4-rescue" | "unknown";

export interface GuidedWinnerCandidateDecision<T extends WinnerPolicyResult = WinnerPolicyResult> {
  candidate: GuidedWinnerCandidate<T>;
  eligible: boolean;
  ineligibilityReasons: GuidedWinnerIneligibilityReason[];
  baselineStatus: WorkloadObservationStatus;
  baselineEvalTps: number | null;
  workloads: GuidedWorkloadDecision<T>[];
  rankingEvalTps: number | null;
  capabilityTotalParams: number | null;
  capabilitySource: string | null;
  kvProfile: WinnerKvProfile;
  kvRank: number;
  rescueSourceKvIdentity: string | null;
  evidence: GuidedWinnerEvidence[];
  balancedAxes: GuidedBalancedAxes | null;
  memoryAxes: MemoryAxes | null;
  tradeoffs: GuidedBalancedTradeoff[];
  dominatedByRunConfigIds: string[];
}

export interface GuidedWinnerPolicyInput<T extends WinnerPolicyResult = WinnerPolicyResult> {
  category: GuidedWinnerCategory;
  constraints: GuidedWinnerConstraints;
  candidates: Array<GuidedWinnerCandidate<T>>;
}

export type GuidedConstraintError =
  | "eval_floor_missing"
  | "eval_floor_profile_missing"
  | "eval_floor_profile_mismatch"
  | "eval_floor_provenance_missing"
  | "context_missing"
  | "context_provenance_missing"
  | "parallelism_missing"
  | "parallelism_provenance_missing"
  | "required_workloads_missing"
  | "required_workload_invalid"
  | "required_workload_provenance_missing"
  | "required_workload_minimum_missing"
  | "required_workload_minimum_provenance_missing"
  | "ranking_workload_missing"
  | "ranking_workload_not_required"
  | "resource_constraint_invalid"
  | "resource_constraint_provenance_missing"
  | "resource_constraint_percentage_not_supported"
  | "resource_constraint_relative_not_supported"
  | "context_floor_invalid"
  | "context_floor_provenance_missing";

export interface GuidedWinnerPolicyDecision<T extends WinnerPolicyResult = WinnerPolicyResult> {
  status: "winner" | "no-winner" | "frontier-observed";
  reason:
    | "winner_selected"
    | "invalid_constraints"
    | "no_eligible_candidate"
    | "incomplete_candidate_coverage"
    | "incomplete_balanced_evidence"
    | "ambiguous_top_candidates"
    | "ambiguous_balanced_tradeoff"
    | "ambiguous_memory_tradeoff"
    | "frontier_observed";
  category: GuidedWinnerCategory;
  constraints: GuidedWinnerConstraints;
  constraintErrors: GuidedConstraintError[];
  winner: GuidedWinnerCandidateDecision<T> | null;
  candidates: Array<GuidedWinnerCandidateDecision<T>>;
  balancedFrontier: Array<GuidedWinnerCandidateDecision<T>>;
}

export interface GuidedLayer2PolicyInput<T extends WinnerPolicyResult = WinnerPolicyResult> {
  category: "best-balanced-model";
  constraints: GuidedWinnerConstraints;
  candidates: Array<GuidedWinnerCandidate<T>>;
  capabilityClassFilter?: GuidedCapabilityClass[] | null;
}

export type GuidedLayer2GroupReason =
  | "winner_model_selected"
  | "ambiguous_model_tradeoff"
  | "invalid_constraints"
  | "incomplete_candidate_coverage"
  | "incomplete_balanced_evidence"
  | "target_identity_mismatch"
  | "capability_unavailable"
  | "no_eligible_candidate"
  | "no_candidates";

export type GuidedLayer2ModelEvidenceIssue =
  | "exact_model_identity_missing"
  | "exact_model_identity_mismatch"
  | "capability_metadata_inconsistent";

export interface GuidedLayer2ModelFrontier<T extends WinnerPolicyResult = WinnerPolicyResult> {
  exactModelId: string;
  model: string;
  variant: string | null;
  modelPath: string | null;
  capabilityClass: GuidedCapabilityClass;
  capabilityTotalParams: number | null;
  capabilitySource: string | null;
  evidenceIssues: GuidedLayer2ModelEvidenceIssue[];
  candidateCount: number;
  localDecision: GuidedWinnerPolicyDecision<T>;
  primaryKvIdentities: string[];
  targetKvIdentities: string[];
  frontier: Array<GuidedWinnerCandidateDecision<T>>;
}

export interface GuidedLayer2CapabilityGroupDecision<T extends WinnerPolicyResult = WinnerPolicyResult> {
  capabilityClass: GuidedCapabilityClass;
  status: "winner" | "no-winner";
  reason: GuidedLayer2GroupReason;
  candidateCount: number;
  modelCount: number;
  winnerModel: string | null;
  winnerVariant: string | null;
  winnerModelPath: string | null;
  winnerExactModelId: string | null;
  primaryKvIdentities: string[];
  targetKvIdentities: string[];
  modelFrontiers: Array<GuidedLayer2ModelFrontier<T>>;
  evaluatedCandidates: Array<GuidedWinnerCandidateDecision<T>>;
  frontier: Array<GuidedWinnerCandidateDecision<T>>;
}

export interface GuidedLayer2PolicyDecision<T extends WinnerPolicyResult = WinnerPolicyResult> {
  category: "best-balanced-model";
  grouping: "capability-class";
  status: "evaluated" | "invalid";
  reason: "capability_groups_evaluated" | "invalid_constraints";
  constraints: GuidedWinnerConstraints;
  constraintErrors: GuidedConstraintError[];
  capabilityClassFilter: GuidedCapabilityClass[] | null;
  availableCapabilityClasses: GuidedCapabilityClass[];
  groups: Array<GuidedLayer2CapabilityGroupDecision<T>>;
}

const SHARED_ALLOCATION_EVIDENCE_MIB = 500;
const SHARED_PRESSURE_EVIDENCE_MIB = 1024;

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function optionalFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveInteger(value: unknown): number | null {
  const number = optionalFiniteNumber(value);
  return number !== null && number > 0 && Number.isInteger(number) ? number : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function normalizeExactModelPath(value: unknown): string | null {
  const path = nonEmpty(value);
  if (!path) return null;
  const slashNormalized = path.replaceAll("\\", "/");
  const isUnc = slashNormalized.startsWith("//");
  const collapsed = isUnc
    ? "//" + slashNormalized.slice(2).replace(/\/{2,}/g, "/")
    : slashNormalized.replace(/\/{2,}/g, "/");
  const isWindowsDrive = /^[a-z]:($|\/)/i.test(collapsed);
  return isWindowsDrive || isUnc ? collapsed.toLowerCase() : collapsed;
}

function normalizedVariant(value: unknown): string | null {
  const variant = nonEmpty(value);
  return variant ? variant.toLowerCase() : null;
}

export function validateGuidedWinnerConstraints(constraints: GuidedWinnerConstraints): GuidedConstraintError[] {
  const errors = new Set<GuidedConstraintError>();
  const floor = optionalFiniteNumber(constraints.evalFloorTps);
  const profile = constraints.evalFloorProfile;
  if (floor === null || floor < 0 || (floor === 0 && profile !== "crawl")) errors.add("eval_floor_missing");
  if (profile !== "custom" && !isEvalFloorProfile(profile)) {
    errors.add("eval_floor_profile_missing");
  } else if (profile !== "custom" && floor !== null && floor !== EVAL_FLOOR_PROFILES[profile].evalFloorTps) {
    errors.add("eval_floor_profile_mismatch");
  }
  if (!nonEmpty(constraints.evalFloorProvenance)) errors.add("eval_floor_provenance_missing");
  if (positiveInteger(constraints.contextTokens) === null) errors.add("context_missing");
  if (!nonEmpty(constraints.contextProvenance)) errors.add("context_provenance_missing");
  if (positiveInteger(constraints.parallelism) === null) errors.add("parallelism_missing");
  if (!nonEmpty(constraints.parallelismProvenance)) errors.add("parallelism_provenance_missing");

  const required = Array.isArray(constraints.requiredWorkloads) ? constraints.requiredWorkloads : [];
  if (required.length === 0) errors.add("required_workloads_missing");
  const ids = new Set<string>();
  for (const workload of required) {
    const id = nonEmpty(workload?.id);
    if (!id || ids.has(id) || (workload.kind !== "prefill" && workload.kind !== "kv-fill")
      || positiveInteger(workload.targetTokens) === null) {
      errors.add("required_workload_invalid");
    }
    if (id) ids.add(id);
    if (!nonEmpty(workload?.provenance)) errors.add("required_workload_provenance_missing");
    const minimumObservedTokens = positiveInteger(workload?.minimumObservedTokens);
    if (minimumObservedTokens === null || (positiveInteger(workload?.targetTokens) ?? 0) < minimumObservedTokens) {
      errors.add("required_workload_minimum_missing");
    }
    if (!nonEmpty(workload?.minimumObservedTokensProvenance)) {
      errors.add("required_workload_minimum_provenance_missing");
    }
  }

  const rankingWorkloadId = nonEmpty(constraints.rankingWorkloadId);
  if (!rankingWorkloadId) errors.add("ranking_workload_missing");
  else if (!ids.has(rankingWorkloadId)) errors.add("ranking_workload_not_required");

  for (const resource of constraints.resourceConstraints ?? []) {
    const validOperator = resource.operator === ">=" || resource.operator === "<=" || resource.operator === "=";
    const validWorkload = resource.workloadId === "baseline" || ids.has(resource.workloadId);
    if (!nonEmpty(resource.id) || !nonEmpty(resource.field) || !validOperator || !validWorkload
      || optionalFiniteNumber(resource.value) === null || !nonEmpty(resource.unit)) {
      errors.add("resource_constraint_invalid");
    }
    if (!nonEmpty(resource.provenance)) errors.add("resource_constraint_provenance_missing");
    if (/%|percent|pct/i.test(String(resource.unit ?? "")) || /(?:^|_)pct(?:_|$)/i.test(String(resource.field ?? ""))) {
      errors.add("resource_constraint_percentage_not_supported");
    }
    if (/(?:^|_)(?:ratio|fraction|saturation)(?:_|$)/i.test(String(resource.field ?? ""))
      || /^(?:ratio|fraction|normalized|0\.\.1)$/i.test(String(resource.unit ?? "").trim())) {
      errors.add("resource_constraint_relative_not_supported");
    }
  }

  const contextFloorTokens = optionalFiniteNumber(constraints.contextFloorTokens);
  if (contextFloorTokens !== null) {
    if (contextFloorTokens <= 0 || !Number.isInteger(contextFloorTokens)) {
      errors.add("context_floor_invalid");
    }
    if (!nonEmpty(constraints.contextFloorProvenance)) {
      errors.add("context_floor_provenance_missing");
    }
  }

  return [...errors];
}

function resultFailure(result: WinnerPolicyResult | null): string | null {
  if (!result) return null;
  const structuredCause = nonEmpty(result.failure?.cause);
  const explicitReason = nonEmpty(result.failure_reason);
  const error = nonEmpty(result.error);
  if (result.ok === false) return structuredCause || explicitReason || error || "workload_failed";
  if (structuredCause) return structuredCause;
  if (error && /cudaMalloc|out of memory|failed to allocate/i.test(error)) return error;
  if (String(result.kv_pressure ?? "").trim().toLowerCase() === "allocation-failed") {
    return "kv_allocation_failed";
  }
  return null;
}

function resultContext(result: WinnerPolicyResult | null): number | null {
  if (!result) return null;
  const explicit = positiveInteger(result.requested_context_size);
  return explicit ?? positiveInteger(ctxValue(result));
}

function resultParallelism(result: WinnerPolicyResult | null): number | null {
  if (!result) return null;
  const explicit = positiveInteger(result.requested_parallel);
  if (explicit !== null) return explicit;
  const match = String(result.extra_args ?? "").match(/(?:^|\s)(?:--parallel|-np)\s+(\d+)/);
  return match ? positiveInteger(Number.parseInt(match[1], 10)) : null;
}

function resultGpuLayers(result: WinnerPolicyResult | null): number | null {
  if (!result) return null;
  const explicit = optionalFiniteNumber(result.requested_gpu_layers);
  if (explicit !== null && explicit >= 0 && Number.isInteger(explicit)) return explicit;
  const match = String(result.extra_args ?? "").match(/(?:^|\s)(?:--gpu-layers|-ngl)\s+(\d+)/);
  return match ? optionalFiniteNumber(Number.parseInt(match[1], 10)) : null;
}

function resultCpuMoeLayers(result: WinnerPolicyResult | null): number | null {
  if (!result) return null;
  const explicit = optionalFiniteNumber(result.requested_n_cpu_moe);
  if (explicit !== null && explicit >= 0 && Number.isInteger(explicit)) return explicit;
  const match = String(result.extra_args ?? "").match(/(?:^|\s)(?:--n-cpu-moe|-ncmoe)\s+(\d+)/);
  return match ? optionalFiniteNumber(Number.parseInt(match[1], 10)) : null;
}

function resultKvType(result: WinnerPolicyResult, side: "k" | "v"): string {
  const explicit = side === "k" ? result.requested_cache_type_k : result.requested_cache_type_v;
  if (nonEmpty(explicit)) return String(explicit).trim().toLowerCase();
  const pattern = side === "k"
    ? /(?:^|\s)(?:--cache-type-k|-ctk)\s+(\S+)/
    : /(?:^|\s)(?:--cache-type-v|-ctv)\s+(\S+)/;
  return String(result.extra_args ?? "").match(pattern)?.[1]?.toLowerCase() ?? "";
}

export function guidedKvProfile(result: WinnerPolicyResult | null): { profile: WinnerKvProfile; rank: number } {
  if (!result) return { profile: "unknown", rank: 0 };
  const classify = (value: string): WinnerKvProfile => {
    if (!value || value === "f16" || value === "bf16") return "f16-bf16";
    if (/^q8(?:_|$)/.test(value)) return "q8";
    if (/^q4(?:_|$)/.test(value)) return "q4-rescue";
    return "unknown";
  };
  const profiles = [classify(resultKvType(result, "k")), classify(resultKvType(result, "v"))];
  if (profiles.includes("unknown")) return { profile: "unknown", rank: 0 };
  if (profiles.includes("q4-rescue")) return { profile: "q4-rescue", rank: 1 };
  if (profiles.includes("q8")) return { profile: "q8", rank: 2 };
  return { profile: "f16-bf16", rank: 3 };
}

function workloadTargetTokens(result: WinnerPolicyResult, kind: GuidedRequiredWorkload["kind"]): number | null {
  return kind === "prefill"
    ? positiveInteger(result.prefill_target_tokens)
    : positiveInteger(result.kv_fill_target_tokens);
}

function workloadObservedTokens(result: WinnerPolicyResult, kind: GuidedRequiredWorkload["kind"]): number | null {
  return kind === "prefill"
    ? positiveInteger(result.workload_prompt_tokens)
    : positiveInteger(result.kv_fill_cached_tokens);
}

function observeRequiredWorkload<T extends WinnerPolicyResult>(
  candidate: GuidedWinnerCandidate<T>,
  definition: GuidedRequiredWorkload,
): GuidedWorkloadDecision<T> {
  const row = candidate.workloads[definition.id] ?? null;
  if (!row) {
    return { definition, status: "missing", evalTps: null, observedTokens: null, result: null, failure: null };
  }
  const failure = resultFailure(row);
  if (failure) {
    return {
      definition,
      status: "failed",
      evalTps: optionalFiniteNumber(row.eval_tps),
      observedTokens: workloadObservedTokens(row, definition.kind),
      result: row,
      failure,
    };
  }
  const expectedTokens = positiveInteger(definition.targetTokens);
  const minimumObservedTokens = positiveInteger(definition.minimumObservedTokens);
  const observedTokens = workloadObservedTokens(row, definition.kind);
  const valid = row.ok === true
    && row.workload_kind === definition.kind
    && expectedTokens !== null
    && workloadTargetTokens(row, definition.kind) === expectedTokens;
  if (valid && (minimumObservedTokens === null || observedTokens === null || observedTokens < minimumObservedTokens)) {
    return {
      definition,
      status: "unconfirmed",
      evalTps: optionalFiniteNumber(row.eval_tps),
      observedTokens,
      result: row,
      failure: null,
    };
  }
  return {
    definition,
    status: valid ? "observed" : "invalid",
    evalTps: optionalFiniteNumber(row.eval_tps),
    observedTokens,
    result: row,
    failure: null,
  };
}

const BALANCED_AXIS_IDS: readonly GuidedBalancedAxisId[] = [
  "targetEvalTps",
  "targetPreparationMs",
  "attributableVramMib",
  "ramUsedPeakMib",
  "sharedClass",
];

const MEMORY_AXIS_IDS: readonly GuidedBalancedAxisId[] = [
  "attributableVramMib",
  "ramUsedPeakMib",
  "sharedClass",
];

function sharedClassForPeak(sharedPeakMib: number): GuidedBalancedSharedClass {
  if (sharedPeakMib < SHARED_ALLOCATION_EVIDENCE_MIB) return "below-material-shared";
  if (sharedPeakMib < SHARED_PRESSURE_EVIDENCE_MIB) return "shared-allocated";
  return "pressure-evidence";
}

function balancedSharedClassRank(value: GuidedBalancedSharedClass): number {
  if (value === "below-material-shared") return 0;
  if (value === "shared-allocated") return 1;
  return 2;
}

function balancedAxesForWorkload<T extends WinnerPolicyResult>(
  workload: GuidedWorkloadDecision<T> | null,
): { axes: GuidedBalancedAxes | null; missing: GuidedBalancedAxisId[] } {
  const row = workload?.status === "observed" ? workload.result : null;
  if (!row || !workload) return { axes: null, missing: [...BALANCED_AXIS_IDS] };

  const missing: GuidedBalancedAxisId[] = [];
  const targetEvalTps = optionalFiniteNumber(workload.evalTps);
  if (targetEvalTps === null || targetEvalTps < 0) missing.push("targetEvalTps");

  const targetPreparationSource = workload.definition.kind === "prefill"
    ? "server_prefill_ms"
    : "kv_fill_ms";
  const targetPreparationMs = optionalFiniteNumber(row[targetPreparationSource]);
  if (targetPreparationMs === null || targetPreparationMs < 0) missing.push("targetPreparationMs");

  const processVram = optionalFiniteNumber(row.vram_process_peak_mib);
  const totalVram = optionalFiniteNumber(row.vram_total_peak_mib);
  const baselineVram = optionalFiniteNumber(row.vram_baseline_mib);
  let attributableVramMib: number | null = null;
  let attributableVramSource: GuidedBalancedAxes["attributableVramSource"] | null = null;
  if (processVram !== null && processVram >= 0) {
    attributableVramMib = processVram;
    attributableVramSource = "vram_process_peak_mib";
  } else if (totalVram !== null && totalVram >= 0 && baselineVram !== null && baselineVram >= 0) {
    attributableVramMib = Math.max(0, totalVram - baselineVram);
    attributableVramSource = "vram_total_peak_mib_minus_baseline";
  } else {
    missing.push("attributableVramMib");
  }

  const ramUsedPeakMib = optionalFiniteNumber(row.ram_used_peak_mib);
  if (ramUsedPeakMib === null || ramUsedPeakMib < 0) missing.push("ramUsedPeakMib");
  const sharedPeakMib = optionalFiniteNumber(row.shared_peak_mib);
  if (sharedPeakMib === null || sharedPeakMib < 0) missing.push("sharedClass");

  if (missing.length > 0 || targetEvalTps === null || targetPreparationMs === null
    || attributableVramMib === null || attributableVramSource === null
    || ramUsedPeakMib === null || sharedPeakMib === null) {
    return { axes: null, missing };
  }
  return {
    axes: {
      targetEvalTps,
      targetPreparationMs,
      targetPreparationSource,
      attributableVramMib,
      attributableVramSource,
      ramUsedPeakMib,
      sharedPeakMib,
      sharedClass: sharedClassForPeak(sharedPeakMib),
    },
    missing: [],
  };
}

function memoryAxesForWorkload<T extends WinnerPolicyResult>(
  workload: GuidedWorkloadDecision<T> | null,
): { axes: MemoryAxes | null; missing: GuidedBalancedAxisId[] } {
  const row = workload?.status === "observed" ? workload.result : null;
  if (!row || !workload) return { axes: null, missing: [...MEMORY_AXIS_IDS] };

  const missing: GuidedBalancedAxisId[] = [];
  const processVram = optionalFiniteNumber(row.vram_process_peak_mib);
  const totalVram = optionalFiniteNumber(row.vram_total_peak_mib);
  const baselineVram = optionalFiniteNumber(row.vram_baseline_mib);
  let attributableVramMib: number | null = null;
  let attributableVramSource: GuidedBalancedAxes["attributableVramSource"] | null = null;
  if (processVram !== null && processVram >= 0) {
    attributableVramMib = processVram;
    attributableVramSource = "vram_process_peak_mib";
  } else if (totalVram !== null && totalVram >= 0 && baselineVram !== null && baselineVram >= 0) {
    attributableVramMib = Math.max(0, totalVram - baselineVram);
    attributableVramSource = "vram_total_peak_mib_minus_baseline";
  } else {
    missing.push("attributableVramMib");
  }

  const ramUsedPeakMib = optionalFiniteNumber(row.ram_used_peak_mib);
  if (ramUsedPeakMib === null || ramUsedPeakMib < 0) missing.push("ramUsedPeakMib");
  const sharedPeakMib = optionalFiniteNumber(row.shared_peak_mib);
  if (sharedPeakMib === null || sharedPeakMib < 0) missing.push("sharedClass");

  if (missing.length > 0 || attributableVramMib === null || attributableVramSource === null
    || ramUsedPeakMib === null || sharedPeakMib === null) {
    return { axes: null, missing };
  }
  return {
    axes: {
      attributableVramMib,
      attributableVramSource,
      ramUsedPeakMib,
      sharedPeakMib,
      sharedClass: sharedClassForPeak(sharedPeakMib),
    },
    missing: [],
  };
}

function normalizedKvIdentity(result: WinnerPolicyResult | null): string {
  if (!result) return "";
  const normalize = (value: string): string => !value || value === "f16" ? "f16" : value;
  return `${normalize(resultKvType(result, "k"))}/${normalize(resultKvType(result, "v"))}`;
}

function balancedTargetMatchesBaseline<T extends WinnerPolicyResult>(
  candidate: GuidedWinnerCandidate<T>,
  target: T | null,
): boolean {
  const baseline = candidate.baseline;
  if (!baseline || !target) return false;
  if (normalizedKvIdentity(baseline) !== normalizedKvIdentity(target)) return false;
  const baselinePath = normalizeExactModelPath(baseline.model_path);
  const targetPath = normalizeExactModelPath(target.model_path);
  if (!baselinePath || !targetPath || baselinePath !== targetPath) return false;
  if (normalizedVariant(baseline.variant) !== normalizedVariant(target.variant)) return false;
  const targetModel = nonEmpty(target.model);
  if (targetModel && targetModel !== candidate.model) return false;
  const baselineGpuLayers = resultGpuLayers(baseline);
  const targetGpuLayers = resultGpuLayers(target);
  if (baselineGpuLayers !== targetGpuLayers) return false;
  const baselineCpuMoeLayers = resultCpuMoeLayers(baseline);
  const targetCpuMoeLayers = resultCpuMoeLayers(target);
  return baselineCpuMoeLayers === targetCpuMoeLayers;
}

function addResultEvidence(
  out: GuidedWinnerEvidence[],
  result: WinnerPolicyResult | null,
  source: "baseline" | string,
): void {
  if (!result) return;
  const shared = optionalFiniteNumber(result.shared_peak_mib);
  if (shared !== null && shared >= SHARED_ALLOCATION_EVIDENCE_MIB) {
    out.push({
      code: "shared_allocation",
      source,
      value: shared,
      unit: "MiB",
      detail: "Material shared allocation is retained as neutral evidence and is not an autonomous veto.",
    });
  }
  if (shared !== null && shared >= SHARED_PRESSURE_EVIDENCE_MIB) {
    out.push({
      code: source === "baseline" ? "baseline_shared_pressure" : "workload_shared_pressure",
      source,
      value: shared,
      unit: "MiB",
      detail: source === "baseline"
        ? "Baseline shared allocation is pressure/spill-risk evidence and requires target-workload confirmation."
        : "Target-workload shared allocation is evidence, not an autonomous safety failure.",
    });
  }
  const headroom = optionalFiniteNumber(result.headroom_mib);
  if (headroom !== null) {
    out.push({
      code: "headroom_observed",
      source,
      value: headroom,
      unit: "MiB",
      detail: "Observed headroom is retained as evidence and is not an autonomous veto.",
    });
  }
  if (String(result.kv_pressure ?? "").trim().toLowerCase() === "paging-correlated") {
    out.push({
      code: "paging_correlated",
      source,
      value: "paging-correlated",
      unit: "label",
      detail: "Paging correlation is measured evidence; the explicit absolute constraints remain authoritative.",
    });
  }
  const failure = resultFailure(result);
  if (failure) {
    out.push({
      code: "workload_failure",
      source,
      value: failure,
      unit: "label",
      detail: nonEmpty(result.failure?.evidence),
    });
  }
}

function constraintPassed(observed: number, constraint: GuidedAbsoluteResourceConstraint): boolean {
  const expected = constraint.value as number;
  if (constraint.operator === ">=") return observed >= expected;
  if (constraint.operator === "<=") return observed <= expected;
  return observed === expected;
}

// Per-category eligibility switches used by evaluateGuidedWinnerCandidate.
// Table-driven because each is a single boolean read at one call site; the
// category's actual ranking/aggregation behavior (below) stays branched where
// the three categories are not just different flags but different algorithms.
interface CategoryEligibilityRules {
  requiresCapabilityMetadata: boolean;
  requiresKnownKvProfile: boolean;
  requiresBalancedEvidence: boolean;
  requiresMemoryEvidence: boolean;
}

const CATEGORY_ELIGIBILITY_RULES: Readonly<Record<GuidedWinnerCategory, CategoryEligibilityRules>> = {
  "fastest-usable-eval": {
    requiresCapabilityMetadata: false,
    requiresKnownKvProfile: false,
    requiresBalancedEvidence: false,
    requiresMemoryEvidence: false,
  },
  "right-sized": {
    requiresCapabilityMetadata: true,
    requiresKnownKvProfile: true,
    requiresBalancedEvidence: false,
    requiresMemoryEvidence: false,
  },
  "best-balanced-config": {
    requiresCapabilityMetadata: false,
    requiresKnownKvProfile: true,
    requiresBalancedEvidence: true,
    requiresMemoryEvidence: false,
  },
  "best-long-context": {
    // Everything fastest-usable-eval requires today, unchanged: candidate
    // role, baseline+target coverage, eval floor, and q4 rescue rules. The
    // ranking axis is validated context, not capability or KV profile.
    requiresCapabilityMetadata: false,
    requiresKnownKvProfile: false,
    requiresBalancedEvidence: false,
    requiresMemoryEvidence: false,
  },
  "lowest-memory-usable-chat": {
    requiresCapabilityMetadata: false,
    requiresKnownKvProfile: false,
    requiresBalancedEvidence: false,
    requiresMemoryEvidence: true,
  },
  "experimental-frontier": {
    requiresCapabilityMetadata: true,
    requiresKnownKvProfile: false,
    requiresBalancedEvidence: false,
    requiresMemoryEvidence: false,
  },
};

export function evaluateGuidedWinnerCandidate<T extends WinnerPolicyResult>(
  candidate: GuidedWinnerCandidate<T>,
  constraints: GuidedWinnerConstraints,
  category: GuidedWinnerCategory,
): GuidedWinnerCandidateDecision<T> {
  const reasons = new Set<GuidedWinnerIneligibilityReason>();
  const evidence: GuidedWinnerEvidence[] = [];
  const floor = optionalFiniteNumber(constraints.evalFloorTps);
  const profile = constraints.evalFloorProfile;
  const expectedContext = positiveInteger(constraints.contextTokens);
  const expectedParallelism = positiveInteger(constraints.parallelism);
  const baseline = candidate.baseline;
  const baselineFailure = resultFailure(baseline);
  let baselineStatus: WorkloadObservationStatus = "observed";

  if (Object.values(candidate.inventoryStatusByWorkload ?? {}).some((status) =>
    status !== "observed" && status !== "failed")) {
    reasons.add("candidate_coverage_incomplete");
  }

  if (!nonEmpty(candidate.runConfigId)) reasons.add("run_config_id_missing");
  if (!nonEmpty(candidate.model)) reasons.add("model_missing");
  const capabilityTotalParams = optionalFiniteNumber(candidate.capabilityTotalParams);
  const capabilitySource = nonEmpty(candidate.capabilitySource);
  if (CATEGORY_ELIGIBILITY_RULES[category].requiresCapabilityMetadata) {
    if (capabilityTotalParams === null || capabilityTotalParams <= 0) reasons.add("capability_total_missing");
    if (!capabilitySource) reasons.add("capability_provenance_missing");
    else if (capabilitySource !== "gguf-tensor-shapes") reasons.add("capability_provenance_invalid");
  }

  if (!baseline) {
    baselineStatus = "missing";
    reasons.add("baseline_missing");
  } else if (baselineFailure) {
    baselineStatus = "failed";
    reasons.add("baseline_failed");
  } else if (baseline.ok !== true || String(baseline.workload_kind ?? "baseline") !== "baseline"
    || rowRole(baseline) !== "candidate") {
    baselineStatus = "invalid";
    reasons.add("baseline_invalid");
  }

  const baselineEvalTps = optionalFiniteNumber(baseline?.eval_tps);
  if (baselineStatus === "observed") {
    if (baselineEvalTps === null) reasons.add("baseline_eval_missing");
    else if (floor !== null && profile && !evalTpsMeetsFloor(baselineEvalTps, floor, profile)) {
      reasons.add("baseline_below_eval_floor");
    }
  }

  const requiredWorkloads = Array.isArray(constraints.requiredWorkloads) ? constraints.requiredWorkloads : [];
  const workloadDecisions = requiredWorkloads.map((definition) =>
    observeRequiredWorkload(candidate, definition));
  for (const workload of workloadDecisions) {
    if (workload.status === "missing") reasons.add("required_workload_missing");
    else if (workload.status === "failed") reasons.add("required_workload_failed");
    else if (workload.status === "invalid") reasons.add("required_workload_invalid");
    else if (workload.status === "unconfirmed") reasons.add("required_workload_cache_unconfirmed");
    else if (workload.evalTps === null) reasons.add("required_workload_eval_missing");
    else if (floor !== null && profile && !evalTpsMeetsFloor(workload.evalTps, floor, profile)) {
      reasons.add("required_workload_below_eval_floor");
    }
  }

  const rows = [
    { id: "baseline", result: baseline },
    ...workloadDecisions.map((workload) => ({ id: workload.definition.id, result: workload.result })),
  ];
  for (const { result } of rows) {
    if (!result) continue;
    const observedContext = resultContext(result);
    if (observedContext === null) reasons.add("context_missing");
    else if (expectedContext !== null && observedContext !== expectedContext) reasons.add("context_mismatch");
    const observedParallelism = resultParallelism(result);
    if (observedParallelism === null) reasons.add("parallelism_missing");
    else if (expectedParallelism !== null && observedParallelism !== expectedParallelism) reasons.add("parallelism_mismatch");
  }

  const contextFloor = optionalFiniteNumber(constraints.contextFloorTokens);
  if (contextFloor !== null && contextFloor > 0) {
    for (const { result } of rows) {
      if (!result) continue;
      const observedContext = resultContext(result);
      if (observedContext !== null && observedContext < contextFloor) {
        reasons.add("context_below_floor");
        break;
      }
    }
  }

  const rankingWorkloadId = nonEmpty(constraints.rankingWorkloadId);
  const rankingWorkload = workloadDecisions.find((workload) => workload.definition.id === rankingWorkloadId) ?? null;
  const rankingEvalTps = rankingWorkload?.status === "observed" ? rankingWorkload.evalTps : null;
  if (rankingEvalTps === null) reasons.add("ranking_workload_unavailable");
  const kv = guidedKvProfile(rankingWorkload?.result ?? baseline);
  if (CATEGORY_ELIGIBILITY_RULES[category].requiresKnownKvProfile && kv.profile === "unknown") {
    reasons.add("kv_profile_unknown");
  }
  addResultEvidence(evidence, baseline, "baseline");
  for (const workload of workloadDecisions) {
    addResultEvidence(evidence, workload.result, workload.definition.id);
  }

  for (const resource of constraints.resourceConstraints ?? []) {
    const row = resource.workloadId === "baseline"
      ? baseline
      : candidate.workloads[resource.workloadId] ?? null;
    const observed = row ? optionalFiniteNumber(row[resource.field]) : null;
    if (observed === null) {
      reasons.add(`resource_constraint_missing:${resource.id}`);
      continue;
    }
    evidence.push({
      code: "resource_constraint_observed",
      source: resource.workloadId,
      value: observed,
      unit: resource.unit,
      detail: `${resource.field} ${resource.operator} ${String(resource.value)}`,
    });
    if (!constraintPassed(observed, resource)) {
      reasons.add(`resource_constraint_failed:${resource.id}`);
    }
  }

  const balancedObservation = CATEGORY_ELIGIBILITY_RULES[category].requiresBalancedEvidence
    ? balancedAxesForWorkload(rankingWorkload)
    : { axes: null, missing: [] as GuidedBalancedAxisId[] };
  if (CATEGORY_ELIGIBILITY_RULES[category].requiresBalancedEvidence && reasons.size === 0) {
    for (const axis of balancedObservation.missing) reasons.add(`balanced_metric_missing:${axis}`);
    if (balancedObservation.missing.length === 0
      && !balancedTargetMatchesBaseline(candidate, rankingWorkload?.result ?? null)) {
      reasons.add("balanced_target_identity_mismatch");
    }
  }

  const memoryObservation = CATEGORY_ELIGIBILITY_RULES[category].requiresMemoryEvidence
    ? memoryAxesForWorkload(rankingWorkload)
    : { axes: null as MemoryAxes | null, missing: [] as GuidedBalancedAxisId[] };
  if (CATEGORY_ELIGIBILITY_RULES[category].requiresMemoryEvidence && reasons.size === 0) {
    for (const axis of memoryObservation.missing) reasons.add(`memory_metric_missing:${axis}`);
  }

  return {
    candidate,
    eligible: reasons.size === 0,
    ineligibilityReasons: [...reasons],
    baselineStatus,
    baselineEvalTps,
    workloads: workloadDecisions,
    rankingEvalTps,
    capabilityTotalParams,
    capabilitySource,
    kvProfile: kv.profile,
    kvRank: kv.rank,
    rescueSourceKvIdentity: null,
    evidence,
    balancedAxes: balancedObservation.axes,
    memoryAxes: memoryObservation.axes,
    tradeoffs: [],
    dominatedByRunConfigIds: [],
  };
}

interface VerifiedQ4Rescue {
  verified: boolean;
  sourceKvIdentity: string | null;
}

function verifiedQ4Rescue<T extends WinnerPolicyResult>(
  decision: GuidedWinnerCandidateDecision<T>,
  allCandidates: Array<GuidedWinnerCandidate<T>>,
  constraints: GuidedWinnerConstraints,
): VerifiedQ4Rescue {
  if (decision.kvProfile !== "q4-rescue") return { verified: true, sourceKvIdentity: null };
  const baseline = decision.candidate.baseline;
  if (!baseline || String(baseline.conditional_kind ?? "").trim().toLowerCase() !== "kv_rescue") {
    return { verified: false, sourceKvIdentity: null };
  }
  const sourceId = nonEmpty(baseline.conditional_source_id);
  if (!sourceId) return { verified: false, sourceKvIdentity: null };
  const sources = allCandidates.filter((candidate) => nonEmpty(candidate.baseline?.id) === sourceId);
  if (sources.length !== 1) return { verified: false, sourceKvIdentity: null };
  const source = sources[0]!;
  const sourceBaseline = source.baseline;
  if (!sourceBaseline) return { verified: false, sourceKvIdentity: null };

  const rankingWorkloadId = nonEmpty(constraints.rankingWorkloadId);
  const rankingDefinition = constraints.requiredWorkloads.find((workload) =>
    nonEmpty(workload.id) === rankingWorkloadId) ?? null;
  const rankingRow = rankingWorkloadId ? source.workloads[rankingWorkloadId] ?? null : null;
  const directCapacityFailure = [
    { row: sourceBaseline, isRankingWorkload: false },
    { row: rankingRow, isRankingWorkload: true },
  ].find(({ row, isRankingWorkload }) => {
    if (!row) return false;
    const failure = resultFailure(row);
    if (failure !== "load_oom" && failure !== "cuda_kv_cache_oom") return false;
    if (isRankingWorkload) {
      if (!rankingDefinition
        || row.workload_kind !== rankingDefinition.kind
        || workloadTargetTokens(row, rankingDefinition.kind) !== positiveInteger(rankingDefinition.targetTokens)) {
        return false;
      }
      const rowWorkloadId = nonEmpty(row.workload_id);
      if (rowWorkloadId && rowWorkloadId !== rankingWorkloadId) return false;
    }
    return balancedTargetMatchesBaseline(source, row)
      && resultContext(row) === resultContext(sourceBaseline)
      && resultParallelism(row) === resultParallelism(sourceBaseline);
  });
  if (!directCapacityFailure) return { verified: false, sourceKvIdentity: null };

  const candidatePath = normalizeExactModelPath(baseline.model_path);
  const sourcePath = normalizeExactModelPath(sourceBaseline.model_path);
  if (!candidatePath || candidatePath !== sourcePath) return { verified: false, sourceKvIdentity: null };
  if (normalizedVariant(baseline.variant) !== normalizedVariant(sourceBaseline.variant)) {
    return { verified: false, sourceKvIdentity: null };
  }
  if (source.model !== decision.candidate.model
    || source.capabilityTotalParams !== decision.candidate.capabilityTotalParams
    || source.capabilitySource !== decision.candidate.capabilitySource) {
    return { verified: false, sourceKvIdentity: null };
  }
  const sourceFingerprint = nonEmpty(sourceBaseline.target_fingerprint);
  const rescueFingerprint = nonEmpty(baseline.target_fingerprint);
  if ((sourceFingerprint || rescueFingerprint) && sourceFingerprint !== rescueFingerprint) {
    return { verified: false, sourceKvIdentity: null };
  }
  if (resultContext(sourceBaseline) !== resultContext(baseline)
    || resultParallelism(sourceBaseline) !== resultParallelism(baseline)
    || resultGpuLayers(sourceBaseline) !== resultGpuLayers(baseline)
    || resultCpuMoeLayers(sourceBaseline) !== resultCpuMoeLayers(baseline)
    || resultGpuLayers(baseline) === null) {
    return { verified: false, sourceKvIdentity: null };
  }
  const sourceKv = guidedKvProfile(sourceBaseline);
  return sourceKv.rank > decision.kvRank
    ? { verified: true, sourceKvIdentity: normalizedKvIdentity(sourceBaseline) }
    : { verified: false, sourceKvIdentity: null };
}

function withIneligibilityReason<T extends WinnerPolicyResult>(
  decision: GuidedWinnerCandidateDecision<T>,
  reason: GuidedWinnerIneligibilityReason,
): GuidedWinnerCandidateDecision<T> {
  return {
    ...decision,
    eligible: false,
    ineligibilityReasons: [...new Set<GuidedWinnerIneligibilityReason>([
      ...decision.ineligibilityReasons,
      reason,
    ])],
  };
}

function comparisonAxes<T extends WinnerPolicyResult>(
  decision: GuidedWinnerCandidateDecision<T>,
): GuidedBalancedAxes | MemoryAxes | null {
  return decision.balancedAxes ?? decision.memoryAxes;
}

function axisNumberValue(axes: GuidedBalancedAxes | MemoryAxes, axis: GuidedBalancedAxisId): number {
  if (axis === "sharedClass") return balancedSharedClassRank(axes.sharedClass);
  if (axis === "targetEvalTps") return (axes as GuidedBalancedAxes).targetEvalTps;
  if (axis === "targetPreparationMs") return (axes as GuidedBalancedAxes).targetPreparationMs;
  if (axis === "attributableVramMib") return axes.attributableVramMib;
  if (axis === "ramUsedPeakMib") return axes.ramUsedPeakMib;
  return 0;
}

function balancedAxisComparison(
  left: GuidedBalancedAxes | MemoryAxes,
  right: GuidedBalancedAxes | MemoryAxes,
  axis: GuidedBalancedAxisId,
): number {
  const leftValue = axisNumberValue(left, axis);
  const rightValue = axisNumberValue(right, axis);
  if (leftValue === rightValue) return 0;
  if (axis === "targetEvalTps") return leftValue > rightValue ? 1 : -1;
  return leftValue < rightValue ? 1 : -1;
}

function balancedTradeoff<T extends WinnerPolicyResult>(
  left: GuidedWinnerCandidateDecision<T>,
  right: GuidedWinnerCandidateDecision<T>,
  axisIds: readonly GuidedBalancedAxisId[] = BALANCED_AXIS_IDS,
): GuidedBalancedTradeoff {
  const leftAxes = comparisonAxes(left)!;
  const rightAxes = comparisonAxes(right)!;
  const betterOn: GuidedBalancedAxisId[] = [];
  const worseOn: GuidedBalancedAxisId[] = [];
  const equalOn: GuidedBalancedAxisId[] = [];
  for (const axis of axisIds) {
    const comparison = balancedAxisComparison(leftAxes, rightAxes, axis);
    if (comparison > 0) betterOn.push(axis);
    else if (comparison < 0) worseOn.push(axis);
    else equalOn.push(axis);
  }
  return {
    againstRunConfigId: right.candidate.runConfigId,
    betterOn,
    worseOn,
    equalOn,
  };
}

function balancedDominates<T extends WinnerPolicyResult>(
  left: GuidedWinnerCandidateDecision<T>,
  right: GuidedWinnerCandidateDecision<T>,
  axisIds: readonly GuidedBalancedAxisId[] = BALANCED_AXIS_IDS,
): boolean {
  const leftAxes = comparisonAxes(left);
  const rightAxes = comparisonAxes(right);
  if (!leftAxes || !rightAxes) return false;
  const comparisons = axisIds.map((axis) =>
    balancedAxisComparison(leftAxes, rightAxes, axis));
  return comparisons.every((comparison) => comparison >= 0)
    && comparisons.some((comparison) => comparison > 0);
}

function balancedScopeMismatch<T extends WinnerPolicyResult>(
  candidates: Array<GuidedWinnerCandidateDecision<T>>,
  rankingWorkloadId: string,
): { model: boolean; target: boolean } {
  const models = new Set(candidates.map((decision) => decision.candidate.model));
  const modelPaths = new Set<string>();
  const kvIdentities = new Set<string>();
  for (const decision of candidates) {
    const workload = decision.workloads.find((item) => item.definition.id === rankingWorkloadId);
    const row = workload?.result ?? null;
    const modelPath = nonEmpty(row?.model_path) ?? nonEmpty(decision.candidate.baseline?.model_path);
    if (modelPath) modelPaths.add(modelPath);
    kvIdentities.add(normalizedKvIdentity(row));
  }
  return {
    model: models.size > 1,
    target: modelPaths.size > 1 || kvIdentities.size > 1,
  };
}

function decorateBalancedCandidates<T extends WinnerPolicyResult>(
  candidates: Array<GuidedWinnerCandidateDecision<T>>,
  axisIds: readonly GuidedBalancedAxisId[] = BALANCED_AXIS_IDS,
): Array<GuidedWinnerCandidateDecision<T>> {
  return candidates.map((candidate) => {
    const candidateAxes = comparisonAxes(candidate);
    if (!candidate.eligible || !candidateAxes) return candidate;
    const peers = candidates.filter((other) => other !== candidate && other.eligible && comparisonAxes(other));
    return {
      ...candidate,
      tradeoffs: peers.map((other) => balancedTradeoff(candidate, other, axisIds)),
      dominatedByRunConfigIds: peers
        .filter((other) => balancedDominates(other, candidate, axisIds))
        .map((other) => other.candidate.runConfigId),
    };
  });
}

interface PreparedLayer2Model<T extends WinnerPolicyResult> {
  exactModelId: string;
  identityKey: string;
  model: string;
  variant: string | null;
  modelPath: string | null;
  capabilityClass: GuidedCapabilityClass;
  capabilityTotalParams: number | null;
  capabilitySource: string | null;
  evidenceIssues: GuidedLayer2ModelEvidenceIssue[];
  candidates: Array<GuidedWinnerCandidate<T>>;
}

interface CandidateExactModelIdentity {
  exactModelId: string;
  identityKey: string;
  model: string;
  variant: string | null;
  modelPath: string | null;
  evidenceIssues: GuidedLayer2ModelEvidenceIssue[];
}

function candidateRows<T extends WinnerPolicyResult>(candidate: GuidedWinnerCandidate<T>): T[] {
  return [
    candidate.baseline,
    ...Object.values(candidate.workloads),
  ].filter((row): row is T => Boolean(row));
}

function exactModelIdentity<T extends WinnerPolicyResult>(
  candidate: GuidedWinnerCandidate<T>,
): CandidateExactModelIdentity {
  const rows = candidateRows(candidate);
  const model = nonEmpty(candidate.model) ?? "";
  const normalizedPaths = rows.map((row) => normalizeExactModelPath(row.model_path));
  const paths = new Set(normalizedPaths.filter((path): path is string => path !== null));
  const variants = new Set(rows
    .map((row) => normalizedVariant(row.variant))
    .filter((variant): variant is string => variant !== null));
  const rowModels = new Set(rows
    .map((row) => nonEmpty(row.model))
    .filter((rowModel): rowModel is string => rowModel !== null));
  const evidenceIssues = new Set<GuidedLayer2ModelEvidenceIssue>();

  if (rows.length === 0 || paths.size === 0 || variants.size === 0) {
    evidenceIssues.add("exact_model_identity_missing");
  }
  if (paths.size > 1 || normalizedPaths.some((path) => path === null)
    || variants.size > 1 || rowModels.size > 1
    || [...rowModels].some((rowModel) => rowModel !== model)) {
    evidenceIssues.add("exact_model_identity_mismatch");
  }

  const normalizedPath = paths.size === 1 ? [...paths][0]! : null;
  const modelPath = normalizedPath
    ? nonEmpty(rows.find((row) => normalizeExactModelPath(row.model_path) === normalizedPath)?.model_path)
    : null;
  const normalizedModelVariant = variants.size === 1 ? [...variants][0]! : "";
  const variant = normalizedModelVariant
    ? nonEmpty(rows.find((row) => normalizedVariant(row.variant) === normalizedModelVariant)?.variant)
    : null;
  const verified = normalizedPath !== null && evidenceIssues.size === 0;
  const identityKey = verified
    ? normalizedPath + "\u0000" + normalizedModelVariant
    : "invalid\u0000" + candidate.runConfigId;
  const exactModelId = verified
    ? modelPath + (variant ? " :: " + variant : "")
    : "unverified :: " + candidate.runConfigId;
  return {
    exactModelId,
    identityKey,
    model,
    variant,
    modelPath,
    evidenceIssues: [...evidenceIssues],
  };
}

function prepareLayer2Models<T extends WinnerPolicyResult>(
  candidates: Array<GuidedWinnerCandidate<T>>,
): Array<PreparedLayer2Model<T>> {
  const grouped = new Map<string, {
    identities: CandidateExactModelIdentity[];
    candidates: Array<GuidedWinnerCandidate<T>>;
  }>();
  for (const candidate of candidates) {
    const identity = exactModelIdentity(candidate);
    const current = grouped.get(identity.identityKey);
    if (current) {
      current.identities.push(identity);
      current.candidates.push(candidate);
    } else {
      grouped.set(identity.identityKey, { identities: [identity], candidates: [candidate] });
    }
  }

  return [...grouped.values()].map(({ identities, candidates: modelCandidates }) => {
    const first = identities[0]!;
    const evidenceIssues = new Set(identities.flatMap((identity) => identity.evidenceIssues));
    const models = new Set(identities.map((identity) => identity.model));
    const variants = new Set(identities.map((identity) => normalizedVariant(identity.variant) ?? ""));
    const paths = new Set(identities.map((identity) => normalizeExactModelPath(identity.modelPath) ?? ""));
    if (models.size !== 1 || variants.size !== 1 || paths.size !== 1) {
      evidenceIssues.add("exact_model_identity_mismatch");
    }

    const capabilityRows = modelCandidates.map((candidate) => ({
      total: optionalFiniteNumber(candidate.capabilityTotalParams),
      source: nonEmpty(candidate.capabilitySource),
    }));
    const verifiedCapabilities = capabilityRows.filter((capability) =>
      capability.source === "gguf-tensor-shapes"
      && capability.total !== null
      && capability.total > 0);
    const capabilityIdentities = new Set(capabilityRows.map((capability) =>
      (capability.source ?? "") + "\u0000" + String(capability.total ?? "")));
    const allVerified = verifiedCapabilities.length === capabilityRows.length;
    if (capabilityRows.length > 1
      && (capabilityIdentities.size !== 1
        || (verifiedCapabilities.length > 0 && !allVerified))) {
      evidenceIssues.add("capability_metadata_inconsistent");
    }
    const capability = allVerified && capabilityIdentities.size === 1
      ? verifiedCapabilities[0]!
      : null;
    const capabilityClass = capability
      ? capabilityClassForTotalParamsB(capability.total! / 1e9)
      : "unknown";

    return {
      exactModelId: first.exactModelId,
      identityKey: first.identityKey,
      model: first.model,
      variant: first.variant,
      modelPath: first.modelPath,
      capabilityClass,
      capabilityTotalParams: capability?.total ?? null,
      capabilitySource: capability?.source ?? null,
      evidenceIssues: [...evidenceIssues],
      candidates: modelCandidates,
    };
  }).sort((left, right) =>
    left.model.localeCompare(right.model)
    || (left.variant ?? "").localeCompare(right.variant ?? "")
    || (left.modelPath ?? "").localeCompare(right.modelPath ?? ""));
}

function orderedCapabilityClasses(classes: Iterable<GuidedCapabilityClass>): GuidedCapabilityClass[] {
  const selected = new Set(classes);
  return GUIDED_CAPABILITY_CLASSES.filter((capabilityClass) => selected.has(capabilityClass));
}

function targetKvIdentitiesForFrontier<T extends WinnerPolicyResult>(
  frontier: Array<GuidedWinnerCandidateDecision<T>>,
  rankingWorkloadId: string | null,
): string[] {
  if (!rankingWorkloadId) return [];
  const identities = frontier
    .filter((candidate) => candidate.eligible)
    .map((candidate) => candidate.workloads
      .find((workload) => workload.definition.id === rankingWorkloadId)?.result ?? null)
    .map((result) => normalizedKvIdentity(result))
    .filter((identity) => identity.length > 0);
  return [...new Set(identities)].sort();
}

function primaryKvIdentitiesForFrontier<T extends WinnerPolicyResult>(
  frontier: Array<GuidedWinnerCandidateDecision<T>>,
  rankingWorkloadId: string | null,
): string[] {
  if (!rankingWorkloadId) return [];
  const identities = frontier
    .filter((candidate) => candidate.eligible)
    .map((candidate) => {
      if (candidate.kvProfile === "q4-rescue") return candidate.rescueSourceKvIdentity ?? "";
      const target = candidate.workloads
        .find((workload) => workload.definition.id === rankingWorkloadId)?.result ?? null;
      return normalizedKvIdentity(target);
    })
    .filter((identity) => identity.length > 0);
  return [...new Set(identities)].sort();
}

function modelFrontiersForCapabilityClass<T extends WinnerPolicyResult>(
  capabilityClass: GuidedCapabilityClass,
  constraints: GuidedWinnerConstraints,
  models: Array<PreparedLayer2Model<T>>,
): Array<GuidedLayer2ModelFrontier<T>> {
  return models.map((prepared) => {
    const localDecision = evaluateGuidedWinnerPolicy({
      category: "best-balanced-config",
      constraints,
      candidates: prepared.candidates,
    });
    const rankingWorkloadId = nonEmpty(constraints.rankingWorkloadId);
    return {
      exactModelId: prepared.exactModelId,
      model: prepared.model,
      variant: prepared.variant,
      modelPath: prepared.modelPath,
      capabilityClass,
      capabilityTotalParams: prepared.capabilityTotalParams,
      capabilitySource: prepared.capabilitySource,
      evidenceIssues: prepared.evidenceIssues,
      candidateCount: prepared.candidates.length,
      localDecision,
      primaryKvIdentities: primaryKvIdentitiesForFrontier(
        localDecision.balancedFrontier,
        rankingWorkloadId,
      ),
      targetKvIdentities: targetKvIdentitiesForFrontier(
        localDecision.balancedFrontier,
        rankingWorkloadId,
      ),
      frontier: localDecision.balancedFrontier,
    };
  });
}

function evaluateLayer2CapabilityGroup<T extends WinnerPolicyResult>(
  capabilityClass: GuidedCapabilityClass,
  constraints: GuidedWinnerConstraints,
  constraintErrors: GuidedConstraintError[],
  models: Array<PreparedLayer2Model<T>>,
): GuidedLayer2CapabilityGroupDecision<T> {
  const modelFrontiers = modelFrontiersForCapabilityClass(capabilityClass, constraints, models);
  const localFrontier = modelFrontiers.flatMap((model) => model.frontier);
  const primaryAvailable = localFrontier.some((candidate) =>
    candidate.eligible && candidate.kvProfile !== "q4-rescue");
  const admittedCandidates = primaryAvailable
    ? localFrontier.map((candidate) => candidate.eligible && candidate.kvProfile === "q4-rescue"
      ? withIneligibilityReason(candidate, "q4_primary_available")
      : candidate)
    : localFrontier;
  const evaluatedCandidates = decorateBalancedCandidates(admittedCandidates);
  const frontier = evaluatedCandidates.filter((candidate) =>
    candidate.eligible && candidate.balancedAxes && candidate.dominatedByRunConfigIds.length === 0);
  const rankingWorkloadId = nonEmpty(constraints.rankingWorkloadId);
  const primaryKvIdentities = primaryKvIdentitiesForFrontier(evaluatedCandidates, rankingWorkloadId);
  const targetKvIdentities = targetKvIdentitiesForFrontier(evaluatedCandidates, rankingWorkloadId);
  const candidateCount = models.reduce((total, model) => total + model.candidates.length, 0);
  const base = {
    capabilityClass,
    candidateCount,
    modelCount: modelFrontiers.length,
    winnerModel: null,
    winnerVariant: null,
    winnerModelPath: null,
    winnerExactModelId: null,
    primaryKvIdentities,
    targetKvIdentities,
    modelFrontiers,
    evaluatedCandidates,
    frontier,
  };

  if (constraintErrors.length > 0) {
    return { ...base, status: "no-winner", reason: "invalid_constraints" };
  }
  if (candidateCount === 0) {
    return { ...base, status: "no-winner", reason: "no_candidates" };
  }
  if (modelFrontiers.some((model) => model.localDecision.reason === "incomplete_candidate_coverage")) {
    return { ...base, status: "no-winner", reason: "incomplete_candidate_coverage" };
  }
  if (modelFrontiers.some((model) =>
    model.evidenceIssues.length > 0
    || model.localDecision.reason === "incomplete_balanced_evidence")) {
    return { ...base, status: "no-winner", reason: "incomplete_balanced_evidence" };
  }
  if (capabilityClass === "unknown") {
    return { ...base, status: "no-winner", reason: "capability_unavailable" };
  }
  if (primaryKvIdentities.length > 1 || targetKvIdentities.length > 1) {
    return {
      ...base,
      status: "no-winner",
      reason: "target_identity_mismatch",
      frontier: [],
    };
  }
  if (frontier.length === 0) {
    return { ...base, status: "no-winner", reason: "no_eligible_candidate" };
  }

  const ownerByCandidate = new Map<GuidedWinnerCandidate<T>, GuidedLayer2ModelFrontier<T>>();
  for (const model of modelFrontiers) {
    for (const candidate of model.localDecision.candidates) {
      ownerByCandidate.set(candidate.candidate, model);
    }
  }
  const frontierModels = new Set(frontier
    .map((candidate) => ownerByCandidate.get(candidate.candidate)?.exactModelId)
    .filter((exactModelId): exactModelId is string => Boolean(exactModelId)));
  if (frontierModels.size !== 1) {
    return { ...base, status: "no-winner", reason: "ambiguous_model_tradeoff" };
  }
  const winner = modelFrontiers.find((model) => model.exactModelId === [...frontierModels][0]) ?? null;
  if (!winner) {
    return { ...base, status: "no-winner", reason: "incomplete_balanced_evidence" };
  }
  return {
    ...base,
    status: "winner",
    reason: "winner_model_selected",
    winnerModel: winner.model,
    winnerVariant: winner.variant,
    winnerModelPath: winner.modelPath,
    winnerExactModelId: winner.exactModelId,
  };
}

export function evaluateGuidedLayer2Policy<T extends WinnerPolicyResult>(
  input: GuidedLayer2PolicyInput<T>,
): GuidedLayer2PolicyDecision<T> {
  const constraintErrors = validateGuidedWinnerConstraints(input.constraints);
  const models = prepareLayer2Models(input.candidates);
  const modelsByClass = new Map<GuidedCapabilityClass, Array<PreparedLayer2Model<T>>>();
  for (const model of models) {
    modelsByClass.set(model.capabilityClass, [...(modelsByClass.get(model.capabilityClass) ?? []), model]);
  }
  const availableCapabilityClasses = orderedCapabilityClasses(modelsByClass.keys());
  const capabilityClassFilter = input.capabilityClassFilter === undefined || input.capabilityClassFilter === null
    ? null
    : orderedCapabilityClasses(input.capabilityClassFilter);
  const groupedClasses = capabilityClassFilter ?? availableCapabilityClasses;
  const groups = groupedClasses.map((capabilityClass) => evaluateLayer2CapabilityGroup(
    capabilityClass,
    input.constraints,
    constraintErrors,
    modelsByClass.get(capabilityClass) ?? [],
  ));
  return {
    category: "best-balanced-model",
    grouping: "capability-class",
    status: constraintErrors.length > 0 ? "invalid" : "evaluated",
    reason: constraintErrors.length > 0 ? "invalid_constraints" : "capability_groups_evaluated",
    constraints: input.constraints,
    constraintErrors,
    capabilityClassFilter,
    availableCapabilityClasses,
    groups,
  };
}
function fastestUsableOrder<T extends WinnerPolicyResult>(
  left: GuidedWinnerCandidateDecision<T>,
  right: GuidedWinnerCandidateDecision<T>,
): number {
  return (right.rankingEvalTps ?? -Infinity) - (left.rankingEvalTps ?? -Infinity);
}

function rightSizedOrder<T extends WinnerPolicyResult>(
  left: GuidedWinnerCandidateDecision<T>,
  right: GuidedWinnerCandidateDecision<T>,
): number {
  const capability = (right.capabilityTotalParams ?? -Infinity) - (left.capabilityTotalParams ?? -Infinity);
  if (capability !== 0) return capability;
  if (left.candidate.model === right.candidate.model && left.kvRank !== right.kvRank) {
    return right.kvRank - left.kvRank;
  }
  if (left.candidate.model === right.candidate.model) {
    return (right.rankingEvalTps ?? -Infinity) - (left.rankingEvalTps ?? -Infinity);
  }
  return 0;
}

// The candidate's validated context (baseline and every required workload
// row are already constraint-checked to match, so baseline is a safe,
// always-present read for any eligible candidate).
function validatedContextTokens<T extends WinnerPolicyResult>(
  decision: GuidedWinnerCandidateDecision<T>,
): number | null {
  return resultContext(decision.candidate.baseline);
}

function bestLongContextOrder<T extends WinnerPolicyResult>(
  left: GuidedWinnerCandidateDecision<T>,
  right: GuidedWinnerCandidateDecision<T>,
): number {
  const leftContext = validatedContextTokens(left) ?? -Infinity;
  const rightContext = validatedContextTokens(right) ?? -Infinity;
  if (leftContext !== rightContext) return rightContext - leftContext;
  if (left.candidate.model === right.candidate.model) {
    return (right.rankingEvalTps ?? -Infinity) - (left.rankingEvalTps ?? -Infinity);
  }
  return 0;
}

// Table-driven: both arms are a single comparator swap. equivalentTopCandidates
// (below) stays branched on purpose -- its two arms are different tie-break
// algorithms (single-axis equality vs. capability+model+kv+eval), not just a
// different comparator value, so a lookup table would only relocate the branch.
interface CategoryOrderFn {
  <T extends WinnerPolicyResult>(
    left: GuidedWinnerCandidateDecision<T>,
    right: GuidedWinnerCandidateDecision<T>,
  ): number;
}

const CATEGORY_ORDER: Readonly<Record<"fastest-usable-eval" | "right-sized" | "best-long-context", CategoryOrderFn>> = {
  "fastest-usable-eval": fastestUsableOrder,
  "right-sized": rightSizedOrder,
  "best-long-context": bestLongContextOrder,
};

function equivalentTopCandidates<T extends WinnerPolicyResult>(
  category: Exclude<GuidedWinnerCategory, "best-balanced-config">,
  left: GuidedWinnerCandidateDecision<T>,
  right: GuidedWinnerCandidateDecision<T>,
): boolean {
  if (category === "fastest-usable-eval") return left.rankingEvalTps === right.rankingEvalTps;
  if (category === "best-long-context") {
    if (validatedContextTokens(left) !== validatedContextTokens(right)) return false;
    if (left.candidate.model !== right.candidate.model) return true;
    return left.rankingEvalTps === right.rankingEvalTps;
  }
  if (left.capabilityTotalParams !== right.capabilityTotalParams) return false;
  if (left.candidate.model !== right.candidate.model) return true;
  return left.kvRank === right.kvRank && left.rankingEvalTps === right.rankingEvalTps;
}

export function evaluateGuidedWinnerPolicy<T extends WinnerPolicyResult>(
  input: GuidedWinnerPolicyInput<T>,
): GuidedWinnerPolicyDecision<T> {
  const constraintErrors = input.category !== "experimental-frontier"
    ? validateGuidedWinnerConstraints(input.constraints)
    : [];

  let candidates = input.category !== "experimental-frontier"
    ? input.candidates.map((candidate) => {
        const decision = evaluateGuidedWinnerCandidate(candidate, input.constraints, input.category);
        const rescue = verifiedQ4Rescue(decision, input.candidates, input.constraints);
        if (rescue.verified) {
          return { ...decision, rescueSourceKvIdentity: rescue.sourceKvIdentity };
        }
        return withIneligibilityReason(decision, "q4_requires_rescue_evidence");
      })
    : [];
  const base = () => ({
    category: input.category,
    constraints: input.constraints,
    constraintErrors,
    candidates,
    balancedFrontier: [] as Array<GuidedWinnerCandidateDecision<T>>,
  });

  if (constraintErrors.length > 0) {
    return { ...base(), status: "no-winner", reason: "invalid_constraints", winner: null };
  }

  const incompleteCoverage = candidates.some((candidate) => {
    if (candidate.ineligibilityReasons.includes("candidate_coverage_incomplete")) return true;
    const coverageGap = candidate.ineligibilityReasons.includes("required_workload_missing")
      || candidate.ineligibilityReasons.includes("required_workload_cache_unconfirmed");
    if (!coverageGap) return false;
    return candidate.ineligibilityReasons.every((reason) =>
      reason === "required_workload_missing"
      || reason === "required_workload_cache_unconfirmed"
      || reason === "ranking_workload_unavailable");
  });
  if (incompleteCoverage) {
    return { ...base(), status: "no-winner", reason: "incomplete_candidate_coverage", winner: null };
  }

  if (input.category === "best-balanced-config") {
    const isBalancedEvidenceReason = (reason: GuidedWinnerIneligibilityReason): boolean =>
      reason === "balanced_target_identity_mismatch"
      || reason.startsWith("balanced_metric_missing:");
    const incompleteBalancedEvidence = candidates.some((candidate) => {
      const hasIncompleteEvidence = candidate.ineligibilityReasons.some(isBalancedEvidenceReason);
      return hasIncompleteEvidence && candidate.ineligibilityReasons.every(isBalancedEvidenceReason);
    });
    if (incompleteBalancedEvidence) {
      return { ...base(), status: "no-winner", reason: "incomplete_balanced_evidence", winner: null };
    }

    const primaryAvailable = candidates.some((candidate) =>
      candidate.eligible && candidate.kvProfile !== "q4-rescue");
    if (primaryAvailable) {
      candidates = candidates.map((candidate) =>
        candidate.eligible && candidate.kvProfile === "q4-rescue"
          ? withIneligibilityReason(candidate, "q4_primary_available")
          : candidate);
    }

    const eligibleBeforeScope = candidates.filter((candidate) => candidate.eligible);
    if (eligibleBeforeScope.length === 0) {
      return { ...base(), status: "no-winner", reason: "no_eligible_candidate", winner: null };
    }

    const rankingWorkloadId = nonEmpty(input.constraints.rankingWorkloadId)!;
    const scopeMismatch = balancedScopeMismatch(eligibleBeforeScope, rankingWorkloadId);
    if (scopeMismatch.model || scopeMismatch.target) {
      candidates = candidates.map((candidate) => {
        if (!candidate.eligible) return candidate;
        return withIneligibilityReason(
          candidate,
          scopeMismatch.model ? "balanced_model_mismatch" : "balanced_target_identity_mismatch",
        );
      });
      return { ...base(), status: "no-winner", reason: "incomplete_balanced_evidence", winner: null };
    }

    candidates = decorateBalancedCandidates(candidates);
    const balancedFrontier = candidates.filter((candidate) =>
      candidate.eligible && candidate.balancedAxes && candidate.dominatedByRunConfigIds.length === 0);
    const balancedBase = { ...base(), balancedFrontier };
    if (balancedFrontier.length === 1) {
      return {
        ...balancedBase,
        status: "winner",
        reason: "winner_selected",
        winner: balancedFrontier[0],
      };
    }
    return {
      ...balancedBase,
      status: "no-winner",
      reason: "ambiguous_balanced_tradeoff",
      winner: null,
    };
  }

  if (input.category === "lowest-memory-usable-chat") {
    const isMemoryEvidenceReason = (reason: GuidedWinnerIneligibilityReason): boolean =>
      reason.startsWith("memory_metric_missing:");
    const incompleteMemoryEvidence = candidates.some((candidate) => {
      const hasIncompleteEvidence = candidate.ineligibilityReasons.some(isMemoryEvidenceReason);
      return hasIncompleteEvidence && candidate.ineligibilityReasons.every(isMemoryEvidenceReason);
    });
    if (incompleteMemoryEvidence) {
      return { ...base(), status: "no-winner", reason: "incomplete_balanced_evidence", winner: null };
    }

    const primaryAvailable = candidates.some((candidate) =>
      candidate.eligible && candidate.kvProfile !== "q4-rescue");
    if (primaryAvailable) {
      candidates = candidates.map((candidate) =>
        candidate.eligible && candidate.kvProfile === "q4-rescue"
          ? withIneligibilityReason(candidate, "q4_primary_available")
          : candidate);
    }

    const eligibleBeforeScope = candidates.filter((candidate) => candidate.eligible);
    if (eligibleBeforeScope.length === 0) {
      return { ...base(), status: "no-winner", reason: "no_eligible_candidate", winner: null };
    }

    const rankingWorkloadId = nonEmpty(input.constraints.rankingWorkloadId)!;
    const scopeMismatch = balancedScopeMismatch(eligibleBeforeScope, rankingWorkloadId);
    if (scopeMismatch.model || scopeMismatch.target) {
      candidates = candidates.map((candidate) => {
        if (!candidate.eligible) return candidate;
        return withIneligibilityReason(
          candidate,
          scopeMismatch.model ? "balanced_model_mismatch" : "balanced_target_identity_mismatch",
        );
      });
      return { ...base(), status: "no-winner", reason: "incomplete_balanced_evidence", winner: null };
    }

    candidates = decorateBalancedCandidates(candidates, MEMORY_AXIS_IDS);
    const memoryFrontier = candidates.filter((candidate) =>
      candidate.eligible && candidate.memoryAxes && candidate.dominatedByRunConfigIds.length === 0);
    const memoryBase = { ...base(), balancedFrontier: memoryFrontier };
    if (memoryFrontier.length === 1) {
      return {
        ...memoryBase,
        status: "winner",
        reason: "winner_selected",
        winner: memoryFrontier[0],
      };
    }
    if (memoryFrontier.length === 0) {
      return {
        ...memoryBase,
        status: "no-winner",
        reason: "no_eligible_candidate",
        winner: null,
      };
    }
    return {
      ...memoryBase,
      status: "no-winner",
      reason: "ambiguous_memory_tradeoff",
      winner: null,
    };
  }

  if (input.category === "experimental-frontier") {
    const decisions: Array<GuidedWinnerCandidateDecision<T>> = [];
    for (const candidate of input.candidates) {
      const reasons = new Set<GuidedWinnerIneligibilityReason>();
      const evidence: GuidedWinnerEvidence[] = [];
      const baseline = candidate.baseline;
      const baselineFailure = resultFailure(baseline);
      let baselineStatus: WorkloadObservationStatus = "observed";

      if (!nonEmpty(candidate.runConfigId)) reasons.add("run_config_id_missing");
      if (!nonEmpty(candidate.model)) reasons.add("model_missing");

      const capabilityTotalParams = optionalFiniteNumber(candidate.capabilityTotalParams);
      const capabilitySource = nonEmpty(candidate.capabilitySource);
      if (capabilityTotalParams === null || capabilityTotalParams <= 0) reasons.add("capability_total_missing");
      if (!capabilitySource) reasons.add("capability_provenance_missing");
      else if (capabilitySource !== "gguf-tensor-shapes") reasons.add("capability_provenance_invalid");

      if (!baseline) {
        baselineStatus = "missing";
        reasons.add("baseline_missing");
      } else if (baselineFailure) {
        baselineStatus = "failed";
        reasons.add("baseline_failed");
      } else if (baseline.ok !== true || String(baseline.workload_kind ?? "baseline") !== "baseline"
        || rowRole(baseline) !== "candidate") {
        baselineStatus = "invalid";
        reasons.add("baseline_invalid");
      }

      const baselineEvalTps = optionalFiniteNumber(baseline?.eval_tps);
      if (baselineStatus === "observed") {
        if (baselineEvalTps === null || baselineEvalTps <= 0) reasons.add("baseline_eval_unusable");
      }

      addResultEvidence(evidence, baseline, "baseline");

      const kv = guidedKvProfile(baseline);

      decisions.push({
        candidate,
        eligible: reasons.size === 0,
        ineligibilityReasons: [...reasons],
        baselineStatus,
        baselineEvalTps,
        workloads: [],
        rankingEvalTps: baselineEvalTps,
        capabilityTotalParams,
        capabilitySource,
        kvProfile: kv.profile,
        kvRank: kv.rank,
        rescueSourceKvIdentity: null,
        evidence,
        balancedAxes: null,
        memoryAxes: null,
        tradeoffs: [],
        dominatedByRunConfigIds: [],
      });
    }

    decisions.sort((left, right) => (right.capabilityTotalParams ?? -Infinity) - (left.capabilityTotalParams ?? -Infinity));

    const eligible = decisions.filter((d) => d.eligible);

    return {
      status: eligible.length > 0 ? "frontier-observed" : "no-winner",
      reason: eligible.length > 0 ? "frontier_observed" : "no_eligible_candidate",
      category: input.category,
      constraints: input.constraints,
      constraintErrors: [],
      winner: null,
      candidates: decisions,
      balancedFrontier: [],
    };
  }

  const order = CATEGORY_ORDER[input.category];
  const eligible = candidates.filter((candidate) => candidate.eligible).sort(order);
  if (eligible.length === 0) {
    return { ...base(), status: "no-winner", reason: "no_eligible_candidate", winner: null };
  }
  if (eligible[1] && equivalentTopCandidates(input.category, eligible[0], eligible[1])) {
    return { ...base(), status: "no-winner", reason: "ambiguous_top_candidates", winner: null };
  }
  return { ...base(), status: "winner", reason: "winner_selected", winner: eligible[0] };
}

export function ctxValue(result: WinnerPolicyResult): number {
  if (result.ctx_size !== null && result.ctx_size !== undefined) return finiteNumber(result.ctx_size);
  const match = String(result.extra_args ?? "").match(/--ctx-size\s+(\d+)/);
  return match ? Number(match[1]) : 0;
}

export function rowRole(result: WinnerPolicyResult): "candidate" | "raw_control" | "fair_control" | "diagnostic" {
  const fairTarget = typeof result.fair_control_target_id === "string" ? result.fair_control_target_id.trim() : "";
  const explicit = typeof result.row_role === "string" ? result.row_role : "";
  // fair_control requires a declared target candidate; undeclared matched rows
  // (including legacy rows that predate the target field) are diagnostics.
  if (explicit === "fair_control") return fairTarget ? "fair_control" : "diagnostic";
  if (explicit === "candidate" || explicit === "raw_control" || explicit === "diagnostic") {
    return explicit;
  }
  if (result.control_kind === "vanilla") return "raw_control";
  if (result.control_kind === "vanilla-matched") return fairTarget ? "fair_control" : "diagnostic";
  if (result.control_kind === "vanilla-adjacent" || result.control_kind) return "diagnostic";
  if (result.workload_kind && result.workload_kind !== "baseline") return "diagnostic";
  return "candidate";
}

export function isWinnerEligible(result: WinnerPolicyResult): boolean {
  return rowRole(result) === "candidate";
}

// Declarative category registry (methodology/report/proposed/category-objective-
// constraint-baseline.md): "category = objective + constraints + baseline for
// claim". Every guided winner category must be defined by all five fields below
// before it can carry a product claim. This registry is metadata only -- it
// documents the behavior implemented above, it does not drive it. Field names
// match the methodology record verbatim (snake_case) so report/CLI rendering
// can quote this object without re-deriving or renaming anything.
export type DescribableWinnerCategory = GuidedWinnerCategory | "best-balanced-model";

export interface CategoryDefinition {
  /** What the category ranks candidates by. */
  objective_metric: string;
  /** The eligible set: what a candidate must satisfy before it can be ranked. */
  eligibility_constraints: readonly string[];
  /** What the winner is claimed against, and why that comparison is fair. */
  baseline_role: string;
  /** What must hold for the policy to emit a winner rather than a tie/gap. */
  claim_gate: string;
  /** What this category deliberately ignores or accepts as a limitation. */
  known_tradeoffs: string;
}

export const CATEGORY_DEFINITIONS: Readonly<Record<DescribableWinnerCategory, CategoryDefinition>> = {
  "fastest-usable-eval": {
    objective_metric: "Maximize measured target-workload eval throughput (tokens/s) on the "
      + "ranking workload; capability class and every balanced-resource axis are ignored.",
    eligibility_constraints: [
      "row role must be \"candidate\" (raw_control, fair_control, and diagnostic rows are excluded)",
      "baseline and every required workload must be observed (not missing/failed/invalid) and "
        + "meet the selected eval-floor profile",
      "observed context and parallelism must match the explicit constraint values on baseline and "
        + "every required-workload row",
      "a q4 KV placement is eligible only with verified same-target rescue evidence",
    ],
    baseline_role: "Baseline is the candidate's own recorded baseline row (rowRole === \"candidate\"); "
      + "it is never compared against an untargeted raw or fair control.",
    claim_gate: "Ties break only on exact equality of ranking eval tokens/s (ambiguous_top_candidates "
      + "when two candidates match exactly). The 5%-floor claim-noise gate is a separate, later step "
      + "applied at report claim-wording time, not by this policy.",
    known_tradeoffs: "Ignores capability class entirely, so a much smaller model with a faster "
      + "measured target eval can outrank a larger one -- the objective+constraints+baseline rule "
      + "exists to make that tradeoff explicit rather than hide it behind a single \"fastest\" claim.",
  },
  "right-sized": {
    objective_metric: "Maximize capability first, using verified total GGUF parameters (including "
      + "MoE weight); within the same model only, then prefer the better KV profile and finally the "
      + "higher measured target eval.",
    eligibility_constraints: [
      "everything fastest-usable-eval requires (row role, workload/baseline observation and eval "
        + "floor, context/parallelism match, verified q4 rescue)",
      "capability metadata must be present with provenance exactly \"gguf-tensor-shapes\" (never a "
        + "parameter count parsed from the model name)",
      "the ranking/baseline KV placement must resolve to a known profile (f16/bf16, q8, or verified "
        + "q4-rescue) -- kv_profile_unknown is ineligible",
    ],
    baseline_role: "Same as fastest-usable-eval: baseline must be the candidate's own recorded, "
      + "valid baseline row, never an untargeted control.",
    claim_gate: "Cross-model ties on exactly equal total parameters always return "
      + "ambiguous_top_candidates. KV-profile and eval tie-breaks apply only between two placements "
      + "of the same model.",
    known_tradeoffs: "Never falls back to a name-parsed parameter count. Ignores eval margin and "
      + "every balanced-resource axis (VRAM/RAM/shared) across different models, so a heavier or "
      + "slower configuration of a bigger model still outranks a lighter, faster smaller one.",
  },
  "best-balanced-config": {
    objective_metric: "Build an exact Pareto frontier over five observed target-row axes: maximize "
      + "eval tokens/s; minimize preparation time (server_prefill_ms or kv_fill_ms); minimize "
      + "attributable VRAM; minimize ram_used_peak_mib; minimize the shared-allocation class. No "
      + "weights, percentage tolerance, epsilon, or headroom veto.",
    eligibility_constraints: [
      "everything right-sized requires except capability metadata (target eligibility, eval floor, "
        + "context/parallelism, KV profile resolved, verified q4 rescue)",
      "all five balanced axes must be observed on the ranking workload row "
        + "(balanced_metric_missing:<axis> otherwise)",
      "baseline and target must share model path, KV identity, GPU-layer setting, and n-cpu-moe "
        + "setting (balanced_target_identity_mismatch otherwise)",
      "the compared set must be a single model and a single target scope (balanced_model_mismatch / "
        + "balanced_target_identity_mismatch at the policy level)",
    ],
    baseline_role: "Strict fair-baseline rule: same present model path, KV identity, GPU-layer, and "
      + "n-cpu-moe setting between baseline and target -- an untargeted or mismatched control cannot "
      + "anchor a balanced comparison.",
    claim_gate: "Exactly one non-dominated candidate produces winner_selected. Two or more "
      + "non-dominated alternatives return no-winner / ambiguous_balanced_tradeoff and stay visible "
      + "with their pairwise tradeoffs. Dominance is no-worse-on-every-axis-and-better-on-one, never "
      + "headroom or an epsilon band.",
    known_tradeoffs: "Conservative by design: any pair that trades one axis for another (faster but "
      + "more VRAM, say) stays an unresolved tie rather than being collapsed by a hidden weighting, "
      + "at the cost of fewer single-winner recommendations.",
  },
  "best-long-context": {
    objective_metric: "Maximize the candidate's validated run-config context in tokens (the "
      + "baseline's constraint-checked context, matched across baseline and every required "
      + "workload row); capability class and every balanced-resource axis are ignored.",
    eligibility_constraints: [
      "everything fastest-usable-eval requires today, unchanged (row role, workload/baseline "
        + "observation and eval floor, context/parallelism match, verified q4 rescue)",
    ],
    baseline_role: "Same as fastest-usable-eval: baseline is the candidate's own recorded baseline "
      + "row (rowRole === \"candidate\"); it is never compared against an untargeted raw or fair "
      + "control.",
    claim_gate: "Ties break only on exact equality of validated context (ambiguous_top_candidates "
      + "when two different-model candidates match exactly). Equal top context within the same "
      + "model then breaks on the higher measured target eval tokens/s, itself an exact-equality "
      + "tie back to ambiguous_top_candidates.",
    known_tradeoffs: "Rewards context capacity, not speed: a slower high-context configuration "
      + "outranks a faster low-context one by design. Ignores capability class and every "
      + "balanced-resource axis (VRAM/RAM/shared) entirely.",
  },
  "lowest-memory-usable-chat": {
    objective_metric: "Minimize memory via an exact Pareto frontier over three observed target-row "
      + "axes: attributable VRAM (attributableVramMib), ram_used_peak_mib, and the shared-allocation "
      + "class (sharedClass). No weights, no epsilon. Measured eval is NOT an objective axis and NOT a "
      + "tie-break -- speed is a constraint only (the eval-floor gate).",
    eligibility_constraints: [
      "everything fastest-usable-eval requires today, unchanged (row role, workload/baseline "
        + "observation and eval floor, context/parallelism match, verified q4 rescue, kv_pressure "
        + "blocking values: paging-correlated, expected-oom, allocation-failed ineligible, failures "
        + "excluded)",
      "run-config context must be >= the resolved context floor (context_below_floor otherwise)",
      "all three memory axes must be observed on the ranking workload row "
        + "(memory_metric_missing:<axis> otherwise)",
      "the compared set must be a single model and a single target scope (balanced_model_mismatch / "
        + "balanced_target_identity_mismatch at the policy level)",
    ],
    baseline_role: "Same as fastest-usable-eval: baseline is the candidate's own recorded baseline "
      + "row (rowRole === \"candidate\"); it is never compared against an untargeted raw or fair "
      + "control.",
    claim_gate: "Exactly one non-dominated candidate produces winner_selected. Two or more "
      + "non-dominated alternatives return no-winner / ambiguous_memory_tradeoff and stay visible "
      + "with their pairwise tradeoffs. The claim must annotate model_storage / paging_state (e.g. "
      + "\"file-backed, no paging-correlated degradation observed\") so disk-backed winners are "
      + "stated, not hidden.",
    known_tradeoffs: "Min-memory can pick a smaller model than the hardware could host; the "
      + "context+eval floors are what keep it honest. Deliberately adds no new disk-speed metric.",
  },
  "experimental-frontier": {
    objective_metric: "Maximize exact total GGUF parameters among rows with a successful measured "
      + "baseline run; crawl decode (>0 eval t/s) is accepted. Diagnostic claim -- demonstrates the "
      + "largest capability that technically runs on this machine.",
    eligibility_constraints: [
      "candidate row role only (controls/diagnostics excluded)",
      "baseline must be observed, ok, and not failed",
      "baseline eval_tps must be > 0 (crawl accepted; unusable/0 t/s rejected)",
      "capability metadata must be present with provenance exactly \"gguf-tensor-shapes\"",
      "target workload coverage is NOT required -- anchor evidence is enough for this diagnostic claim",
    ],
    baseline_role: "None beyond the row's own evidence; diagnostic claim only. Not compared against "
      + "any control.",
    claim_gate: "NEVER a launcher and NEVER winner_selected. Returns status frontier-observed with "
      + "reason frontier_observed and winner null. The frontier candidate (largest capability that "
      + "runs) is visible in candidates but cannot produce a launcher. Report/CLI wording must state "
      + "\"runs technically; not recommended for use\".",
    known_tradeoffs: "Intentionally overlaps diagnostics; exists to give the \"does the big one even "
      + "run?\" question a home without overclaiming. Accepts crawl decode, so a frontier candidate "
      + "may be practically unusable for interactive work -- the diagnostic claim is only that it "
      + "runs, not that it is useful.",
  },
  "best-balanced-model": {
    objective_metric: "Within each observed capability class, union every exact model's own "
      + "best-balanced-config frontier and re-apply the same Pareto rule; a class wins only when the "
      + "surviving frontier belongs to a single model. Capability totals never rank models inside "
      + "the class.",
    eligibility_constraints: [
      "exact model identity must be verifiable (agreeing path/variant/model label across baseline "
        + "and workload rows) and capability metadata must be internally consistent",
      "every model in the class must independently satisfy best-balanced-config candidate coverage "
        + "and balanced evidence",
      "primary and target KV identities must be a single, agreed value across the whole class "
        + "(target_identity_mismatch otherwise)",
      "capability class must resolve (not \"unknown\"); an eligible f16/bf16 or q8 point in the "
        + "class suppresses q4-rescue points",
    ],
    baseline_role: "Same strict per-candidate baseline/target identity rule as best-balanced-config, "
      + "evaluated inside each model group before the cross-model union.",
    claim_gate: "winner_model_selected only when every point left after cross-model Pareto reduction "
      + "traces back to one exact model; otherwise ambiguous_model_tradeoff keeps the measured "
      + "alternatives visible with no class launcher.",
    known_tradeoffs: "Deliberately spans multiple deep benchmark sessions and emits no global winner "
      + "or launcher across capability classes in V1; an optional class filter narrows which groups "
      + "are shown but never changes the grouping itself.",
  },
};

/**
 * Look up a category's objective/constraints/baseline/claim-gate/tradeoffs
 * metadata. Exposed so report V2 and the CLI can render this text without
 * re-deriving it; no UI consumes it yet.
 */
export function describeCategory(category: DescribableWinnerCategory): CategoryDefinition {
  return CATEGORY_DEFINITIONS[category];
}
