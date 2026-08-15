import { test } from "node:test";
import assert from "node:assert/strict";
import {
  campaignSpeedObservation,
  createCampaignState,
  createDynamicQ4RescueItem,
  enqueueCampaignItem,
  nextCampaignCommand,
  recordCampaignOutcome,
  selectCampaignPlan,
} from "../../dist/engine/bench/campaignCore.js";

function item(id, extra = {}) { return { id, run_config_id: id, workload_id: "baseline", model_path: "m.gguf", mmproj_path: null, model: "m", variant: "q4", series: "m", sweep: "context", level: "low", reasoning_mode: null, template_note: null, model_size_bytes: null, gguf_context_length: 8192, gguf_architecture: null, gguf_total_parameter_count: null, gguf_total_parameter_count_source: null, gguf_active_parameter_count: null, gguf_active_parameter_count_source: null, workload_kind: "baseline", row_role: "candidate", workload_target_tokens: 0, label: id, extra_args: "--ctx-size 8192 --cache-type-k q8_0 --cache-type-v q8_0", ...extra }; }

test("campaign selection preserves plan order and filters", () => {
  const rows = [item("a"), item("b", { model: "other", level: "high" })];
  assert.deepEqual(selectCampaignPlan(rows, { model: "m" }).map((r) => r.id), ["a"]);
  assert.deepEqual(selectCampaignPlan(rows, { ids: ["b"] }).map((r) => r.id), ["b"]);
});

test("optimize workload waits for its paired baseline and conditional KV rescue needs capacity evidence", () => {
  const base = item("base", { benchmark_scope: "optimize-model" });
  const workload = item("work", { benchmark_scope: "optimize-model", run_config_id: "base", workload_kind: "kv-cache-fill", workload_target_tokens: 4096 });
  const rescue = item("rescue", { conditional_kind: "kv_rescue", conditional_source_id: "base" });
  const state = createCampaignState([base, workload, rescue]);
  assert.equal(nextCampaignCommand(state).kind, "run");
  recordCampaignOutcome(state, { ok: false, failure: { cause: "load_oom", action: "skip_config_continue" } });
  assert.equal(nextCampaignCommand(state).kind, "skip");
  assert.equal(nextCampaignCommand(state).kind, "run");
});

test("optimize target phases can inherit an observed baseline without rerunning it", () => {
  const target = item("work", {
    benchmark_scope: "optimize-model",
    run_config_id: "observed-config",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 4096,
  });
  const state = createCampaignState([target], {
    initialBaselineReadyRunConfigIds: ["observed-config"],
  });
  assert.equal(nextCampaignCommand(state).kind, "run");
});

test("optimize rescue target phases inherit both baseline and conditional-source evidence", () => {
  const target = item("rescue-work", {
    benchmark_scope: "optimize-model",
    run_config_id: "rescue-config",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 4096,
    conditional_kind: "kv_rescue",
    conditional_source_id: "primary-baseline",
  });
  const state = createCampaignState([target], {
    initialBaselineReadyRunConfigIds: ["rescue-config"],
    initialConditionalSourceIds: ["primary-baseline"],
  });
  assert.equal(nextCampaignCommand(state).kind, "run");
});

test("a target-only phase can activate its same-placement Q4 rescue from inherited source identity", () => {
  const primary = item("primary-kv", {
    benchmark_scope: "optimize-model",
    run_config_id: "primary-config",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 4096,
  });
  const rescueBaseline = item("rescue-baseline", {
    benchmark_scope: "optimize-model",
    run_config_id: "rescue-config",
    conditional_kind: "kv_rescue",
    conditional_source_id: "primary-baseline",
  });
  const state = createCampaignState([primary, rescueBaseline], {
    initialBaselineReadyRunConfigIds: ["primary-config"],
    initialPrimarySourceByRunConfig: { "primary-config": "primary-baseline" },
  });
  assert.equal(nextCampaignCommand(state).item.id, "primary-kv");
  recordCampaignOutcome(state, {
    ok: false,
    failure: { cause: "cuda_kv_cache_oom", action: "reduce_kv_cache_or_context" },
  });
  assert.equal(nextCampaignCommand(state).item.id, "rescue-baseline");
});

