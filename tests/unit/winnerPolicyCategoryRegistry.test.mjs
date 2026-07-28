import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CATEGORY_DEFINITIONS,
  describeCategory,
  evaluateGuidedWinnerCandidate,
  evaluateGuidedLayer2Policy,
} from "../../dist/engine/results/winnerPolicy.js";

// Behavior-preservation proof for the declarative category registry
// (methodology/report/proposed/category-objective-constraint-baseline.md).
// This file only asserts on CATEGORY_DEFINITIONS / describeCategory and on
// the runtime reason codes the registry's prose claims to describe; it does
// not duplicate tests/unit/winnerPolicy.test.mjs, which must stay unchanged.

const CATEGORIES = [
  "fastest-usable-eval",
  "right-sized",
  "best-balanced-config",
  "best-balanced-model",
  "best-long-context",
  "lowest-memory-usable-chat",
  "experimental-frontier",
];
const REQUIRED_FIELDS = ["objective_metric", "eligibility_constraints", "baseline_role", "claim_gate", "known_tradeoffs"];

function guidedConstraints(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function guidedCandidate(overrides = {}) {
  const baseline = {
    id: "cfg-baseline",
    ok: true,
    workload_kind: "baseline",
    eval_tps: 20,
    model_path: "C:/models/model.gguf",
    variant: "Q8_0",
    requested_context_size: 65536,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
  };
  const target = {
    ok: true,
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 65000,
    workload_prompt_tokens: 65000,
    prompt_n: 65000,
    prompt_ms: 100000,
    eval_tps: 18,
    model_path: "C:/models/model.gguf",
    variant: "Q8_0",
    requested_context_size: 65536,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 12000,
    shared_peak_mib: 200,
  };
  return {
    runConfigId: "cfg",
    model: "model",
    capabilityTotalParams: 9_000_000_000,
    capabilitySource: "gguf-tensor-shapes",
    baseline,
    workloads: { "target-fill": target },
    ...overrides,
  };
}

function candidateWithKvType(kType, vType) {
  const base = guidedCandidate();
  return {
    ...base,
    baseline: { ...base.baseline, requested_cache_type_k: kType, requested_cache_type_v: vType },
    workloads: {
      "target-fill": {
        ...base.workloads["target-fill"],
        requested_cache_type_k: kType,
        requested_cache_type_v: vType,
      },
    },
  };
}

test("category registry is exhaustive: exactly the seven categories, all five fields present", () => {
  assert.deepEqual(Object.keys(CATEGORY_DEFINITIONS).sort(), [...CATEGORIES].sort());
  for (const category of CATEGORIES) {
    const definition = describeCategory(category);
    assert.equal(definition, CATEGORY_DEFINITIONS[category], `describeCategory(${category}) must return the registry entry`);
    for (const field of REQUIRED_FIELDS) {
      assert.ok(Object.hasOwn(definition, field), `${category} is missing "${field}"`);
    }
    assert.equal(typeof definition.objective_metric, "string");
    assert.ok(definition.objective_metric.length > 0, `${category} objective_metric must not be empty`);
    assert.ok(Array.isArray(definition.eligibility_constraints), `${category} eligibility_constraints must be an array`);
    assert.ok(definition.eligibility_constraints.length > 0, `${category} eligibility_constraints must not be empty`);
    for (const constraint of definition.eligibility_constraints) {
      assert.equal(typeof constraint, "string");
      assert.ok(constraint.length > 0);
    }
    assert.equal(typeof definition.baseline_role, "string");
    assert.ok(definition.baseline_role.length > 0, `${category} baseline_role must not be empty`);
    assert.equal(typeof definition.claim_gate, "string");
    assert.ok(definition.claim_gate.length > 0, `${category} claim_gate must not be empty`);
    assert.equal(typeof definition.known_tradeoffs, "string");
    assert.ok(definition.known_tradeoffs.length > 0, `${category} known_tradeoffs must not be empty`);
  }
});

test("fastest-usable-eval registry content: eval-only objective, no capability requirement", () => {
  const definition = describeCategory("fastest-usable-eval");
  assert.match(definition.objective_metric, /eval throughput/i);
  assert.ok(!definition.eligibility_constraints.some((c) => c.includes("gguf-tensor-shapes")));
  assert.match(definition.claim_gate, /ranking eval tokens\/s/i);
  assert.match(definition.known_tradeoffs, /capability class/i);
});

test("right-sized registry content: capability-first objective, capability + KV profile required", () => {
  const definition = describeCategory("right-sized");
  assert.match(definition.objective_metric, /total GGUF parameters/i);
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("gguf-tensor-shapes")));
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("kv_profile_unknown")));
  assert.match(definition.claim_gate, /ambiguous_top_candidates/);
});

