import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildReportRows } from "../engine/results/resultCore.js";
import {
  evaluateGuidedLayer2Policy,
  normalizeExactModelPath,
  type GuidedLayer2PolicyInput,
  type GuidedWinnerCandidate,
  type GuidedWinnerConstraints,
  type WinnerPolicyResult,
} from "../engine/results/winnerPolicy.js";
import {
  CALIBR_BUNDLED,
  CALIBR_CATALOG,
  CALIBR_CACHE_DIR,
  CALIBR_LOCAL_CFG,
  CALIBR_PLAN,
  CALIBR_RECOMMENDATION,
  CALIBR_REPORT_V2,
  CALIBR_RUNS_DIR,
  CALIBR_STATE_DIR,
  runtimePaths,
} from "../engine/bootstrap/paths.js";
export * from "../engine/bootstrap/paths.js";
export * from "../engine/logging/trace.js";
import { loadConfig, readJsonSafe, type Config } from "../engine/bootstrap/config.js";
export * from "../engine/bootstrap/config.js";

export * from "../engine/setup/launcher.js";
export * from "../adapters/windows/dialogAdapter.js";
export * from "../engine/catalog/catalogData.js";
export * from "../engine/bootstrap/environment.js";
export * from "../adapters/process/processCommon.js";
export * from "../adapters/process/nodeProcess.js";
export * from "../adapters/process/guidedProcess.js";
export * from "../engine/setup/llamaSetup.js";
export * from "../engine/setup/hardwareDetection.js";
export * from "../engine/diagnostics/doctor.js";
export * from "../adapters/system/openers.js";


export interface Status {
  config: Config;
  catalogCount: number;
  planCount: number;
  resultsCount: number;
  hasReport: boolean;
  hasLocalConfig: boolean;
  bundled: boolean;
  stateDir: string;
  cacheDir: string;
  resultsDir: string;
  logDir: string;
  archiveDir: string | null;
}

export function readStatus(): Status {
  const config = loadConfig();
  const catalog = readJsonSafe<any[]>(CALIBR_CATALOG, []);
  const plan = readJsonSafe<any[]>(CALIBR_PLAN, []);
  // Count only entries whose model file is still on disk, so the menu card
  // never advertises a model that was rotated/deleted (the engine prunes the
  // JSON on its next run; this keeps the UI honest before that happens).
  // Coerce to array: a single-model catalog is serialized as a bare object.
  const catArr = Array.isArray(catalog) ? catalog : (catalog ? [catalog] : []);
  const planArr = Array.isArray(plan) ? plan : (plan ? [plan] : []);
  const liveCatalog = catArr.filter(m => m?.path && existsSync(m.path));
  const livePlan = planArr.filter(p => p?.model_path && existsSync(p.model_path));
  let resultsCount = 0;
  if (existsSync(CALIBR_RUNS_DIR) && statSync(CALIBR_RUNS_DIR).isDirectory()) {
    resultsCount = readdirSync(CALIBR_RUNS_DIR).filter(f => f.endsWith(".json")).length;
  }
  return {
    config,
    catalogCount: liveCatalog.length,
    planCount: livePlan.length,
    resultsCount,
    hasReport: existsSync(CALIBR_REPORT_V2),
    hasLocalConfig: existsSync(CALIBR_LOCAL_CFG),
    bundled: CALIBR_BUNDLED,
    stateDir: CALIBR_STATE_DIR,
    cacheDir: CALIBR_CACHE_DIR,
    resultsDir: runtimePaths.results,
    logDir: runtimePaths.log,
    archiveDir: runtimePaths.archive,
  };
}

