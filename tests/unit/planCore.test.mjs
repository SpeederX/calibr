import { test } from "node:test";
import assert from "node:assert/strict";
import { contextCandidateKv, invokePlan, newPlanItem, planWorkloadId, workloadProfilesForContext } from "../../dist/engine/planning/planCore.js";

const cfg = {
  hardware: { vram_budget_mib: 8000, cpu_cores_physical: 6, cpu_threads_logical: 12, system_ram_available_mib: 32000 },
  planning: {
    overhead_mib: 1200,
    moecpu_sweep: [28, 30],
    offload_sweep: [20, 24],
    kv_rescue: { enabled: false },
  },
  base_args: "--flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2",
  context_candidates: [
    { ctx: 16384, kv: "q8_0" },
    { ctx: 32768, kv: "q8_0" },
    { ctx: 65536, kv: "q8_0" },
  ],
  max_context_cap: 262144,
};

const catalog = [
  {
    path: "C:\\models\\qwen3.5-4b-q4km.gguf",
    model: "Qwen3.5-4B",
    variant: "Q4_K_M",
    series: "qwen",
    size_mib: 3100,
    is_moe: false,
    mmproj: null,
    reasoning_mode: "off",
    template_note: null,
    gguf_context_length: 131072,
    gguf_architecture: "qwen3",
  },
  {
    path: "C:\\models\\qwen3.6-35b-a3b-q4km.gguf",
    model: "Qwen3.6-35B-A3B",
    variant: "Q4_K_M",
    series: "qwen",
    size_mib: 19000,
    is_moe: true,
    mmproj: null,
    reasoning_mode: "off",
    template_note: null,
    gguf_context_length: 262144,
    gguf_architecture: "qwen3moe",
  },
  {
    path: "C:\\models\\phi-4-reasoning-plus-q4km.gguf",
    model: "Phi-4-reasoning-plus",
    variant: "Q4_K_M",
    series: "phi",
    size_mib: 9200,
    is_moe: false,
    mmproj: null,
    reasoning_mode: "default",
    template_note: null,
    gguf_context_length: 131072,
    gguf_architecture: "phi3",
  },
];

const modelsCatalog = [
  { id: "qwen4b", hf_file: "qwen3.5-4b-q4km.gguf", max_context: 131072 },
  { id: "qwen35b", hf_file: "qwen3.6-35b-a3b-q4km.gguf", max_context: 262144 },
  { id: "phi4", hf_file: "phi-4-reasoning-plus-q4km.gguf", max_context: 131072 },
];

const presets = {
  middle: { label: "middle", models: ["qwen4b"] },
  ultra: { label: "ultra", models: ["qwen35b"] },
  high: { label: "high", models: ["phi4"] },
};

const optimizeTarget = {
  contextTokens: 65536,
  contextProvenance: "guided-run-explicit",
  parallelism: 1,
  parallelismProvenance: "guided-run-explicit",
  workloadKind: "kv-cache-fill",
  targetTokens: 60000,
  targetTokensProvenance: "guided-run-explicit",
  minimumObservedTokens: 59000,
  minimumObservedTokensProvenance: "guided-run-explicit",
  primaryKvProfile: "f16",
  primaryKvProfileProvenance: "guided-run-explicit",
};