test("best-balanced-config registry content: Pareto frontier objective, balanced evidence required", () => {
  const definition = describeCategory("best-balanced-config");
  assert.match(definition.objective_metric, /Pareto frontier/i);
  assert.ok(!definition.eligibility_constraints.some((c) => c.includes("gguf-tensor-shapes")));
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("balanced_metric_missing")));
  assert.match(definition.claim_gate, /ambiguous_balanced_tradeoff/);
});

test("best-balanced-model registry content: cross-model class aggregation", () => {
  const definition = describeCategory("best-balanced-model");
  assert.match(definition.objective_metric, /capability class/i);
  assert.match(definition.claim_gate, /ambiguous_model_tradeoff/);
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("target_identity_mismatch")));
});

test("best-long-context registry content: context-only objective, fastest-usable-eval eligibility", () => {
  const definition = describeCategory("best-long-context");
  assert.match(definition.objective_metric, /validated run-config context/i);
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("fastest-usable-eval requires")));
  assert.match(definition.claim_gate, /ambiguous_top_candidates/);
  assert.match(definition.known_tradeoffs, /not speed/);
});

test("lowest-memory-usable-chat registry content: 3-axis memory Pareto objective, memory evidence required", () => {
  const definition = describeCategory("lowest-memory-usable-chat");
  assert.match(definition.objective_metric, /Pareto frontier/i);
  assert.ok(definition.objective_metric.includes("attributableVramMib"));
  assert.ok(definition.objective_metric.includes("ram_used_peak_mib"));
  assert.ok(definition.objective_metric.includes("sharedClass"));
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("context_below_floor")));
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("memory_metric_missing")));
  assert.match(definition.claim_gate, /ambiguous_memory_tradeoff/);
  assert.ok(definition.claim_gate.includes("model_storage") || definition.claim_gate.includes("paging_state"));
  assert.match(definition.known_tradeoffs, /smaller model/i);
});

test("experimental-frontier registry content: diagnostic capability-maximizing objective, no winner semantics", () => {
  const definition = describeCategory("experimental-frontier");
  assert.match(definition.objective_metric, /total GGUF parameters/i);
  assert.match(definition.objective_metric, /diagnostic/i);
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("gguf-tensor-shapes")));
  assert.ok(definition.eligibility_constraints.some((c) => c.includes("target workload coverage is NOT required")));
  assert.match(definition.claim_gate, /NEVER a launcher/);
  assert.match(definition.claim_gate, /NEVER winner_selected/);
  assert.match(definition.claim_gate, /frontier-observed/);
  assert.match(definition.known_tradeoffs, /crawl decode/);
});

test("registry's capability-metadata claim matches evaluateGuidedWinnerCandidate reason codes", () => {
  const constraints = guidedConstraints();
  const missingCapability = guidedCandidate({ capabilityTotalParams: null, capabilitySource: null });

  const fastest = evaluateGuidedWinnerCandidate(missingCapability, constraints, "fastest-usable-eval");
  assert.ok(!fastest.ineligibilityReasons.includes("capability_total_missing"),
    "fastest-usable-eval must not require capability metadata, per its registry entry");

  const rightSized = evaluateGuidedWinnerCandidate(missingCapability, constraints, "right-sized");
  assert.ok(rightSized.ineligibilityReasons.includes("capability_total_missing"));
  assert.ok(rightSized.ineligibilityReasons.includes("capability_provenance_missing"));

  const balanced = evaluateGuidedWinnerCandidate(missingCapability, constraints, "best-balanced-config");
  assert.ok(!balanced.ineligibilityReasons.includes("capability_total_missing"),
    "best-balanced-config must not require capability metadata, per its registry entry");
});