export interface Result {
  id: string;
  label: string;
  level?: "low" | "middle" | "high" | "ultra" | string | null;
  sweep?: "context" | "moe-cpu" | "offload" | string | null;
  control_kind?: "vanilla" | "vanilla-matched" | "vanilla-adjacent" | null;
  row_role?: "candidate" | "raw_control" | "fair_control" | "diagnostic" | string | null;
  fair_control_target_id?: string | null;
  fair_control_matched_dims?: string[] | null;
  fair_control_reason?: string | null;
  conditional_kind?: "kv_rescue" | null;
  conditional_source_id?: string | null;
  model: string;
  variant: string;
  series?: string;
  ok: boolean;
  ready?: boolean;
  error?: string | null;
  prompt_n?: number | null;
  prompt_ms?: number | null;
  prompt_tps?: number;
  eval_n?: number | null;
  eval_ms?: number | null;
  eval_tps?: number;
  workload_id?: string | null;
  workload_kind?: "baseline" | "kv-cache-fill" | "prefill" | "kv-fill" | string | null;
  workload_mode?: "capacity-control" | "resident-context" | string | null;
  workload_target_tokens?: number | null;
  workload_eval_target_tokens?: number | null;
  workload_start_tokens?: number | null;
  workload_reused_tokens?: number | null;
  workload_observed_tokens?: number | null;
  workload_cumulative_prompt_ms?: number | null;
  configured_context_tokens?: number | null;
  capacity_sweep_id?: string | null;
  capacity_selected_source_id?: string | null;
  capacity_relation?: "within-observed-budget" | "beyond-observed-budget" | "unknown" | "failed" | string | null;
  capacity_selection_kind?: "lower-control" | "selected-edge" | "first-beyond-budget" | "not-selected" | string | null;
  cuda_buffer_demand_mib?: number | null;
  cuda_buffer_headroom_mib?: number | null;
  prefill_target_tokens?: number | null;
  kv_fill_target_tokens?: number | null;
  vram_peak_mib?: number;
  shared_baseline_mib?: number | null;
  shared_model_ready_mib?: number | null;
  shared_total_peak_mib?: number | null;
  shared_request_peak_mib?: number | null;
  shared_peak_mib?: number | null;
  wddm_vram_saturation?: number;
  wddm_flag_shared_pos?: boolean;
  model_size_bytes?: number | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: string | null;
  gguf_active_parameter_count?: number | null;
  gguf_active_parameter_count_source?: string | null;
  total_params_b?: number | null;
  total_params_source?: string | null;
  active_params_b?: number | null;
  active_params_source?: string | null;
  capability_params_b?: number | null;
  capability_params_source?: string | null;
  capability_class?: string | null;
  residency?: string | null;
  residency_reason?: string | null;
  vram_available_for_run_mib?: number | null;
  vram_driver_usable_mib?: number | null;
  vram_budget_source?: string | null;
  vram_run_headroom_mib?: number | null;
  vram_pressure_ratio?: number | null;
  context_growth_mib_per_1k?: number | null;
  context_growth_confidence?: "measured" | "unavailable" | string | null;
  context_growth_source?: string | null;
  next_context_step_headroom_mib?: number | null;
  next_context_step_cost_mib?: number | null;
  next_context_step_risk?: "ok" | "imminent" | "unknown" | "not-applicable" | string | null;
  next_context_step_reason?: string | null;
  resource_fit?: string | null;
  decode_usability?: string | null;
  response_usability?: string | null;
  response_usability_ms?: number | null;
  usability?: string | null;
  degradation?: string | null;
  measurement_confidence?: string | null;
  recommendation?: string | null;
  recommendation_reason?: string | null;
  kv_configured_residence?: "gpu-kv" | "cpu-kv" | string | null;
  kv_effective_residence?: "gpu-kv" | "gpu-cpu-kv" | "cpu-kv" | "cpu-disk-kv" | string | null;
  kv_pressure?: "low" | "ram-pressure" | "paging-correlated" | "expected-oom" | "allocation-failed" | "not-measured" | string | null;
  kv_pressure_reason?: string | null;
  kv_eval_drop_pct?: number | null;
  kv_allocation_failure_domain?: "gpu" | "host" | "unknown" | null;
  fit_status?: string;
  fit_status_source?: string | null;
  fit_observation_delta?: string | null;
  failure_reason?: string | null;
  failure?: {
    phase: string;
    cause: string;
    evidence: string;
    action: string;
    retryable: boolean;
    attempts: number;
    retry_exhausted: boolean;
  } | null;
  unsupported_architecture?: string | null;
  extra_args?: string;
  mmap_mode?: "mmap-disabled" | "mmap-default" | "mmap-forced-after-oom" | "not-measured" | string | null;
  mmap_policy_reason?: string | null;
  nommap_required_mib?: number | null;
  ram_available_before_load_mib?: number | null;
  mmap_rescue_reason?: string | null;
  mmap_rescue_alloc_bytes?: number | null;
  mmap_original_extra_args?: string | null;
  timestamp?: string;
  bench_session_id?: string | null;
  bench_session_started_at?: string | null;
  run_started_at?: string | null;
  run_ended_at?: string | null;
  run_duration_ms?: number | null;
  run_duration_median_ms?: number | null;
  gpu_energy_wh?: number | null;
  gpu_energy_j?: number | null;
  // Extended metrics (v0.1.3+). Null when not collected (failure before
  // bench POST, or pre-extended-metrics legacy result JSONs).
  ttft_sec?: number | null;
  load_ms?: number | null;
  ttfr_ms?: number | null;
  e2e_ttft_ms?: number | null;
  ttfh_ms?: number | null;
  stream_open_ms?: number | null;
  client_ttft_ms?: number | null;
  e2e_first_reasoning_ms?: number | null;
  e2e_first_content_ms?: number | null;
  reasoning_delay_ms?: number | null;
  e2e_latency_ms?: number | null;
  server_prefill_ms?: number | null;
  server_ttft_ms?: number | null;
  tpot_ms?: number | null;
  itl_p95_ms?: number | null;
  delivery_gap_median_ms?: number | null;
  delivery_gap_p95_ms?: number | null;
  delivery_gap_max_ms?: number | null;
  workload_prepare_ms?: number | null;
  workload_prompt_tokens?: number | null;
  workload_target_error_tokens?: number | null;
  kv_fill_ms?: number | null;
  kv_fill_cached_tokens?: number | null;
  resident_context_response?: {
    ok?: boolean | null;
    output_tokens?: number | null;
    reused_tokens?: number | null;
    recomputed_prefix_tokens?: number | null;
    suffix_tokens?: number | null;
    prompt_tokens?: number | null;
    prompt_ms?: number | null;
    prompt_tps?: number | null;
    response_latency_ms?: number | null;
    total_request_ms?: number | null;
    error?: string | null;
  } | null;
  total_request_ms?: number | null;
  latency_total_request_ms?: number | null;
  latency_error?: string | null;
  planning_mode?: string | null;
  calibration_id?: string | null;
  predicted_fit_layers?: number | null;
  verified_fit_layers?: number | null;
  first_spill_layers?: number | null;
  probe_count?: number | null;
  fit_offset?: number | null;
  calibration_cache_hit?: boolean | null;
  calibration_cache_age_hours?: number | null;
  predicted_n_cpu_moe?: number | null;
  verified_n_cpu_moe?: number | null;
  first_spill_n_cpu_moe?: number | null;
  dynamic_plan_reason?: string | null;
  gpu_power_peak_w?: number;
  gpu_temp_peak_c?: number;
  gpu_util_avg_pct?: number;
  cpu_util_avg_pct?: number;
  ram_baseline_mib?: number;
  ram_used_peak_mib?: number;
  process_working_set_peak_mib?: number | null;
  process_private_bytes_peak_mib?: number | null;
  process_virtual_bytes_peak_mib?: number | null;
  process_disk_read_bytes_delta?: number | null;
  process_disk_read_peak_mb_s?: number | null;
  model_storage?: string | null;
  paging_state?: string | null;
  storage_diagnostic_reason?: string | null;
  process_virtual_headroom_gap_mib?: number | null;
  disk_read_peak_mb_s?: number;
  [k: string]: any;
}

