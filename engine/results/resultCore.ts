import { createHash } from "node:crypto";
import { deriveMemoryPolicies } from "../bench/memoryPolicy.js";
import { inferRowRole, type RowRole } from "../rowRole.js";
import {
  capabilityClassForTotalParamsB,
  normalizeExactModelPath,
  validateGuidedWinnerConstraints,
  type GuidedLayer2PolicyInput,
  type GuidedWinnerCandidate,
  type WinnerPolicyResult,
} from "./winnerPolicy.js";

export interface BenchItem {
  id?: string;
  run_config_id?: string | null;
  workload_id?: string | null;
  label?: string;
  model?: string;
  variant?: string;
  series?: string;
  level?: string;
  sweep?: string;
  workload_kind?: "baseline" | "kv-cache-fill" | "prefill" | "kv-fill";
  workload_mode?: "capacity-control" | "resident-context" | null;
  configured_context_tokens?: number | null;
  capacity_sweep_id?: string | null;
  capacity_selected_source_id?: string | null;
  capacity_relation?: "within-observed-budget" | "beyond-observed-budget" | "unknown" | "failed" | null;
  capacity_selection_kind?: string | null;
  workload_eval_target_tokens?: number | null;
  workload_start_tokens?: number | null;
  control_kind?: "vanilla" | "vanilla-matched" | "vanilla-adjacent" | null;
  row_role?: RowRole | string | null;
  fair_control_target_id?: string | null;
  fair_control_matched_dims?: string[] | null;
  fair_control_reason?: string | null;
  workload_target_tokens?: number;
  /** Legacy target fields retained for historical result reads/reruns. */
  prefill_target_tokens?: number;
  kv_fill_target_tokens?: number;
  conditional_kind?: "kv_rescue" | null;
  conditional_source_id?: string | null;
  reasoning_mode?: string | null;
  template_note?: string | null;
  model_size_bytes?: number | null;
  gguf_context_length?: number | null;
  gguf_architecture?: string | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: "gguf-tensor-shapes" | null;
  gguf_active_parameter_count?: number | null;
  gguf_active_parameter_count_source?: "gguf-gemma4-moe-v1" | null;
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
  diagnostic_source_id?: string | null;
  benchmark_scope?: "optimize-model" | "compare-models" | string | null;
  target_context_tokens?: number | null;
  target_context_provenance?: string | null;
  target_parallelism?: number | null;
  target_parallelism_provenance?: string | null;
  target_workload_kind?: "kv-cache-fill" | "prefill" | "kv-fill" | string | null;
  target_tokens?: number | null;
  target_tokens_provenance?: string | null;
  target_minimum_observed_tokens?: number | null;
  target_minimum_observed_tokens_provenance?: string | null;
  target_primary_kv_profile?: string | null;
  target_primary_kv_profile_provenance?: string | null;
  placement_kv_profile?: string | null;
  limited_placement_target_policy?: "off" | "fastest" | "fastest-with-slower-retry" | "all" | string | null;
  target_selection_kind?: "safe-placement" | "limited-fastest" | "limited-retry" | "limited-all" | string | null;
  target_selection_rank?: number | null;
  target_selection_source_id?: string | null;
  target_shared_threshold_mib?: number | null;
  // Computed once from the campaign-level recommendation category and eval
  // floor. It is carried by every optimize-model plan item/result.
  target_fingerprint?: string | null;
  model_path?: string;
  mmproj_path?: string | null;
  extra_args?: string;
  mmap_mode?: "mmap-disabled" | "mmap-default" | "mmap-forced-after-oom" | "not-measured" | string | null;
  mmap_policy_reason?: string | null;
  nommap_required_mib?: number | null;
  ram_available_before_load_mib?: number | null;
  mmap_rescue_reason?: string | null;
  mmap_rescue_alloc_bytes?: number | null;
  mmap_original_extra_args?: string | null;
}

export interface BenchConfig {
  llama_server_exe?: string;
  hardware?: {
    vram_total_mib?: number | null;
    vram_budget_mib?: number | null;
    vram_driver_usable_mib?: number | null;
    vram_budget_source?: string | null;
    fb_reserved_mib?: number | null;
  };
  wddm_detection?: {
    shared_delta_confirm_mib?: number | null;
  };
  preferences?: {
    vram_usage_warning_pct?: number | null;
  };
}