test("an exact rerun bypasses campaign eligibility and cannot expand into more rows", () => {
  const optimizeWorkload = item("work", {
    benchmark_scope: "optimize-model",
    run_config_id: "base",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 4096,
  });
  const optimizeState = createCampaignState([optimizeWorkload], { exactRerun: true });
  assert.equal(nextCampaignCommand(optimizeState).kind, "run");
  assert.deepEqual(recordCampaignOutcome(optimizeState, { ok: true, eval_tps: 10 }, { exactRerun: true }), []);
  assert.equal(nextCampaignCommand(optimizeState).kind, "complete");

  const rescue = item("rescue", {
    sweep: "context",
    control_kind: "vanilla",
    conditional_kind: "kv_rescue",
    conditional_source_id: "base",
  });
  const rescueState = createCampaignState([rescue], { exactRerun: true });
  assert.equal(nextCampaignCommand(rescueState).kind, "run");
  assert.deepEqual(recordCampaignOutcome(rescueState, {
    ok: false,
    gguf_context_length: 8192,
    failure: { cause: "cuda_kv_cache_oom", action: "reduce_kv_cache_or_context" },
  }, { exactRerun: true, supportsQ40Kv: true }), []);
  assert.equal(nextCampaignCommand(rescueState).kind, "complete");
});

test("failure actions prune later matching rows", () => {
  const state = createCampaignState([item("a"), item("b")]);
  nextCampaignCommand(state);
  recordCampaignOutcome(state, { ok: false, failure: { cause: "load_oom", action: "reduce_kv_cache_or_context" } });
  const command = nextCampaignCommand(state);
  assert.equal(command.kind, "skip");
  assert.match(command.reason, /load_oom/);
});

test("descending MoE sweeps keep every load-safe candidate despite an early speed dip", () => {
  const rows = [36, 35, 33, 31, 29].map((n) => item(`m${n}`, {
    sweep: "moe-cpu",
    structural_n_cpu_moe: 29,
    verified_n_cpu_moe: 29,
    extra_args: `--n-cpu-moe ${n}`,
  }));
  const state = createCampaignState(rows);
  for (const [index, tps] of [10, 8, 7, 12, 13].entries()) {
    const command = nextCampaignCommand(state);
    assert.equal(command.kind, "run");
    assert.equal(command.item.id, rows[index].id);
    recordCampaignOutcome(state, { ok: true, eval_tps: tps });
  }
  assert.deepEqual(campaignSpeedObservation(state, "m33"), {
    relation: "below_peak",
    bestEvalTps: 10,
    bestConfigId: "m36",
    belowPeakCount: 2,
    stopTriggered: false,
  });
  assert.equal(nextCampaignCommand(state).kind, "complete");
});

test("adaptive speed stop remains enabled for dense offload curves", () => {
  const rows = [0, 4, 8, 12].map((n) => item(`o${n}`, {
    sweep: "offload",
    extra_args: `--gpu-layers ${n}`,
  }));
  const state = createCampaignState(rows);
  for (const tps of [10, 8, 7]) {
    assert.equal(nextCampaignCommand(state).kind, "run");
    recordCampaignOutcome(state, { ok: true, eval_tps: tps });
  }
  assert.equal(campaignSpeedObservation(state, "o8").stopTriggered, true);
  assert.equal(nextCampaignCommand(state).kind, "skip");
});

