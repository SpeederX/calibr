import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateGuidedWinnerPolicy,
} from "../../dist/engine/results/winnerPolicy.js";

// Behavior proof for the experimental-frontier diagnostic category.
// Fixture style mirrors winnerPolicyBestLongContext.test.mjs and
// winnerPolicyCategoryRegistry.test.mjs. This file does not touch
// tests/unit/winnerPolicy.test.mjs, which must stay unchanged.

function guidedConstraints(overrides = {}) {
  return {
    evalFloorTps: null,
    evalFloorProfile: null,
    evalFloorProvenance: null,
    contextTokens: null,
    contextProvenance: null,
    parallelism: null,
    parallelismProvenance: null,
    requiredWorkloads: [],
    rankingWorkloadId: null,
    resourceConstraints: [],
    ...overrides,
  };
}

function guidedCandidate(overrides = {}) {
  const baseline = {
    id: "cfg-baseline",
    ok: true,
    workload_kind: "baseline",
    eval_tps: 10,
    model_path: "C:/models/model.gguf",
    variant: "Q8_0",
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
  };
  return {
    runConfigId: "cfg-a",
    model: "model-a",
    capabilityTotalParams: 7_000_000_000,
    capabilitySource: "gguf-tensor-shapes",
    baseline,
    workloads: {},
    ...overrides,
  };
}

test("experimental-frontier: single eligible candidate returns frontier-observed, no launcher", () => {
  const constraints = guidedConstraints();
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.status, "frontier-observed");
  assert.equal(decision.reason, "frontier_observed");
  assert.equal(decision.winner, null);
  assert.equal(decision.constraintErrors.length, 0);
});

test("experimental-frontier: largest capability is the frontier, winner is always null", () => {
  const constraints = guidedConstraints();
  const small = {
    ...guidedCandidate(),
    runConfigId: "cfg-small",
    model: "model-small",
    capabilityTotalParams: 7_000_000_000,
    baseline: { ...guidedCandidate().baseline, id: "cfg-small-baseline", eval_tps: 15 },
  };
  const large = {
    ...guidedCandidate(),
    runConfigId: "cfg-large",
    model: "model-large",
    capabilityTotalParams: 70_000_000_000,
    baseline: { ...guidedCandidate().baseline, id: "cfg-large-baseline", eval_tps: 5 },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [small, large],
  });
  assert.equal(decision.status, "frontier-observed");
  assert.equal(decision.reason, "frontier_observed");
  assert.equal(decision.winner, null);
  assert.equal(decision.candidates.length, 2);
  const eligible = decision.candidates.filter((c) => c.eligible);
  assert.equal(eligible.length, 2);
  assert.equal(eligible[0].candidate.runConfigId, "cfg-large");
  assert.equal(eligible[0].capabilityTotalParams, 70_000_000_000);
  assert.equal(eligible[1].candidate.runConfigId, "cfg-small");
});

test("experimental-frontier: eval_tps 0 (unusable) is ineligible", () => {
  const constraints = guidedConstraints();
  const unusable = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, eval_tps: 0 },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [unusable],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "no_eligible_candidate");
  assert.equal(decision.winner, null);
  assert.equal(decision.candidates.length, 1);
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("baseline_eval_unusable"));
});

test("experimental-frontier: eval_tps > 0 (crawl) is accepted as eligible", () => {
  const constraints = guidedConstraints();
  const crawl = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, eval_tps: 0.5 },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [crawl],
  });
  assert.equal(decision.status, "frontier-observed");
  assert.equal(decision.candidates[0].eligible, true);
});

test("experimental-frontier: failed baseline is ineligible", () => {
  const constraints = guidedConstraints();
  const failed = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, ok: false },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [failed],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.candidates[0].ineligibilityReasons.includes("baseline_failed"), true);
});

test("experimental-frontier: missing capability metadata is ineligible", () => {
  const constraints = guidedConstraints();
  const noCapability = guidedCandidate({ capabilityTotalParams: null, capabilitySource: null });
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [noCapability],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("capability_total_missing"));
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("capability_provenance_missing"));
});

test("experimental-frontier: invalid capability provenance is ineligible", () => {
  const constraints = guidedConstraints();
  const wrongProvenance = guidedCandidate({ capabilitySource: "name-parsed" });
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [wrongProvenance],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("capability_provenance_invalid"));
});

test("experimental-frontier: no target workload required, empty workloads still eligible", () => {
  const constraints = guidedConstraints();
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.status, "frontier-observed");
  assert.equal(decision.candidates[0].eligible, true);
  assert.equal(decision.candidates[0].workloads.length, 0);
});

test("experimental-frontier: all candidates ineligible returns no-winner / no_eligible_candidate", () => {
  const constraints = guidedConstraints();
  const failed = {
    ...guidedCandidate(),
    runConfigId: "cfg-fail-a",
    baseline: { ...guidedCandidate().baseline, ok: false },
  };
  const unusable = {
    ...guidedCandidate(),
    runConfigId: "cfg-fail-b",
    baseline: { ...guidedCandidate().baseline, eval_tps: 0 },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [failed, unusable],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "no_eligible_candidate");
  assert.equal(decision.winner, null);
});

test("experimental-frontier: constraint validation is relaxed, works with null constraints", () => {
  const constraints = guidedConstraints();
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.constraintErrors.length, 0);
  assert.equal(decision.status, "frontier-observed");
});

test("experimental-frontier: missing baseline is ineligible", () => {
  const constraints = guidedConstraints();
  const noBaseline = guidedCandidate({ baseline: null });
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [noBaseline],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("baseline_missing"));
});

test("experimental-frontier: runConfigId missing is ineligible", () => {
  const constraints = guidedConstraints();
  const noRunConfig = guidedCandidate({ runConfigId: "" });
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [noRunConfig],
  });
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("run_config_id_missing"));
});

test("experimental-frontier: model missing is ineligible", () => {
  const constraints = guidedConstraints();
  const noModel = guidedCandidate({ model: "" });
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [noModel],
  });
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("model_missing"));
});

test("experimental-frontier: baseline eval_tps null is ineligible", () => {
  const constraints = guidedConstraints();
  const nullEval = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, eval_tps: null },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [nullEval],
  });
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("baseline_eval_unusable"));
});

test("experimental-frontier: baseline invalid workload_kind is ineligible", () => {
  const constraints = guidedConstraints();
  const wrongKind = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, workload_kind: "kv-fill" },
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "experimental-frontier",
    constraints,
    candidates: [wrongKind],
  });
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("baseline_invalid"));
});