export function optimizeModelTargetFingerprint(
  item: BenchItem,
  category: string,
  evalFloorProfile: string,
): string {
  // This ordered payload and SHA-256 encoding define the stable optimize-model
  // target fingerprint persisted in results.
  const canonical = {
    model_path: String(item.model_path ?? ""),
    variant: String(item.variant ?? ""),
    category,
    eval_floor_profile: evalFloorProfile,
    context_tokens: int(item.target_context_tokens),
    context_provenance: String(item.target_context_provenance ?? ""),
    parallelism: int(item.target_parallelism),
    parallelism_provenance: String(item.target_parallelism_provenance ?? ""),
    workload_kind: String(item.target_workload_kind ?? ""),
    target_tokens: int(item.target_tokens),
    target_tokens_provenance: String(item.target_tokens_provenance ?? ""),
    minimum_observed_tokens: int(item.target_minimum_observed_tokens),
    minimum_observed_tokens_provenance: String(item.target_minimum_observed_tokens_provenance ?? ""),
    primary_kv_profile: String(item.target_primary_kv_profile ?? ""),
    primary_kv_profile_provenance: String(item.target_primary_kv_profile_provenance ?? ""),
    limited_placement_target_policy: String(item.limited_placement_target_policy ?? "off"),
    target_shared_threshold_mib: typeof item.target_shared_threshold_mib === "number"
      && Number.isFinite(item.target_shared_threshold_mib)
      ? item.target_shared_threshold_mib : 500,
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export function benchItemProvenance(item: BenchItem): Record<string, unknown> {
  const provenance: Record<string, unknown> = {};
  if (item.workload_mode) {
    provenance.workload_mode = item.workload_mode;
  }
  if (typeof item.configured_context_tokens === "number"
    && Number.isFinite(item.configured_context_tokens)) {
    provenance.configured_context_tokens = Math.trunc(item.configured_context_tokens);
  }
  if (item.capacity_sweep_id) {
    provenance.capacity_sweep_id = item.capacity_sweep_id;
  }
  if (item.capacity_selected_source_id) {
    provenance.capacity_selected_source_id = item.capacity_selected_source_id;
  }
  if (item.capacity_relation) {
    provenance.capacity_relation = item.capacity_relation;
  }
  if (item.capacity_selection_kind) {
    provenance.capacity_selection_kind = item.capacity_selection_kind;
  }
  if (typeof item.workload_eval_target_tokens === "number"
    && Number.isFinite(item.workload_eval_target_tokens)) {
    provenance.workload_eval_target_tokens = Math.trunc(item.workload_eval_target_tokens);
  }
  if (item.diagnostic_source_id) {
    provenance.diagnostic_source_id = item.diagnostic_source_id;
  }
  if (item.limited_placement_target_policy) {
    provenance.limited_placement_target_policy = item.limited_placement_target_policy;
  }
  if (item.target_selection_kind) {
    provenance.target_selection_kind = item.target_selection_kind;
  }
  if (typeof item.target_selection_rank === "number" && Number.isFinite(item.target_selection_rank)) {
    provenance.target_selection_rank = Math.trunc(item.target_selection_rank);
  }
  if (item.target_selection_source_id) {
    provenance.target_selection_source_id = item.target_selection_source_id;
  }
  if (typeof item.target_shared_threshold_mib === "number" && Number.isFinite(item.target_shared_threshold_mib)) {
    provenance.target_shared_threshold_mib = item.target_shared_threshold_mib;
  }
  if (!item.benchmark_scope) return provenance;
  return {
    ...provenance,
    benchmark_scope: item.benchmark_scope ?? null,
    target_context_tokens: item.target_context_tokens ?? null,
    target_context_provenance: item.target_context_provenance ?? null,
    target_parallelism: item.target_parallelism ?? null,
    target_parallelism_provenance: item.target_parallelism_provenance ?? null,
    target_workload_kind: item.target_workload_kind ?? null,
    target_tokens: item.target_tokens ?? null,
    target_tokens_provenance: item.target_tokens_provenance ?? null,
    target_minimum_observed_tokens: item.target_minimum_observed_tokens ?? null,
    target_minimum_observed_tokens_provenance: item.target_minimum_observed_tokens_provenance ?? null,
    target_primary_kv_profile: item.target_primary_kv_profile ?? null,
    target_primary_kv_profile_provenance: item.target_primary_kv_profile_provenance ?? null,
    placement_kv_profile: item.placement_kv_profile ?? null,
    limited_placement_target_policy: item.limited_placement_target_policy ?? null,
    target_selection_kind: item.target_selection_kind ?? null,
    target_selection_rank: item.target_selection_rank ?? null,
    target_selection_source_id: item.target_selection_source_id ?? null,
    target_shared_threshold_mib: item.target_shared_threshold_mib ?? null,
    target_fingerprint: item.target_fingerprint ?? null,
  };
}

export interface BenchRun {
  [key: string]: unknown;
  run_index?: number;
  timestamp?: string;
  run_started_at?: string;
  run_ended_at?: string;
  run_duration_ms?: number | null;
  gpu_energy_wh?: number | null;
  gpu_energy_j?: number | null;
  vram_before_mib?: number | null;
  vram_peak_mib?: number | null;
  vram_baseline_mib?: number | null;
  vram_baseline_pct?: number | null;
  vram_total_peak_mib?: number | null;
  vram_process_peak_mib?: number | null;
  vram_external_peak_mib?: number | null;
  /** Raw WDDM shared-memory total observed before llama-server starts. */
  shared_baseline_mib?: number | null;
  /** Final valid raw WDDM shared-memory total retained from load at readiness. */
  shared_model_ready_mib?: number | null;
  /** Highest raw WDDM shared-memory total observed over the whole run. */
  shared_total_peak_mib?: number | null;
  /** Highest raw WDDM shared-memory total observed after server readiness. */
  shared_request_peak_mib?: number | null;
  /** Peak WDDM shared-memory growth above the pre-run baseline. */
  shared_peak_mib?: number | null;
  load_sec?: number | null;
  load_ms?: number | null;
  ready?: boolean | null;
  ok?: boolean | null;
  error?: string | null;
  prompt_n?: number | null;
  prompt_tps?: number | null;
  eval_n?: number | null;
  eval_ms?: number | null;
  eval_tps?: number | null;
  cpu_model_mib?: number | null;
  cuda_model_mib?: number | null;
  kv_cache_mib?: number | null;
  compute_cuda_mib?: number | null;
  cuda_buffer_demand_mib?: number | null;
  cuda_buffer_headroom_mib?: number | null;
  compute_host_mib?: number | null;
  layers_offloaded?: string | null;
  effective_context_size?: number | null;
  effective_parallel_slots?: number | null;
  effective_n_parallel?: number | null;
  flash_attention_state?: "enabled" | "disabled" | "auto-disabled" | "unknown" | null;
  fit_status?: string | null;
  fit_status_source?: "llama.cpp" | "not-observed" | null;
  fit_observation_delta?: FitObservationDelta | null;
  unsupported_architecture?: string | null;
  ttft_sec?: number | null;
  prompt_ms?: number | null;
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
  workload_start_tokens?: number | null;
  workload_reused_tokens?: number | null;
  workload_observed_tokens?: number | null;
  workload_cumulative_prompt_ms?: number | null;
  kv_fill_ms?: number | null;
  kv_fill_cached_tokens?: number | null;
  resident_context_response?: ResidentContextResponse | null;
  total_request_ms?: number | null;
  latency_total_request_ms?: number | null;
  latency_error?: string | null;
  gpu_power_peak_w?: number | null;
  gpu_temp_peak_c?: number | null;
  gpu_util_avg_pct?: number | null;
  cpu_util_avg_pct?: number | null;
  ram_baseline_mib?: number | null;
  ram_used_peak_mib?: number | null;
  process_working_set_peak_mib?: number | null;
  process_private_bytes_peak_mib?: number | null;
  process_virtual_bytes_peak_mib?: number | null;
  process_disk_read_bytes_delta?: number | null;
  process_disk_read_peak_mb_s?: number | null;
  process_page_faults_delta?: number | null;
  process_page_faults_peak_per_sec?: number | null;
  system_page_reads_peak_per_sec?: number | null;
  system_pages_input_peak_per_sec?: number | null;
  pagefile_usage_peak_pct?: number | null;
  model_storage?: ModelStorage | null;
  paging_state?: PagingState | null;
  storage_diagnostic_reason?: string | null;
  process_virtual_headroom_gap_mib?: number | null;
  disk_read_peak_mb_s?: number | null;
  mmap_mode?: "mmap-disabled" | "mmap-default" | "mmap-forced-after-oom" | "not-measured" | string | null;
  mmap_policy_reason?: string | null;
  nommap_required_mib?: number | null;
  ram_available_before_load_mib?: number | null;
  mmap_rescue_reason?: string | null;
  mmap_rescue_alloc_bytes?: number | null;
  mmap_original_extra_args?: string | null;
  telemetry?: BenchTelemetryPoint[];
  failure?: import("../bench/failurePolicy.js").RuntimeFailure | null;
}

export interface ResidentContextResponse {
  ok: boolean;
  output_tokens: number;
  reused_tokens: number | null;
  recomputed_prefix_tokens: number | null;
  suffix_tokens: number | null;
  prompt_tokens: number | null;
  prompt_ms: number | null;
  prompt_tps: number | null;
  response_latency_ms: number | null;
  total_request_ms: number | null;
  error: string | null;
}

export interface BenchTelemetryPoint {
  elapsed_ms: number;
  phase:
    | "warmup"
    | "cache_reset"
    | "kv_cache_fill"
    | "generation"
    | "generation_reasoning"
    | "generation_answer"
    | "resident_context_response"
    // Legacy phase values retained for historical telemetry reads.
    | "kv_fill"
    | "throughput"
    | "latency_prompt"
    | "latency_eval"
    | "latency_reasoning"
    | "latency_answer";
  token_index?: number | null;
  rolling_tps?: number | null;
  event_index?: number | null;
  event_kind?: string | null;
  server_predicted_n?: number | null;
  server_predicted_ms?: number | null;
  server_tps?: number | null;
  delivery_gap_ms?: number | null;
  prompt_processed?: number | null;
  prompt_total?: number | null;
  prompt_cache?: number | null;
  prompt_time_ms?: number | null;
  vram_total_mib: number;
  vram_run_mib: number;
  ram_used_mib: number;
  process_working_set_mib?: number | null;
  process_private_bytes_mib?: number | null;
  process_virtual_bytes_mib?: number | null;
  process_disk_read_bytes?: number | null;
  process_disk_read_mb_s?: number | null;
  process_page_faults?: number | null;
  process_page_faults_per_sec?: number | null;
  disk_read_mb_s?: number | null;
  system_page_reads_per_sec?: number | null;
  system_pages_input_per_sec?: number | null;
  pagefile_usage_pct?: number | null;
  shared_mib: number | null;
  gpu_util_pct: number | null;
  cpu_util_pct: number | null;
  gpu_power_w?: number | null;
}

export interface ResultCoreSession {
  bench_session_id?: string;
  bench_session_started_at?: string;
  llama_server_version?: string;
}

export const METRIC_SCHEMA_VERSION = 16;

export type ModelStorage = "not-measured" | "memory-model" | "file-backed-model";
export type PagingState = "not-measured" | "not-observed" | "load-read" | "runtime-read";
export type KvConfiguredResidence = "gpu-kv" | "cpu-kv";
export type KvEffectiveResidence = "gpu-kv" | "gpu-cpu-kv" | "cpu-kv" | "cpu-disk-kv";
export type KvPressure = "low" | "ram-pressure" | "paging-correlated" | "expected-oom" | "allocation-failed" | "not-measured";
export type KvAllocationFailureDomain = "gpu" | "host" | "unknown" | null;
export type FitProjectionStatus = "success" | "not_fit" | "unknown";
export type FitObservationDelta =
  | "projected_fit_observed_success"
  | "projected_not_fit_but_observed_success"
  | "not_comparable";

export const METRIC_GLOSSARY = {
  load_ms: "Process start to /v1/models readiness; model load plus backend initialization.",
  prompt_ms: "llama.cpp prompt-processing duration for the measured request.",
  prompt_tps: "Prompt-processing throughput reported by llama.cpp.",
  eval_ms: "llama.cpp decode duration for the measured generated tokens.",
  ttfh_ms: "Client time from request start until HTTP response headers are available.",
  stream_open_ms: "Client time from request start until the first SSE frame; legacy alias: ttfr_ms.",
  client_ttft_ms: "Client time from request start until the first non-empty reasoning or answer delta.",
  server_prefill_ms: "Historical prompt-processing duration from llama-server's internal clock.",
  server_ttft_ms: "Server prompt processing plus first-token decode time when per-token timings are available.",
  tpot_ms: "Average steady-state time per generated token after the first token.",
  itl_p95_ms: "95th-percentile server-side inter-token latency.",
  e2e_first_reasoning_ms: "Client time until the first non-empty reasoning delta.",
  e2e_first_content_ms: "Client time until the first non-empty final-answer delta.",
  e2e_latency_ms: "Client time from request start until the streaming response completes.",
  delivery_gap_p95_ms: "95th-percentile interval between non-empty streamed text deltas at the client.",
  eval_tps: "Decode throughput for generated tokens; the primary speed metric.",
  total_request_ms: "Full measured streaming-request duration, excluding model load.",
  latency_total_request_ms: "Legacy alias for the measured streaming-request duration.",
  vram_baseline_mib: "System dedicated VRAM already used before the run.",
  vram_peak_mib: "Peak system dedicated VRAM observed during the run.",
  shared_baseline_mib: "Raw system WDDM shared-memory total before llama-server starts.",
  shared_model_ready_mib: "Final valid raw system WDDM shared-memory total retained from model loading at server readiness, before benchmark requests.",
  shared_total_peak_mib: "Highest raw system WDDM shared-memory total observed over the run.",
  shared_request_peak_mib: "Highest raw system WDDM shared-memory total observed after llama-server readiness, including benchmark requests.",
  shared_peak_mib: "Peak WDDM shared-memory growth above the pre-run baseline.",
  ram_used_peak_mib: "Peak reduction in available system RAM relative to the pre-run baseline.",
  process_working_set_peak_mib: "Peak physical RAM resident in the llama-server process.",
  process_private_bytes_peak_mib: "Peak private/committed memory attributed to the llama-server process.",
  process_virtual_bytes_peak_mib: "Peak virtual address space used by the llama-server process.",
  process_disk_read_bytes_delta: "Approximate bytes read from disk by the llama-server process during the run.",
  process_disk_read_peak_mb_s: "Peak process-level disk read rate observed for llama-server.",
  process_page_faults_delta: "Process page-fault counter delta for llama-server; Windows includes soft and hard faults.",
  process_page_faults_peak_per_sec: "Peak process page-fault rate for llama-server; Windows includes soft and hard faults.",
  system_page_reads_peak_per_sec: "Peak system Memory\\Page Reads/sec; physical hard-fault disk read signal, not process-specific.",
  system_pages_input_peak_per_sec: "Peak system Memory\\Pages Input/sec; physical hard-fault pages read, not process-specific.",
  pagefile_usage_peak_pct: "Peak Paging File(_Total) percent usage observed during the run.",
  model_storage: "Diagnostic interpretation of whether model files are loaded as memory-model or file-backed-model.",
  paging_state: "Diagnostic storage read phase: not-observed, load-read, runtime-read, or not-measured.",
  kv_configured_residence: "Configured KV cache residence requested by launch args: gpu-kv or cpu-kv.",
  kv_effective_residence: "Effective KV cache residence after observed shared/RAM/pagefile pressure.",
  kv_pressure: "KV-specific pressure classification: low, ram-pressure, paging-correlated, expected-oom, allocation-failed, or not-measured.",
  kv_eval_drop_pct: "Descriptive eval throughput drop versus the local same-config baseline.",
  kv_allocation_failure_domain: "Allocation failure domain for KV/context failures: gpu, host, unknown, or null.",
  kv_pressure_reason: "Short explanation for the derived KV residence/pressure labels.",
  process_virtual_headroom_gap_mib: "Virtual address space minus working set; large gaps with mmap indicate file-backed residency.",
  gpu_util_avg_pct: "Average GPU utilization across collected samples.",
  cpu_util_avg_pct: "Average total CPU utilization across collected samples.",
  gpu_energy_wh: "Estimated GPU-board energy used during the measured run, integrated from sampled power over elapsed time.",
  run_duration_ms: "Wall-clock duration from the beginning to the end of the measured llama-server run.",
  telemetry: "Time-series samples for prompt processing, reasoning, answer, server generation rate, delivery gaps, memory pressure, and utilization.",
  workload_prompt_tokens: "Actual prompt tokens prepared for the measured workload.",
  workload_target_tokens: "Requested prompt depth for the measured workload.",
  workload_mode: "Capacity strategy role: capacity-control or resident-context.",
  configured_context_tokens: "Configured llama-server context capacity for this workload.",
  workload_eval_target_tokens: "Requested decode-token count paired with the workload.",
  workload_start_tokens: "Resident prompt depth at the start of this workload segment.",
  workload_reused_tokens: "Prompt tokens reused from the resident KV cache for this workload.",
  workload_observed_tokens: "Prompt tokens observed as processed for this workload segment.",
  workload_cumulative_prompt_ms: "Cumulative prompt-processing duration through this resident-context checkpoint.",
  cuda_buffer_demand_mib: "Sum of declared CUDA model, KV, compute, and optional recurrent-state buffers across complete devices.",
  cuda_buffer_headroom_mib: "Minimum per-device declared free VRAM minus declared CUDA buffer demand; null when device evidence is incomplete.",
  resident_context_response: "Advisory 8-token follow-up latency measured while the cold-filled context remains resident; never ranking evidence.",
  kv_fill_cached_tokens: "Prompt tokens reused from the prepared KV prefix by the measured request.",
  fit_status: "llama.cpp fit-params projection: success, not_fit, or unknown; never an observed run failure.",
  fit_observation_delta: "Comparison between the llama.cpp fit projection and the observed run outcome.",
} as const;

export interface ParsedLlamaServerStderr {
  cpu_model_mib?: number;
  cuda_model_mib?: number;
  kv_cache_mib?: number;
  compute_cuda_mib?: number;
  compute_host_mib?: number;
  cuda_buffer_demand_mib: number | null;
  cuda_buffer_headroom_mib: number | null;
  layers_offloaded?: string;
  effective_context_size?: number;
  effective_parallel_slots?: number;
  effective_n_parallel?: number;
  flash_attention_state?: "enabled" | "disabled" | "auto-disabled" | "unknown";
  unsupported_architecture?: string;
  fit_status: FitProjectionStatus;
}

export function median(values: Array<number | null | undefined> | null | undefined): number | null {
  if (!values) return null;
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  const sorted = nums.slice().sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function int(value: unknown, fallback = 0): number {
  const n = num(value);
  return n === null ? fallback : Math.trunc(n);
}

function max(values: Array<number | null | undefined>): number {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return nums.length === 0 ? 0 : Math.max(...nums);
}

function roundOrNull(value: number | null, digits: number): number | null {
  return value === null ? null : round(value, digits);
}

function aggregateResidentContextResponse(
  runs: BenchRun[],
  required: boolean,
): ResidentContextResponse | null {
  if (!required) return null;
  const samples = runs
    .map((run) => run.resident_context_response)
    .filter((value): value is ResidentContextResponse =>
      Boolean(value && typeof value === "object"));
  const successes = samples.filter((sample) => sample.ok === true);

  const metric = (field: keyof ResidentContextResponse): number | null =>
    median(successes.map((sample) => num(sample[field])));
  const firstError = samples
    .filter((sample) => sample.ok !== true)
    .map((sample) => typeof sample.error === "string" && sample.error.trim()
      ? sample.error.trim()
      : null)
    .find((value): value is string => value !== null) ?? null;
  const failedCount = runs.length - successes.length;
  const ok = failedCount === 0;
  const firstCause = firstError
    ?? (samples.length < runs.length ? "missing probe result" : "unknown error");

  return {
    ok,
    output_tokens: 8,
    reused_tokens: roundOrNull(metric("reused_tokens"), 0),
    recomputed_prefix_tokens: roundOrNull(metric("recomputed_prefix_tokens"), 0),
    suffix_tokens: roundOrNull(metric("suffix_tokens"), 0),
    prompt_tokens: roundOrNull(metric("prompt_tokens"), 0),
    prompt_ms: roundOrNull(metric("prompt_ms"), 2),
    prompt_tps: roundOrNull(metric("prompt_tps"), 2),
    response_latency_ms: roundOrNull(metric("response_latency_ms"), 2),
    total_request_ms: roundOrNull(metric("total_request_ms"), 2),
    error: ok
      ? null
      : `${failedCount}/${runs.length} resident-context probes failed: ${firstCause}`,
  };
}

function parameterCountBillions(
  result: Record<string, unknown>,
  countField: string,
  sourceField: string,
  validSource: string,
): { value: number | null; source: string | null } {
  const count = num(result[countField]);
  const source = typeof result[sourceField] === "string" ? result[sourceField] as string : null;
  if (count === null || count <= 0 || source !== validSource) return { value: null, source: null };
  return { value: count / 1e9, source };
}

export function inferFitStatus(
  status: string | null | undefined,
  _ok?: boolean,
  _sharedPeakMib?: number,
  _sharedConfirmMib?: number,
): FitProjectionStatus {
  if (status === "success" || status === "not_fit") return status;
  return "unknown";
}

export function fitObservationDelta(
  fitStatus: string | null | undefined,
  ok: boolean,
): FitObservationDelta {
  if (!ok) return "not_comparable";
  if (fitStatus === "success") return "projected_fit_observed_success";
  if (fitStatus === "not_fit") return "projected_not_fit_but_observed_success";
  return "not_comparable";
}

export function parseLlamaServerStderr(stderr: string): ParsedLlamaServerStderr {
  const out: ParsedLlamaServerStderr = {
    cuda_buffer_demand_mib: null,
    cuda_buffer_headroom_mib: null,
    fit_status: "unknown",
  };
  type NumericStderrKey =
    | "cpu_model_mib"
    | "cuda_model_mib"
    | "kv_cache_mib"
    | "compute_cuda_mib"
    | "compute_host_mib";
  const numeric: Array<[NumericStderrKey, RegExp]> = [
    ["cpu_model_mib", /CPU model buffer size\s*=\s*([\d.]+)/],
    ["cuda_model_mib", /CUDA0 model buffer size\s*=\s*([\d.]+)/],
    ["kv_cache_mib", /CUDA0 KV buffer size\s*=\s*([\d.]+)/],
    ["compute_cuda_mib", /CUDA0 compute buffer size\s*=\s*([\d.]+)/],
    ["compute_host_mib", /CUDA_Host compute buffer size\s*=\s*([\d.]+)/],
  ];
  for (const [key, pattern] of numeric) {
    const match = stderr.match(pattern);
    if (match) out[key] = Number.parseFloat(match[1]);
  }
  type CudaDeviceEvidence = {
    free?: number;
    model?: number;
    kv?: number;
    rs?: number;
    compute?: number;
  };
  const cudaDevices = new Map<number, CudaDeviceEvidence>();
  const cudaDevice = (index: number): CudaDeviceEvidence => {
    const existing = cudaDevices.get(index);
    if (existing) return existing;
    const created: CudaDeviceEvidence = {};
    cudaDevices.set(index, created);
    return created;
  };
  for (const match of stderr.matchAll(
    /using device CUDA(\d+).*?-\s*([\d.]+)\s*MiB free/gi,
  )) {
    cudaDevice(Number.parseInt(match[1], 10)).free = Number.parseFloat(match[2]);
  }
  for (const match of stderr.matchAll(
    /CUDA(\d+)\s+(model|KV|RS|compute) buffer size\s*=\s*([\d.]+)\s*MiB/gi,
  )) {
    const device = cudaDevice(Number.parseInt(match[1], 10));
    const kind = match[2].toLowerCase();
    const value = Number.parseFloat(match[3]);
    if (kind === "model") device.model = value;
    else if (kind === "kv") device.kv = value;
    else if (kind === "rs") device.rs = value;
    else if (kind === "compute") device.compute = value;
  }
  const bufferDevices = [...cudaDevices.values()].filter((device) =>
    device.model !== undefined
    || device.kv !== undefined
    || device.rs !== undefined
    || device.compute !== undefined);
  const completeCudaEvidence = bufferDevices.length > 0 && bufferDevices.every((device) =>
    Number.isFinite(device.free)
    && Number.isFinite(device.model)
    && Number.isFinite(device.kv)
    && Number.isFinite(device.compute));
  if (completeCudaEvidence) {
    const demands = bufferDevices.map((device) =>
      (device.model as number)
      + (device.kv as number)
      + (device.compute as number)
      + (device.rs ?? 0));
    out.cuda_buffer_demand_mib = round(
      demands.reduce((total, demand) => total + demand, 0),
      2,
    );
    out.cuda_buffer_headroom_mib = round(
      Math.min(...bufferDevices.map((device, index) =>
        (device.free as number) - demands[index])),
      2,
    );
  }
  const layers = stderr.match(/offloaded (\d+)\/(\d+) layers/);
  if (layers) out.layers_offloaded = `${layers[1]}/${layers[2]}`;
  const slotContext = stderr.match(/new slot, n_ctx\s*=\s*(\d+)/);
  if (slotContext) out.effective_context_size = Number.parseInt(slotContext[1], 10);
  const slots = stderr.match(/initializing slots, n_slots\s*=\s*(\d+)/);
  if (slots) out.effective_parallel_slots = Number.parseInt(slots[1], 10);
  const nParallel = stderr.match(/n_parallel\s*(?:is set to auto,\s*using\s*)?n_parallel\s*=\s*(\d+)/);
  if (nParallel) out.effective_n_parallel = Number.parseInt(nParallel[1], 10);
  if (/Flash Attention was auto, set to disabled/i.test(stderr)) out.flash_attention_state = "auto-disabled";
  else if (/flash attention.*disabled/i.test(stderr)) out.flash_attention_state = "disabled";
  else if (/flash attention.*enabled/i.test(stderr)) out.flash_attention_state = "enabled";
  const architecture = stderr.match(/unknown model architecture: '([^']+)'/);
  if (architecture) out.unsupported_architecture = architecture[1];
  if (/successfully fit params/i.test(stderr)) out.fit_status = "success";
  else if (/failed to fit params/i.test(stderr)) out.fit_status = "not_fit";
  return out;
}

function argValue(args: string | null | undefined, names: string[]): string | null {
  if (!args) return null;
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = args.match(new RegExp(`(?:^|\\s)${escaped}\\s+([^\\s]+)`));
    if (match) return match[1];
  }
  return null;
}

function argInt(args: string | null | undefined, names: string[]): number | null {
  const value = argValue(args, names);
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function finalizeBenchRun(payload: {
  run: BenchRun;
  stderr: string;
  cfg: BenchConfig;
}): BenchRun {
  const parsed = parseLlamaServerStderr(payload.stderr);
  const vramTotal = int(payload.cfg.hardware?.vram_total_mib);
  const peakVram = int(payload.run.vram_peak_mib);
  const sharedPeak = num(payload.run.shared_peak_mib);
  const confirm = int(payload.cfg.wddm_detection?.shared_delta_confirm_mib, 500);
  const saturation = vramTotal > 0 ? peakVram / vramTotal : 0;
  const fitStatus = inferFitStatus(parsed.fit_status);
  return {
    metric_schema_version: METRIC_SCHEMA_VERSION,
    ...payload.run,
    ...parsed,
    fit_status: fitStatus,
    fit_status_source: fitStatus === "unknown" ? "not-observed" : "llama.cpp",
    fit_observation_delta: fitObservationDelta(fitStatus, payload.run.ok === true),
    wddm_vram_saturation: round(saturation, 3),
    wddm_flag_shared_pos: sharedPeak === null ? null : sharedPeak >= confirm,
  };
}

export function getFailureReason(result: Record<string, unknown>, _sharedConfirmMib = 500): string | null {
  if (result.ok === true) return null;
  const structured = result.failure as { cause?: unknown } | null | undefined;
  if (typeof structured?.cause === "string") return structured.cause;
  const error = String(result.error ?? "");
  if (error.startsWith("llama.cpp compatibility check failed:")) return "unsupported_argument";
  if (/GGML_ASSERT|ggml assertion|assertion.*failed/i.test(error)) return "engine_assert";
  if (result.unsupported_architecture) return "unsupported_architecture";
  if (result.ready === false) return "load_process_exit";
  return "unknown";
}

export function contextSizeFromArgs(extraArgs: string | null | undefined): number | null {
  const m = String(extraArgs ?? "").match(/--ctx-size\s+(\d+)/);
  if (!m) return null;
  const parsed = Number.parseInt(m[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function deriveResultFields(
  result: Record<string, unknown>,
  vramTotalMib: number,
  options: { vramBudgetMib?: number | null } = {},
): {
  time_total_sec: number | null;
  headroom_mib: number;
  ctx_size: number | null;
} {
  const promptN = int(result.prompt_n);
  const evalN = int(result.eval_n);
  const promptTps = num(result.prompt_tps) ?? 0;
  const evalTps = num(result.eval_tps) ?? 0;
  const timeTotal = promptN > 0 && evalN > 0 && promptTps > 0 && evalTps > 0
    ? round((promptN / promptTps) + (evalN / evalTps), 2)
    : null;
  const budget = num(options.vramBudgetMib)
    ?? num(result.vram_driver_usable_mib)
    ?? num(result.vram_budget_mib)
    ?? Math.trunc(vramTotalMib);
  const peak = num(result.vram_total_peak_mib) ?? num(result.vram_peak_mib) ?? 0;
  const headroom = Math.trunc(budget - peak);
  return {
    time_total_sec: timeTotal,
    headroom_mib: headroom,
    ctx_size: contextSizeFromArgs(typeof result.extra_args === "string" ? result.extra_args : ""),
  };
}

function telemetryPointsForStorage(result: Record<string, unknown>): BenchTelemetryPoint[] {
  const points: BenchTelemetryPoint[] = [];
  if (Array.isArray(result.telemetry)) points.push(...result.telemetry as BenchTelemetryPoint[]);
  if (Array.isArray(result.runs)) {
    for (const run of result.runs as Array<Record<string, unknown>>) {
      if (Array.isArray(run.telemetry)) points.push(...run.telemetry as BenchTelemetryPoint[]);
    }
  }
  return points;
}

function requestDiskReadEvidence(result: Record<string, unknown>): { observed: boolean; peakMbS: number | null; deltaBytes: number | null } {
  const requestPhases = new Set([
    "kv_cache_fill", "generation", "generation_reasoning", "generation_answer",
    "throughput", "latency_prompt", "latency_eval", "latency_reasoning", "latency_answer",
  ]);
  const points = telemetryPointsForStorage(result).filter((point) => requestPhases.has(String(point.phase)));
  if (points.length === 0) return { observed: false, peakMbS: null, deltaBytes: null };
  const processPeakMbS = max(points.map((point) => num(point.process_disk_read_mb_s)));
  const systemPeakMbS = max(points.map((point) => num(point.disk_read_mb_s)));
  const peakMbS = Math.max(processPeakMbS ?? 0, systemPeakMbS ?? 0);
  const systemSamplesAboveThreshold = points.filter((point) => (num(point.disk_read_mb_s) ?? 0) >= 128).length;
  const byteSamples = points.map((point) => num(point.process_disk_read_bytes)).filter((value): value is number => value !== null && value >= 0);
  const deltaBytes = byteSamples.length >= 2 ? Math.max(...byteSamples) - Math.min(...byteSamples) : null;
  return {
    observed: processPeakMbS >= 128 || systemSamplesAboveThreshold >= 2 || (deltaBytes !== null && deltaBytes >= 512 * 1024 * 1024),
    peakMbS,
    deltaBytes,
  };
}


const REQUEST_PAGE_READS_THRESHOLD_PER_SEC = 128;
const REQUEST_PAGES_INPUT_THRESHOLD_PER_SEC = 512;
const RAM_HEADROOM_PRESSURE_MIB = 2048;

function requestPageReadEvidence(result: Record<string, unknown>): {
  observed: boolean;
  pageReadsPeakPerSec: number | null;
  pagesInputPeakPerSec: number | null;
} {
  const requestPhases = new Set([
    "kv_cache_fill", "generation", "generation_reasoning", "generation_answer",
    "throughput", "latency_prompt", "latency_eval", "latency_reasoning", "latency_answer",
  ]);
  const points = telemetryPointsForStorage(result).filter((point) => requestPhases.has(String(point.phase)));
  if (points.length === 0) return { observed: false, pageReadsPeakPerSec: null, pagesInputPeakPerSec: null };
  const pageReadsPeak = max(points.map((point) => num(point.system_page_reads_per_sec)));
  const pagesInputPeak = max(points.map((point) => num(point.system_pages_input_per_sec)));
  return {
    observed: pageReadsPeak >= REQUEST_PAGE_READS_THRESHOLD_PER_SEC || pagesInputPeak >= REQUEST_PAGES_INPUT_THRESHOLD_PER_SEC,
    pageReadsPeakPerSec: pageReadsPeak,
    pagesInputPeakPerSec: pagesInputPeak,
  };
}

function hasNoKvOffloadArg(args: unknown): boolean {
  return /(?:^|\s)(?:-nkvo|--no-kv-offload)(?:\s|$)/.test(String(args ?? ""));
}

function kvComparableKey(result: Record<string, unknown>): string {
  return [
    String(result.model ?? ""),
    String(result.variant ?? ""),
    String(result.extra_args ?? ""),
  ].join("|");
}

function evalDropPct(result: Record<string, unknown>, anchorEvalTps: number | null | undefined): number | null {
  const evalTps = num(result.eval_tps);
  if (anchorEvalTps === null || anchorEvalTps === undefined || !Number.isFinite(anchorEvalTps) || anchorEvalTps <= 0 || evalTps === null) return null;
  return Math.max(0, round(((anchorEvalTps - evalTps) / anchorEvalTps) * 100, 1));
}

function allocationFailureDomain(result: Record<string, unknown>): { failed: boolean; domain: KvAllocationFailureDomain } {
  if (result.ok === true) return { failed: false, domain: null };
  const failure = result.failure as Record<string, unknown> | null | undefined;
  const haystack = [
    result.error,
    result.failure_reason,
    failure?.cause,
    failure?.phase,
    failure?.evidence,
  ].map((value) => String(value ?? "")).join(" ").toLowerCase();
  if (!/(oom|out of memory|failed to allocate|allocation|malloc|memory)/i.test(haystack)) return { failed: false, domain: null };
  if (/(cuda|cudamalloc|ggml_cuda|vram)/i.test(haystack)) return { failed: true, domain: "gpu" };
  if (/(host|ram|buffer of size|malloc|system memory)/i.test(haystack)) return { failed: true, domain: "host" };
  return { failed: true, domain: "unknown" };
}

function ramPressureEvidence(result: Record<string, unknown>, requestObserved: boolean): boolean {
  if (requestObserved) return true;
  const ramAvailable = num(result.ram_available_before_load_mib);
  const ramUsed = num(result.ram_used_peak_mib);
  if (ramAvailable !== null && ramUsed !== null && ramAvailable - ramUsed <= RAM_HEADROOM_PRESSURE_MIB) return true;
  const systemPageReads = num(result.system_page_reads_peak_per_sec);
  const systemPagesInput = num(result.system_pages_input_peak_per_sec);
  return (systemPageReads ?? 0) >= REQUEST_PAGE_READS_THRESHOLD_PER_SEC
    || (systemPagesInput ?? 0) >= REQUEST_PAGES_INPUT_THRESHOLD_PER_SEC;
}

function normalizeMmapMode(value: unknown): "mmap-disabled" | "mmap-default" | "mmap-forced-after-oom" | "not-measured" {
  const raw = String(value ?? "").toLowerCase();
  if (raw === "mmap-disabled" || raw === "no-mmap") return "mmap-disabled";
  if (raw === "mmap-default" || raw === "mmap-chosen") return "mmap-default";
  if (raw === "mmap-forced-after-oom") return "mmap-forced-after-oom";
  return "not-measured";
}

export function deriveStorageDiagnostics(result: Record<string, unknown>): {
  model_storage: ModelStorage;
  paging_state: PagingState;
  storage_diagnostic_reason: string | null;
  process_virtual_headroom_gap_mib: number | null;
} {
  if (result.ok !== true) {
    return {
      model_storage: "not-measured",
      paging_state: "not-measured",
      storage_diagnostic_reason: "No successful measured run is available for storage diagnostics.",
      process_virtual_headroom_gap_mib: null,
    };
  }
  const mmapMode = normalizeMmapMode(result.mmap_mode);
  const workingSet = num(result.process_working_set_peak_mib);
  const privateBytes = num(result.process_private_bytes_peak_mib);
  const virtualBytes = num(result.process_virtual_bytes_peak_mib);
  const processReadPeak = num(result.process_disk_read_peak_mb_s);
  const systemReadPeak = num(result.disk_read_peak_mb_s);
  const processReadDelta = num(result.process_disk_read_bytes_delta);
  const loadMs = num(result.load_ms) ?? (num(result.load_sec) === null ? null : (num(result.load_sec) as number) * 1000);
  const virtualGap = virtualBytes !== null && workingSet !== null
    ? Math.max(0, virtualBytes - workingSet)
    : null;
  const modelStorage: ModelStorage = mmapMode === "mmap-disabled"
    ? "memory-model"
    : mmapMode === "mmap-default" || mmapMode === "mmap-forced-after-oom"
      ? "file-backed-model"
      : "not-measured";
  const diskTelemetryMissing = processReadPeak === null
    && systemReadPeak === null
    && processReadDelta === null
    && telemetryPointsForStorage(result).length === 0;
  const readObserved = (processReadPeak !== null && processReadPeak >= 128)
    || (systemReadPeak !== null && systemReadPeak >= 512)
    || (processReadDelta !== null && processReadDelta >= 1024 * 1024 * 1024);
  const slowMmapLoad = modelStorage === "file-backed-model" && loadMs !== null && loadMs >= 30000;
  const requestDisk = requestDiskReadEvidence(result);
  const requestPages = requestPageReadEvidence(result);
  const requestObserved = requestDisk.observed || requestPages.observed;
  const pagingState: PagingState = diskTelemetryMissing
    ? "not-measured"
    : requestObserved
      ? "runtime-read"
      : readObserved || slowMmapLoad
        ? "load-read"
        : "not-observed";
  const reasonParts: string[] = [];
  if (modelStorage === "memory-model") reasonParts.push("Model files were loaded eagerly with mmap disabled.");
  if (modelStorage === "file-backed-model") reasonParts.push("Model files were mmap/file-backed.");
  if (modelStorage === "not-measured") reasonParts.push("Model storage mode was not measured.");
  if (virtualGap !== null) reasonParts.push(`Virtual address space exceeded working set by ${Math.round(virtualGap)} MiB.`);
  if (privateBytes !== null && workingSet !== null) {
    reasonParts.push(`Working set/private bytes were ${Math.round(workingSet)}/${Math.round(privateBytes)} MiB.`);
  }
  if (readObserved) {
    reasonParts.push(`Disk read signal observed (process peak ${processReadPeak ?? "n/a"} MB/s, system peak ${systemReadPeak ?? "n/a"} MB/s).`);
  }
  if (requestDisk.observed) {
    reasonParts.push(`Request-phase disk read observed (peak ${requestDisk.peakMbS ?? "n/a"} MB/s, delta ${requestDisk.deltaBytes ?? "n/a"} bytes).`);
  }
  if (requestPages.observed) {
    reasonParts.push(`Request-phase page reads/input observed (${requestPages.pageReadsPeakPerSec ?? "n/a"}/${requestPages.pagesInputPeakPerSec ?? "n/a"} per sec).`);
  }
  if (slowMmapLoad) reasonParts.push(`Mmap load time was ${Math.round(loadMs)} ms.`);
  return {
    model_storage: modelStorage,
    paging_state: pagingState,
    storage_diagnostic_reason: reasonParts.length ? reasonParts.join(" ") : null,
    process_virtual_headroom_gap_mib: virtualGap === null ? null : Math.round(virtualGap),
  };
}


export function deriveKvDiagnostics(
  result: Record<string, unknown>,
  options: { sharedThresholdMib?: number | null; anchorEvalTps?: number | null } = {},
): {
  kv_configured_residence: KvConfiguredResidence;
  kv_effective_residence: KvEffectiveResidence | null;
  kv_pressure: KvPressure;
  kv_pressure_reason: string | null;
  kv_eval_drop_pct: number | null;
  kv_allocation_failure_domain: KvAllocationFailureDomain;
} {
  const configured: KvConfiguredResidence = hasNoKvOffloadArg(result.extra_args) ? "cpu-kv" : "gpu-kv";
  const sharedThreshold = Math.max(0, Math.trunc(options.sharedThresholdMib ?? 500));
  const sharedPeak = num(result.shared_peak_mib) ?? 0;
  const sharedObserved = sharedPeak >= sharedThreshold;
  const disk = requestDiskReadEvidence(result);
  const pages = requestPageReadEvidence(result);
  const requestObserved = disk.observed || pages.observed;
  const dropPct = evalDropPct(result, options.anchorEvalTps);
  const allocation = allocationFailureDomain(result);
  const ramPressure = configured === "cpu-kv" && ramPressureEvidence(result, requestObserved);
  const pressureTelemetryMeasured = disk.peakMbS !== null
    || disk.deltaBytes !== null
    || pages.pageReadsPeakPerSec !== null
    || pages.pagesInputPeakPerSec !== null
    || num(result.ram_available_before_load_mib) !== null
    || num(result.ram_used_peak_mib) !== null
    || num(result.system_page_reads_peak_per_sec) !== null
    || num(result.system_pages_input_peak_per_sec) !== null;
  const gpuKvSharedPressure = configured === "gpu-kv"
    && sharedObserved
    && (requestObserved || sharedPeak >= 1024);

  let pressure: KvPressure = "low";
  if (allocation.failed) pressure = "allocation-failed";
  else if (configured === "cpu-kv" && requestObserved) pressure = "paging-correlated";
  else if (gpuKvSharedPressure || ramPressure) pressure = "ram-pressure";
  else if (configured === "cpu-kv" && !pressureTelemetryMeasured) pressure = "not-measured";

  let effective: KvEffectiveResidence | null = null;
  if (!allocation.failed && configured === "gpu-kv") effective = gpuKvSharedPressure ? "gpu-cpu-kv" : "gpu-kv";
  else if (!allocation.failed && configured === "cpu-kv" && pressure === "paging-correlated") effective = "cpu-disk-kv";
  else if (!allocation.failed && configured === "cpu-kv" && (pressure === "low" || pressure === "ram-pressure")) effective = "cpu-kv";

  const reasonParts: string[] = [`configured ${configured}`];
  if (effective) reasonParts.push(`effective ${effective}`);
  if (sharedObserved) {
    if (gpuKvSharedPressure && requestObserved) {
      reasonParts.push(`shared ${sharedPeak} MiB >= ${sharedThreshold} MiB with direct request-phase paging evidence`);
    } else if (gpuKvSharedPressure) {
      reasonParts.push(`shared ${sharedPeak} MiB reached the absolute 1024 MiB pressure-evidence floor`);
    } else {
      reasonParts.push(`shared ${sharedPeak} MiB >= ${sharedThreshold} MiB without corroborating KV pressure evidence`);
    }
  }
  if (dropPct !== null) reasonParts.push(`eval drop ${dropPct}% vs local anchor`);
  if (disk.observed) reasonParts.push(`request disk read peak ${disk.peakMbS ?? "n/a"} MB/s`);
  if (pages.observed) reasonParts.push(`request page reads/input ${pages.pageReadsPeakPerSec ?? "n/a"}/${pages.pagesInputPeakPerSec ?? "n/a"} per sec`);
  if (ramPressure && !requestObserved) reasonParts.push("RAM headroom pressure evidence observed without direct paging confirmation");
  if (allocation.failed) reasonParts.push(`allocation failure domain ${allocation.domain ?? "unknown"}`);
  if (pressure === "not-measured") reasonParts.push("missing pressure telemetry for CPU-KV classification");

  return {
    kv_configured_residence: configured,
    kv_effective_residence: effective,
    kv_pressure: pressure,
    kv_pressure_reason: reasonParts.join(". ") + ".",
    kv_eval_drop_pct: dropPct,
    kv_allocation_failure_domain: allocation.domain,
  };
}

export function runStats(result: Record<string, unknown>): {
  run_count: number;
  first_eval_tps: number | null;
  repeat_eval_tps: number | null;
  eval_min_tps: number | null;
  eval_max_tps: number | null;
  eval_spread_pct: number;
} {
  const runs = Array.isArray(result.runs) ? result.runs as Array<Record<string, unknown>> : [];
  let samples = runs.map((r) => num(r.eval_tps)).filter((v): v is number => v !== null);
  if (samples.length === 0) {
    const top = num(result.eval_tps);
    if (top !== null) samples = [top];
  }
  const runCount = num(result.run_count) ?? (runs.length > 0 ? runs.length : samples.length);
  const first = num(result.first_eval_tps) ?? (samples.length > 0 ? samples[0] : null);
  const repeat = num(result.repeat_eval_tps) ?? (samples.length > 1 ? median(samples.slice(1)) : null);
  const minEval = num(result.eval_min_tps) ?? (samples.length > 0 ? Math.min(...samples) : null);
  const maxEval = num(result.eval_max_tps) ?? (samples.length > 0 ? Math.max(...samples) : null);
  const spread = num(result.eval_spread_pct) ?? (
    samples.length > 1 && num(result.eval_tps) !== null && (num(result.eval_tps) ?? 0) > 0 && minEval !== null && maxEval !== null
      ? round(((maxEval - minEval) / (num(result.eval_tps) as number)) * 100, 1)
      : 0
  );
  return {
    run_count: Math.trunc(runCount),
    first_eval_tps: roundOrNull(first, 2),
    repeat_eval_tps: roundOrNull(repeat, 2),
    eval_min_tps: roundOrNull(minEval, 2),
    eval_max_tps: roundOrNull(maxEval, 2),
    eval_spread_pct: spread,
  };
}

export function buildReportRows(
  results: Array<Record<string, unknown>>,
  vramTotalMib: number,
  options: {
    vramBudgetMib?: number | null;
    vramDriverUsableMib?: number | null;
    vramBudgetSource?: string | null;
    sharedThresholdMib?: number | null;
  } = {},
): Array<Record<string, unknown>> {
  const coldByModel = new Map<string, { disk: number; loadMs: number | null }>();
  const ordered = [...results].sort((a, b) => String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? "")));
  for (const result of ordered) {
    const model = String(result.model ?? "");
    const disk = num(result.disk_read_peak_mb_s) ?? 0;
    const loadMs = num(result.load_ms) ?? (num(result.load_sec) === null ? null : round((num(result.load_sec) as number) * 1000, 2));
    const current = coldByModel.get(model);
    if (!current || disk > current.disk) coldByModel.set(model, { disk, loadMs });
  }

  const kvAnchorEvalByConfig = new Map<string, number>();
  for (const result of results) {
    if (
      (result.workload_kind ?? "baseline") !== "baseline"
      && result.workload_mode !== "capacity-control"
    ) {
      continue;
    }
    const evalTps = num(result.eval_tps);
    if (evalTps === null || evalTps <= 0) continue;
    const key = kvComparableKey(result);
    const current = kvAnchorEvalByConfig.get(key);
    if (current === undefined || evalTps > current) kvAnchorEvalByConfig.set(key, evalTps);
  }

  const memoryPolicies = deriveMemoryPolicies(results, vramTotalMib, {
    vramBudgetMib: options.vramBudgetMib ?? null,
    vramDriverUsableMib: options.vramDriverUsableMib ?? null,
    vramBudgetSource: options.vramBudgetSource ?? null,
    sharedThresholdMib: options.sharedThresholdMib ?? undefined,
  });
  return results.map((result) => {
    const cold = coldByModel.get(String(result.model ?? ""));
    const totalParams = parameterCountBillions(
      result,
      "gguf_total_parameter_count",
      "gguf_total_parameter_count_source",
      "gguf-tensor-shapes",
    );
    const activeParams = parameterCountBillions(
      result,
      "gguf_active_parameter_count",
      "gguf_active_parameter_count_source",
      "gguf-gemma4-moe-v1",
    );
    const paramsB = totalParams.value;
    const storageDiagnostics = deriveStorageDiagnostics(result);
    const kvDiagnostics = deriveKvDiagnostics({ ...result, ...storageDiagnostics }, {
      sharedThresholdMib: options.sharedThresholdMib ?? null,
      anchorEvalTps: kvAnchorEvalByConfig.get(kvComparableKey(result)) ?? null,
    });
    return {
      ...result,
      metric_schema_version: num(result.metric_schema_version) ?? METRIC_SCHEMA_VERSION,
      model_size_bytes: num(result.model_size_bytes),
      total_params_b: roundOrNull(totalParams.value, 3),
      total_params_source: totalParams.source,
      active_params_b: roundOrNull(activeParams.value, 3),
      active_params_source: activeParams.source,
      capability_params_b: roundOrNull(paramsB, 3),
      capability_params_source: totalParams.source,
      capability_class: capabilityClassForTotalParamsB(paramsB),
      row_role: inferRowRole(result),
      failure_reason: result.failure_reason ?? null,
      unsupported_architecture: result.unsupported_architecture ?? null,
      ready: result.ready ?? null,
      prompt_n: num(result.prompt_n),
      prompt_ms: num(result.prompt_ms),
      eval_ms: num(result.eval_ms),
      ttfr_ms: num(result.ttfr_ms),
      e2e_ttft_ms: num(result.e2e_ttft_ms),
      ttfh_ms: num(result.ttfh_ms),
      stream_open_ms: num(result.stream_open_ms) ?? num(result.ttfr_ms),
      client_ttft_ms: num(result.client_ttft_ms) ?? num(result.e2e_ttft_ms),
      e2e_first_reasoning_ms: num(result.e2e_first_reasoning_ms),
      e2e_first_content_ms: num(result.e2e_first_content_ms),
      reasoning_delay_ms: num(result.reasoning_delay_ms),
      e2e_latency_ms: num(result.e2e_latency_ms) ?? num(result.latency_total_request_ms),
      server_ttft_ms: num(result.server_ttft_ms),
      tpot_ms: num(result.tpot_ms),
      itl_p95_ms: num(result.itl_p95_ms),
      delivery_gap_median_ms: num(result.delivery_gap_median_ms),
      delivery_gap_p95_ms: num(result.delivery_gap_p95_ms),
      delivery_gap_max_ms: num(result.delivery_gap_max_ms),
      workload_prepare_ms: num(result.workload_prepare_ms),
      workload_prompt_tokens: num(result.workload_prompt_tokens),
      workload_target_error_tokens: num(result.workload_target_error_tokens),
      total_request_ms: num(result.total_request_ms),
      latency_total_request_ms: num(result.latency_total_request_ms),
      latency_error: result.latency_error ?? null,
      gpu_power_peak_w: num(result.gpu_power_peak_w),
      gpu_temp_peak_c: num(result.gpu_temp_peak_c),
      gpu_util_avg_pct: num(result.gpu_util_avg_pct),
      cpu_util_avg_pct: num(result.cpu_util_avg_pct),
      ram_used_peak_mib: num(result.ram_used_peak_mib),
      ram_baseline_mib: num(result.ram_baseline_mib),
      process_working_set_peak_mib: num(result.process_working_set_peak_mib),
      process_private_bytes_peak_mib: num(result.process_private_bytes_peak_mib),
      process_virtual_bytes_peak_mib: num(result.process_virtual_bytes_peak_mib),
      process_disk_read_bytes_delta: num(result.process_disk_read_bytes_delta),
      process_disk_read_peak_mb_s: num(result.process_disk_read_peak_mb_s),
      disk_read_peak_mb_s: num(result.disk_read_peak_mb_s),
      vram_baseline_mib: num(result.vram_baseline_mib),
      vram_baseline_pct: num(result.vram_baseline_pct),
      vram_total_peak_mib: num(result.vram_total_peak_mib),
      vram_process_peak_mib: num(result.vram_process_peak_mib),
      vram_external_peak_mib: num(result.vram_external_peak_mib),
      load_ms: num(result.load_ms) ?? (num(result.load_sec) === null ? null : round((num(result.load_sec) as number) * 1000, 2)),
      model_cold_load_ms: cold?.loadMs ?? null,
      model_cold_disk_read_peak_mb_s: cold?.disk ?? null,
      ...deriveResultFields(result, vramTotalMib, {
        vramBudgetMib: options.vramBudgetMib ?? options.vramDriverUsableMib ?? null,
      }),
      ...storageDiagnostics,
      ...kvDiagnostics,
      ...runStats(result),
      ...(memoryPolicies.get(String(result.id ?? "")) ?? {}),
    };
  });
}

const LAYER2_POLICY_ROW_FIELDS = [
  "ok",
  "workload_kind",
  "row_role",
  "control_kind",
  "conditional_kind",
  "conditional_source_id",
  "prompt_n",
  "prompt_ms",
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
  "workload_target_tokens",
  "prefill_target_tokens",
  "kv_fill_target_tokens",
  "workload_prompt_tokens",
  "kv_fill_cached_tokens",
  "benchmark_scope",
  "target_context_tokens",
  "target_context_provenance",
  "target_parallelism",
  "target_parallelism_provenance",
  "target_workload_kind",
  "target_tokens",
  "target_tokens_provenance",
  "target_minimum_observed_tokens",
  "target_minimum_observed_tokens_provenance",
  "target_primary_kv_profile",
  "target_primary_kv_profile_provenance",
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

export type GuidedLayer2InputValidation =
  | { ok: true }
  | { ok: false; error: string };

function invalidLayer2Input(error: string): GuidedLayer2InputValidation {
  return { ok: false, error };
}

function nonEmptyLayer2Value(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function canonicalLayer2Value(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonicalLayer2Value);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalLayer2Value(entry)]));
  }
  if (typeof value === "number" && Object.is(value, -0)) return 0;
  return value;
}

