import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateBenchResult,
  buildReportRows,
  deriveResultFields,
  deriveKvDiagnostics,
  deriveStorageDiagnostics,
  finalizeBenchRun,
  fitObservationDelta,
  getFailureReason,
  inferFitStatus,
  median,
  optimizeModelTargetFingerprint,
  parseLlamaServerStderr,
  runStats,
  validateGuidedLayer2PolicyInputAgainstRows,
} from "../../dist/engine/results/resultCore.js";
import {
  buildGuidedWinnerCandidatesFromRows,
  handleResultCorePayload,
} from "../../dist/engine/results/reportData.js";

function item(overrides = {}) {
  return {
    id: "qwen3.5-9b-q4km__ctx16384_q8",
    run_config_id: "qwen3.5-9b-q4km__ctx16384_q8",
    workload_id: "kv-cache-fill:49152",
    label: "Qwen3.5-9B Q4_K_M @ ctx=16384_kv=q8_0",
    model: "Qwen3.5-9B",
    variant: "Q4_K_M",
    series: "qwen",
    level: "high",
    sweep: "context",
    workload_kind: "kv-cache-fill",
    workload_mode: "resident-context",
    configured_context_tokens: 65536,
    capacity_sweep_id: "capacity-qwen35-q4km-f16",
    capacity_selected_source_id: "qwen3.5-9b-q4km__ctx65536_f16",
    capacity_selection_kind: "highest-confident",
    workload_eval_target_tokens: 128,
    workload_start_tokens: 32768,
    workload_target_tokens: 49152,
    conditional_kind: "kv_rescue",
    conditional_source_id: "qwen3.5-9b-q4km__ctx16384_q8_primary",
    reasoning_mode: "default",
    template_note: null,
    gguf_context_length: 131072,
    gguf_architecture: "qwen3",
    planning_mode: "adaptive-offload",
    calibration_id: "cal-123",
    predicted_fit_layers: 28,
    verified_fit_layers: 27,
    first_spill_layers: 28,
    probe_count: 3,
    fit_offset: 1,
    calibration_cache_hit: true,
    calibration_cache_age_hours: 2.5,
    predicted_n_cpu_moe: 24,
    verified_n_cpu_moe: 25,
    first_spill_n_cpu_moe: 24,
    diagnostic_source_id: "qwen3.5-9b-q4km__ctx16384_q8",
    benchmark_scope: "optimize-model",
    target_context_tokens: 65536,
    target_context_provenance: "guided-run-explicit",
    target_parallelism: 1,
    target_parallelism_provenance: "guided-run-explicit",
    target_workload_kind: "kv-cache-fill",
    target_tokens: 65000,
    target_tokens_provenance: "guided-run-explicit",
    target_minimum_observed_tokens: 64000,
    target_minimum_observed_tokens_provenance: "guided-run-explicit",
    target_primary_kv_profile: "q8_0",
    target_primary_kv_profile_provenance: "guided-run-explicit",
    placement_kv_profile: "q8_0",
    limited_placement_target_policy: "fastest-with-slower-retry",
    target_selection_kind: "limited-retry",
    target_selection_rank: 2,
    target_selection_source_id: "qwen3.5-9b-q4km__ctx16384_q8_primary",
    target_shared_threshold_mib: 500,
    target_fingerprint: "preserved-campaign-fingerprint",
    model_path: "C:\\models\\qwen.gguf",
    mmproj_path: null,
    extra_args: "--ctx-size 16384 --gpu-layers 99 --cache-type-k q8_0",
    ...overrides,
  };
}

function cfg() {
  return {
    llama_server_exe: "C:\\llama\\llama-server.exe",
    hardware: { vram_total_mib: 8192 },
    wddm_detection: {
      shared_delta_confirm_mib: 500,
    },
  };
}

function run(i, vramPeak, sharedPeak, promptTps, evalTps) {
  return {
    run_index: i,
    timestamp: `2026-05-16T10:00:0${i}`,
    vram_before_mib: 1200,
    vram_peak_mib: vramPeak,
    vram_baseline_mib: 1200,
    vram_baseline_pct: 0.1465,
    vram_total_peak_mib: vramPeak,
    vram_process_peak_mib: vramPeak - 1200,
    vram_external_peak_mib: 1200,
    shared_baseline_mib: 300 + i * 10,
    shared_model_ready_mib: 700 + i * 10,
    shared_total_peak_mib: 900 + i * 10,
    shared_request_peak_mib: 850 + i * 10,
    shared_peak_mib: sharedPeak,
    load_sec: 6.5,
    ready: true,
    ok: true,
    error: null,
    prompt_n: 49152,
    prompt_tps: promptTps,
    eval_n: 128,
    eval_ms: 2500 + i * 100,
    eval_tps: evalTps,
    cpu_model_mib: 0,
    cuda_model_mib: 5200,
    kv_cache_mib: 1024,
    compute_cuda_mib: 360,
    cuda_buffer_demand_mib: [5090.3, 5100.3, 5080.3][i] ?? 5090.3,
    cuda_buffer_headroom_mib: [2063.7, 2053.7, 2073.7][i] ?? 2063.7,
    compute_host_mib: 80,
    layers_offloaded: "33/33",
    effective_context_size: 4096,
    effective_parallel_slots: 4,
    effective_n_parallel: 4,
    flash_attention_state: "auto-disabled",
    fit_status: "success",
    ttft_sec: 0.2 + i / 10,
    prompt_ms: 200 + i * 100,
    workload_start_tokens: 32768,
    workload_reused_tokens: 32700 + i * 10,
    workload_observed_tokens: 16384 + i,
    workload_cumulative_prompt_ms: 30000 + i * 1000,
    ttfr_ms: 100 + i * 20,
    e2e_ttft_ms: 180 + i * 60,
    total_request_ms: 3000 + i * 200,
    latency_total_request_ms: 360 + i * 60,
    resident_context_response: {
      ok: true,
      output_tokens: 8,
      reused_tokens: 49000 + i * 10,
      recomputed_prefix_tokens: 120 + i,
      suffix_tokens: 12,
      prompt_tokens: 49132 + i * 11,
      prompt_ms: 170 + i * 5,
      prompt_tps: 780 + i * 10,
      response_latency_ms: 190 + i * 10,
      total_request_ms: 230 + i * 10,
      error: null,
    },
    gpu_power_peak_w: [130, 180, 150][i] ?? 140,
    gpu_temp_peak_c: [60, 72, 65][i] ?? 60,
    gpu_util_avg_pct: [60, 75, 90][i] ?? 70,
    ram_baseline_mib: 12000,
    ram_used_peak_mib: [500, 900, 700][i] ?? 500,
    process_working_set_peak_mib: [2048, 3072, 2560][i] ?? 2048,
    process_private_bytes_peak_mib: [1536, 2048, 1792][i] ?? 1536,
    process_virtual_bytes_peak_mib: [8192, 12288, 10240][i] ?? 8192,
    process_disk_read_bytes_delta: [10_000_000, 20_000_000, 15_000_000][i] ?? 10_000_000,
    process_disk_read_peak_mb_s: [12, 48, 24][i] ?? 12,
    disk_read_peak_mb_s: [200, 500, 300][i] ?? 200,
  };
}

test("median mirrors PowerShell lower-middle behavior", () => {
  assert.equal(median([42]), 42);
  assert.equal(median([12, 7, 10]), 10);
  assert.equal(median([3, 1, 4, 2]), 2);
  assert.equal(median([null, undefined]), null);
});

