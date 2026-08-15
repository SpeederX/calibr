import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendContextResidentDiagnostics,
} from "../../dist/engine/bench/contextDiagnostics.js";

const config = {
  bench: { n_predict: 128 },
  planning: {
    workload_sweeps: {
      capacity_control_prompt_tokens: 2048,
      resident_context_checkpoints_tokens: [2048, 32768, 65536, 131072],
      context_reserve_tokens: 512,
    },
  },
};

function control(id, context, kv = "f16") {
  return {
    id,
    run_config_id: id,
    workload_id: "kv-cache-fill:capacity-control:2048",
    model_path: "C:\\models\\qwen.gguf",
    mmproj_path: null,
    model: "Qwen",
    variant: "Q4_K_M",
    series: "Qwen",
    sweep: "context",
    level: null,
    reasoning_mode: null,
    template_note: null,
    model_size_bytes: null,
    gguf_context_length: 262144,
    gguf_architecture: "qwen35",
    gguf_total_parameter_count: null,
    gguf_total_parameter_count_source: null,
    gguf_active_parameter_count: null,
    gguf_active_parameter_count_source: null,
    workload_kind: "kv-cache-fill",
    workload_mode: "capacity-control",
    workload_target_tokens: 2048,
    workload_eval_target_tokens: 128,
    workload_start_tokens: 0,
    configured_context_tokens: context,
    capacity_sweep_id: `qwen|Q4_K_M|context|ngl=99|kv=${kv}`,
    row_role: "candidate",
    label: `${context} ${kv}`,
    extra_args: `--ctx-size ${context} --gpu-layers 99 --cache-type-k ${kv} --cache-type-v ${kv}`,
  };
}

function observed(row, headroom) {
  return {
    id: row.id,
    ok: true,
    workload_mode: "capacity-control",
    configured_context_tokens: row.configured_context_tokens,
    workload_target_tokens: 2048,
    workload_reused_tokens: 0,
    prompt_n: 2048,
    eval_n: 128,
    cuda_buffer_headroom_mib: headroom,
  };
}

test("selects the last exact in-budget control and appends one progressive resident curve for that lane", () => {
  const low = control("f16-32k", 32768);
  const edge = control("f16-65k", 65536);
  const beyond = control("f16-70k", 70000);
  const output = appendContextResidentDiagnostics({
    plan: [low, edge, beyond],
    results: [
      observed(low, 1073.7),
      observed(edge, 17.7),
      observed(beyond, -180.3),
    ],
    config,
    workloadSweep: "kv-cache-fill",
    benchmarkScope: "exhaustive",
    deepContextValidation: true,
  });

  assert.equal(output.unresolved.length, 0);
  assert.deepEqual(
    output.annotations.map((row) => [
      row.id,
      row.capacity_relation,
      row.capacity_selection_kind,
      row.capacity_selected_source_id,
    ]),
    [
      ["f16-32k", "within-observed-budget", "lower-control", "f16-65k"],
      ["f16-65k", "within-observed-budget", "selected-edge", "f16-65k"],
      ["f16-70k", "beyond-observed-budget", "first-beyond-budget", "f16-65k"],
    ],
  );
  assert.deepEqual(
    output.appended.map((row) => ({
      target: row.workload_target_tokens,
      start: row.workload_start_tokens,
      mode: row.workload_mode,
      role: row.row_role,
      source: row.capacity_selected_source_id,
      eval: row.workload_eval_target_tokens,
    })),
    [
      { target: 2048, start: 0, mode: "resident-context", role: "diagnostic", source: "f16-65k", eval: 128 },
      { target: 32768, start: 2048, mode: "resident-context", role: "diagnostic", source: "f16-65k", eval: 128 },
      { target: 64896, start: 32768, mode: "resident-context", role: "diagnostic", source: "f16-65k", eval: 128 },
    ],
  );
  assert.ok(output.appended.every((row) => row.diagnostic_source_id === "f16-65k"));
});

test("the default shallow pass classifies the selected edge without starting the resident curve", () => {
  const edge = control("f16-65k-shallow", 65536);
  const output = appendContextResidentDiagnostics({
    plan: [edge],
    results: [observed(edge, 17.7)],
    config,
    workloadSweep: "kv-cache-fill",
    benchmarkScope: "load-curves",
    deepContextValidation: false,
  });

  assert.equal(output.annotations[0].capacity_selection_kind, "selected-edge");
  assert.equal(output.annotations[0].capacity_selected_source_id, edge.id);
  assert.deepEqual(output.appended, []);
  assert.deepEqual(output.unresolved, []);
});

test("invalid token evidence leaves the lane unresolved instead of estimating an edge", () => {
  const row = control("invalid", 65536);
  const result = observed(row, 17.7);
  result.workload_reused_tokens = 1;
  const output = appendContextResidentDiagnostics({
    plan: [row],
    results: [result],
    config,
    workloadSweep: "kv-cache-fill",
    benchmarkScope: "load-curves",
  });
  assert.deepEqual(output.appended, []);
  assert.equal(output.unresolved[0].reason, "no-valid-capacity-controls");
  assert.equal(output.annotations[0].capacity_relation, "unknown");
});

test("the experimental expansion is inactive outside dense load-curves and exhaustive scopes", () => {
  const row = control("base", 65536);
  assert.deepEqual(
    appendContextResidentDiagnostics({
      plan: [row],
      results: [observed(row, 10)],
      config,
      workloadSweep: "baseline",
      benchmarkScope: "baseline",
    }),
    { appended: [], annotations: [], unresolved: [] },
  );
});

test("multimodal capacity controls do not produce a resident-context curve", () => {
  const row = {
    ...control("multimodal", 65536),
    mmproj_path: "C:\\models\\mmproj.gguf",
  };
  assert.deepEqual(
    appendContextResidentDiagnostics({
      plan: [row],
      results: [observed(row, 10)],
      config,
      workloadSweep: "kv-cache-fill",
      benchmarkScope: "load-curves",
    }),
    { appended: [], annotations: [], unresolved: [] },
  );
});