function equalLayer2Value(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalLayer2Value(left)) === JSON.stringify(canonicalLayer2Value(right));
}

function normalizedLayer2Variant(value: unknown): string | null {
  return nonEmptyLayer2Value(value)?.toLowerCase() ?? null;
}

function validateLayer2TargetContract(
  input: GuidedLayer2PolicyInput,
  row: WinnerPolicyResult,
  location: string,
): GuidedLayer2InputValidation {
  const expected: Array<readonly [string, unknown]> = [
    ["benchmark_scope", "optimize-model"],
    ["target_context_tokens", input.constraints.contextTokens],
    ["target_context_provenance", input.constraints.contextProvenance],
    ["target_parallelism", input.constraints.parallelism],
    ["target_parallelism_provenance", input.constraints.parallelismProvenance],
  ];
  for (const [field, value] of expected) {
    if (!equalLayer2Value(row[field], value)) {
      return invalidLayer2Input(`${location}.${field} does not match the Layer 2 target contract`);
    }
  }

  const workload = input.constraints.requiredWorkloads.find((required) => required.id === row.workload_id)
    ?? (input.constraints.requiredWorkloads.length === 1 ? input.constraints.requiredWorkloads[0] : null);
  if (workload) {
    const workloadExpected: Array<readonly [string, unknown]> = [
      ["target_workload_kind", workload.kind],
      ["target_tokens", workload.targetTokens],
      ["target_tokens_provenance", workload.provenance],
      ["target_minimum_observed_tokens", workload.minimumObservedTokens],
      ["target_minimum_observed_tokens_provenance", workload.minimumObservedTokensProvenance],
    ];
    for (const [field, value] of workloadExpected) {
      if (!equalLayer2Value(row[field], value)) {
        return invalidLayer2Input(`${location}.${field} does not match required workload '${workload.id}'`);
      }
    }
  }
  return { ok: true };
}

