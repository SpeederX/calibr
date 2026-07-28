import { test } from "node:test";
import assert from "node:assert/strict";
import { appendMoeWorkloadDiagnostics, appendLegacyMoeWorkloadDiagnostics } from "../../dist/engine/bench/moeDiagnostics.js";

const config = {
  wddm_detection: { shared_delta_confirm_mib: 500 },
  planning: {
    moe_planning: { context_size: 16384 },
    workload_sweeps: { kv_cache_fill_micro_tokens: [2048], kv_cache_fill_ratios: [0.5, 0.75], context_reserve_tokens: 512 },
  },
  bench: { n_predict: 128 },
};

function moeRow(id, nCpuMoe, ctx = 4096) {
  return {
    id, run_config_id: id, workload_id: "baseline", model_path: "C:\\models\\gpt-oss-120b-q4_k_m.gguf",
    mmproj_path: null, model: "gpt-oss-120b", variant: "Q4_K_M", series: "gpt-oss", sweep: "moe-cpu",
    level: null, reasoning_mode: null, template_note: null, model_size_bytes: null, gguf_context_length: 131072,
    gguf_architecture: "gptoss", gguf_total_parameter_count: null, gguf_total_parameter_count_source: null,
    gguf_active_parameter_count: null, gguf_active_parameter_count_source: null, workload_kind: "baseline",
    row_role: "candidate", workload_target_tokens: 0,
    label: `gpt-oss ncpu=${nCpuMoe}`, extra_args: `--ctx-size ${ctx} --n-cpu-moe ${nCpuMoe}`,
  };
}

test("selects fastest safe baseline rather than highest eval, then appends the complete ladder", () => {
  const fastLimited = moeRow("gpt_oss__ncpumoe_31", 31);
  const safe = moeRow("gpt_oss__ncpumoe_33", 33);
  const output = appendMoeWorkloadDiagnostics({
    plan: [fastLimited, safe],
    results: [
      { id: fastLimited.id, ok: true, eval_tps: 2.15, prompt_tps: 80, shared_peak_mib: 3299, measurement_confidence: "limited" },
      { id: safe.id, ok: true, eval_tps: 1.45, prompt_tps: 70, shared_peak_mib: 112, measurement_confidence: "reliable" },
    ], config, workloadSweep: "kv-cache-fill", benchmarkScope: "exhaustive",
  });
  assert.deepEqual(output.ids, ["gpt_oss__ncpumoe_33__kv_cache_fill_2048", "gpt_oss__ncpumoe_33__kv_cache_fill_3072"]);
  assert.deepEqual(output.appended.map((row) => row.workload_id), [
    "kv-cache-fill:2048",
    "kv-cache-fill:3072",
  ]);
  assert.ok(output.appended.every((row) => row.workload_kind === "kv-cache-fill"));
  assert.ok(output.appended.every((row) => !("prefill_target_tokens" in row) && !("kv_fill_target_tokens" in row)));
  assert.ok(output.appended.every((row) => row.diagnostic_source_id === safe.id));
  assert.ok(output.appended.every((row) => (
    row.target_selection_kind === "safe-placement"
    && row.target_selection_rank === 1
    && row.target_selection_source_id === safe.id
    && row.target_shared_threshold_mib === 500
    && row.limited_placement_target_policy === "off"
  )));
});

test("optional limited policies preserve provenance and retry order", () => {
  const safe = moeRow("safe", 33);
  const fast = moeRow("fast", 31);
  const slower = moeRow("slower", 32);
  const input = {
    plan: [safe, fast, slower],
    results: [
      { id: safe.id, ok: true, eval_tps: 1.45, shared_peak_mib: 112 },
      { id: fast.id, ok: true, eval_tps: 2.15, shared_peak_mib: 3299 },
      { id: slower.id, ok: true, eval_tps: 1.80, shared_peak_mib: null },
    ], config, workloadSweep: "kv-cache-fill", benchmarkScope: "exhaustive",
  };
  const fastest = appendMoeWorkloadDiagnostics({ ...input, limitedPlacementTargets: "fastest" });
  assert.deepEqual([...new Set(fastest.appended.filter((row) => row.target_selection_kind === "limited-fastest").map((row) => row.target_selection_source_id))], [fast.id]);
  const retry = appendMoeWorkloadDiagnostics({ ...input, limitedPlacementTargets: "fastest-with-slower-retry" });
  const retrySources = [...new Set(retry.appended.filter((row) => row.target_selection_kind === "limited-retry").map((row) => `${row.target_selection_source_id}:${row.target_selection_rank}`))];
  assert.deepEqual(retrySources, [`${fast.id}:1`, `${slower.id}:2`]);
  assert.ok(retry.appended.filter((row) => row.target_selection_kind === "limited-retry").every((row) => row.limited_placement_target_policy === "fastest-with-slower-retry"));
});

test("missing shared is never safe, and controls, baseline-only, and optimize-model append nothing", () => {
  const candidate = moeRow("candidate", 26);
  const control = { ...moeRow("control", 26), row_role: "raw_control", control_kind: "vanilla" };
  const missing = appendMoeWorkloadDiagnostics({
    plan: [candidate, control], results: [{ id: candidate.id, ok: true, eval_tps: 11, shared_peak_mib: null }],
    config, workloadSweep: "kv-cache-fill",
  });
  assert.deepEqual(missing.ids, []);
  const exploratory = appendMoeWorkloadDiagnostics({
    plan: [candidate, control], results: [{ id: candidate.id, ok: true, eval_tps: 11, shared_peak_mib: null }],
    config, workloadSweep: "kv-cache-fill", limitedPlacementTargets: "fastest",
  });
  assert.ok(exploratory.ids.length > 0);
  assert.ok(exploratory.appended.every((row) => row.target_selection_kind === "limited-fastest"));
  assert.deepEqual(appendMoeWorkloadDiagnostics({ plan: [candidate], results: [{ id: candidate.id, ok: true, eval_tps: 11, shared_peak_mib: 0 }], config, workloadSweep: "baseline" }).ids, []);
  assert.deepEqual(appendLegacyMoeWorkloadDiagnostics({ plan: [candidate], results: [{ id: candidate.id, ok: true, eval_tps: 11, shared_peak_mib: 0 }], config, workloadSweep: "kv-cache-fill", benchmarkScope: "optimize-model" }).ids, []);
});