export function cachedResultsCount(): number {
  // Number of result JSON files currently under results/runs.
  // form footers to warn the user that some configs will be skipped unless
  // -Force is set. We intentionally don't try to match each file against a
  // would-be plan — for the user this rough count answers the actually
  // useful question 'is there any cache state on disk?'.
  if (!existsSync(CALIBR_RUNS_DIR)) return 0;
  try {
    return readdirSync(CALIBR_RUNS_DIR).filter(f => f.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

export function readResults(): Result[] {
  if (!existsSync(CALIBR_RUNS_DIR)) return [];
  const out: Result[] = [];
  for (const f of readdirSync(CALIBR_RUNS_DIR)) {
    if (!f.endsWith(".json")) continue;
    const r = readJsonSafe<Result | null>(join(CALIBR_RUNS_DIR, f), null);
    if (r && typeof r === "object") out.push(r);
  }
  const cfg = loadConfig();
  return buildReportRows(out as unknown as Array<Record<string, unknown>>, cfg.hardware?.vram_total_mib ?? 0, {
    vramBudgetMib: cfg.hardware?.vram_budget_mib ?? null,
    vramDriverUsableMib: cfg.hardware?.vram_driver_usable_mib ?? null,
    vramBudgetSource: cfg.hardware?.vram_budget_source ?? null,
    sharedThresholdMib: cfg.wddm_detection?.shared_delta_confirm_mib ?? null,
  }) as unknown as Result[];
}

// Display-only pressure threshold. The canonical winner policy does not use
// this classifier or treat shared allocation as autonomous safety evidence.
function sharedConfirmMib(cfg: Config): number {
  const v = cfg?.wddm_detection?.shared_delta_confirm_mib;
  return typeof v === "number" ? v : 500;
}

export type ResultStatus = "clear" | "shared" | "correlated" | "pressure" | "fail" | "noload" | "na";

export function classifyResult(r: Result, threshold: number): ResultStatus {
  if (r.ok) {
    if (r.kv_pressure === "paging-correlated" || r.kv_pressure === "expected-oom") return "correlated";
    if (r.residency === "vram-pressure"
      || r.residency === "spill-risk"
      || r.residency === "spill-confirmed"
      || r.kv_pressure === "ram-pressure"
      || r.resource_fit === "max-usage"
      || r.resource_fit === "stretch") return "pressure";
    if ((r.shared_peak_mib ?? 0) >= threshold) return "shared";
    return "clear";
  }
  if (r.unsupported_architecture) return "na";
  if (r.ready === false) return "noload";
  return "fail";
}

export interface ModelGroup {
  identityKey: string;
  model: string;
  series?: string;
  winner: Result | null;
  reference: Result;
  configs: Result[];
  successCount: number;
  totalCount: number;
}

export type RecommendationBalancedAxisId =
  | "targetEvalTps"
  | "targetPreparationMs"
  | "attributableVramMib"
  | "ramUsedPeakMib"
  | "sharedClass";

export interface RecommendationBalancedAxes {
  targetEvalTps: number;
  targetPreparationMs: number;
  targetPreparationSource: "prompt_ms" | "server_prefill_ms" | "kv_fill_ms";
  attributableVramMib: number;
  attributableVramSource: "vram_process_peak_mib" | "vram_total_peak_mib_minus_baseline";
  ramUsedPeakMib: number;
  sharedPeakMib: number;
  sharedClass: "below-material-shared" | "shared-allocated" | "pressure-evidence";
}

export interface RecommendationBalancedTradeoff {
  againstRunConfigId: string;
  betterOn: RecommendationBalancedAxisId[];
  worseOn: RecommendationBalancedAxisId[];
  equalOn: RecommendationBalancedAxisId[];
}

export interface RecommendationCandidate {
  runConfigId?: string;
  model?: string;
  baseline?: Result | null;
  workloads?: Record<string, Result | null | undefined>;
  capabilityTotalParams?: number | null;
  capabilitySource?: string | null;
  inventoryStatusByWorkload?: Record<string, "observed" | "failed" | "planned" | "skipped" | "missing">;
}

export interface RecommendationCandidateDecision {
  candidate?: RecommendationCandidate;
  balancedAxes?: RecommendationBalancedAxes | null;
  tradeoffs?: RecommendationBalancedTradeoff[];
  dominatedByRunConfigIds?: string[];
}

export interface RecommendationLayer2ModelFrontier {
  exactModelId?: string;
  model?: string;
  variant?: string | null;
  modelPath?: string | null;
  capabilityClass?: string;
  capabilityTotalParams?: number | null;
  capabilitySource?: string | null;
  evidenceIssues?: string[];
  candidateCount?: number;
  primaryKvIdentities?: string[];
  targetKvIdentities?: string[];
  localDecision?: RecommendationDecision;
  frontier?: RecommendationCandidateDecision[];
}

export interface RecommendationLayer2CapabilityGroup {
  capabilityClass?: string;
  status?: "winner" | "no-winner";
  reason?: string;
  candidateCount?: number;
  modelCount?: number;
  winnerModel?: string | null;
  winnerVariant?: string | null;
  winnerModelPath?: string | null;
  winnerExactModelId?: string | null;
  primaryKvIdentities?: string[];
  targetKvIdentities?: string[];
  modelFrontiers?: RecommendationLayer2ModelFrontier[];
  evaluatedCandidates?: RecommendationCandidateDecision[];
  frontier?: RecommendationCandidateDecision[];
}

export interface RecommendationDecision {
  status?: "winner" | "no-winner" | "evaluated" | "invalid" | "not-evaluated";
  reason?: string;
  category?: string | null;
  grouping?: "capability-class";
  capabilityClassFilter?: string[] | null;
  availableCapabilityClasses?: string[];
  constraintErrors?: string[];
  constraints?: Partial<GuidedWinnerConstraints>;
  winner?: {
    candidate?: RecommendationCandidate;
  } | null;
  candidates?: RecommendationCandidateDecision[];
  balancedFrontier?: RecommendationCandidateDecision[];
  groups?: RecommendationLayer2CapabilityGroup[];
  session?: {
    bench_session_id?: string | null;
    bench_session_started_at?: string | null;
    selection_mode?: "latest" | "guided-inventory" | null;
  } | null;
}

function latestBenchSession(results: Result[]): { id: string; startedAt: string } | null {
  const startedRows = results.filter((result) =>
    typeof result.bench_session_started_at === "string" && result.bench_session_started_at.trim().length > 0);
  const startedAt = startedRows.reduce((latest, result) => {
    const current = String(result.bench_session_started_at).trim();
    return current.localeCompare(latest) > 0 ? current : latest;
  }, "");
  if (!startedAt) return null;
  const latestRows = startedRows.filter((result) => String(result.bench_session_started_at).trim() === startedAt);
  const ids = latestRows.map((result) =>
    typeof result.bench_session_id === "string" ? result.bench_session_id.trim() : "");
  if (ids.some((id) => !id || id === "unknown")) return null;
  const uniqueIds = new Set(ids);
  return uniqueIds.size === 1 ? { id: ids[0]!, startedAt } : null;
}

function rejectPersistedRecommendation(
  decision: RecommendationDecision,
  reason: string,
): RecommendationDecision {
  const status = decision.category === "best-balanced-model" ? "invalid" : "no-winner";
  return { ...decision, status, reason, winner: null };
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function recommendationCandidateIsLinked(
  candidate: RecommendationCandidate | undefined,
  rows: Result[],
): boolean {
  const runConfigId = nonEmptyString(candidate?.runConfigId);
  if (!candidate || !runConfigId) return false;
  const measuredRows = [
    candidate.baseline ?? null,
    ...Object.values(candidate.workloads ?? {}),
  ].filter((result): result is Result => Boolean(result));
  if (measuredRows.length === 0) return false;

  return measuredRows.every((result) => {
    const resultId = nonEmptyString(result.id);
    if (!resultId) return false;
    return rows.some((row) =>
      row.id === resultId && nonEmptyString(row.run_config_id) === runConfigId);
  });
}

function guidedRecommendationCandidatesAreLinked(
  decision: RecommendationDecision,
  rows: Result[],
): boolean {
  const candidates: Array<RecommendationCandidate | undefined> = [];
  for (const entry of decision.candidates ?? []) candidates.push(entry.candidate);
  if (decision.status === "winner") candidates.push(decision.winner?.candidate);
  for (const entry of decision.balancedFrontier ?? []) candidates.push(entry.candidate);
  return candidates.every((candidate) => recommendationCandidateIsLinked(candidate, rows));
}

const LAYER2_POLICY_ROW_FIELDS = [
  "ok",
  "workload_kind",
  "row_role",
  "control_kind",
  "conditional_kind",
  "conditional_source_id",
  "eval_tps",
  "server_prefill_ms",
  "kv_fill_ms",
  "vram_process_peak_mib",
  "vram_total_peak_mib",
  "vram_baseline_mib",
  "ram_used_peak_mib",
  "shared_peak_mib",
  "headroom_mib",
  "kv_pressure",
  "ctx_size",
  "requested_context_size",
  "requested_parallel",
  "requested_gpu_layers",
  "requested_n_cpu_moe",
  "requested_cache_type_k",
  "requested_cache_type_v",
  "extra_args",
  "prefill_target_tokens",
  "kv_fill_target_tokens",
  "workload_prompt_tokens",
  "kv_fill_cached_tokens",
  "benchmark_scope",
  "target_context_tokens",
  "target_parallelism",
  "target_workload_kind",
  "target_tokens",
  "target_minimum_observed_tokens",
  "target_primary_kv_profile",
  "placement_kv_profile",
  "limited_placement_target_policy",
  "target_selection_kind",
  "target_selection_rank",
  "target_selection_source_id",
  "target_shared_threshold_mib",
  "gguf_total_parameter_count",
  "gguf_total_parameter_count_source",
  "failure",
  "failure_reason",
  "error",
] as const;

function canonicalRecommendationExactModelId(value: string): string {
  if (value.startsWith("unverified :: ")) return value;
  const separator = " :: ";
  const boundary = value.lastIndexOf(separator);
  if (boundary < 1) return value;
  const path = normalizeExactModelPath(value.slice(0, boundary));
  const variant = normalizedRecommendationVariant(value.slice(boundary + separator.length));
  return path && variant ? `${path}${separator}${variant}` : value;
}

function canonicalRecommendationValue(value: unknown, field: string | null = null): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map((entry) => canonicalRecommendationValue(entry));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalRecommendationValue(entry, key)]));
  }
  if (typeof value === "string") {
    if (field === "model_path" || field === "modelPath" || field === "winnerModelPath") {
      return normalizeExactModelPath(value);
    }
    if (field === "variant" || field === "winnerVariant") {
      return normalizedRecommendationVariant(value);
    }
    if (field === "exactModelId" || field === "winnerExactModelId") {
      return canonicalRecommendationExactModelId(value);
    }
  }
  if (typeof value === "number" && Object.is(value, -0)) return 0;
  return value;
}

function canonicalRecommendationEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalRecommendationValue(left))
    === JSON.stringify(canonicalRecommendationValue(right));
}

function normalizedRecommendationPath(value: unknown): string | null {
  const path = nonEmptyString(value);
  return normalizeExactModelPath(path);
}

function normalizedRecommendationVariant(value: unknown): string | null {
  return nonEmptyString(value)?.toLowerCase() ?? null;
}

function layer2RowIsLinked(
  embedded: Result,
  rows: Result[],
  candidate: RecommendationCandidate,
  runConfigId: string,
  workloadId: string,
  resourceFields: string[],
): boolean {
  const id = nonEmptyString(embedded.id);
  const candidateModel = nonEmptyString(candidate.model);
  if (!id || !candidateModel || !workloadId) return false;
  const matches = rows.filter((row) =>
    row.id === id
    && nonEmptyString(row.run_config_id) === runConfigId
    && nonEmptyString(row.workload_id) === workloadId);
  if (matches.length !== 1) return false;
  const current = matches[0]!;

  if (nonEmptyString(embedded.run_config_id) !== runConfigId
    || nonEmptyString(embedded.workload_id) !== workloadId
    || nonEmptyString(embedded.model) !== candidateModel
    || nonEmptyString(current.model) !== candidateModel) {
    return false;
  }
  const embeddedPath = normalizedRecommendationPath(embedded.model_path);
  const currentPath = normalizedRecommendationPath(current.model_path);
  const embeddedVariant = normalizedRecommendationVariant(embedded.variant);
  const currentVariant = normalizedRecommendationVariant(current.variant);
  if (!embeddedPath || embeddedPath !== currentPath
    || !embeddedVariant || embeddedVariant !== currentVariant) {
    return false;
  }

  for (const field of ["bench_session_id", "bench_session_started_at", "target_fingerprint", "llama_server_version"]) {
    const embeddedValue = nonEmptyString(embedded[field]);
    const currentValue = nonEmptyString(current[field]);
    if (!embeddedValue || embeddedValue !== currentValue
      || ((field === "bench_session_id" || field === "llama_server_version") && embeddedValue === "unknown")) {
      return false;
    }
  }

  const comparedFields = new Set<string>([...LAYER2_POLICY_ROW_FIELDS, ...resourceFields]);
  for (const field of comparedFields) {
    if (!canonicalRecommendationEqual(embedded[field], current[field])) return false;
  }
  return true;
}