function validateLayer2LinkedRow(
  input: GuidedLayer2PolicyInput,
  embedded: WinnerPolicyResult,
  rows: ReadonlyArray<Record<string, unknown>>,
  candidate: GuidedWinnerCandidate,
  runConfigId: string,
  workloadId: string,
  resourceFields: ReadonlyArray<string>,
  location: string,
): GuidedLayer2InputValidation {
  const id = nonEmptyLayer2Value(embedded.id);
  if (!id) return invalidLayer2Input(`${location}.id is missing`);
  const embeddedSessionId = nonEmptyLayer2Value(embedded.bench_session_id);
  const embeddedSessionStartedAt = nonEmptyLayer2Value(embedded.bench_session_started_at);
  const matches = rows.filter((row) => row.id === id
    && nonEmptyLayer2Value(row.run_config_id) === runConfigId
    && nonEmptyLayer2Value(row.workload_id) === workloadId
    && nonEmptyLayer2Value(row.bench_session_id) === embeddedSessionId
    && nonEmptyLayer2Value(row.bench_session_started_at) === embeddedSessionStartedAt);
  if (matches.length !== 1) {
    return invalidLayer2Input(`${location} must reference exactly one result row by id, run_config_id, workload_id, and benchmark session`);
  }
  const current = matches[0]! as WinnerPolicyResult;
  if (nonEmptyLayer2Value(embedded.run_config_id) !== runConfigId
    || nonEmptyLayer2Value(embedded.workload_id) !== workloadId
    || nonEmptyLayer2Value(embedded.model) !== candidate.model
    || nonEmptyLayer2Value(current.model) !== candidate.model) {
    return invalidLayer2Input(`${location} has inconsistent candidate linkage`);
  }

  const embeddedPath = normalizeExactModelPath(embedded.model_path);
  const currentPath = normalizeExactModelPath(current.model_path);
  const embeddedVariant = normalizedLayer2Variant(embedded.variant);
  const currentVariant = normalizedLayer2Variant(current.variant);
  if (!embeddedPath || embeddedPath !== currentPath) {
    return invalidLayer2Input(`${location}.model_path does not match the referenced result`);
  }
  if (!embeddedVariant || embeddedVariant !== currentVariant) {
    return invalidLayer2Input(`${location}.variant does not match the referenced result`);
  }

  for (const field of ["bench_session_id", "bench_session_started_at", "target_fingerprint", "llama_server_version"]) {
    const embeddedValue = nonEmptyLayer2Value(embedded[field]);
    const currentValue = nonEmptyLayer2Value(current[field]);
    if (!embeddedValue || embeddedValue !== currentValue
      || ((field === "bench_session_id" || field === "llama_server_version") && embeddedValue === "unknown")) {
      return invalidLayer2Input(`${location}.${field} does not match usable result provenance`);
    }
  }

  for (const field of new Set<string>([...LAYER2_POLICY_ROW_FIELDS, ...resourceFields])) {
    if (!equalLayer2Value(embedded[field], current[field])) {
      return invalidLayer2Input(`${location}.${field} does not match the referenced result`);
    }
  }
  return validateLayer2TargetContract(input, current, location);
}