test("vanilla max-context outcome skips lower anchors and q4 rescue is an explicit enqueue seam", () => {
  const vanilla = item("vanilla", { control_kind: "vanilla" });
  const lower = item("lower", { extra_args: "--ctx-size 4096 --cache-type-k q8_0 --cache-type-v q8_0" });
  const state = createCampaignState([vanilla, lower]);
  nextCampaignCommand(state);
  recordCampaignOutcome(state, { ok: true, gguf_context_length: 8192, effective_context_size: 8192 });
  assert.equal(nextCampaignCommand(state).kind, "skip");
  const rescueState = createCampaignState([vanilla, item("template")]);
  nextCampaignCommand(rescueState);
  const events = recordCampaignOutcome(rescueState, { ok: false, gguf_context_length: 8192, failure: { cause: "cuda_kv_cache_oom", action: "reduce_kv_cache_or_context" } }, { supportsQ40Kv: true });
  assert.equal(events[0].kind, "enqueue-q4-rescue");
  assert.deepEqual(events[0].contexts, [8192, 4096]);
  const q4 = createDynamicQ4RescueItem(events[0].template, 8192);
  assert.equal(q4.id, "m_q4__ctx_8192_kv_q4_0");
  assert.match(q4.extra_args, /--ctx-size 8192/);
  assert.match(q4.extra_args, /--cache-type-k q4_0 --cache-type-v q4_0/);
  assert.equal(q4.dynamic_plan_reason, "vanilla_capacity_rescue");
  assert.equal(q4.workload_mode, null);
  assert.equal(q4.configured_context_tokens, null);
  assert.equal(q4.capacity_sweep_id, null);
  assert.equal(enqueueCampaignItem(rescueState, q4), true);
  assert.equal(enqueueCampaignItem(rescueState, q4), false);
});

test("legacy dynamic q4 rescue ignores schema-v16 capacity-control templates", () => {
  const vanilla = item("vanilla", { control_kind: "vanilla" });
  const capacityTemplate = item("capacity-template", {
    workload_kind: "kv-cache-fill",
    workload_mode: "capacity-control",
    workload_target_tokens: 2048,
    workload_eval_target_tokens: 128,
    configured_context_tokens: 8192,
    capacity_sweep_id: "model|context|kv=q8_0",
  });
  const state = createCampaignState([vanilla, capacityTemplate]);
  nextCampaignCommand(state);
  const events = recordCampaignOutcome(
    state,
    {
      ok: false,
      gguf_context_length: 8192,
      failure: {
        cause: "cuda_kv_cache_oom",
        action: "reduce_kv_cache_or_context",
      },
    },
    { supportsQ40Kv: true },
  );
  assert.deepEqual(events, []);
});

test("vanilla single-slot execution skips a redundant parallel1 control", () => {
  const vanilla = item("vanilla", { control_kind: "vanilla" });
  const parallel1 = item("parallel1", {
    control_kind: "vanilla-matched",
    label: "m q4 @ llama_cpp_matched_ctx=8192_parallel1",
  });
  const state = createCampaignState([vanilla, parallel1]);
  nextCampaignCommand(state);
  recordCampaignOutcome(state, {
    ok: true,
    gguf_context_length: 8192,
    effective_context_size: 8192,
    effective_parallel_slots: 1,
  });
  const skipped = nextCampaignCommand(state);
  assert.equal(skipped.kind, "skip");
  assert.match(skipped.reason, /one slot/);
});

test("compare-models keeps lower context candidates but still skips a redundant parallel1 control", () => {
  const vanilla = item("vanilla", {
    benchmark_scope: "compare-models",
    control_kind: "vanilla",
  });
  const lower = item("lower", {
    benchmark_scope: "compare-models",
    extra_args: "--ctx-size 4096 --cache-type-k q8_0 --cache-type-v q8_0",
  });
  const parallel1 = item("parallel1", {
    benchmark_scope: "compare-models",
    control_kind: "vanilla-matched",
    label: "m q4 @ llama_cpp_matched_ctx=8192_parallel1",
  });
  const state = createCampaignState([vanilla, lower, parallel1]);
  nextCampaignCommand(state);
  recordCampaignOutcome(state, {
    ok: true,
    gguf_context_length: 8192,
    effective_context_size: 8192,
    effective_parallel_slots: 1,
  });
  const next = nextCampaignCommand(state);
  assert.equal(next.kind, "run");
  assert.equal(next.item.id, "lower");
  recordCampaignOutcome(state, { ok: true, eval_tps: 10 });
  const skipped = nextCampaignCommand(state);
  assert.equal(skipped.kind, "skip");
  assert.match(skipped.reason, /one slot/);
});