test("aggregateBenchResult preserves first run and computes median/peaks", () => {
  const result = aggregateBenchResult({
    item: item(),
    cfg: cfg(),
    runs: [
      run(0, 7000, 30, 410, 46),
      run(1, 7200, 50, 430, 64),
      run(2, 7100, 40, 420, 55),
    ],
    session: {
      bench_session_id: "s1",
      bench_session_started_at: "2026-05-16T10:00:00",
      llama_server_version: "b9999",
    },
  });

  assert.equal(result.vram_peak_mib, 7100);
  assert.equal(result.vram_baseline_mib, 1200);
  assert.equal(result.vram_baseline_pct, 0.1465);
  assert.equal(result.vram_total_peak_mib, 7100);
  assert.equal(result.vram_process_peak_mib, 5900);
  assert.equal(result.vram_external_peak_mib, 1200);
  assert.equal(result.shared_baseline_mib, 310);
  assert.equal(result.shared_model_ready_mib, 710);
  assert.equal(result.shared_total_peak_mib, 910);
  assert.equal(result.shared_request_peak_mib, 860);
  assert.equal(result.shared_peak_mib, 40);
  assert.equal(result.prompt_tps, 420);
  assert.equal(result.eval_tps, 55);
  assert.equal(result.run_count, 3);
  assert.equal(result.first_eval_tps, 46);
  assert.equal(result.repeat_eval_tps, 55);
  assert.equal(result.eval_spread_pct, 32.7);
  assert.equal(result.workload_kind, "kv-cache-fill");
  assert.equal(result.workload_mode, "resident-context");
  assert.equal(result.configured_context_tokens, 65536);
  assert.equal(result.capacity_sweep_id, "capacity-qwen35-q4km-f16");
  assert.equal(result.capacity_selected_source_id, "qwen3.5-9b-q4km__ctx65536_f16");
  assert.equal(result.capacity_selection_kind, "highest-confident");
  assert.equal(result.workload_eval_target_tokens, 128);
  assert.equal(result.run_config_id, "qwen3.5-9b-q4km__ctx16384_q8");
  assert.equal(result.workload_id, "kv-cache-fill:49152");
  assert.equal(result.row_role, "diagnostic");
  assert.equal(result.workload_target_tokens, 49152);
  assert.equal("prefill_target_tokens" in result, false);
  assert.equal("kv_fill_target_tokens" in result, false);
  assert.equal(result.conditional_kind, "kv_rescue");
  assert.equal(result.conditional_source_id, "qwen3.5-9b-q4km__ctx16384_q8_primary");
  assert.equal(result.diagnostic_source_id, "qwen3.5-9b-q4km__ctx16384_q8");
  assert.equal(result.benchmark_scope, "optimize-model");
  assert.equal(result.target_context_tokens, 65536);
  assert.equal(result.target_context_provenance, "guided-run-explicit");
  assert.equal(result.target_parallelism, 1);
  assert.equal(result.target_parallelism_provenance, "guided-run-explicit");
  assert.equal(result.target_workload_kind, "kv-cache-fill");
  assert.equal(result.target_tokens, 65000);
  assert.equal(result.target_tokens_provenance, "guided-run-explicit");
  assert.equal(result.target_minimum_observed_tokens, 64000);
  assert.equal(result.target_minimum_observed_tokens_provenance, "guided-run-explicit");
  assert.equal(result.target_primary_kv_profile, "q8_0");
  assert.equal(result.target_primary_kv_profile_provenance, "guided-run-explicit");
  assert.equal(result.placement_kv_profile, "q8_0");
  assert.equal(result.limited_placement_target_policy, "fastest-with-slower-retry");
  assert.equal(result.target_selection_kind, "limited-retry");
  assert.equal(result.target_selection_rank, 2);
  assert.equal(result.target_selection_source_id, "qwen3.5-9b-q4km__ctx16384_q8_primary");
  assert.equal(result.target_shared_threshold_mib, 500);
  assert.equal(result.target_fingerprint, "preserved-campaign-fingerprint");
  assert.equal(result.metric_schema_version, 16);
  assert.equal(result.eval_ms, 2600);
  assert.equal(result.cuda_buffer_demand_mib, 5090.3);
  assert.equal(result.cuda_buffer_headroom_mib, 2063.7);
  assert.equal(result.workload_start_tokens, 32768);
  assert.equal(result.workload_reused_tokens, 32710);
  assert.equal(result.workload_observed_tokens, 16385);
  assert.equal(result.workload_cumulative_prompt_ms, 31000);
  assert.deepEqual(result.resident_context_response, {
    ok: true,
    output_tokens: 8,
    reused_tokens: 49010,
    recomputed_prefix_tokens: 121,
    suffix_tokens: 12,
    prompt_tokens: 49143,
    prompt_ms: 175,
    prompt_tps: 790,
    response_latency_ms: 200,
    total_request_ms: 240,
    error: null,
  });
  assert.equal(result.planning_mode, "adaptive-offload");
  assert.equal(result.calibration_id, "cal-123");
  assert.equal(result.verified_fit_layers, 27);
  assert.equal(result.fit_offset, 1);
  assert.equal(result.calibration_cache_hit, true);
  assert.equal(result.calibration_cache_age_hours, 2.5);
  assert.equal(result.verified_n_cpu_moe, 25);
  assert.equal(result.requested_context_size, 16384);
  assert.equal(result.requested_cache_type_k, "q8_0");
  assert.equal(result.requested_cache_type_v, null);
  assert.equal(result.requested_gpu_layers, 99);
  assert.equal(result.effective_context_size, 4096);
  assert.equal(result.effective_parallel_slots, 4);
  assert.equal(result.flash_attention_state, "auto-disabled");
  assert.equal(result.gpu_power_peak_w, 180);
  assert.equal(result.gpu_temp_peak_c, 72);
  assert.equal(result.ram_used_peak_mib, 900);
  assert.equal(result.process_working_set_peak_mib, 2560);
  assert.equal(result.process_private_bytes_peak_mib, 1792);
  assert.equal(result.process_virtual_bytes_peak_mib, 10240);
  assert.equal(result.process_disk_read_bytes_delta, 20000000);
  assert.equal(result.process_disk_read_peak_mb_s, 48);
  assert.equal(typeof result.residency, "string");
  assert.equal(typeof result.resource_fit, "string");
  assert.equal(typeof result.decode_usability, "string");
  assert.equal(typeof result.response_usability, "string");
  assert.equal(typeof result.measurement_confidence, "string");
  assert.equal(typeof result.recommendation, "string");
  assert.equal(result.disk_read_peak_mb_s, 500);
  assert.equal(result.bench_session_id, "s1");
  assert.equal(result.llama_server_version, "b9999");
});

test("capacity-control aggregation fails closed when any repetition violates the exact gate", () => {
  const capacityItem = item({
    workload_mode: "capacity-control",
    workload_target_tokens: 2048,
    workload_eval_target_tokens: 128,
    workload_start_tokens: 0,
  });
  const exactRuns = [0, 1, 2].map((index) => ({
    ...run(index, 7000 + index * 10, 0, 400, 40),
    prompt_n: 2048,
    eval_n: 128,
    workload_reused_tokens: 0,
    workload_observed_tokens: 2048,
    cuda_buffer_headroom_mib: 100 - index,
  }));
  const exact = aggregateBenchResult({
    item: capacityItem,
    cfg: cfg(),
    runs: exactRuns,
  });
  assert.equal(exact.prompt_n, 2048);
  assert.equal(exact.eval_n, 128);
  assert.equal(exact.workload_reused_tokens, 0);
  assert.equal(exact.cuda_buffer_headroom_mib, 99);

  const mixed = aggregateBenchResult({
    item: capacityItem,
    cfg: cfg(),
    runs: exactRuns.map((sample, index) => ({
      ...sample,
      ...(index === 1
        ? {
            prompt_n: 2047,
            workload_reused_tokens: 1,
            cuda_buffer_headroom_mib: null,
          }
        : {}),
    })),
  });
  assert.equal(mixed.prompt_n, null);
  assert.equal(mixed.eval_n, 128);
  assert.equal(mixed.workload_reused_tokens, null);
  assert.equal(mixed.cuda_buffer_headroom_mib, null);
});