test("registry's KV-profile claim matches evaluateGuidedWinnerCandidate reason codes", () => {
  const constraints = guidedConstraints();
  const unknownKv = candidateWithKvType("weird", "weird");

  const fastest = evaluateGuidedWinnerCandidate(unknownKv, constraints, "fastest-usable-eval");
  assert.ok(!fastest.ineligibilityReasons.includes("kv_profile_unknown"),
    "fastest-usable-eval must not require a resolved KV profile, per its registry entry");

  const rightSized = evaluateGuidedWinnerCandidate(unknownKv, constraints, "right-sized");
  assert.ok(rightSized.ineligibilityReasons.includes("kv_profile_unknown"));

  const balanced = evaluateGuidedWinnerCandidate(unknownKv, constraints, "best-balanced-config");
  assert.ok(balanced.ineligibilityReasons.includes("kv_profile_unknown"));
});

test("registry's balanced-evidence claim matches evaluateGuidedWinnerCandidate reason codes", () => {
  const constraints = guidedConstraints();
  const base = guidedCandidate();
  const missingRamAxis = {
    ...base,
    workloads: {
      "target-fill": { ...base.workloads["target-fill"], ram_used_peak_mib: undefined },
    },
  };

  const fastest = evaluateGuidedWinnerCandidate(missingRamAxis, constraints, "fastest-usable-eval");
  assert.ok(!fastest.ineligibilityReasons.some((reason) => reason.startsWith("balanced_metric_missing")),
    "fastest-usable-eval must not evaluate balanced axes, per its registry entry");

  const rightSized = evaluateGuidedWinnerCandidate(missingRamAxis, constraints, "right-sized");
  assert.ok(!rightSized.ineligibilityReasons.some((reason) => reason.startsWith("balanced_metric_missing")),
    "right-sized must not evaluate balanced axes, per its registry entry");

  const balanced = evaluateGuidedWinnerCandidate(missingRamAxis, constraints, "best-balanced-config");
  assert.ok(balanced.ineligibilityReasons.some((reason) => reason.startsWith("balanced_metric_missing")),
    "best-balanced-config must require every balanced axis, per its registry entry");
});

test("registry's memory-evidence claim matches evaluateGuidedWinnerCandidate reason codes", () => {
  const constraints = guidedConstraints();
  const base = guidedCandidate();
  const missingRamAxis = {
    ...base,
    workloads: {
      "target-fill": { ...base.workloads["target-fill"], ram_used_peak_mib: undefined },
    },
  };

  const fastest = evaluateGuidedWinnerCandidate(missingRamAxis, constraints, "fastest-usable-eval");
  assert.ok(!fastest.ineligibilityReasons.some((reason) => reason.startsWith("memory_metric_missing")),
    "fastest-usable-eval must not evaluate memory axes, per its registry entry");

  const memory = evaluateGuidedWinnerCandidate(missingRamAxis, constraints, "lowest-memory-usable-chat");
  assert.ok(memory.ineligibilityReasons.some((reason) => reason.startsWith("memory_metric_missing")),
    "lowest-memory-usable-chat must require every memory axis, per its registry entry");
});

test("best-balanced-model happy path reaches the literal reason its registry claim_gate names", () => {
  const constraints = guidedConstraints();
  const decision = evaluateGuidedLayer2Policy({
    category: "best-balanced-model",
    constraints,
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.groups.length, 1);
  assert.equal(decision.groups[0].status, "winner");
  assert.equal(decision.groups[0].reason, "winner_model_selected");
  assert.match(describeCategory("best-balanced-model").claim_gate, /winner_model_selected/);
});