test("the first negative CUDA-buffer capacity control retains the boundary and skips larger controls in the same lane", () => {
  const capacity = (id, context) => item(id, {
    workload_id: "kv-cache-fill:capacity-control:2048",
    workload_kind: "kv-cache-fill",
    workload_mode: "capacity-control",
    workload_target_tokens: 2048,
    workload_eval_target_tokens: 128,
    configured_context_tokens: context,
    capacity_sweep_id: "m.gguf|q4|context|ngl=99|kv=f16",
  });
  const otherLane = capacity("q8-131k", 131072);
  otherLane.capacity_sweep_id = "m.gguf|q4|context|ngl=99|kv=q8_0";
  const state = createCampaignState([
    capacity("f16-65k", 65536),
    capacity("f16-131k", 131072),
    otherLane,
    capacity("f16-262k", 262144),
  ]);

  assert.equal(nextCampaignCommand(state).item.id, "f16-65k");
  recordCampaignOutcome(state, {
    ok: true,
    eval_tps: 50,
    prompt_n: 2048,
    eval_n: 128,
    workload_reused_tokens: 0,
    cuda_buffer_headroom_mib: 17.7,
  });
  assert.equal(nextCampaignCommand(state).item.id, "f16-131k");
  recordCampaignOutcome(state, {
    ok: true,
    eval_tps: 34,
    prompt_n: 2048,
    eval_n: 128,
    workload_reused_tokens: 0,
    cuda_buffer_headroom_mib: -180.3,
  });

  assert.equal(nextCampaignCommand(state).item.id, "q8-131k");
  recordCampaignOutcome(state, {
    ok: true,
    eval_tps: 40,
    prompt_n: 2048,
    eval_n: 128,
    workload_reused_tokens: 0,
    cuda_buffer_headroom_mib: 300,
  });
  const skipped = nextCampaignCommand(state);
  assert.equal(skipped.kind, "skip");
  assert.equal(skipped.item.id, "f16-262k");
  assert.match(skipped.reason, /declared CUDA-buffer deficit/);
});

test("an invalid negative-headroom gate cannot prune the lane or activate its KV fallback", () => {
  const capacity = (id, context, extra = {}) => item(id, {
    workload_id: "kv-cache-fill:capacity-control:2048",
    workload_kind: "kv-cache-fill",
    workload_mode: "capacity-control",
    workload_target_tokens: 2048,
    workload_eval_target_tokens: 128,
    configured_context_tokens: context,
    capacity_sweep_id: "m.gguf|q4|context|ngl=99|kv=f16",
    ...extra,
  });
  const invalid = capacity("invalid-65k", 65536);
  const fallback = capacity("q8-65k", 65536, {
    capacity_sweep_id: "m.gguf|q4|context|ngl=99|kv=q8_0",
    conditional_kind: "kv_rescue",
    conditional_source_id: invalid.id,
  });
  const larger = capacity("f16-131k", 131072);
  const state = createCampaignState([invalid, fallback, larger]);

  assert.equal(nextCampaignCommand(state).item.id, invalid.id);
  recordCampaignOutcome(state, {
    ok: true,
    prompt_n: 2048,
    eval_n: 127,
    workload_reused_tokens: 0,
    cuda_buffer_headroom_mib: -180.3,
  });
  const skippedFallback = nextCampaignCommand(state);
  assert.equal(skippedFallback.kind, "skip");
  assert.equal(skippedFallback.item.id, fallback.id);
  assert.equal(nextCampaignCommand(state).item.id, larger.id);
});