/** Validate a persisted Layer 2 bundle before it can produce report artifacts. */
export function validateGuidedLayer2PolicyInputAgainstRows(
  input: GuidedLayer2PolicyInput,
  rows: ReadonlyArray<Record<string, unknown>>,
): GuidedLayer2InputValidation {
  if (!input || typeof input !== "object" || input.category !== "best-balanced-model") {
    return invalidLayer2Input("category must be 'best-balanced-model'");
  }
  if (!input.constraints || typeof input.constraints !== "object") {
    return invalidLayer2Input("constraints are missing");
  }
  const constraintErrors = validateGuidedWinnerConstraints(input.constraints);
  if (constraintErrors.length > 0) {
    return invalidLayer2Input(`constraints are invalid: ${constraintErrors.join(", ")}`);
  }
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    return invalidLayer2Input("candidates must contain at least one candidate bundle");
  }

  const requiredWorkloadIds = input.constraints.requiredWorkloads.map((workload) => workload.id);
  const resourceFields = (input.constraints.resourceConstraints ?? []).map((constraint) => constraint.field);
  const runConfigIds = new Set<string>();
  const resultIds = new Set<string>();

  for (let candidateIndex = 0; candidateIndex < input.candidates.length; candidateIndex++) {
    const candidate = input.candidates[candidateIndex]!;
    const location = `candidates[${candidateIndex}]`;
    const runConfigId = nonEmptyLayer2Value(candidate?.runConfigId);
    const model = nonEmptyLayer2Value(candidate?.model);
    if (!runConfigId || !model) return invalidLayer2Input(`${location} is missing runConfigId or model`);
    if (runConfigIds.has(runConfigId)) return invalidLayer2Input(`${location}.runConfigId is duplicated`);
    runConfigIds.add(runConfigId);
    if (!candidate.workloads || typeof candidate.workloads !== "object" || Array.isArray(candidate.workloads)) {
      return invalidLayer2Input(`${location}.workloads must be an object`);
    }
    const inventory = candidate.inventoryStatusByWorkload;
    if (!inventory || typeof inventory !== "object" || Array.isArray(inventory)) {
      return invalidLayer2Input(`${location}.inventoryStatusByWorkload is missing`);
    }

    const measured = new Map<string, WinnerPolicyResult | null>();
    measured.set("baseline", candidate.baseline ?? null);
    for (const [workloadId, row] of Object.entries(candidate.workloads)) {
      measured.set(workloadId, row ?? null);
    }
    for (const [workloadId, statusValue] of Object.entries(inventory)) {
      const status = nonEmptyLayer2Value(statusValue);
      const validStatus = status === "observed" || status === "failed" || status === "planned"
        || status === "skipped" || status === "missing";
      const row = measured.get(workloadId) ?? null;
      const mustBeMeasured = status === "observed" || status === "failed";
      if (!validStatus || mustBeMeasured !== Boolean(row)) {
        return invalidLayer2Input(`${location}.${workloadId} does not match inventory status '${status ?? "missing"}'`);
      }
    }
    for (const workloadId of ["baseline", ...requiredWorkloadIds, ...measured.keys()]) {
      const status = nonEmptyLayer2Value(inventory[workloadId]);
      if (!status) return invalidLayer2Input(`${location}.inventoryStatusByWorkload.${workloadId} is missing`);
      const row = measured.get(workloadId) ?? null;
      const mustBeMeasured = status === "observed" || status === "failed";
      if (mustBeMeasured !== Boolean(row)) {
        return invalidLayer2Input(`${location}.${workloadId} does not match inventory status '${status}'`);
      }
    }

    let identityPath: string | null = null;
    let identityVariant: string | null = null;
    for (const [workloadId, embedded] of measured) {
      if (!embedded) continue;
      const id = nonEmptyLayer2Value(embedded.id);
      if (!id || resultIds.has(id)) return invalidLayer2Input(`${location}.${workloadId} has a missing or duplicated result id`);
      resultIds.add(id);
      const rowValidation = validateLayer2LinkedRow(
        input,
        embedded,
        rows,
        candidate,
        runConfigId,
        workloadId,
        resourceFields,
        `${location}.${workloadId}`,
      );
      if (!rowValidation.ok) return rowValidation;
      const path = normalizeExactModelPath(embedded.model_path);
      const variant = normalizedLayer2Variant(embedded.variant);
      identityPath ??= path;
      identityVariant ??= variant;
      if (path !== identityPath || variant !== identityVariant) {
        return invalidLayer2Input(`${location} mixes exact model identities`);
      }
    }
    if (!identityPath || !identityVariant) return invalidLayer2Input(`${location} has no measured result rows`);

    const capabilityEvidence = rows.filter((row) =>
      normalizeExactModelPath(row.model_path) === identityPath
      && normalizedLayer2Variant(row.variant) === identityVariant
      && typeof row.gguf_total_parameter_count === "number"
      && Number.isFinite(row.gguf_total_parameter_count)
      && nonEmptyLayer2Value(row.gguf_total_parameter_count_source))
      .map((row) => ({
        total: row.gguf_total_parameter_count,
        source: row.gguf_total_parameter_count_source,
      }));
    const distinctCapabilityEvidence = new Map(capabilityEvidence.map((entry) =>
      [JSON.stringify(canonicalLayer2Value(entry)), entry]));
    if (distinctCapabilityEvidence.size !== 1) {
      return invalidLayer2Input(`${location} has missing or inconsistent capability evidence`);
    }
    const capability = [...distinctCapabilityEvidence.values()][0]!;
    if (!equalLayer2Value(candidate.capabilityTotalParams, capability.total)
      || !equalLayer2Value(candidate.capabilitySource, capability.source)) {
      return invalidLayer2Input(`${location} capability metadata does not match the referenced results`);
    }
  }
  return { ok: true };
}
export function aggregateBenchResult(payload: {
  item: BenchItem;
  cfg: BenchConfig;
  runs: BenchRun[];
  session?: ResultCoreSession;
}): Record<string, unknown> {
  const item = payload.item;
  const cfg = payload.cfg;
  const runs = payload.runs;
  if (!Array.isArray(runs) || runs.length === 0) throw new Error("aggregateBenchResult requires at least one run");
  const first = runs[0];
  const vramTotal = int(cfg.hardware?.vram_total_mib);
  const confirm = int(cfg.wddm_detection?.shared_delta_confirm_mib, 500);

  const vramPeakMed = int(median(runs.map((r) => num(r.vram_peak_mib))));
  const vramTotalPeakMed = int(median(runs.map((r) => num(r.vram_total_peak_mib) ?? num(r.vram_peak_mib))));
  const vramProcessPeakMed = median(runs.map((r) => num(r.vram_process_peak_mib)));
  const vramExternalPeakMed = median(runs.map((r) => num(r.vram_external_peak_mib)));
  const processWorkingSetPeakMed = median(runs.map((r) => num(r.process_working_set_peak_mib)));
  const processPrivateBytesPeakMed = median(runs.map((r) => num(r.process_private_bytes_peak_mib)));
  const processVirtualBytesPeakMed = median(runs.map((r) => num(r.process_virtual_bytes_peak_mib)));
  const vramBaselineMed = median(runs.map((r) => num(r.vram_baseline_mib) ?? num(r.vram_before_mib)));
  const vramBaselinePctMed = median(runs.map((r) => num(r.vram_baseline_pct)));
  const sharedBaselineMed = median(runs.map((r) => num(r.shared_baseline_mib)));
  const sharedModelReadyMed = median(runs.map((r) => num(r.shared_model_ready_mib)));
  const sharedTotalPeakMed = median(runs.map((r) => num(r.shared_total_peak_mib)));
  const sharedRequestPeakMed = median(runs.map((r) => num(r.shared_request_peak_mib)));
  const sharedPeakMed = median(runs.map((r) => num(r.shared_peak_mib)));
  const promptTpsMed = round(median(runs.map((r) => num(r.prompt_tps))) ?? 0, 2);
  const evalTpsMed = round(median(runs.map((r) => num(r.eval_tps))) ?? 0, 2);
  const evalStats = runStats({ eval_tps: evalTpsMed, runs });

  const promptMs = median(runs.map((r) => num(r.prompt_ms)));
  const ttfrMs = median(runs.map((r) => num(r.ttfr_ms)));
  const e2eTtftMs = median(runs.map((r) => num(r.e2e_ttft_ms)));
  const totalReqMs = median(runs.map((r) => num(r.total_request_ms)));
  const latReqMs = median(runs.map((r) => num(r.latency_total_request_ms)));
  const metricMedian = (field: keyof BenchRun) => median(runs.map((run) => num(run[field])));
  const residentContextResponse = aggregateResidentContextResponse(
    runs,
    item.workload_kind === "kv-cache-fill",
  );
  const runStartedAt = runs.map((run) => String(run.run_started_at ?? "")).filter(Boolean).sort()[0] ?? null;
  const runEndedAt = runs.map((run) => String(run.run_ended_at ?? "")).filter(Boolean).sort().at(-1) ?? null;
  const runDurationTotalMs = runs.reduce((sum, run) => sum + (num(run.run_duration_ms) ?? 0), 0);
  const gpuEnergyWh = runs.reduce((sum, run) => sum + (num(run.gpu_energy_wh) ?? 0), 0);
  const gpuEnergyJ = runs.reduce((sum, run) => sum + (num(run.gpu_energy_j) ?? 0), 0);
  const satRatio = vramTotal > 0 ? round(vramPeakMed / vramTotal, 3) : 0;
  const extraArgs = item.extra_args ?? "";
  const capacityControl = item.workload_mode === "capacity-control";
  // A schema-v16 control is an exact repeated gate, not a best-effort
  // aggregate. Any mismatching repetition invalidates the corresponding
  // evidence field so phase two cannot select a mixed-validity result.
  const capacityPromptN = capacityControl
    ? (runs.every((run) => num(run.prompt_n) === 2_048) ? 2_048 : null)
    : first.prompt_n;
  const capacityEvalN = capacityControl
    ? (runs.every((run) => num(run.eval_n) === 128) ? 128 : null)
    : first.eval_n;
  const capacityHeadroomMib = capacityControl
    ? (
        runs.every((run) => num(run.cuda_buffer_headroom_mib) !== null)
          ? metricMedian("cuda_buffer_headroom_mib")
          : null
      )
    : metricMedian("cuda_buffer_headroom_mib");
  const capacityReusedTokens = capacityControl
    ? (
        runs.every((run) => num(run.workload_reused_tokens) === 0)
          ? 0
          : null
      )
    : metricMedian("workload_reused_tokens");

  const result = {
    metric_schema_version: METRIC_SCHEMA_VERSION,
    id: item.id,
    run_config_id: item.run_config_id ?? null,
    workload_id: item.workload_id ?? null,
    label: item.label,
    model: item.model,
    variant: item.variant,
    series: item.series,
    level: item.level,
    sweep: item.sweep,
    workload_kind: item.workload_kind ?? "baseline",
    control_kind: item.control_kind ?? null,
    row_role: inferRowRole(item),
    fair_control_target_id: item.fair_control_target_id ?? null,
    fair_control_matched_dims: item.fair_control_matched_dims ?? null,
    fair_control_reason: item.fair_control_reason ?? null,
    workload_target_tokens: int(item.workload_target_tokens),
    ...((item.workload_kind === "prefill" || item.workload_kind === "kv-fill")
      ? {
          prefill_target_tokens: int(item.prefill_target_tokens),
          kv_fill_target_tokens: int(item.kv_fill_target_tokens),
        }
      : {}),
    conditional_kind: item.conditional_kind ?? null,
    conditional_source_id: item.conditional_source_id ?? null,
    reasoning_mode: item.reasoning_mode,
    template_note: item.template_note,
    model_size_bytes: item.model_size_bytes,
    gguf_context_length: item.gguf_context_length,
    gguf_architecture: item.gguf_architecture,
    gguf_total_parameter_count: item.gguf_total_parameter_count,
    gguf_total_parameter_count_source: item.gguf_total_parameter_count_source,
    gguf_active_parameter_count: item.gguf_active_parameter_count,
    gguf_active_parameter_count_source: item.gguf_active_parameter_count_source,
    planning_mode: item.planning_mode,
    calibration_id: item.calibration_id,
    predicted_fit_layers: item.predicted_fit_layers,
    verified_fit_layers: item.verified_fit_layers,
    first_spill_layers: item.first_spill_layers,
    probe_count: item.probe_count,
    fit_offset: item.fit_offset,
    calibration_cache_hit: item.calibration_cache_hit,
    calibration_cache_age_hours: item.calibration_cache_age_hours,
    predicted_n_cpu_moe: item.predicted_n_cpu_moe,
    verified_n_cpu_moe: item.verified_n_cpu_moe,
    first_spill_n_cpu_moe: item.first_spill_n_cpu_moe,
    dynamic_plan_reason: item.dynamic_plan_reason ?? null,
    ...benchItemProvenance(item),
    timestamp: first.timestamp,
    run_started_at: runStartedAt,
    run_ended_at: runEndedAt,
    run_duration_ms: round(runDurationTotalMs, 2),
    run_duration_median_ms: roundOrNull(metricMedian("run_duration_ms"), 2),
    gpu_energy_wh: round(gpuEnergyWh, 4),
    gpu_energy_j: round(gpuEnergyJ, 2),
    model_path: item.model_path,
    mmproj_path: item.mmproj_path,
    extra_args: item.extra_args,
    mmap_mode: normalizeMmapMode(item.mmap_mode ?? first.mmap_mode ?? null),
    mmap_policy_reason: item.mmap_policy_reason ?? first.mmap_policy_reason ?? null,
    nommap_required_mib: item.nommap_required_mib ?? first.nommap_required_mib ?? null,
    ram_available_before_load_mib: item.ram_available_before_load_mib ?? first.ram_available_before_load_mib ?? null,
    mmap_rescue_reason: item.mmap_rescue_reason ?? first.mmap_rescue_reason ?? null,
    mmap_rescue_alloc_bytes: item.mmap_rescue_alloc_bytes ?? first.mmap_rescue_alloc_bytes ?? null,
    mmap_original_extra_args: item.mmap_original_extra_args ?? first.mmap_original_extra_args ?? null,
    requested_context_size: argInt(extraArgs, ["--ctx-size", "-c"]),
    requested_cache_type_k: argValue(extraArgs, ["--cache-type-k", "-ctk"]),
    requested_cache_type_v: argValue(extraArgs, ["--cache-type-v", "-ctv"]),
    requested_gpu_layers: argInt(extraArgs, ["--gpu-layers", "-ngl"]),
    requested_n_cpu_moe: argInt(extraArgs, ["--n-cpu-moe", "-ncmoe"]),
    requested_parallel: argInt(extraArgs, ["--parallel", "-np"]),
    vram_before_mib: first.vram_before_mib,
    vram_baseline_mib: roundOrNull(vramBaselineMed, 0),
    vram_baseline_pct: roundOrNull(vramBaselinePctMed, 4),
    load_sec: first.load_sec,
    load_ms: num(first.load_ms) ?? (num(first.load_sec) === null ? null : round((num(first.load_sec) as number) * 1000, 2)),
    ready: first.ready,
    prompt_n: capacityPromptN,
    eval_n: capacityEvalN,
    cpu_model_mib: first.cpu_model_mib,
    cuda_model_mib: first.cuda_model_mib,
    kv_cache_mib: first.kv_cache_mib,
    compute_cuda_mib: first.compute_cuda_mib,
    cuda_buffer_demand_mib: roundOrNull(metricMedian("cuda_buffer_demand_mib"), 2),
    cuda_buffer_headroom_mib: roundOrNull(capacityHeadroomMib, 2),
    compute_host_mib: first.compute_host_mib,
    layers_offloaded: first.layers_offloaded,
    effective_context_size: first.effective_context_size,
    effective_parallel_slots: first.effective_parallel_slots,
    effective_n_parallel: first.effective_n_parallel,
    flash_attention_state: first.flash_attention_state,
    fit_status: inferFitStatus(first.fit_status),
    fit_status_source: first.fit_status === "success" || first.fit_status === "not_fit"
      ? (first.fit_status_source ?? "llama.cpp")
      : "not-observed",
    fit_observation_delta: fitObservationDelta(first.fit_status, true),
    shared_memory_interpretation: item.sweep === "moe-cpu"
      ? "cpu_expert_mapping_or_wddm_pressure"
      : "wddm_pressure",
    vram_peak_mib: vramPeakMed,
    vram_total_peak_mib: vramTotalPeakMed,
    vram_process_peak_mib: roundOrNull(vramProcessPeakMed, 0),
    vram_external_peak_mib: roundOrNull(vramExternalPeakMed, 0),
    shared_baseline_mib: roundOrNull(sharedBaselineMed, 0),
    shared_model_ready_mib: roundOrNull(sharedModelReadyMed, 0),
    shared_total_peak_mib: roundOrNull(sharedTotalPeakMed, 0),
    shared_request_peak_mib: roundOrNull(sharedRequestPeakMed, 0),
    shared_peak_mib: sharedPeakMed === null ? null : Math.trunc(sharedPeakMed),
    prompt_tps: promptTpsMed,
    eval_tps: evalTpsMed,
    eval_ms: roundOrNull(metricMedian("eval_ms"), 2),
    ...evalStats,
    ttft_sec: round(median(runs.map((r) => num(r.ttft_sec))) ?? 0, 3),
    prompt_ms: roundOrNull(promptMs, 2),
    ttfr_ms: roundOrNull(ttfrMs, 2),
    e2e_ttft_ms: roundOrNull(e2eTtftMs, 2),
    ttfh_ms: roundOrNull(metricMedian("ttfh_ms"), 2),
    stream_open_ms: roundOrNull(metricMedian("stream_open_ms") ?? ttfrMs, 2),
    client_ttft_ms: roundOrNull(metricMedian("client_ttft_ms") ?? e2eTtftMs, 2),
    e2e_first_reasoning_ms: roundOrNull(metricMedian("e2e_first_reasoning_ms"), 2),
    e2e_first_content_ms: roundOrNull(metricMedian("e2e_first_content_ms"), 2),
    reasoning_delay_ms: roundOrNull(metricMedian("reasoning_delay_ms"), 2),
    e2e_latency_ms: roundOrNull(metricMedian("e2e_latency_ms") ?? latReqMs, 2),
    ...((item.workload_kind === "prefill" || item.workload_kind === "kv-fill")
      ? {
          server_prefill_ms: roundOrNull(
            metricMedian("server_prefill_ms") ?? promptMs,
            2,
          ),
        }
      : {}),
    server_ttft_ms: roundOrNull(metricMedian("server_ttft_ms"), 2),
    tpot_ms: roundOrNull(metricMedian("tpot_ms"), 3),
    itl_p95_ms: roundOrNull(metricMedian("itl_p95_ms"), 3),
    delivery_gap_median_ms: roundOrNull(metricMedian("delivery_gap_median_ms"), 2),
    delivery_gap_p95_ms: roundOrNull(metricMedian("delivery_gap_p95_ms"), 2),
    delivery_gap_max_ms: roundOrNull(metricMedian("delivery_gap_max_ms"), 2),
    workload_prepare_ms: roundOrNull(metricMedian("workload_prepare_ms"), 2),
    workload_prompt_tokens: roundOrNull(metricMedian("workload_prompt_tokens"), 0),
    workload_target_error_tokens: roundOrNull(metricMedian("workload_target_error_tokens"), 0),
    workload_start_tokens: roundOrNull(
      metricMedian("workload_start_tokens") ?? num(item.workload_start_tokens),
      0,
    ),
    workload_reused_tokens: roundOrNull(capacityReusedTokens, 0),
    workload_observed_tokens: roundOrNull(metricMedian("workload_observed_tokens"), 0),
    workload_cumulative_prompt_ms: roundOrNull(
      metricMedian("workload_cumulative_prompt_ms"),
      2,
    ),
    ...(item.workload_kind === "kv-fill"
      ? {
          kv_fill_ms: roundOrNull(metricMedian("kv_fill_ms"), 2),
          kv_fill_cached_tokens: roundOrNull(
            metricMedian("kv_fill_cached_tokens"),
            0,
          ),
        }
      : {}),
    resident_context_response: residentContextResponse,
    total_request_ms: roundOrNull(totalReqMs, 2),
    latency_total_request_ms: roundOrNull(latReqMs, 2),
    gpu_util_avg_pct: int(median(runs.map((r) => num(r.gpu_util_avg_pct)))),
    cpu_util_avg_pct: int(median(runs.map((r) => num(r.cpu_util_avg_pct)))),
    gpu_power_peak_w: round(max(runs.map((r) => num(r.gpu_power_peak_w))), 1),
    gpu_temp_peak_c: int(max(runs.map((r) => num(r.gpu_temp_peak_c)))),
    ram_baseline_mib: first.ram_baseline_mib,
    ram_used_peak_mib: int(max(runs.map((r) => num(r.ram_used_peak_mib)))),
    process_working_set_peak_mib: roundOrNull(processWorkingSetPeakMed, 0),
    process_private_bytes_peak_mib: roundOrNull(processPrivateBytesPeakMed, 0),
    process_virtual_bytes_peak_mib: roundOrNull(processVirtualBytesPeakMed, 0),
    process_disk_read_bytes_delta: int(max(runs.map((r) => num(r.process_disk_read_bytes_delta)))),
    process_disk_read_peak_mb_s: round(max(runs.map((r) => num(r.process_disk_read_peak_mb_s))), 1),
    process_page_faults_delta: int(max(runs.map((r) => num(r.process_page_faults_delta)))),
    process_page_faults_peak_per_sec: round(max(runs.map((r) => num(r.process_page_faults_peak_per_sec))), 1),
    disk_read_peak_mb_s: round(max(runs.map((r) => num(r.disk_read_peak_mb_s))), 1),
    system_page_reads_peak_per_sec: round(max(runs.map((r) => num(r.system_page_reads_peak_per_sec))), 1),
    system_pages_input_peak_per_sec: round(max(runs.map((r) => num(r.system_pages_input_peak_per_sec))), 1),
    pagefile_usage_peak_pct: round(max(runs.map((r) => num(r.pagefile_usage_peak_pct))), 1),
    wddm_vram_saturation: satRatio,
    wddm_flag_shared_pos: sharedPeakMed === null ? null : sharedPeakMed >= confirm,
    ok: true,
    error: null,
    bench_session_id: payload.session?.bench_session_id || "unknown",
    bench_session_started_at: payload.session?.bench_session_started_at || "",
    llama_server_version: payload.session?.llama_server_version || "unknown",
    llama_server_exe: cfg.llama_server_exe || "",
    runs,
  };
  const policy = deriveMemoryPolicies([result], vramTotal, {
    vramBudgetMib: cfg.hardware?.vram_budget_mib ?? null,
    vramDriverUsableMib: cfg.hardware?.vram_driver_usable_mib ?? null,
    vramBudgetSource: cfg.hardware?.vram_budget_source ?? null,
    sharedThresholdMib: cfg.wddm_detection?.shared_delta_confirm_mib ?? undefined,
  }).get(String(result.id ?? ""));
  const storageDiagnostics = deriveStorageDiagnostics(result);
  return {
    ...result,
    ...deriveResultFields(result, vramTotal, {
      vramBudgetMib: cfg.hardware?.vram_budget_mib ?? cfg.hardware?.vram_driver_usable_mib ?? null,
    }),
    ...storageDiagnostics,
    ...deriveKvDiagnostics({ ...result, ...storageDiagnostics }, {
      sharedThresholdMib: cfg.wddm_detection?.shared_delta_confirm_mib ?? null,
      anchorEvalTps: num(result.eval_tps),
    }),
    ...(policy ?? {}),
  };
}