function layer2CandidateIsLinked(
  candidate: RecommendationCandidate | undefined,
  rows: Result[],
  requiredWorkloadIds: string[],
  resourceFields: string[],
): boolean {
  const runConfigId = nonEmptyString(candidate?.runConfigId);
  const model = nonEmptyString(candidate?.model);
  if (!candidate || !runConfigId || !model) return false;
  const inventory = candidate.inventoryStatusByWorkload;
  if (!inventory || typeof inventory !== "object" || !nonEmptyString(inventory.baseline)) return false;
  for (const workloadId of requiredWorkloadIds) {
    if (!nonEmptyString(inventory[workloadId])) return false;
  }

  const measuredRows: Array<{ result: Result; workloadId: string }> = [];
  if (candidate.baseline) measuredRows.push({ result: candidate.baseline, workloadId: "baseline" });
  for (const [workloadId, result] of Object.entries(candidate.workloads ?? {})) {
    if (result) measuredRows.push({ result, workloadId });
  }
  if (measuredRows.length === 0) return false;
  return measuredRows.every(({ result, workloadId }) => {
    const status = inventory[workloadId];
    return (status === "observed" || status === "failed")
      && layer2RowIsLinked(result, rows, candidate, runConfigId, workloadId, resourceFields);
  });
}

