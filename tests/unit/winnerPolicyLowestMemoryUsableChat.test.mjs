import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateGuidedWinnerCandidate,
  evaluateGuidedWinnerPolicy,
} from "../../dist/engine/results/winnerPolicy.js";

// Behavior proof for the lowest-memory-usable-chat recommendation category,
// added through the declarative registry. Fixture style mirrors
// winnerPolicyBestLongContext.test.mjs. This file does not touch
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
    contextFloorTokens: 16384,
    contextFloorProvenance: "preset:medium",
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

function candidateWithMemoryAxes(runConfigId, vram, ram, shared, evalTps = 18) {
  const base = guidedCandidate();
  return {
    ...base,
    runConfigId,
    baseline: { ...base.baseline, id: `${runConfigId}-baseline` },
    workloads: {
      "target-fill": {
        ...base.workloads["target-fill"],
        eval_tps: evalTps,
        vram_process_peak_mib: vram,
        ram_used_peak_mib: ram,
        shared_peak_mib: shared,
      },
    },
  };
}

test("lowest-memory-usable-chat: context below floor is ineligible, without floor is eligible", () => {
  const constraints = guidedConstraints({
    contextTokens: 8192,
    contextFloorTokens: 16384,
    contextFloorProvenance: "preset:medium",
  });
  const candidate = guidedCandidate({
    baseline: { ...guidedCandidate().baseline, requested_context_size: 8192 },
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], requested_context_size: 8192 },
    },
  });
  const withFloor = evaluateGuidedWinnerCandidate(candidate, constraints, "lowest-memory-usable-chat");
  assert.ok(withFloor.ineligibilityReasons.includes("context_below_floor"));
  assert.ok(!withFloor.ineligibilityReasons.includes("context_mismatch"));

  const withoutFloor = evaluateGuidedWinnerCandidate(
    candidate,
    guidedConstraints({ contextTokens: 8192, contextFloorTokens: null, contextFloorProvenance: null }),
    "lowest-memory-usable-chat",
  );
  assert.ok(!withoutFloor.ineligibilityReasons.includes("context_below_floor"));
  assert.equal(withoutFloor.eligible, true);
});

test("lowest-memory-usable-chat: context/parallelism eligibility is unchanged from fastest-usable-eval", () => {
  const constraints = guidedConstraints({ contextFloorTokens: null, contextFloorProvenance: null });
  const mismatched = {
    ...guidedCandidate(),
    baseline: { ...guidedCandidate().baseline, requested_context_size: 8192 },
  };
  const fastest = evaluateGuidedWinnerCandidate(mismatched, constraints, "fastest-usable-eval");
  const memory = evaluateGuidedWinnerCandidate(mismatched, constraints, "lowest-memory-usable-chat");
  assert.ok(fastest.ineligibilityReasons.includes("context_mismatch"));
  assert.ok(memory.ineligibilityReasons.includes("context_mismatch"));
  assert.deepEqual([...fastest.ineligibilityReasons].sort(), [...memory.ineligibilityReasons].sort());
});

test("lowest-memory-usable-chat: does not require capability metadata or a resolved KV profile", () => {
  const constraints = guidedConstraints();
  const noCapability = guidedCandidate({ capabilityTotalParams: null, capabilitySource: null });
  const decision = evaluateGuidedWinnerCandidate(noCapability, constraints, "lowest-memory-usable-chat");
  assert.ok(!decision.ineligibilityReasons.includes("capability_total_missing"));
  assert.ok(!decision.ineligibilityReasons.includes("kv_profile_unknown"));
});

test("lowest-memory-usable-chat: single eligible candidate wins", () => {
  const constraints = guidedConstraints();
  const decision = evaluateGuidedWinnerPolicy({
    category: "lowest-memory-usable-chat",
    constraints,
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.status, "winner");
  assert.equal(decision.reason, "winner_selected");
  assert.equal(decision.winner.candidate.runConfigId, "cfg-a");
});

test("lowest-memory-usable-chat: one candidate dominates on all 3 memory axes -> wins", () => {
  const constraints = guidedConstraints();
  const lower = candidateWithMemoryAxes("cfg-low", 4000, 8000, 100);
  const higher = candidateWithMemoryAxes("cfg-high", 6000, 10000, 600);
  const decision = evaluateGuidedWinnerPolicy({
    category: "lowest-memory-usable-chat",
    constraints,
    candidates: [lower, higher],
  });
  assert.equal(decision.status, "winner");
  assert.equal(decision.reason, "winner_selected");
  assert.equal(decision.winner.candidate.runConfigId, "cfg-low");
});

test("lowest-memory-usable-chat: non-dominated on memory axes -> ambiguous_memory_tradeoff", () => {
  const constraints = guidedConstraints();
  const lowerVram = candidateWithMemoryAxes("cfg-vram", 4000, 10000, 100);
  const lowerRam = candidateWithMemoryAxes("cfg-ram", 6000, 8000, 100);
  const decision = evaluateGuidedWinnerPolicy({
    category: "lowest-memory-usable-chat",
    constraints,
    candidates: [lowerVram, lowerRam],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "ambiguous_memory_tradeoff");
  assert.equal(decision.winner, null);
  assert.equal(decision.balancedFrontier.length, 2);
});

test("lowest-memory-usable-chat: eval is NOT a tie-break -- equal memory axes, different eval -> ambiguous", () => {
  const constraints = guidedConstraints();
  const slower = candidateWithMemoryAxes("cfg-slow", 4000, 8000, 100, 20);
  const faster = candidateWithMemoryAxes("cfg-fast", 4000, 8000, 100, 30);
  const decision = evaluateGuidedWinnerPolicy({
    category: "lowest-memory-usable-chat",
    constraints,
    candidates: [slower, faster],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "ambiguous_memory_tradeoff");
  assert.equal(decision.winner, null);
});

test("lowest-memory-usable-chat: missing memory axis -> memory_metric_missing ineligibility", () => {
  const constraints = guidedConstraints();
  const base = guidedCandidate();
  const missingRam = {
    ...base,
    workloads: {
      "target-fill": { ...base.workloads["target-fill"], ram_used_peak_mib: undefined },
    },
  };
  const decision = evaluateGuidedWinnerCandidate(missingRam, constraints, "lowest-memory-usable-chat");
  assert.ok(decision.ineligibilityReasons.some((reason) => reason.startsWith("memory_metric_missing:")));
  assert.ok(decision.ineligibilityReasons.includes("memory_metric_missing:ramUsedPeakMib"));
  assert.equal(decision.eligible, false);
  assert.equal(decision.memoryAxes, null);
});
