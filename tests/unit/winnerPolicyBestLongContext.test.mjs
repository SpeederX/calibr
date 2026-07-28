import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateGuidedWinnerCandidate,
  evaluateGuidedWinnerPolicy,
} from "../../dist/engine/results/winnerPolicy.js";

// Behavior proof for the best-long-context recommendation category, added
// through the declarative registry. Fixture style mirrors
// winnerPolicyCategoryRegistry.test.mjs. This file does not touch
// tests/unit/winnerPolicy.test.mjs, which must stay unchanged.

function guidedConstraints(overrides = {}) {
  return {
    evalFloorTps: 7,
    evalFloorProfile: "chat",
    evalFloorProvenance: "guided-run-explicit",
    contextTokens: 16384,
    contextProvenance: "guided-run-explicit",
    parallelism: 1,
    parallelismProvenance: "guided-run-explicit",
    requiredWorkloads: [{
      id: "target-fill",
      kind: "kv-cache-fill",
      targetTokens: 16000,
      provenance: "guided-run-explicit",
      minimumObservedTokens: 15000,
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
    requested_context_size: 16384,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
  };
  const target = {
    ok: true,
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 16000,
    workload_prompt_tokens: 16000,
    prompt_n: 16000,
    prompt_ms: 1000,
    eval_tps: 18,
    model_path: "C:/models/model.gguf",
    variant: "Q8_0",
    requested_context_size: 16384,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
    vram_process_peak_mib: 4000,
    ram_used_peak_mib: 8000,
    shared_peak_mib: 100,
  };
  return {
    runConfigId: "cfg-a",
    model: "model-a",
    capabilityTotalParams: 7_000_000_000,
    capabilitySource: "gguf-tensor-shapes",
    baseline,
    workloads: { "target-fill": target },
    ...overrides,
  };
}

function withRunConfig(base, runConfigId, model) {
  return {
    ...base,
    runConfigId,
    model,
    baseline: { ...base.baseline, id: `${runConfigId}-baseline` },
  };
}

test("best-long-context: context/parallelism eligibility is unchanged from fastest-usable-eval", () => {
  const constraints = guidedConstraints();
  const mismatched = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, requested_context_size: 8192 },
  };
  const fastest = evaluateGuidedWinnerCandidate(mismatched, constraints, "fastest-usable-eval");
  const longContext = evaluateGuidedWinnerCandidate(mismatched, constraints, "best-long-context");
  assert.ok(fastest.ineligibilityReasons.includes("context_mismatch"));
  assert.ok(longContext.ineligibilityReasons.includes("context_mismatch"));
  assert.deepEqual([...fastest.ineligibilityReasons].sort(), [...longContext.ineligibilityReasons].sort());
});

test("best-long-context: does not require capability metadata or a resolved KV profile", () => {
  const constraints = guidedConstraints();
  const noCapability = guidedCandidate({ capabilityTotalParams: null, capabilitySource: null });
  const decision = evaluateGuidedWinnerCandidate(noCapability, constraints, "best-long-context");
  assert.ok(!decision.ineligibilityReasons.includes("capability_total_missing"));
  assert.ok(!decision.ineligibilityReasons.includes("kv_profile_unknown"));
});

test("best-long-context: single eligible candidate wins", () => {
  const constraints = guidedConstraints();
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-long-context",
    constraints,
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.status, "winner");
  assert.equal(decision.reason, "winner_selected");
  assert.equal(decision.winner.candidate.runConfigId, "cfg-a");
});

test("best-long-context: equal context, same model, tie-breaks on the higher measured target eval", () => {
  const constraints = guidedConstraints();
  const slower = withRunConfig(guidedCandidate(), "cfg-slow", "model-a");
  const faster = {
    ...withRunConfig(guidedCandidate(), "cfg-fast", "model-a"),
    workloads: { "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 30 } },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-long-context",
    constraints,
    candidates: [slower, faster],
  });
  assert.equal(decision.status, "winner");
  assert.equal(decision.winner.candidate.runConfigId, "cfg-fast");
});

test("best-long-context: equal context, different models, is ambiguous_top_candidates regardless of eval", () => {
  const constraints = guidedConstraints();
  const modelA = withRunConfig(guidedCandidate(), "cfg-a", "model-a");
  const modelB = {
    ...withRunConfig(guidedCandidate(), "cfg-b", "model-b"),
    workloads: { "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 99 } },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-long-context",
    constraints,
    candidates: [modelA, modelB],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "ambiguous_top_candidates");
});