function layer2RecommendationCandidatesAreLinked(
  decision: RecommendationDecision,
  rows: Result[],
): boolean {
  if (!decision.constraints || !Array.isArray(decision.constraints.requiredWorkloads)
    || !Array.isArray(decision.groups)) return false;
  const requiredWorkloadIds = decision.constraints.requiredWorkloads
    .map((workload) => nonEmptyString(workload.id))
    .filter((id): id is string => id !== null);
  const resourceFields = (decision.constraints.resourceConstraints ?? [])
    .map((constraint) => nonEmptyString(constraint.field))
    .filter((field): field is string => field !== null);
  const candidates: Array<GuidedWinnerCandidate<WinnerPolicyResult>> = [];
  const runConfigIds = new Set<string>();

  for (const group of decision.groups) {
    const modelFrontiers = group.modelFrontiers ?? [];
    if (typeof group.modelCount !== "number" || group.modelCount !== modelFrontiers.length) return false;
    const groupedCandidateCount = modelFrontiers.reduce((total, model) =>
      total + (model.candidateCount ?? -1), 0);
    if (typeof group.candidateCount !== "number" || group.candidateCount !== groupedCandidateCount) return false;

    for (const model of modelFrontiers) {
      const localDecision = model.localDecision;
      const exactModelId = nonEmptyString(model.exactModelId);
      const modelName = nonEmptyString(model.model);
      const modelPath = normalizedRecommendationPath(model.modelPath);
      const variant = normalizedRecommendationVariant(model.variant);
      if (!localDecision || !exactModelId || !modelName || !modelPath || !variant
        || !Array.isArray(model.evidenceIssues)) {
        return false;
      }
      const localCandidates = localDecision.candidates ?? [];
      if (typeof model.candidateCount !== "number" || model.candidateCount !== localCandidates.length) return false;
      for (const entry of localCandidates) {
        const candidate = entry.candidate;
        const runConfigId = nonEmptyString(candidate?.runConfigId);
        if (!candidate || !runConfigId || runConfigIds.has(runConfigId)
          || nonEmptyString(candidate.model) !== modelName
          || !layer2CandidateIsLinked(candidate, rows, requiredWorkloadIds, resourceFields)) {
          return false;
        }
        const identityRow = candidate.baseline
          ?? Object.values(candidate.workloads ?? {}).find((row): row is Result => Boolean(row))
          ?? null;
        if (!identityRow
          || normalizedRecommendationPath(identityRow.model_path) !== modelPath
          || normalizedRecommendationVariant(identityRow.variant) !== variant
          || candidate.capabilityTotalParams !== model.capabilityTotalParams
          || candidate.capabilitySource !== model.capabilitySource) {
          return false;
        }
        runConfigIds.add(runConfigId);
        candidates.push(candidate as GuidedWinnerCandidate<WinnerPolicyResult>);
      }
    }
  }

  const input: GuidedLayer2PolicyInput<WinnerPolicyResult> = {
    category: "best-balanced-model",
    constraints: decision.constraints as GuidedWinnerConstraints,
    candidates,
    capabilityClassFilter: (decision.capabilityClassFilter ?? null) as GuidedLayer2PolicyInput["capabilityClassFilter"],
  };
  const recomputed = evaluateGuidedLayer2Policy(input);
  const { session: _session, ...persistedCore } = decision;
  return canonicalRecommendationEqual(persistedCore, recomputed);
}
export function validateRecommendationSession(
  decision: RecommendationDecision,
  results: Result[],
): RecommendationDecision {
  if (decision.reason === "recommendation_not_generated"
      || decision.reason === "recommendation_not_requested") return decision;
  if (decision.category === "best-balanced-model") {
    return layer2RecommendationCandidatesAreLinked(decision, results)
      ? decision
      : rejectPersistedRecommendation(decision, "recommendation_candidate_provenance_mismatch");
  }
  const persistedId = typeof decision.session?.bench_session_id === "string"
    ? decision.session.bench_session_id.trim()
    : "";
  const persistedStartedAt = typeof decision.session?.bench_session_started_at === "string"
    ? decision.session.bench_session_started_at.trim()
    : "";
  if (!persistedId || !persistedStartedAt) {
    return rejectPersistedRecommendation(decision, "recommendation_session_provenance_missing");
  }
  if (decision.session?.selection_mode === "guided-inventory") {
    const exactRows = results.filter((result) =>
      result.bench_session_id === persistedId
      && result.bench_session_started_at === persistedStartedAt);
    return exactRows.length > 0 && guidedRecommendationCandidatesAreLinked(decision, exactRows)
      ? decision
      : rejectPersistedRecommendation(decision, "recommendation_session_mismatch");
  }
  const latest = latestBenchSession(results);
  if (!latest) return rejectPersistedRecommendation(decision, "latest_session_provenance_missing");
  if (persistedId !== latest.id || persistedStartedAt !== latest.startedAt) {
    return rejectPersistedRecommendation(decision, "recommendation_session_mismatch");
  }
  return decision;
}

