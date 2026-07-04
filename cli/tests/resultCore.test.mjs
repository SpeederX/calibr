import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  aggregateBenchResult,
  buildReportRows,
  deriveResultFields,
  finalizeBenchRun,
  getFailureReason,
  inferFitStatus,
  median,
  parseLlamaServerStderr,
  runStats,
} from "../dist/engine/results/resultCore.js";

function item(overrides = {}) {
  return {
    id: "qwen3.5-9b-q4km__ctx16384_q8",
    label: "Qwen3.5-9B Q4_K_M @ ctx=16384_kv=q8_0",
    model: "Qwen3.5-9B",
    variant: "Q4_K_M",
    series: "qwen",
    level: "high",
    sweep: "context",
    workload_kind: "kv-fill",
    prefill_target_tokens: 0,
    kv_fill_target_tokens: 49152,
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
      vram_saturation_threshold: 0.92,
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
    shared_peak_mib: sharedPeak,
    load_sec: 6.5,
    ready: true,
    ok: true,
    error: null,
    prompt_n: 80,
    prompt_tps: promptTps,
    eval_n: 128,
    eval_tps: evalTps,
    cpu_model_mib: 0,
    cuda_model_mib: 5200,
    kv_cache_mib: 1024,
    compute_cuda_mib: 360,
    compute_host_mib: 80,
    layers_offloaded: "33/33",
    effective_context_size: 4096,
    effective_parallel_slots: 4,
    effective_n_parallel: 4,
    flash_attention_state: "auto-disabled",
    fit_status: "success",
    ttft_sec: 0.2 + i / 10,
    prompt_ms: 200 + i * 100,
    ttfr_ms: 100 + i * 20,
    e2e_ttft_ms: 180 + i * 60,
    total_request_ms: 3000 + i * 200,
    latency_total_request_ms: 360 + i * 60,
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
  assert.equal(result.shared_peak_mib, 40);
  assert.equal(result.prompt_tps, 420);
  assert.equal(result.eval_tps, 55);
  assert.equal(result.run_count, 3);
  assert.equal(result.first_eval_tps, 46);
  assert.equal(result.repeat_eval_tps, 55);
  assert.equal(result.eval_spread_pct, 32.7);
  assert.equal(result.workload_kind, "kv-fill");
  assert.equal(result.row_role, "diagnostic");
  assert.equal(result.prefill_target_tokens, 0);
  assert.equal(result.kv_fill_target_tokens, 49152);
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

test("fit and failure classification match the transitional engine rules", () => {
  assert.equal(inferFitStatus("unknown", true, 40, 500), "success");
  assert.equal(inferFitStatus("unknown", true, 800, 500), "failed_but_running");
  assert.equal(getFailureReason({ ok: true }), null);
  assert.equal(getFailureReason({ ok: false, unsupported_architecture: "qwen-new" }), "unsupported_architecture");
  assert.equal(getFailureReason({
    ok: false,
    error: "llama.cpp compatibility check failed: unsupported option --fit",
  }), "unsupported_argument");
  assert.equal(getFailureReason({ ok: false, fit_status: "failed_but_running" }), "load_oom");
  assert.equal(getFailureReason({ ok: false, error: "GGML_ASSERT(tensor) failed" }), "engine_assert");
  assert.equal(getFailureReason({ ok: false, shared_peak_mib: 900 }), "unknown");
  assert.equal(getFailureReason({ ok: false, ready: false, shared_peak_mib: 0 }), "load_process_exit");
  assert.equal(getFailureReason({ ok: false, ready: true, shared_peak_mib: 0 }), "unknown");
});

test("parseLlamaServerStderr extracts buffers, offload, architecture, and fit", () => {
  const parsed = parseLlamaServerStderr([
    "CPU model buffer size = 100.50 MiB",
    "CUDA0 model buffer size = 5200.25 MiB",
    "CUDA0 KV buffer size = 1024.00 MiB",
    "CUDA0 compute buffer size = 360.75 MiB",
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
    cuda_model_mib: 5200.25,
    kv_cache_mib: 1024,
    compute_cuda_mib: 360.75,
    compute_host_mib: 80,
    layers_offloaded: "33/33",
    effective_context_size: 4096,
    effective_parallel_slots: 4,
    effective_n_parallel: 4,
    flash_attention_state: "auto-disabled",
    fit_status: "success",
  });

  const unsupported = parseLlamaServerStderr("unknown model architecture: 'qwen-next'\nfailed to fit params");
  assert.equal(unsupported.unsupported_architecture, "qwen-next");
  assert.equal(unsupported.fit_status, "failed_but_running");
});

test("finalizeBenchRun derives WDDM flags and infers fit when stderr is silent", () => {
  const finalized = finalizeBenchRun({
    run: { ok: true, vram_peak_mib: 7600, shared_peak_mib: 800 },
    stderr: "CUDA0 model buffer size = 5200.00",
    cfg: cfg(),
  });
  assert.equal(finalized.cuda_model_mib, 5200);
  assert.equal(finalized.fit_status, "failed_but_running");
  assert.equal(finalized.wddm_vram_saturation, 0.928);
  assert.equal(finalized.wddm_flag_high_vram, true);
  assert.equal(finalized.wddm_flag_shared_pos, true);
});

test("MoE aggregate keeps inferred shared allocation diagnostic instead of declaring fit failure", () => {
  const moeRun = {
    ...run(0, 7000, 10_000, 100, 12),
    fit_status: "failed_but_running",
    fit_status_source: "inferred",
  };
  const result = aggregateBenchResult({
    item: item({ sweep: "moe-cpu" }),
    cfg: cfg(),
    runs: [moeRun],
  });
  assert.equal(result.fit_status, "success");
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

test("buildReportRows assigns cold load and disk once per model", () => {
  const rows = buildReportRows([
    { model: "A", timestamp: "2026-01-02", load_sec: 2, disk_read_peak_mb_s: 0, eval_tps: 20 },
    { model: "A", timestamp: "2026-01-01", load_ms: 1500, disk_read_peak_mb_s: 400, eval_tps: 30 },
  ], 8192);
  assert.equal(rows[0].model_cold_load_ms, 1500);
  assert.equal(rows[0].model_cold_disk_read_peak_mb_s, 400);
  assert.equal(rows[1].model_cold_load_ms, 1500);
  assert.equal(rows[1].metric_schema_version, 7);
});

test("buildReportRows derives capability class from model size labels", () => {
  const rows = buildReportRows([
    { id: "e4b", model: "gemma-4-E4B-it", variant: "Q4_K_M", label: "gemma-4-E4B-it Q4_K_M", timestamp: "2026-01-01", ok: true, eval_tps: 60, vram_peak_mib: 4000, shared_peak_mib: 0 },
    { id: "moe", model: "gemma-4-26B-A4B-it", variant: "UD-Q4_K_M", label: "gemma-4-26B-A4B-it UD-Q4_K_M", timestamp: "2026-01-01", ok: true, eval_tps: 10, vram_peak_mib: 7000, shared_peak_mib: 0 },
  ], 8192);
  assert.equal(rows[0].capability_params_b, 4);
  assert.equal(rows[0].capability_class, "small");
  assert.equal(rows[1].capability_params_b, 26);
  assert.equal(rows[1].capability_class, "large");
});

test("resultCoreCli reads a JSON-file aggregate payload", () => {
  const dir = mkdtempSync(join(tmpdir(), "calibr-result-core-"));
  const payloadPath = join(dir, "payload.json");
  writeFileSync(payloadPath, JSON.stringify({
    action: "aggregate",
    item: item(),
    cfg: cfg(),
    runs: [run(0, 7000, 30, 410, 46), run(1, 7200, 50, 430, 64), run(2, 7100, 40, 420, 55)],
  }), "utf8");

  try {
    const proc = spawnSync(process.execPath, [join(process.cwd(), "dist", "engine", "results", "resultCoreCli.js"), "--json-file", payloadPath], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.result.eval_tps, 55);
    assert.equal(out.result.first_eval_tps, 46);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resultCoreCli returns bulk report fields for existing result JSONs", () => {
  const dir = mkdtempSync(join(tmpdir(), "calibr-result-fields-"));
  const payloadPath = join(dir, "payload.json");
  writeFileSync(payloadPath, JSON.stringify({
    action: "report-fields",
    vramTotalMib: 8192,
    results: [{
      prompt_n: 80,
      prompt_tps: 100,
      eval_n: 128,
      eval_tps: 50,
      vram_peak_mib: 2000,
      extra_args: "--ctx-size 16384 --gpu-layers 99",
      runs: [{ eval_tps: 45 }, { eval_tps: 50 }, { eval_tps: 55 }],
    }],
  }), "utf8");

  try {
    const proc = spawnSync(process.execPath, [join(process.cwd(), "dist", "engine", "results", "resultCoreCli.js"), "--json-file", payloadPath], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.result[0].headroom_mib, 6192);
    assert.equal(out.result[0].first_eval_tps, 45);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