test("aggregateBenchResult preserves vanilla control provenance", () => {
  const result = aggregateBenchResult({
    item: item({ control_kind: "vanilla", workload_kind: "baseline", extra_args: "" }),
    cfg: cfg(),
    runs: [run(0, 7000, 30, 410, 46)],
  });
  assert.equal(result.control_kind, "vanilla");
  assert.equal(result.row_role, "raw_control");
  assert.equal(result.extra_args, "");
});

test("resident-context aggregate uses successful probes only and remains advisory", () => {
  const success = run(0, 7000, 30, 410, 46);
  const failure = {
    ...run(1, 7100, 40, 420, 55),
    resident_context_response: {
      ok: false,
      output_tokens: 8,
      reused_tokens: null,
      recomputed_prefix_tokens: null,
      suffix_tokens: null,
      prompt_tokens: null,
      prompt_ms: null,
      prompt_tps: null,
      response_latency_ms: null,
      total_request_ms: null,
      error: "slot cache unavailable",
    },
  };
  const result = aggregateBenchResult({ item: item(), cfg: cfg(), runs: [success, failure] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.resident_context_response, {
    ...success.resident_context_response,
    error: "1/2 resident-context probes failed: slot cache unavailable",
    ok: false,
  });
});

test("optimizeModelTargetFingerprint includes the canonical target and limited-placement policy", () => {
  const fingerprint = optimizeModelTargetFingerprint(item(), "best-balanced-config", "fast-chat");
  assert.equal(fingerprint, "36c488b988d2be6f3e3afec8d183a72462b599d2330a501caaf51d1a884d00f4");
  assert.notEqual(
    fingerprint,
    optimizeModelTargetFingerprint(item({ target_shared_threshold_mib: 1000 }), "best-balanced-config", "fast-chat"),
  );
});

test("aggregateBenchResult sums measured duration and energy across repetitions", () => {
  const first = {
    ...run(0, 7000, 30, 410, 46),
    run_started_at: "2026-06-21T10:00:00.000Z",
    run_ended_at: "2026-06-21T10:00:02.000Z",
    run_duration_ms: 2_000,
    gpu_energy_wh: 0.05,
    gpu_energy_j: 180,
  };
  const second = {
    ...run(1, 7100, 40, 420, 55),
    run_started_at: "2026-06-21T10:00:03.000Z",
    run_ended_at: "2026-06-21T10:00:07.000Z",
    run_duration_ms: 4_000,
    gpu_energy_wh: 0.1,
    gpu_energy_j: 360,
  };
  const result = aggregateBenchResult({
    item: item(),
    cfg: cfg(),
    runs: [first, second],
  });
  assert.equal(result.run_started_at, "2026-06-21T10:00:00.000Z");
  assert.equal(result.run_ended_at, "2026-06-21T10:00:07.000Z");
  assert.equal(result.run_duration_ms, 6_000);
  assert.equal(result.run_duration_median_ms, 2_000);
  assert.equal(result.gpu_energy_wh, 0.15);
  assert.equal(result.gpu_energy_j, 540);
});

test("fit projection stays separate from observed failure classification", () => {
  assert.equal(inferFitStatus("unknown", true, 40, 500), "unknown");
  assert.equal(inferFitStatus("unknown", true, 800, 500), "unknown");
  assert.equal(inferFitStatus("not_fit", true, 0, 500), "not_fit");
  assert.equal(fitObservationDelta("not_fit", true), "projected_not_fit_but_observed_success");
  assert.equal(getFailureReason({ ok: true }), null);
  assert.equal(getFailureReason({ ok: false, unsupported_architecture: "qwen-new" }), "unsupported_architecture");
  assert.equal(getFailureReason({
    ok: false,
    error: "llama.cpp compatibility check failed: unsupported option --fit",
  }), "unsupported_argument");
  assert.equal(getFailureReason({ ok: false, fit_status: "not_fit", ready: true }), "unknown");
  assert.equal(getFailureReason({ ok: false, error: "GGML_ASSERT(tensor) failed" }), "engine_assert");
  assert.equal(getFailureReason({ ok: false, shared_peak_mib: 900 }), "unknown");
  assert.equal(getFailureReason({ ok: false, ready: false, shared_peak_mib: 0 }), "load_process_exit");
  assert.equal(getFailureReason({ ok: false, ready: true, shared_peak_mib: 0 }), "unknown");
});

test("parseLlamaServerStderr extracts buffers, offload, architecture, and fit", () => {
  const parsed = parseLlamaServerStderr([
    "llama_prepare_model_devices: using device CUDA0 (NVIDIA GeForce RTX 2070) (0000:09:00.0) - 7154 MiB free",
    "CPU model buffer size = 100.50 MiB",
    "CUDA0 model buffer size = 4861.28 MiB",
    "CUDA0 KV buffer size = 88.00 MiB",
    "CUDA0 RS buffer size = 50.25 MiB",
    "CUDA0 compute buffer size = 90.77 MiB",
    "CUDA_Host compute buffer size = 80.00 MiB",
    "offloaded 33/33 layers to GPU",
    "srv  llama_server: n_parallel is set to auto, using n_parallel = 4 and kv_unified = true",
    "srv    load_model: initializing slots, n_slots = 4",
    "slot   load_model: id  0 | task -1 | new slot, n_ctx = 4096",
    "sched_reserve: Flash Attention was auto, set to disabled",
    "successfully fit params",
  ].join("\n"));
  assert.deepEqual(parsed, {
    cpu_model_mib: 100.5,
    cuda_model_mib: 4861.28,
    kv_cache_mib: 88,
    compute_cuda_mib: 90.77,
    compute_host_mib: 80,
    cuda_buffer_demand_mib: 5090.3,
    cuda_buffer_headroom_mib: 2063.7,
    layers_offloaded: "33/33",
    effective_context_size: 4096,
    effective_parallel_slots: 4,
    effective_n_parallel: 4,
    flash_attention_state: "auto-disabled",
    fit_status: "success",
  });

  const unsupported = parseLlamaServerStderr("unknown model architecture: 'qwen-next'\nfailed to fit params");
  assert.equal(unsupported.unsupported_architecture, "qwen-next");
  assert.equal(unsupported.fit_status, "not_fit");
  assert.equal(unsupported.cuda_buffer_demand_mib, null);
  assert.equal(unsupported.cuda_buffer_headroom_mib, null);
});

test("parseLlamaServerStderr uses total demand and minimum per-device CUDA headroom", () => {
  const parsed = parseLlamaServerStderr([
    "using device CUDA0 (GPU A) - 8000 MiB free",
    "using device CUDA1 (GPU B) - 12000 MiB free",
    "CUDA0 model buffer size = 4000.00 MiB",
    "CUDA0 KV buffer size = 1000.00 MiB",
    "CUDA0 RS buffer size = 250.00 MiB",
    "CUDA0 compute buffer size = 500.00 MiB",
    "CUDA1 model buffer size = 7000.00 MiB",
    "CUDA1 KV buffer size = 1000.00 MiB",
    "CUDA1 compute buffer size = 750.00 MiB",
  ].join("\n"));
  assert.equal(parsed.cuda_buffer_demand_mib, 14500);
  assert.equal(parsed.cuda_buffer_headroom_mib, 2250);
});

test("parseLlamaServerStderr leaves CUDA allocation evidence null when a buffer device is incomplete", () => {
  const parsed = parseLlamaServerStderr([
    "using device CUDA0 (GPU A) - 8000 MiB free",
    "CUDA0 model buffer size = 4000.00 MiB",
    "CUDA0 KV buffer size = 1000.00 MiB",
  ].join("\n"));
  assert.equal(parsed.cuda_buffer_demand_mib, null);
  assert.equal(parsed.cuda_buffer_headroom_mib, null);
});

test("finalizeBenchRun keeps silent fit projection unknown regardless of shared allocation", () => {
  const finalized = finalizeBenchRun({
    run: { ok: true, vram_peak_mib: 7600, shared_peak_mib: 800 },
    stderr: "CUDA0 model buffer size = 5200.00",
    cfg: cfg(),
  });
  assert.equal(finalized.cuda_model_mib, 5200);
  assert.equal(finalized.fit_status, "unknown");
  assert.equal(finalized.fit_status_source, "not-observed");
  assert.equal(finalized.fit_observation_delta, "not_comparable");
  assert.equal(finalized.wddm_vram_saturation, 0.928);
  assert.equal(finalized.wddm_flag_shared_pos, true);

  const exactSharedFloor = finalizeBenchRun({
    run: { ok: true, vram_peak_mib: 3000, shared_peak_mib: 500 },
    stderr: "",
    cfg: cfg(),
  });
  assert.equal(exactSharedFloor.wddm_flag_shared_pos, true);

  const projectedNotFit = finalizeBenchRun({
    run: { ok: true, vram_peak_mib: 7600, shared_peak_mib: 0 },
    stderr: "failed to fit params",
    cfg: cfg(),
  });
  assert.equal(projectedNotFit.fit_status, "not_fit");
  assert.equal(projectedNotFit.fit_status_source, "llama.cpp");
  assert.equal(projectedNotFit.fit_observation_delta, "projected_not_fit_but_observed_success");
});

test("MoE aggregate preserves unknown projection while keeping shared allocation diagnostic", () => {
  const moeRun = {
    ...run(0, 7000, 10_000, 100, 12),
    fit_status: "unknown",
    fit_status_source: "not-observed",
  };
  const result = aggregateBenchResult({
    item: item({ sweep: "moe-cpu" }),
    cfg: cfg(),
    runs: [moeRun],
  });
  assert.equal(result.fit_status, "unknown");
  assert.equal(result.fit_status_source, "not-observed");
  assert.equal(result.wddm_flag_shared_pos, true);
  assert.equal(result.shared_memory_interpretation, "cpu_expert_mapping_or_wddm_pressure");
});

test("derived fields and run stats can be reconstructed from existing result JSON", () => {
  const result = {
    prompt_n: 80,
    prompt_tps: 100,
    eval_n: 128,
    eval_tps: 50,
    vram_peak_mib: 2000,
    extra_args: "--ctx-size 16384 --gpu-layers 99",
    runs: [{ eval_tps: 45 }, { eval_tps: 50 }, { eval_tps: 55 }],
  };
  assert.deepEqual(deriveResultFields(result, 8192), {
    time_total_sec: 3.36,
    headroom_mib: 6192,
    ctx_size: 16384,
  });
  assert.deepEqual(runStats(result), {
    run_count: 3,
    first_eval_tps: 45,
    repeat_eval_tps: 50,
    eval_min_tps: 45,
    eval_max_tps: 55,
    eval_spread_pct: 20,
  });
});

test("deriveResultFields uses driver budget headroom when provided", () => {
  const result = {
    prompt_n: 80,
    prompt_tps: 100,
    eval_n: 128,
    eval_tps: 50,
    vram_peak_mib: 2000,
    vram_total_peak_mib: 7600,
    extra_args: "--ctx-size 16384 --gpu-layers 99",
  };
  assert.deepEqual(deriveResultFields(result, 8192, { vramBudgetMib: 8006 }), {
    time_total_sec: 3.36,
    headroom_mib: 406,
    ctx_size: 16384,
  });
});

test("deriveStorageDiagnostics marks file-backed storage as diagnostic", () => {
  const diag = deriveStorageDiagnostics({
    ok: true,
    mmap_mode: "mmap-default",
    mmap_policy_reason: "model_size_exceeds_plausible_ram_vram_before_load",
    nommap_required_mib: 61688,
    ram_available_before_load_mib: 14000,
    process_working_set_peak_mib: 19000,
    process_private_bytes_peak_mib: 6600,
    process_virtual_bytes_peak_mib: 145000,
    process_disk_read_peak_mb_s: 3500,
    load_ms: 35000,
  });
  assert.equal(diag.model_storage, "file-backed-model");
  assert.equal(diag.paging_state, "load-read");
  assert.equal(diag.process_virtual_headroom_gap_mib, 126000);
});

test("deriveStorageDiagnostics marks request-phase file-backed disk reads as runtime-read", () => {
  const diag = deriveStorageDiagnostics({
    ok: true,
    mmap_mode: "mmap-default",
    mmap_policy_reason: "model_size_exceeds_plausible_ram_vram_before_load",
    nommap_required_mib: 61688,
    ram_available_before_load_mib: 14000,
    process_working_set_peak_mib: 19000,
    process_private_bytes_peak_mib: 6600,
    process_virtual_bytes_peak_mib: 145000,
    process_disk_read_peak_mb_s: 3500,
    load_ms: 35000,
    telemetry: [
      { elapsed_ms: 1000, phase: "throughput", vram_total_mib: 7000, vram_run_mib: 6000, ram_used_mib: 10000, shared_mib: 0, gpu_util_pct: 0, cpu_util_pct: 0, process_disk_read_mb_s: 350, process_disk_read_bytes: 1000 },
      { elapsed_ms: 2000, phase: "throughput", vram_total_mib: 7000, vram_run_mib: 6000, ram_used_mib: 10000, shared_mib: 0, gpu_util_pct: 0, cpu_util_pct: 0, process_disk_read_mb_s: 420, process_disk_read_bytes: 900000000 },
    ],
  });
  assert.equal(diag.model_storage, "file-backed-model");
  assert.equal(diag.paging_state, "runtime-read");
});
test("deriveStorageDiagnostics accepts repeated request-phase system disk reads for file-backed model", () => {
  const diag = deriveStorageDiagnostics({
    ok: true,
    mmap_mode: "mmap-default",
    mmap_policy_reason: "model_size_exceeds_available_ram_before_load",
    nommap_required_mib: 61688,
    ram_available_before_load_mib: 14000,
    process_working_set_peak_mib: 17677,
    process_private_bytes_peak_mib: 7074,
    process_virtual_bytes_peak_mib: 146017,
    process_disk_read_peak_mb_s: 27,
    disk_read_peak_mb_s: 556,
    load_ms: 115637,
    telemetry: [
      { elapsed_ms: 1000, phase: "latency_prompt", vram_total_mib: 6853, vram_run_mib: 6100, ram_used_mib: 8000, shared_mib: 0, gpu_util_pct: 10, cpu_util_pct: 20, disk_read_mb_s: 351.3, process_disk_read_mb_s: 4.7, process_disk_read_bytes: 1000 },
      { elapsed_ms: 2000, phase: "latency_reasoning", vram_total_mib: 6853, vram_run_mib: 6100, ram_used_mib: 8000, shared_mib: 0, gpu_util_pct: 10, cpu_util_pct: 20, disk_read_mb_s: 352.5, process_disk_read_mb_s: 0.9, process_disk_read_bytes: 2000 },
    ],
  });
  assert.equal(diag.model_storage, "file-backed-model");
  assert.equal(diag.paging_state, "runtime-read");
});

test("deriveStorageDiagnostics treats request-phase hard page reads as runtime-read", () => {
  const diag = deriveStorageDiagnostics({
    ok: true,
    mmap_mode: "mmap-disabled",
    process_working_set_peak_mib: 19000,
    process_private_bytes_peak_mib: 26000,
    process_virtual_bytes_peak_mib: 104000,
    process_disk_read_peak_mb_s: 420,
    disk_read_peak_mb_s: 480,
    load_ms: 74000,
    telemetry: [
      { elapsed_ms: 1000, phase: "latency_prompt", system_page_reads_per_sec: 179.18, system_pages_input_per_sec: 3578.79, process_disk_read_mb_s: 20, process_disk_read_bytes: 1000 },
    ],
  });
  assert.equal(diag.model_storage, "memory-model");
  assert.equal(diag.paging_state, "runtime-read");
});


test("deriveKvDiagnostics separates configured and effective CPU-KV paging pressure", () => {
  const diag = deriveKvDiagnostics({
    ok: true,
    extra_args: "--ctx-size 131072 -nkvo --mlock --no-mmap",
    eval_tps: 2.85,
    shared_peak_mib: 233,
    model_storage: "memory-model",
    ram_used_peak_mib: 19096,
    process_working_set_peak_mib: 19160,
    process_private_bytes_peak_mib: 26140,
    pagefile_usage_peak_pct: 7.5,
    telemetry: [
      { elapsed_ms: 1000, phase: "throughput", vram_total_mib: 6811, vram_run_mib: 6811, ram_used_mib: 19096, shared_mib: 233, gpu_util_pct: 0, cpu_util_pct: 50, process_disk_read_mb_s: 78.05, process_disk_read_bytes: 1_000, system_page_reads_per_sec: 2269.07, system_pages_input_per_sec: 2497.89 },
    ],
  }, { anchorEvalTps: 9.79, sharedThresholdMib: 500 });
  assert.equal(diag.kv_configured_residence, "cpu-kv");
  assert.equal(diag.kv_effective_residence, "cpu-disk-kv");
  assert.equal(diag.kv_pressure, "paging-correlated");
  assert.equal(diag.kv_eval_drop_pct, 70.9);
  assert.equal(diag.kv_allocation_failure_domain, null);

  const noDrop = deriveKvDiagnostics({
    ok: true,
    extra_args: "-nkvo --no-mmap",
    eval_tps: 12,
    telemetry: [
      { elapsed_ms: 1000, phase: "throughput", system_page_reads_per_sec: 256, system_pages_input_per_sec: 0 },
    ],
  }, { anchorEvalTps: 10, sharedThresholdMib: 500 });
  assert.equal(noDrop.kv_eval_drop_pct, 0);
  assert.equal(noDrop.kv_pressure, "paging-correlated");
});

test("pagefile percentage and relative drop remain descriptive for KV pressure", () => {
  const diag = deriveKvDiagnostics({
    ok: true,
    extra_args: "-nkvo --no-mmap",
    eval_tps: 1,
    pagefile_usage_peak_pct: 99,
    process_private_bytes_peak_mib: 10000,
    process_working_set_peak_mib: 1000,
  }, { anchorEvalTps: 100, sharedThresholdMib: 500 });
  assert.equal(diag.kv_eval_drop_pct, 99);
  assert.equal(diag.kv_pressure, "not-measured");
  assert.equal(diag.kv_effective_residence, null);
});

test("deriveKvDiagnostics keeps shared-only GPU-KV as low pressure until corroborated", () => {
  const sharedOnly = deriveKvDiagnostics({
    ok: true,
    extra_args: "--ctx-size 262144",
    eval_tps: 62,
    shared_peak_mib: 541,
  }, { anchorEvalTps: 62, sharedThresholdMib: 500 });
  assert.equal(sharedOnly.kv_configured_residence, "gpu-kv");
  assert.equal(sharedOnly.kv_effective_residence, "gpu-kv");
  assert.equal(sharedOnly.kv_pressure, "low");

  const dropOnly = deriveKvDiagnostics({
    ok: true,
    extra_args: "--ctx-size 262144 --cache-type-k q4_0 --cache-type-v q4_0",
    eval_tps: 44,
    shared_peak_mib: 600,
  }, { anchorEvalTps: 90, sharedThresholdMib: 500 });
  assert.equal(dropOnly.kv_effective_residence, "gpu-kv");
  assert.equal(dropOnly.kv_pressure, "low");

  const pressure = deriveKvDiagnostics({
    ok: true,
    extra_args: "--ctx-size 131072",
    eval_tps: 49,
    shared_peak_mib: 1200,
  }, { anchorEvalTps: 50, sharedThresholdMib: 500 });
  assert.equal(pressure.kv_configured_residence, "gpu-kv");
  assert.equal(pressure.kv_effective_residence, "gpu-cpu-kv");
  assert.equal(pressure.kv_pressure, "ram-pressure");
  assert.match(pressure.kv_pressure_reason, /absolute 1024 MiB pressure-evidence floor/);
  assert.doesNotMatch(pressure.kv_pressure_reason, /corroborating KV pressure evidence/);

  const highDrop = deriveKvDiagnostics({
    ok: true,
    extra_args: "--ctx-size 131072",
    eval_tps: 35,
    shared_peak_mib: 1200,
  }, { anchorEvalTps: 50, sharedThresholdMib: 500 });
  assert.equal(highDrop.kv_effective_residence, "gpu-cpu-kv");
  assert.equal(highDrop.kv_eval_drop_pct, 30);
  assert.equal(highDrop.kv_pressure, "ram-pressure");
});

test("deriveKvDiagnostics keeps CPU-KV in RAM under headroom pressure without direct paging", () => {
  const diag = deriveKvDiagnostics({
    ok: true,
    extra_args: "-nkvo --no-mmap",
    ram_available_before_load_mib: 24000,
    ram_used_peak_mib: 22500,
    telemetry: [
      { elapsed_ms: 1000, phase: "throughput", system_page_reads_per_sec: 0, system_pages_input_per_sec: 0 },
    ],
  }, { anchorEvalTps: null, sharedThresholdMib: 500 });
  assert.equal(diag.kv_configured_residence, "cpu-kv");
  assert.equal(diag.kv_pressure, "ram-pressure");
  assert.equal(diag.kv_effective_residence, "cpu-kv");
});

test("deriveKvDiagnostics classifies CUDA KV allocation failure as allocation-failed", () => {
  const diag = deriveKvDiagnostics({
    ok: false,
    extra_args: "--ctx-size 262144 --cache-type-k q8_0 --cache-type-v q8_0",
    error: "cudaMalloc failed: out of memory; failed to allocate buffer for kv cache",
    failure_reason: "load_oom",
    shared_peak_mib: 1800,
  }, { anchorEvalTps: null, sharedThresholdMib: 500 });
  assert.equal(diag.kv_configured_residence, "gpu-kv");
  assert.equal(diag.kv_effective_residence, null);
  assert.equal(diag.kv_pressure, "allocation-failed");
  assert.equal(diag.kv_allocation_failure_domain, "gpu");
});
test("buildReportRows assigns cold load and disk once per model", () => {
  const rows = buildReportRows([
    { model: "A", timestamp: "2026-01-02", load_sec: 2, disk_read_peak_mb_s: 0, eval_tps: 20 },
    { model: "A", timestamp: "2026-01-01", load_ms: 1500, disk_read_peak_mb_s: 400, eval_tps: 30 },
  ], 8192);
  assert.equal(rows[0].model_cold_load_ms, 1500);
  assert.equal(rows[0].model_cold_disk_read_peak_mb_s, 400);
  assert.equal(rows[1].model_cold_load_ms, 1500);
  assert.equal(rows[1].metric_schema_version, 16);
});


test("buildReportRows derives KV pressure from local baseline anchor", () => {
  const extra_args = "--ctx-size 131072 -nkvo --mlock --no-mmap";
  const rows = buildReportRows([
    {
      id: "base",
      model: "Qwen3.6-35B-A3B",
      variant: "UD-Q4_K_M",
      workload_kind: "baseline",
      ok: true,
      extra_args,
      eval_tps: 9.79,
      shared_peak_mib: 247,
      vram_peak_mib: 6801,
      process_working_set_peak_mib: 18684,
      process_private_bytes_peak_mib: 26039,
      pagefile_usage_peak_pct: 5.2,
    },
    {
      id: "prefill",
      model: "Qwen3.6-35B-A3B",
      variant: "UD-Q4_K_M",
      workload_kind: "prefill",
      ok: true,
      extra_args,
      eval_tps: 2.85,
      shared_peak_mib: 233,
      vram_peak_mib: 6811,
      process_working_set_peak_mib: 19160,
      process_private_bytes_peak_mib: 26140,
      pagefile_usage_peak_pct: 7.5,
      telemetry: [
        { elapsed_ms: 1000, phase: "throughput", vram_total_mib: 6811, vram_run_mib: 6811, ram_used_mib: 19096, shared_mib: 233, gpu_util_pct: 0, cpu_util_pct: 50, system_page_reads_per_sec: 2269.07, system_pages_input_per_sec: 2497.89 },
      ],
    },
  ], 8192, { sharedThresholdMib: 500 });
  const prefill = rows.find((row) => row.id === "prefill");
  assert.equal(prefill?.kv_configured_residence, "cpu-kv");
  assert.equal(prefill?.kv_effective_residence, "cpu-disk-kv");
  assert.equal(prefill?.kv_pressure, "paging-correlated");
  assert.equal(prefill?.kv_eval_drop_pct, 70.9);
});

test("buildReportRows derives capability only from proven GGUF tensor counts", () => {
  const rows = buildReportRows([
    { id: "e4b", model: "gemma-4-E4B-it", variant: "Q4_K_M", label: "gemma-4-E4B-it Q4_K_M", gguf_total_parameter_count: 4120000000, gguf_total_parameter_count_source: "gguf-tensor-shapes", model_size_bytes: 2800000000, timestamp: "2026-01-01", ok: true, eval_tps: 60, vram_peak_mib: 4000, shared_peak_mib: 0 },
    { id: "moe", model: "gemma-4-26B-A4B-it", variant: "UD-Q4_K_M", label: "gemma-4-26B-A4B-it UD-Q4_K_M", gguf_total_parameter_count: 25233142046, gguf_total_parameter_count_source: "gguf-tensor-shapes", gguf_active_parameter_count: 3822527246, gguf_active_parameter_count_source: "gguf-gemma4-moe-v1", model_size_bytes: 16947539744, timestamp: "2026-01-01", ok: true, eval_tps: 10, vram_peak_mib: 7000, shared_peak_mib: 0 },
    { id: "name-only", model: "fictional-70B", variant: "Q4_K_M", label: "fictional-70B Q4_K_M", timestamp: "2026-01-01", ok: true, eval_tps: 5, vram_peak_mib: 7000, shared_peak_mib: 0 },
  ], 8192);
  assert.equal(rows[0].capability_params_b, 4.12);
  assert.equal(rows[0].total_params_b, 4.12);
  assert.equal(rows[0].total_params_source, "gguf-tensor-shapes");
  assert.equal(rows[0].model_size_bytes, 2800000000);
  assert.equal(rows[0].capability_class, "small");
  assert.equal(rows[1].capability_params_b, 25.233);
  assert.equal(rows[1].active_params_b, 3.823);
  assert.equal(rows[1].active_params_source, "gguf-gemma4-moe-v1");
  assert.equal(rows[1].capability_class, "large");
  assert.equal(rows[2].capability_params_b, null);
  assert.equal(rows[2].capability_class, "unknown");
});

test("aggregateBenchResult does not infer linkage for legacy items", () => {
  const legacy = item({
    workload_kind: "kv-fill",
    workload_target_tokens: undefined,
    prefill_target_tokens: 0,
    kv_fill_target_tokens: 49152,
    run_config_id: undefined,
    workload_id: undefined,
    conditional_kind: undefined,
    conditional_source_id: undefined,
  });
  const result = aggregateBenchResult({ item: legacy, cfg: cfg(), runs: [run(0, 7000, 30, 410, 46)] });
  assert.equal(result.run_config_id, null);
  assert.equal(result.workload_id, null);
  assert.equal(result.conditional_kind, null);
  assert.equal(result.conditional_source_id, null);
});


test("diagnostic report payload marks recommendation as not evaluated", () => {
  const out = handleResultCorePayload({
    action: "report-payload",
    cfg: cfg(),
    results: [],
    recommendationSession: {
      bench_session_id: "diagnostic-session",
      bench_session_started_at: "2026-07-15T08:00:00.000Z",
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.result.policyDecision.status, "not-evaluated");
  assert.equal(out.result.policyDecision.reason, "recommendation_not_requested");
  assert.equal(out.result.policyDecision.category, null);
  assert.deepEqual(out.result.policyDecision.constraintErrors, []);
});

test("report payload keeps benchmark RAM provenance separate from report-host RAM", () => {
  const recordedCfg = cfg();
  recordedCfg.hardware.system_ram_total_mib = 32768;
  const recorded = handleResultCorePayload({
    action:"report-payload",
    cfg:recordedCfg,
    results:[],
  });
  assert.equal(recorded.ok, true);
  assert.equal(recorded.result.cfg.hardware.system_ram_total_mib, 32768);
  assert.equal("report_host_ram_total_mib" in recorded.result.cfg.hardware, false);

  const fallback = handleResultCorePayload({
    action:"report-payload",
    cfg:cfg(),
    results:[],
  });
  assert.equal(fallback.ok, true);
  assert.equal("system_ram_total_mib" in fallback.result.cfg.hardware, false);
  assert.ok(fallback.result.cfg.hardware.report_host_ram_total_mib > 0);
});

test("explicit recommendation category without policy input remains invalid", () => {
  const out = handleResultCorePayload({
    action: "report-payload",
    cfg: cfg(),
    results: [],
    recommendationCategory: "right-sized",
    evalFloorProfile: "fast-chat",
  });
  assert.equal(out.ok, true);
  assert.equal(out.result.policyDecision.status, "no-winner");
  assert.equal(out.result.policyDecision.reason, "invalid_constraints");
  assert.ok(out.result.policyDecision.constraintErrors.length > 0);
});

// Reachability proof (dev@e97b8ff shipped best-long-context,
// lowest-memory-usable-chat, and experimental-frontier, but
// isGuidedWinnerCategory() still only recognized the three pre-existing
// categories, so incompleteGuidedPolicyInput() returned null for any of
// the three new ones and the decision silently fell back to
// status "not-evaluated" / reason "recommendation_not_requested" /
// category null -- exactly as if no category had ever been requested).
// These mirror the "explicit recommendation category without policy
// input remains invalid" case above, one category at a time, and assert
// the bridge now actually reaches evaluateGuidedWinnerPolicy for them.
test("newly reachable categories are accepted by the bridge guard instead of falling back to not-evaluated", () => {
  for (const category of ["best-long-context", "lowest-memory-usable-chat"]) {
    const out = handleResultCorePayload({
      action: "report-payload",
      cfg: cfg(),
      results: [],
      recommendationCategory: category,
      evalFloorProfile: "fast-chat",
    });
    assert.equal(out.ok, true, category);
    assert.notEqual(out.result.policyDecision.status, "not-evaluated", category);
    assert.notEqual(out.result.policyDecision.reason, "recommendation_not_requested", category);
    assert.equal(out.result.policyDecision.category, category);
    // Constraint-incomplete requests (no target context/parallelism/required
    // workloads supplied through this fallback path) still correctly land on
    // no-winner/invalid_constraints, exactly like the pre-existing categories
    // above -- this is real policy evaluation, not a change in outcome class.
    assert.equal(out.result.policyDecision.status, "no-winner", category);
    assert.equal(out.result.policyDecision.reason, "invalid_constraints", category);
    assert.ok(out.result.policyDecision.constraintErrors.length > 0, category);
  }
});

test("report payload accepts experimental-frontier and reaches a real frontier decision", () => {
  // experimental-frontier does not require target context/parallelism/
  // workload constraints (see CATEGORY_DEFINITIONS), so this fallback path
  // can reach a genuine winner-policy decision -- not just invalid_constraints
  // -- once the report-data path accepts the category.
  const session = { bench_session_id: "session-frontier", bench_session_started_at: "2026-07-20T10:00:00.000Z" };
  const out = handleResultCorePayload({ action: "report-payload",
    cfg: cfg(),
    results: [{
      id: "big-baseline",
      run_config_id: "big-cfg",
      workload_id: "baseline",
      workload_kind: "baseline",
      model: "Big-Model",
      variant: "Q8_0",
      ok: true,
      eval_tps: 3,
      gguf_total_parameter_count: 70_000_000_000,
      gguf_total_parameter_count_source: "gguf-tensor-shapes",
      extra_args: "--ctx-size 16384 --gpu-layers 99",
      ...session,
    }],
    recommendationCategory: "experimental-frontier",
    evalFloorProfile: "chat",
    recommendationSession: session,
  });
  assert.equal(out.ok, true);
  const decision = out.result.policyDecision;
  assert.equal(decision.category, "experimental-frontier");
  assert.equal(decision.status, "frontier-observed");
  assert.equal(decision.reason, "frontier_observed");
  assert.equal(decision.winner, null);
  assert.equal(decision.candidates.length, 1);
  assert.equal(decision.candidates[0].eligible, true);
});

test("report payload links latest-session candidates only by explicit IDs", () => {
  const currentSession = {
    bench_session_id: "session-new",
    bench_session_started_at: "2026-07-14T10:00:00.000Z",
  };
  const result = (overrides) => ({
    ok: true,
    model: "M",
    variant: "Q4_K_M",
    workload_kind: "baseline",
    eval_tps: 20,
    requested_context_size: 65536,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
    gguf_total_parameter_count: 9_000_000_000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    extra_args: "--ctx-size 65536 --parallel 1 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0",
    ...overrides,
  });
  const out = handleResultCorePayload({ action: "report-payload",
    cfg: cfg(),
    vramTotalMib: 8192,
    recommendationCategory: "right-sized",
    evalFloorProfile: "fast-chat",
    recommendationSession: currentSession,
    results: [
      result({
        id: "old-baseline",
        run_config_id: "old-config",
        workload_id: "baseline",
        bench_session_id: "session-old",
        bench_session_started_at: "2026-07-13T10:00:00.000Z",
      }),
      result({ id: "new-baseline", run_config_id: "new-config", workload_id: "baseline", ...currentSession }),
      result({
        id: "new-fill",
        run_config_id: "new-config",
        workload_id: "kv-cache-fill:32000",
        workload_kind: "kv-cache-fill",
        workload_target_tokens: 32000,
        prompt_n: 32000,
        prompt_ms: 1000,
        ...currentSession,
      }),
    ],
  });
  assert.equal(out.ok, true);
  assert.equal(out.result.policyDecision.reason, "invalid_constraints");
  assert.equal(out.result.policyDecision.candidates.length, 1);
  assert.equal(out.result.policyDecision.candidates[0].candidate.runConfigId, "new-config");
  assert.equal(out.result.policyDecision.candidates[0].candidate.baseline.id, "new-baseline");
  assert.equal(out.result.policyDecision.candidates[0].candidate.workloads["kv-cache-fill:32000"].id, "new-fill");
  assert.deepEqual(out.result.policyDecision.session, currentSession);
});

test("report payload accepts a complete explicit best-balanced inventory", () => {
  const session = {
    bench_session_id: "balanced-session",
    bench_session_started_at: "2026-07-14T11:00:00.000Z",
  };
  const constraints = {
    evalFloorTps: 15,
    evalFloorProfile: "fast-chat",
    evalFloorProvenance: "guided-run-explicit",
    contextTokens: 65536,
    contextProvenance: "guided-run-explicit",
    parallelism: 1,
    parallelismProvenance: "guided-run-explicit",
    requiredWorkloads: [{
      id: "target-fill",
      kind: "kv-cache-fill",
      targetTokens: 65000,
      provenance: "guided-run-explicit",
      minimumObservedTokens: 64000,
      minimumObservedTokensProvenance: "guided-run-explicit",
    }],
    rankingWorkloadId: "target-fill",
    resourceConstraints: [],
  };
  const candidate = (runConfigId, nCpuMoe, targetOverrides) => {
    const common = {
      model: "M",
      model_path: "C:/models/m.gguf",
      requested_context_size: 65536,
      requested_parallel: 1,
      requested_gpu_layers: 99,
      requested_n_cpu_moe: nCpuMoe,
      requested_cache_type_k: "q8_0",
      requested_cache_type_v: "q8_0",
    };
    const baseline = {
      ...common,
      id: runConfigId + "-baseline",
      ok: true,
      workload_kind: "baseline",
      eval_tps: 20,
      run_config_id: runConfigId,
      workload_id: "baseline",
      ...session,
    };
    const target = {
      ...common,
      id: runConfigId + "-fill",
      ok: true,
      workload_kind: "kv-cache-fill",
      eval_tps: 18,
      workload_target_tokens: 65000,
      workload_prompt_tokens: 65000,
      prompt_n: 65000,
      prompt_ms: 100000,
      vram_process_peak_mib: 7000,
      ram_used_peak_mib: 12000,
      shared_peak_mib: 200,
      run_config_id: runConfigId,
      workload_id: "target-fill",
      ...session,
      ...targetOverrides,
    };
    return {
      inventory: {
        runConfigId,
        model: "M",
        capabilityTotalParams: 9_000_000_000,
        capabilitySource: "gguf-tensor-shapes",
        baseline,
        workloads: { "target-fill": target },
      },
      rows: [baseline, target],
    };
  };
  const left = candidate("cfg-left", 24, {
    eval_tps: 18,
    prompt_ms: 100000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 12000,
  });
  const right = candidate("cfg-right", 25, {
    eval_tps: 17.5,
    prompt_ms: 90000,
    vram_process_peak_mib: 6500,
    ram_used_peak_mib: 13000,
  });
  const out = handleResultCorePayload({ action: "report-payload",
    cfg: cfg(),
    vramTotalMib: 8192,
    recommendationSession: session,
    results: [...left.rows, ...right.rows],
    guidedWinnerPolicyInput: {
      category: "best-balanced-config",
      constraints,
      candidates: [left.inventory, right.inventory],
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.result.policyDecision.reason, "ambiguous_balanced_tradeoff");
  assert.equal(out.result.policyDecision.balancedFrontier.length, 2);
  assert.deepEqual(
    out.result.policyDecision.balancedFrontier.map((entry) => entry.candidate.runConfigId).sort(),
    ["cfg-left", "cfg-right"],
  );
  assert.equal(out.result.policyDecision.balancedFrontier[0].balancedAxes.targetPreparationSource, "prompt_ms");
  assert.deepEqual(out.result.policyDecision.session, session);
});
function layer2AdapterFixture(path = "C:/models/model-a.gguf") {
  const common = {
    run_config_id: "config-model-a",
    model: "model-a",
    model_path: path,
    variant: "Q4_K_M",
    ok: true,
    requested_context_size: 65536,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
    gguf_total_parameter_count: 9_000_000_000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    bench_session_id: "deep-model-a",
    bench_session_started_at: "2026-07-14T10:00:00.000Z",
    target_fingerprint: "target-model-a-65536",
    llama_server_version: "b12345",
    benchmark_scope: "optimize-model",
    target_context_tokens: 65536,
    target_context_provenance: "guided-run-explicit",
    target_parallelism: 1,
    target_parallelism_provenance: "guided-run-explicit",
    target_workload_kind: "kv-cache-fill",
    target_tokens: 65000,
    target_tokens_provenance: "guided-run-explicit",
    target_minimum_observed_tokens: 64000,
    target_minimum_observed_tokens_provenance: "guided-run-explicit",
    target_primary_kv_profile: "q8_0",
    target_primary_kv_profile_provenance: "guided-run-explicit",
    placement_kv_profile: "q8_0",
  };
  const baseline = {
    ...common,
    id: "baseline-model-a",
    workload_id: "baseline",
    workload_kind: "baseline",
    eval_tps: 20,
  };
  const target = {
    ...common,
    id: "target-model-a",
    workload_id: "target-fill",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 65000,
    workload_prompt_tokens: 65000,
    prompt_n: 65000,
    prompt_ms: 90000,
    eval_tps: 18,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 11000,
    shared_peak_mib: 200,
  };
  const rows = buildReportRows([baseline, target], 8192);
  const candidates = buildGuidedWinnerCandidatesFromRows(rows);
  candidates[0].inventoryStatusByWorkload = { baseline: "observed", "target-fill": "observed" };
  return {
    rows,
    input: {
      category: "best-balanced-model",
      constraints: {
        evalFloorTps: 15,
        evalFloorProfile: "fast-chat",
        evalFloorProvenance: "maintainer-approved-v1-absolute-constraint",
        contextTokens: 65536,
        contextProvenance: "guided-run-explicit",
        parallelism: 1,
        parallelismProvenance: "guided-run-explicit",
        requiredWorkloads: [{
          id: "target-fill",
          kind: "kv-cache-fill",
          targetTokens: 65000,
          provenance: "guided-run-explicit",
          minimumObservedTokens: 64000,
          minimumObservedTokensProvenance: "guided-run-explicit",
        }],
        rankingWorkloadId: "target-fill",
        resourceConstraints: [],
      },
      candidates,
    },
  };
}
test("candidate bundle helper rejects duplicate baseline and workload linkage", () => {
  const fixture = layer2AdapterFixture();
  const [baseline, target] = fixture.rows;
  const [candidate] = buildGuidedWinnerCandidatesFromRows([
    baseline,
    { ...baseline, id: "baseline-duplicate" },
    target,
    { ...target, id: "target-duplicate" },
  ]);

  assert.equal(candidate.runConfigId, "config-model-a");
  assert.equal(candidate.baseline, null);
  assert.equal(candidate.workloads["target-fill"], null);
  assert.equal(candidate.capabilityTotalParams, 9_000_000_000);
  assert.equal(candidate.capabilitySource, "gguf-tensor-shapes");
});

test("Layer 2 report input validation rejects metric, path, and workload tampering", () => {
  const fixture = layer2AdapterFixture();
  assert.deepEqual(validateGuidedLayer2PolicyInputAgainstRows(fixture.input, fixture.rows), { ok: true });

  for (const [label, mutate, pattern] of [
    ["metric", (input) => { input.candidates[0].workloads["target-fill"].eval_tps = 99; }, /eval_tps/],
    ["path", (input) => { input.candidates[0].workloads["target-fill"].model_path = "C:/models/replaced.gguf"; }, /model_path/],
    ["workload", (input) => { input.candidates[0].workloads["target-fill"].workload_id = "other-fill"; }, /linkage|workload_id/],
  ]) {
    const input = structuredClone(fixture.input);
    mutate(input);
    const validation = validateGuidedLayer2PolicyInputAgainstRows(input, fixture.rows);
    assert.equal(validation.ok, false, label);
    assert.match(validation.error, pattern, label);
    const report = handleResultCorePayload({
      action: "report-payload",
      results: fixture.rows,
      cfg: { hardware: {} },
      vramTotalMib: 8192,
      guidedLayer2PolicyInput: input,
    });
    assert.equal(report.ok, false, label);
    assert.match(report.error, /guided Layer 2 policy input provenance mismatch/, label);
  }
});

test("Layer 2 provenance disambiguates repeated result IDs by exact benchmark session", () => {
  const fixture = layer2AdapterFixture();
  const repeatedLater = fixture.rows.map((row) => ({
    ...row,
    bench_session_id: "deep-model-a-later",
    bench_session_started_at: "2026-07-15T10:00:00.000Z",
  }));
  assert.deepEqual(
    validateGuidedLayer2PolicyInputAgainstRows(
      fixture.input,
      [...fixture.rows, ...repeatedLater],
    ),
    { ok: true },
  );
});

test("Layer 2 exact paths keep POSIX case sensitivity and Windows case folding", () => {
  const posix = layer2AdapterFixture("/models/Model-A.gguf");
  const posixInput = structuredClone(posix.input);
  posixInput.candidates[0].baseline.model_path = "/models/model-a.gguf";
  assert.equal(validateGuidedLayer2PolicyInputAgainstRows(posixInput, posix.rows).ok, false);

  const windows = layer2AdapterFixture("C:/Models/Model-A.gguf");
  const windowsInput = structuredClone(windows.input);
  windowsInput.candidates[0].baseline.model_path = "c:\\models\\model-a.gguf";
  assert.deepEqual(validateGuidedLayer2PolicyInputAgainstRows(windowsInput, windows.rows), { ok: true });
});
test("resultCore adapter evaluates explicit Layer 2 input for action and report payload", () => {
  const fixture = layer2AdapterFixture();
  const action = handleResultCorePayload({
    action: "guided-layer2-policy",
    guidedLayer2PolicyInput: fixture.input,
  });
  assert.equal(action.ok, true);
  assert.equal(action.result.category, "best-balanced-model");
  assert.equal(action.result.groups[0].winnerModel, "model-a");

  const report = handleResultCorePayload({
    action: "report-payload",
    results: fixture.rows,
    cfg: { hardware: {} },
    vramTotalMib: 8192,
    guidedLayer2PolicyInput: fixture.input,
  });
  assert.equal(report.ok, true);
  assert.equal(report.result.policyDecision.category, "best-balanced-model");
  assert.equal(report.result.policyDecision.grouping, "capability-class");
  assert.equal(report.result.policyDecision.groups[0].winnerModel, "model-a");
  assert.deepEqual(report.result.policyDecision.session, {
    bench_session_id: null,
    bench_session_started_at: null,
  });
});