export function readRecommendationDecision(results: Result[] = readResults()): RecommendationDecision {
  const decision = readJsonSafe<RecommendationDecision>(CALIBR_RECOMMENDATION, {
    status: "no-winner",
    reason: "recommendation_not_generated",
    category: null,
    constraintErrors: [],
    winner: null,
  });
  return validateRecommendationSession(decision, results);
}

export function groupByModel(
  results: Result[],
  decision: RecommendationDecision = readRecommendationDecision(results),
): ModelGroup[] {
  const recommendedId = decision.status === "winner"
    ? decision.winner?.candidate?.baseline?.id ?? decision.winner?.candidate?.runConfigId ?? null
    : null;
  const groups = new Map<string, { model: string; configs: Result[] }>();
  for (const result of results) {
    const model = nonEmptyString(result.model) ?? result.id;
    const modelPath = normalizeExactModelPath(result.model_path);
    const variant = normalizedRecommendationVariant(result.variant);
    const identityKey = modelPath && variant
      ? `exact\u0000${modelPath}\u0000${variant}`
      : `legacy\u0000${model}`;
    const current = groups.get(identityKey);
    if (current) current.configs.push(result);
    else groups.set(identityKey, { model, configs: [result] });
  }
  const out: ModelGroup[] = [];
  for (const [identityKey, { model, configs }] of groups) {
    const oks = configs.filter(c => c.ok);
    if (oks.length === 0) continue;
    const reference = oks.slice().sort((a, b) => (b.eval_tps ?? -1) - (a.eval_tps ?? -1))[0]!;
    const winner = recommendedId ? oks.find((result) => result.id === recommendedId) ?? null : null;
    out.push({
      identityKey,
      model,
      series: winner?.series ?? reference.series ?? configs.find(c => c.series)?.series,
      winner,
      reference,
      configs: configs.sort((a, b) => (b.eval_tps ?? -1) - (a.eval_tps ?? -1)),
      successCount: oks.length,
      totalCount: configs.length,
    });
  }
  return out.sort((a, b) => {
    if (Boolean(a.winner) !== Boolean(b.winner)) return a.winner ? -1 : 1;
    return (b.reference.eval_tps ?? 0) - (a.reference.eval_tps ?? 0);
  });
}

export function getSharedThreshold(cfg?: Config): number {
  return sharedConfirmMib(cfg ?? loadConfig());
}


