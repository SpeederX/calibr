import { test } from "node:test";
import assert from "node:assert/strict";
import { appendLegacyMoeWorkloadDiagnostics } from "../dist/engine/bench/moeDiagnostics.js";

const config = {
  planning: {
    moe_planning: { context_size: 16384 },
    workload_sweeps: {
      prefill_micro_tokens: [2048],
      prefill_ratios: [0.5],
      kv_fill_ratios: [0.75],
      context_reserve_tokens: 512,
    },
  },
  bench: { n_predict: 128 },
};

function moeRow(id, nCpuMoe, ctx = 4096) {
  return {
    id,
    run_config_id: id,
    workload_id: "baseline",
    model_path: "C:\\models\\gpt-oss-120b-q4_k_m.gguf",
    mmproj_path: null,
    model: "gpt-oss-120b",
    variant: "Q4_K_M",
    series: "gpt-oss",
    sweep: "moe-cpu",
    level: null,
    reasoning_mode: null,
    template_note: null,
    model_size_bytes: null,
    gguf_context_length: 131072,
    gguf_architecture: "gptoss",
    gguf_total_parameter_count: null,
    gguf_total_parameter_count_source: null,
    gguf_active_parameter_count: null,
    gguf_active_parameter_count_source: null,
    workload_kind: "baseline",
    row_role: "candidate",
    prefill_target_tokens: 0,
    kv_fill_target_tokens: 0,
    label: `gpt-oss ncpu=${nCpuMoe}`,
    extra_args: `--ctx-size ${ctx} --n-cpu-moe ${nCpuMoe}`,
  };
}

test("legacy MoE diagnostic anchor uses highest eval_tps then prompt_tps", () => {
  const n18 = moeRow("gpt_oss__ncpumoe_18", 18);
  const n26 = moeRow("gpt_oss__ncpumoe_26", 26);
  const n36 = moeRow("gpt_oss__ncpumoe_36", 36);
  const output = appendLegacyMoeWorkloadDiagnostics({
    plan: [n18, n26, n36],
    results: [
      { id: n18.id, ok: true, eval_tps: 9.4, prompt_tps: 120 },
      { id: n26.id, ok: true, eval_tps: 12.8, prompt_tps: 80 },
      { id: n36.id, ok: true, eval_tps: 12.8, prompt_tps: 91 },
    ],
    config,
    workloadSweep: "all",
    benchmarkScope: "exhaustive",
  });

  assert.deepEqual(output.ids, [
    "gpt_oss__ncpumoe_36__prefill_2048",
    "gpt_oss__ncpumoe_36__kvfill_3072",
  ]);
  assert.ok(output.appended.every((row) => row.diagnostic_source_id === n36.id));
  assert.ok(output.appended.every((row) => row.row_role === "diagnostic"));
  assert.equal(output.appended[1].workload_id, "kv-fill:3072");
});

test("legacy diagnostic pass excludes controls, existing IDs, and optimize-model", () => {
  const candidate = moeRow("gpt_oss__ncpumoe_26", 26, 4096);
  const control = { ...moeRow("gpt_oss__control", 26), row_role: "raw_control", control_kind: "vanilla" };
  const existing = { ...candidate, id: "gpt_oss__ncpumoe_26__prefill_2048", row_role: "diagnostic", workload_kind: "prefill" };
  const normal = appendLegacyMoeWorkloadDiagnostics({
    plan: [candidate, control, existing],
    results: [
      { id: candidate.id, ok: true, eval_tps: 11, prompt_tps: 30 },
      { id: control.id, ok: true, eval_tps: 99, prompt_tps: 99 },
    ],
    config,
    workloadSweep: "all",
  });
  assert.deepEqual(normal.ids, ["gpt_oss__ncpumoe_26__kvfill_3072"]);

  const optimized = appendLegacyMoeWorkloadDiagnostics({
    plan: [candidate], results: [{ id: candidate.id, ok: true, eval_tps: 11 }], config,
    workloadSweep: "all", benchmarkScope: "optimize-model",
  });
  assert.deepEqual(optimized.ids, []);
});