test("invokePlan matches the PowerShell-equivalent mixed-sweep fixture", () => {
  const plan = invokePlan(catalog, cfg, modelsCatalog, presets);
  assert.equal(plan.filter((p) => p.control_kind === "vanilla").length, 3);
  assert.equal(plan.filter((p) => p.control_kind === "vanilla-matched").length, 3);
  assert.ok(plan.filter((p) => p.control_kind === "vanilla").every((p) => p.row_role === "raw_control"));
  assert.ok(plan.filter((p) => p.control_kind === "vanilla-matched").every((p) => p.row_role === "fair_control"));
  assert.ok(plan.filter((p) => p.workload_kind && p.workload_kind !== "baseline").every((p) => p.row_role === "diagnostic"));
  const candidates = plan.filter((p) => !p.control_kind);
  const f16 = candidates.filter((p) => p.extra_args.includes("--cache-type-k f16 --cache-type-v f16"));
  const q8 = candidates.filter((p) => p.extra_args.includes("--cache-type-k q8_0 --cache-type-v q8_0"));
  assert.equal(f16.length, q8.length);
  assert.ok(f16.every((p) => !p.conditional_kind));
  assert.ok(q8.every((p) => p.conditional_kind === "kv_rescue"));
  assert.deepEqual(q8.map((p) => ({
    id: p.sweep === "context" ? p.id : p.id.replace(/_kv_q8_0$/, ""),
    model: p.model,
    level: p.level,
    sweep: p.sweep,
    label: p.sweep === "context" ? p.label : p.label.replace(/_kv=q8_0$/, ""),
    extra_args: p.extra_args,
  })), [
    {
      id: "Qwen3_5_4B_Q4_K_M__ctx_16384_kv_q8_0",
      model: "Qwen3.5-4B",
      level: "middle",
      sweep: "context",
      label: "Qwen3.5-4B Q4_K_M @ ctx=16384_kv=q8_0",
      extra_args: "--ctx-size 16384 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Qwen3_5_4B_Q4_K_M__ctx_32768_kv_q8_0",
      model: "Qwen3.5-4B",
      level: "middle",
      sweep: "context",
      label: "Qwen3.5-4B Q4_K_M @ ctx=32768_kv=q8_0",
      extra_args: "--ctx-size 32768 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Qwen3_5_4B_Q4_K_M__ctx_65536_kv_q8_0",
      model: "Qwen3.5-4B",
      level: "middle",
      sweep: "context",
      label: "Qwen3.5-4B Q4_K_M @ ctx=65536_kv=q8_0",
      extra_args: "--ctx-size 65536 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Qwen3_5_4B_Q4_K_M__ctx_131072_kv_q8_0",
      model: "Qwen3.5-4B",
      level: "middle",
      sweep: "context",
      label: "Qwen3.5-4B Q4_K_M @ ctx=131072_kv=q8_0",
      extra_args: "--ctx-size 131072 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Qwen3_6_35B_A3B_Q4_K_M__ncpumoe_28",
      model: "Qwen3.6-35B-A3B",
      level: "ultra",
      sweep: "moe-cpu",
      label: "Qwen3.6-35B-A3B Q4_K_M @ ncpumoe_28",
      extra_args: "--ctx-size 16384 --gpu-layers 99 --n-cpu-moe 28 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Qwen3_6_35B_A3B_Q4_K_M__ncpumoe_30",
      model: "Qwen3.6-35B-A3B",
      level: "ultra",
      sweep: "moe-cpu",
      label: "Qwen3.6-35B-A3B Q4_K_M @ ncpumoe_30",
      extra_args: "--ctx-size 16384 --gpu-layers 99 --n-cpu-moe 30 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Phi_4_reasoning_plus_Q4_K_M__ngl_20",
      model: "Phi-4-reasoning-plus",
      level: "high",
      sweep: "offload",
      label: "Phi-4-reasoning-plus Q4_K_M @ ngl_20",
      extra_args: "--ctx-size 16384 --gpu-layers 20 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
    {
      id: "Phi_4_reasoning_plus_Q4_K_M__ngl_24",
      model: "Phi-4-reasoning-plus",
      level: "high",
      sweep: "offload",
      label: "Phi-4-reasoning-plus Q4_K_M @ ngl_24",
      extra_args: "--ctx-size 16384 --gpu-layers 24 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1 --batch-size 2048 --ubatch-size 512 --no-mmap --prio 2 --threads 6 --threads-batch 12",
    },
  ]);
});

test("plan chooses mmap only when model files exceed the plausible RAM+VRAM envelope", () => {
  const hugeMoe = {
    ...catalog[1],
    path: "D:\\models\\frontier\\gpt-oss-120b\\gpt-oss-120b-mxfp4-00001-of-00003.gguf",
    model: "gpt-oss-120b",
    variant: "mxfp4",
    size_mib: 60_000,
  };
  const lowRamCfg = {
    ...cfg,
    hardware: { ...cfg.hardware, system_ram_available_mib: 16_000 },
  };
  const plan = invokePlan([catalog[1], hugeMoe], lowRamCfg, modelsCatalog, presets);
  const ordinary = plan.find((item) => item.model === "Qwen3.6-35B-A3B" && item.label.includes("ncpumoe_28"));
  const sharded = plan.find((item) => item.model === "gpt-oss-120b" && item.label.includes("ncpumoe_28"));
  assert.ok(ordinary?.extra_args.includes("--no-mmap"));
  assert.equal(ordinary?.mmap_mode, "mmap-disabled");
  assert.equal(ordinary?.mmap_policy_reason, "model_size_within_plausible_ram_vram_before_load");
  assert.ok(!sharded?.extra_args.includes("--no-mmap"));
  assert.equal(sharded?.mmap_mode, "mmap-default");
  assert.equal(sharded?.mmap_policy_reason, "model_size_exceeds_plausible_ram_vram_before_load");
  assert.ok(sharded?.extra_args.includes("--gpu-layers 99 --n-cpu-moe 28"));
});

test("invokePlan applies preset context caps and explicit context overrides", () => {
  const plan = invokePlan(catalog.slice(0, 1), cfg, modelsCatalog, presets, {
    presetMaxCtx: 32768,
    contextSizes: [8192, 16384, 65536],
  });
  assert.deepEqual(plan.filter((p) => !p.control_kind).map((p) => p.label), [
    "Qwen3.5-4B Q4_K_M @ ctx=8192_kv=f16",
    "Qwen3.5-4B Q4_K_M @ ctx=8192_kv=q8_0",
    "Qwen3.5-4B Q4_K_M @ ctx=16384_kv=f16",
    "Qwen3.5-4B Q4_K_M @ ctx=16384_kv=q8_0",
  ]);
});

test("invokePlan keeps the model max-context anchor for vanilla comparison", () => {
  const plan = invokePlan(catalog.slice(0, 1), cfg, modelsCatalog, presets, {
    presetMaxCtx: 32768,
  });
  const labels = plan.filter((p) => !p.control_kind).map((p) => p.label);
  assert.ok(labels.includes("Qwen3.5-4B Q4_K_M @ ctx=32768_kv=q8_0"));
  assert.ok(labels.includes("Qwen3.5-4B Q4_K_M @ ctx=131072_kv=q8_0"));
  assert.ok(plan.some((p) => p.control_kind === "vanilla-matched"
    && p.label.includes("llama_cpp_matched_ctx=131072_parallel1_kv=f16")));
});

test("invokePlan keeps the model max-context anchor when it is already a default candidate", () => {
  const maxCandidateCfg = {
    ...cfg,
    context_candidates: [
      { ctx: 16384, kv: "q8_0" },
      { ctx: 32768, kv: "q8_0" },
      { ctx: 65536, kv: "q8_0" },
      { ctx: 131072, kv: "q8_0" },
      { ctx: 262144, kv: "q8_0" },
    ],
  };
  const plan = invokePlan(
    [{ ...catalog[0], gguf_context_length: 262144 }],
    maxCandidateCfg,
    [],
    presets,
    { presetMaxCtx: 32768 },
  );
  const labels = plan.filter((p) => !p.control_kind).map((p) => p.label);
  assert.ok(labels.includes("Qwen3.5-4B Q4_K_M @ ctx=32768_kv=q8_0"));
  assert.ok(labels.includes("Qwen3.5-4B Q4_K_M @ ctx=262144_kv=q8_0"));
  assert.ok(plan.some((p) => p.control_kind === "vanilla-matched"
    && p.label.includes("llama_cpp_matched_ctx=262144_parallel1_kv=f16")));
});

test("long-context candidates keep F16 primary and chain Q8 then Q4 capacity fallbacks", () => {
  assert.deepEqual(contextCandidateKv({ kv: "q8_0" }), {
    k: "q8_0", v: "q8_0", label: "kv=q8_0",
  });
  assert.deepEqual(contextCandidateKv({ kv_k: "q8_0", kv_v: "q5_1" }), {
    k: "q8_0", v: "q5_1", label: "kvk=q8_0_kvv=q5_1",
  });

  const qualityCfg = {
    ...cfg,
    planning: {
      ...cfg.planning,
      kv_rescue: {
        enabled: true,
        min_context_tokens: 131072,
        kv_k: "q4_0",
        kv_v: "q4_0",
      },
    },
    context_candidates: [
      { ctx: 65536, kv: "q8_0" },
      { ctx: 131072, kv: "q8_0" },
      { ctx: 262144, kv: "q8_0" },
    ],
  };
  const planned = invokePlan(
    [{ ...catalog[0], gguf_context_length: 262144 }],
    qualityCfg,
    [],
    {},
  ).filter((item) => !item.control_kind);
  const standard = planned.find((item) => item.label.includes("ctx=65536") && !item.conditional_kind);
  const longContextPrimary = planned.find((item) =>
    item.label.includes("ctx=131072") && !item.conditional_kind);
  const rescue = planned.find((item) =>
    item.label.includes("ctx=131072") && item.label.includes("kv=q4_0_rescue"));
  assert.match(standard.extra_args, /--cache-type-k f16 --cache-type-v f16/);
  assert.match(longContextPrimary.extra_args, /--cache-type-k f16 --cache-type-v f16/);
  assert.match(longContextPrimary.label, /kv=f16/);
  assert.match(rescue.extra_args, /--cache-type-k q4_0 --cache-type-v q4_0/);
  const q8 = planned.find((item) => item.label.includes("ctx=131072_kv=q8_0"));
  assert.ok(q8);
  assert.equal(q8.conditional_source_id, longContextPrimary.id);
  assert.equal(rescue.conditional_source_id, q8.id);
  const maxContextPrimary = planned.find((item) =>
    item.label.includes("ctx=262144") && !item.conditional_kind);
  assert.match(maxContextPrimary.extra_args, /--cache-type-k f16 --cache-type-v f16/);
  assert.ok(planned.some((item) =>
    item.label.includes("ctx=262144") && item.conditional_kind === "kv_rescue"));
});

test("vanilla controls include raw default plus matched baselines and stay out of workload sweeps", () => {
  const plan = invokePlan(catalog.slice(0, 1), cfg, modelsCatalog, presets, {
    workloadSweep: "all",
  });
  const controls = plan.filter((item) => item.control_kind === "vanilla");
  assert.equal(controls.length, 1);
  assert.equal(controls[0].extra_args, "");
  assert.equal(controls[0].workload_kind, "baseline");
  assert.match(controls[0].id, /vanilla_llama_cpp/);
  const adjacent = plan.filter((item) => item.control_kind === "vanilla-matched");
  assert.deepEqual(adjacent.map((item) => ({
    label: item.label,
    extra_args: item.extra_args,
    workload_kind: item.workload_kind,
  })), [
    {
      label: "Qwen3.5-4B Q4_K_M @ llama_cpp_matched_ctx=131072_default",
      extra_args: "--ctx-size 131072",
      workload_kind: "baseline",
    },
    {
      label: "Qwen3.5-4B Q4_K_M @ llama_cpp_matched_ctx=131072_parallel1",
      extra_args: "--ctx-size 131072 --parallel 1",
      workload_kind: "baseline",
    },
    {
      label: "Qwen3.5-4B Q4_K_M @ llama_cpp_matched_ctx=131072_parallel1_kv=f16",
      extra_args: "--ctx-size 131072 --parallel 1 --cache-type-k f16 --cache-type-v f16",
      workload_kind: "baseline",
    },
  ]);
});

test("plan item identity includes non-baseline workload targets", () => {
  const meta = {
    ...catalog[0],
    model_size_bytes: 3100000000,
    gguf_total_parameter_count: 4120000000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    gguf_active_parameter_count: null,
    gguf_active_parameter_count_source: null,
  };
  const baseline = newPlanItem(meta, "context", "middle", "--ctx-size 65536", "ctx=65536_kv=q8_0");
  const kvCacheFill = newPlanItem(meta, "context", "middle", "--ctx-size 65536", "ctx=65536_kv=q8_0", {
    kind: "kv-cache-fill",
    targetTokens: 49152,
  });

  assert.equal(baseline.workload_kind, "baseline");
  assert.equal(baseline.workload_id, "baseline");
  assert.equal(kvCacheFill.workload_kind, "kv-cache-fill");
  assert.equal(kvCacheFill.workload_id, "kv-cache-fill:49152");
  assert.equal(kvCacheFill.workload_target_tokens, 49152);
  assert.equal("prefill_target_tokens" in kvCacheFill, false);
  assert.equal("kv_fill_target_tokens" in kvCacheFill, false);
  assert.equal(kvCacheFill.run_config_id, baseline.run_config_id);
  assert.equal(baseline.model_size_bytes, 3100000000);
  assert.equal(baseline.gguf_total_parameter_count, 4120000000);
  assert.equal(baseline.gguf_total_parameter_count_source, "gguf-tensor-shapes");
  assert.equal(baseline.id.includes("workload"), false);
  assert.notEqual(baseline.id, kvCacheFill.id);
  assert.match(kvCacheFill.id, /kvcachefill_49152/);
});

test("workload ids are target-only and common across candidates", () => {
  assert.equal(planWorkloadId(), "baseline");
  assert.equal(planWorkloadId({ kind: "kv-cache-fill", targetTokens: 8192 }), "kv-cache-fill:8192");
  assert.equal(planWorkloadId({ kind: "kv-cache-fill", targetTokens: 65536 }), "kv-cache-fill:65536");
});

test("workload profiles respect context reserve and expand only the largest context anchor", () => {
  const workloadCfg = {
    ...cfg,
    bench: { n_predict: 128 },
    planning: {
      ...cfg.planning,
      workload_sweeps: {
        kv_cache_fill_micro_tokens: [512, 4096],
        kv_cache_fill_ratios: [0.25, 0.9, 0.99],
        context_reserve_tokens: 512,
      },
    },
  };
  const profiles = workloadProfilesForContext(16384, workloadCfg, "kv-cache-fill");
  assert.deepEqual(profiles, [
    { kind: "kv-cache-fill", targetTokens: 512 },
    { kind: "kv-cache-fill", targetTokens: 4096 },
    { kind: "kv-cache-fill", targetTokens: 14745 },
  ]);

  const plan = invokePlan(catalog.slice(0, 1), workloadCfg, modelsCatalog, presets, {
    presetMaxCtx: 32768,
    workloadSweep: "kv-cache-fill",
  });
  const diagnostics = plan.filter((item) => item.workload_kind !== "baseline");
  assert.ok(diagnostics.length > 0);
  assert.ok(diagnostics.every((item) => item.extra_args.includes("--ctx-size 131072")));
  assert.ok(plan.filter((item) => item.workload_kind === "baseline").some((item) =>
    item.extra_args.includes("--ctx-size 16384")));
});

test("canonical KV cache fill profiles are target-ascending at a small context", () => {
  const workloadCfg = {
    ...cfg,
    bench: { n_predict: 128 },
    planning: {
      ...cfg.planning,
      workload_sweeps: {
        kv_cache_fill_micro_tokens: [2048],
        kv_cache_fill_ratios: [0.25, 0.5, 0.75],
        context_reserve_tokens: 512,
      },
    },
  };

  assert.deepEqual(workloadProfilesForContext(4096, workloadCfg, "kv-cache-fill"), [
    { kind: "kv-cache-fill", targetTokens: 1024 },
    { kind: "kv-cache-fill", targetTokens: 2048 },
    { kind: "kv-cache-fill", targetTokens: 3072 },
  ]);
});

test("dense exhaustive context planning emits fixed capacity controls and defers the resident curve", () => {
  const experimentalCfg = {
    ...cfg,
    bench: { n_predict: 999 },
    planning: {
      ...cfg.planning,
      workload_sweeps: {
        capacity_control_prompt_tokens: 2048,
        resident_context_checkpoints_tokens: [2048, 32768, 65536],
        context_reserve_tokens: 512,
      },
    },
  };
  const plan = invokePlan(
    [catalog[0]],
    experimentalCfg,
    modelsCatalog,
    presets,
    {
      workloadSweep: "kv-cache-fill",
      benchmarkScope: "exhaustive",
    },
  );
  const controls = plan.filter((item) => item.workload_mode === "capacity-control");

  assert.equal(controls.length, 8);
  assert.ok(controls.every((item) => (
    item.workload_id === "kv-cache-fill:capacity-control:2048"
    && item.workload_target_tokens === 2048
    && item.workload_eval_target_tokens === 128
    && item.workload_start_tokens === 0
    && item.row_role === "candidate"
    && item.capacity_sweep_id
  )));
  assert.deepEqual(
    [...new Set(controls.map((item) => item.configured_context_tokens))],
    [16384, 32768, 65536, 131072],
  );
  assert.equal(
    plan.some((item) => item.workload_mode === "resident-context"),
    false,
  );
  assert.equal(
    plan.some((item) => (
      item.workload_kind === "kv-cache-fill"
      && !item.workload_mode
    )),
    false,
  );
});

test("MoE planning honors explicit context overrides", () => {
  const plan = invokePlan([catalog[1]], cfg, modelsCatalog, presets, {
    contextSizes: [65536, 131072],
  });
  const candidates = plan.filter((item) => !item.control_kind);
  assert.deepEqual(candidates.map((item) => item.label), [
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=65536_ncpumoe_28_kv=f16",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=65536_ncpumoe_28_kv=q8_0",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=65536_ncpumoe_30_kv=f16",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=65536_ncpumoe_30_kv=q8_0",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=131072_ncpumoe_28_kv=f16",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=131072_ncpumoe_28_kv=q8_0",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=131072_ncpumoe_30_kv=f16",
    "Qwen3.6-35B-A3B Q4_K_M @ ctx=131072_ncpumoe_30_kv=q8_0",
  ]);
  assert.ok(candidates.every((item) => !item.extra_args.includes("--ctx-size 16384")));
  assert.ok(candidates.some((item) => item.extra_args.includes("--ctx-size 131072 --gpu-layers 99 --n-cpu-moe 30")));
});

test("offload planning honors explicit context overrides", () => {
  const plan = invokePlan([catalog[2]], cfg, modelsCatalog, presets, {
    contextSizes: [32768, 65536],
  });
  const candidates = plan.filter((item) => !item.control_kind);
  assert.deepEqual(candidates.map((item) => item.label), [
    "Phi-4-reasoning-plus Q4_K_M @ ctx=32768_ngl_20_kv=f16",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=32768_ngl_20_kv=q8_0",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=32768_ngl_24_kv=f16",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=32768_ngl_24_kv=q8_0",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=65536_ngl_20_kv=f16",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=65536_ngl_20_kv=q8_0",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=65536_ngl_24_kv=f16",
    "Phi-4-reasoning-plus Q4_K_M @ ctx=65536_ngl_24_kv=q8_0",
  ]);
  assert.ok(candidates.every((item) => !item.extra_args.includes("--ctx-size 16384")));
  assert.ok(candidates.some((item) => item.extra_args.includes("--ctx-size 65536 --gpu-layers 24")));
});

test("compare-models keeps the shallow placement sweep target-aligned without target workloads", () => {
  const compareTarget = {
    contextTokens: 65536,
    contextProvenance: "guided-run-explicit",
    parallelism: 4,
    parallelismProvenance: "guided-run-explicit",
    primaryKvProfile: "f16",
    primaryKvProfileProvenance: "guided-run-explicit",
  };
  const plan = invokePlan(catalog.slice(0, 2), {
    ...cfg,
    planning: { ...cfg.planning, kv_rescue: { enabled: true, min_context_tokens: 65536 } },
  }, modelsCatalog, presets, {
    benchmarkScope: "compare-models",
    compareTarget,
  });
  const candidates = plan.filter((item) => item.row_role === "candidate");
  assert.ok(candidates.length > 1, "the existing placement sweep should survive");
  assert.ok(candidates.every((item) => item.workload_id === "baseline"));
  assert.ok(candidates.every((item) => item.benchmark_scope === "compare-models"));
  assert.ok(candidates.every((item) => item.target_context_tokens === 65536));
  assert.ok(candidates.every((item) => item.target_parallelism === 4));
  assert.ok(candidates.every((item) => item.target_primary_kv_profile === "f16"));
  const f16Candidates = candidates.filter((item) => item.placement_kv_profile === "f16");
  const q8Candidates = candidates.filter((item) => item.placement_kv_profile === "q8_0");
  assert.ok(f16Candidates.length > 0);
  assert.equal(q8Candidates.length, f16Candidates.length);
  assert.ok(f16Candidates.every((item) => !item.conditional_kind));
  assert.ok(q8Candidates.every((item) => item.conditional_kind === "kv_rescue"));
  assert.ok(candidates.every((item) => item.extra_args.lastIndexOf("--parallel 4") > item.extra_args.lastIndexOf("--parallel 1")));
  assert.ok(f16Candidates.every((item) => item.extra_args.endsWith("--cache-type-v f16")));
  assert.ok(q8Candidates.every((item) => item.extra_args.endsWith("--cache-type-v q8_0")));
});

test("exact model paths select only the requested local models, independent of display-name regexes", () => {
  const compareTarget = {
    contextTokens: 65536,
    contextProvenance: "guided-run-explicit",
    parallelism: 1,
    parallelismProvenance: "guided-run-explicit",
    primaryKvProfile: "f16",
    primaryKvProfileProvenance: "guided-run-explicit",
  };
  const plan = invokePlan(catalog, cfg, modelsCatalog, presets, {
    benchmarkScope: "compare-models",
    modelPaths: ["c:\\MODELS\\qwen3.5-4b-q4km.gguf", catalog[2].path],
    compareTarget,
  });
  assert.deepEqual([...new Set(plan.map((item) => item.model_path))].sort(), [catalog[0].path, catalog[2].path].sort());

  const optimized = invokePlan(catalog, cfg, modelsCatalog, presets, {
    benchmarkScope: "optimize-model",
    modelPath: catalog[2].path,
    optimizeTarget,
  });
  assert.ok(optimized.length > 0);
  assert.ok(optimized.every((item) => item.model_path === catalog[2].path));
});

test("exhaustive exact-path selection survives filename and GGUF model identity differences", () => {
  const firstShard = "C:\\models\\gpt-oss-120b-mxfp4-00001-of-00003.gguf";
  const gptOss = {
    ...catalog[1],
    path: firstShard,
    model: "gpt-oss-120b",
    variant: "mxfp4",
    series: "gpt-oss",
  };
  const plan = invokePlan([...catalog, gptOss], cfg, modelsCatalog, presets, {
    benchmarkScope: "exhaustive",
    workloadSweep: "kv-cache-fill",
    modelPath: firstShard,
  });
  assert.ok(plan.length > 0);
  assert.ok(plan.every((item) => item.model_path === firstShard));
  assert.ok(plan.every((item) => item.model === "gpt-oss-120b"));
});

test("exact path options retain PowerShell scope and mutual-exclusion guards", () => {
  assert.throws(() => invokePlan(catalog, cfg, modelsCatalog, presets, {
    modelPath: catalog[0].path,
    modelPaths: [catalog[1].path],
  }), /cannot be used together/);
  assert.throws(() => invokePlan(catalog, cfg, modelsCatalog, presets, {
    modelPaths: [catalog[0].path],
  }), /only for compare-models/);
});

test("optimize-model plans a same-placement baseline and KV cache fill target plus conditional q4 rescue", () => {
  const plan = invokePlan(catalog, {
    ...cfg,
    wddm_detection: { shared_delta_confirm_mib: 640 },
    planning: { ...cfg.planning, kv_rescue: { enabled: true } },
  }, modelsCatalog, presets, {
    benchmarkScope: "optimize-model",
    model: "^Phi-4-reasoning-plus$",
    optimizeTarget,
    limitedPlacementTargetPolicy: "fastest-with-slower-retry",
  });
  assert.equal(plan.length, 12);
  assert.deepEqual([...new Set(plan.map((item) => item.run_config_id))].length, 6);
  for (const groupId of new Set(plan.map((item) => item.run_config_id))) {
    const rows = plan.filter((item) => item.run_config_id === groupId);
    assert.deepEqual(rows.map((item) => item.workload_id).sort(), ["baseline", "kv-cache-fill:60000"]);
    assert.ok(rows.every((item) => item.benchmark_scope === "optimize-model"));
    assert.ok(rows.every((item) => item.extra_args.includes("--ctx-size 65536 --parallel 1")));
    assert.ok(rows.every((item) => item.limited_placement_target_policy === "fastest-with-slower-retry"));
    assert.ok(rows.every((item) => item.target_shared_threshold_mib === 640));
    assert.equal(new Set(rows.map((item) => item.extra_args)).size, 1);
  }
  const rescues = plan.filter((item) => item.placement_kv_profile === "q4_0");
  assert.equal(rescues.length, 4);
  assert.ok(rescues.every((item) => item.conditional_kind === "kv_rescue"));
  assert.ok(rescues.every((item) => item.conditional_source_id));
});

test("optimize-model rejects a target that consumes the configured reserve or generation budget", () => {
  const boundedCfg = {
    ...cfg,
    bench: { ...cfg.bench, n_predict: 256 },
    planning: {
      ...cfg.planning,
      workload_sweeps: {
        ...cfg.planning.workload_sweeps,
        context_reserve_tokens: 2048,
      },
    },
  };
  assert.throws(() => invokePlan(catalog, boundedCfg, modelsCatalog, presets, {
    benchmarkScope: "optimize-model",
    model: "^Phi-4-reasoning-plus$",
    optimizeTarget: {
      ...optimizeTarget,
      targetTokens: 64000,
      minimumObservedTokens: 63000,
    },
  }), /cannot exceed 63232/);
});

test("optimize-model rejects an ambiguous path/variant selection", () => {
  const duplicate = { ...catalog[0], variant: "Q8_0" };
  assert.throws(() => invokePlan([catalog[0], duplicate], cfg, modelsCatalog, presets, {
    benchmarkScope: "optimize-model",
    model: "^Qwen3\\.5-4B$",
    optimizeTarget,
  }), /exactly one model path\/variant/);
});
