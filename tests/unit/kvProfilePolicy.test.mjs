import { test } from "node:test";
import assert from "node:assert/strict";
import { invokePlan } from "../../dist/engine/planning/planCore.js";

const cfg = {
  hardware: { vram_budget_mib: 8000 },
  planning: { kv_rescue: { enabled: false }, offload_sweep: [20] },
  context_candidates: [{ ctx: 16384, kv: "q8_0" }],
};
const model = {
  path: "C:\\models\\model.gguf", model: "Model", variant: "Q4_K_M",
  series: "model", size_mib: 1000, is_moe: false, gguf_context_length: 16384,
};
const optimizeTarget = {
  contextTokens: 16384,
  contextProvenance: "test",
  parallelism: 1,
  parallelismProvenance: "test",
  workloadKind: "kv-cache-fill",
  targetTokens: 8192,
  targetTokensProvenance: "test",
  minimumObservedTokens: 7168,
  minimumObservedTokensProvenance: "test",
  primaryKvProfile: "f16",
  primaryKvProfileProvenance: "test",
};

function kvRows(plan) {
  return plan.filter((row) => !row.control_kind && row.workload_kind === "baseline");
}

test("diagnostic scopes retain F16 control and gate q8_0 as its capacity fallback", () => {
  const rows = kvRows(invokePlan([model], cfg, [], {}, { benchmarkScope: "baseline" }));
  const f16 = rows.find((row) => row.extra_args.includes("--cache-type-k f16 --cache-type-v f16"));
  const q8 = rows.find((row) => row.extra_args.includes("--cache-type-k q8_0 --cache-type-v q8_0"));
  assert.ok(f16);
  assert.ok(q8);
  assert.equal(q8.conditional_kind, "kv_rescue");
  assert.equal(q8.conditional_source_id, f16.id);
});

test("exhaustive emits F16 and q8_0 as distinct measured profiles", () => {
  const rows = kvRows(invokePlan([model], cfg, [], {}, { benchmarkScope: "exhaustive" }));
  const f16 = rows.find((row) => row.extra_args.includes("--cache-type-k f16 --cache-type-v f16"));
  const q8 = rows.find((row) => row.extra_args.includes("--cache-type-k q8_0 --cache-type-v q8_0"));
  assert.ok(f16);
  assert.ok(q8);
  assert.equal(q8.conditional_kind, undefined);
  assert.equal(q8.conditional_source_id, undefined);
});

test("optimize-model keeps F16 primary, then chains q8_0 and q4_0 capacity fallbacks", () => {
  const rows = kvRows(invokePlan([model], {
    ...cfg,
    planning: { ...cfg.planning, kv_rescue: { enabled: true } },
  }, [], {}, {
    benchmarkScope: "optimize-model",
    modelPath: model.path,
    optimizeTarget,
  }));
  const f16 = rows.find((row) => row.placement_kv_profile === "f16");
  const q8 = rows.find((row) => row.placement_kv_profile === "q8_0");
  const q4 = rows.find((row) => row.placement_kv_profile === "q4_0");
  assert.ok(f16);
  assert.ok(q8);
  assert.ok(q4);
  assert.equal(q8.conditional_source_id, f16.id);
  assert.equal(q4.conditional_source_id, q8.id);
});

test("targeted scopes reject q8_0 as a primary profile", () => {
  assert.throws(() => invokePlan([model], cfg, [], {}, {
    benchmarkScope: "compare-models",
    compareTarget: {
      contextTokens: 16384,
      contextProvenance: "test",
      parallelism: 1,
      parallelismProvenance: "test",
      primaryKvProfile: "q8_0",
      primaryKvProfileProvenance: "test",
    },
  }), /primary KV profile must be f16/);
});
