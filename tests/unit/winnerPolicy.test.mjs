import { test } from "node:test";
import assert from "node:assert/strict";
import {
  capabilityClassForTotalParamsB,
  EVAL_FLOOR_PROFILES,
  evaluateGuidedLayer2Policy,
  normalizeExactModelPath,
  evaluateGuidedWinnerPolicy,
} from "../../dist/engine/results/winnerPolicy.js";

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

function balancedCandidate(runConfigId, targetOverrides = {}, candidateOverrides = {}) {
  return guidedCandidate({
    runConfigId,
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        ...targetOverrides,
      },
    },
    ...candidateOverrides,
  });
}

test("usability bands are explicit absolute floor profiles", () => {
  assert.equal(EVAL_FLOOR_PROFILES.crawl.evalFloorTps, 0);
  assert.equal(EVAL_FLOOR_PROFILES.slow.evalFloorTps, 3);
  assert.equal(EVAL_FLOOR_PROFILES.chat.evalFloorTps, 7);
  assert.equal(EVAL_FLOOR_PROFILES["fast-chat"].evalFloorTps, 15);
  assert.equal(EVAL_FLOOR_PROFILES["coding-agent"].evalFloorTps, 40);
  assert.equal(EVAL_FLOOR_PROFILES["ultra-fast"].evalFloorTps, 100);

  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints({ evalFloorTps: null, evalFloorProfile: null }),
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "invalid_constraints");
  assert.ok(decision.constraintErrors.includes("eval_floor_missing"));
});

test("crawl preserves the exclusive greater-than-zero usability boundary", () => {
  const constraints = guidedConstraints({
    evalFloorTps: 0,
    evalFloorProfile: "crawl",
    evalFloorProvenance: EVAL_FLOOR_PROFILES.crawl.provenance,
  });
  const measurable = guidedCandidate({
    baseline: { ...guidedCandidate().baseline, eval_tps: 0.5 },
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 0.25 },
    },
  });
  const measurableDecision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints,
    candidates: [measurable],
  });
  assert.equal(measurableDecision.status, "winner");

  const zero = guidedCandidate({
    baseline: { ...guidedCandidate().baseline, eval_tps: 0 },
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 0 },
    },
  });
  const zeroDecision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints,
    candidates: [zero],
  });
  assert.equal(zeroDecision.status, "no-winner");
  assert.ok(zeroDecision.candidates[0].ineligibilityReasons.includes("baseline_below_eval_floor"));
  assert.ok(zeroDecision.candidates[0].ineligibilityReasons.includes("required_workload_below_eval_floor"));
});

test("chat can admit a measured config that fast-chat rejects", () => {
  const candidate = guidedCandidate({
    baseline: { ...guidedCandidate().baseline, eval_tps: 10 },
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 8 },
    },
  });
  const chat = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints({
      evalFloorTps: 7,
      evalFloorProfile: "chat",
      evalFloorProvenance: EVAL_FLOOR_PROFILES.chat.provenance,
    }),
    candidates: [candidate],
  });
  const fastChat = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });
  assert.equal(chat.status, "winner");
  assert.equal(fastChat.status, "no-winner");
  assert.ok(fastChat.candidates[0].ineligibilityReasons.includes("baseline_below_eval_floor"));
  assert.ok(fastChat.candidates[0].ineligibilityReasons.includes("required_workload_below_eval_floor"));
});

test("missing and failed required workloads propagate to no-winner", () => {
  const missing = guidedCandidate({ workloads: {} });
  const failedTarget = {
    ...guidedCandidate().workloads["target-fill"],
    ok: false,
    failure: { cause: "cuda_kv_cache_oom", phase: "context_init", evidence: "cudaMalloc failed" },
  };
  const failed = guidedCandidate({
    runConfigId: "failed",
    workloads: { "target-fill": failedTarget },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [missing, failed],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "incomplete_candidate_coverage");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("required_workload_missing"));
  assert.ok(decision.candidates[1].ineligibilityReasons.includes("required_workload_failed"));
  assert.equal(decision.candidates[1].workloads[0].failure, "cuda_kv_cache_oom");
  assert.ok(decision.candidates[1].evidence.some((item) => item.code === "workload_failure"));
});

test("KV cache fill must reach the explicit absolute cache minimum before it can satisfy target coverage", () => {
  const candidate = guidedCandidate({
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        prompt_n: 1,
      },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "incomplete_candidate_coverage");
  assert.equal(decision.candidates[0].workloads[0].status, "unconfirmed");
  assert.equal(decision.candidates[0].workloads[0].observedTokens, 1);
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("required_workload_cache_unconfirmed"));
});

test("required workload confirmation minimum and provenance are mandatory absolute target inputs", () => {
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints({
      requiredWorkloads: [{
        id: "target-fill",
        kind: "kv-cache-fill",
        targetTokens: 65000,
        provenance: "guided-run-explicit",
        minimumObservedTokens: null,
        minimumObservedTokensProvenance: null,
      }],
    }),
    candidates: [guidedCandidate()],
  });
  assert.equal(decision.reason, "invalid_constraints");
  assert.ok(decision.constraintErrors.includes("required_workload_minimum_missing"));
  assert.ok(decision.constraintErrors.includes("required_workload_minimum_provenance_missing"));
});

test("one measured placement cannot win while another target-eligible placement is unmeasured", () => {
  const measured = guidedCandidate({ runConfigId: "measured" });
  const unmeasured = guidedCandidate({ runConfigId: "unmeasured", workloads: {} });
  const decision = evaluateGuidedWinnerPolicy({
    category: "fastest-usable-eval",
    constraints: guidedConstraints(),
    candidates: [measured, unmeasured],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "incomplete_candidate_coverage");
  assert.equal(decision.winner, null);
});

test("planned, skipped, or missing inventory rows block a winner across the placement curve", () => {
  for (const status of ["planned", "skipped", "missing"]) {
    const measured = guidedCandidate({
      runConfigId: "measured-" + status,
      inventoryStatusByWorkload: { baseline: "observed", "target-fill": "observed" },
    });
    const incomplete = guidedCandidate({
      runConfigId: "incomplete-" + status,
      baseline: null,
      workloads: {},
      inventoryStatusByWorkload: { baseline: status, "target-fill": status },
    });
    const decision = evaluateGuidedWinnerPolicy({
      category: "best-balanced-config",
      constraints: guidedConstraints(),
      candidates: [measured, incomplete],
    });
    assert.equal(decision.status, "no-winner", status);
    assert.equal(decision.reason, "incomplete_candidate_coverage", status);
    assert.ok(decision.candidates[1].ineligibilityReasons.includes("candidate_coverage_incomplete"), status);
  }
});

test("a measured failed inventory row remains ineligible without becoming a coverage gap", () => {
  const measured = guidedCandidate({
    runConfigId: "measured",
    inventoryStatusByWorkload: { baseline: "observed", "target-fill": "observed" },
  });
  const failed = guidedCandidate({
    runConfigId: "failed",
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        ok: false,
        failure: { cause: "cuda_kv_cache_oom", phase: "context_init", evidence: "cudaMalloc failed" },
      },
    },
    inventoryStatusByWorkload: { baseline: "observed", "target-fill": "failed" },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "fastest-usable-eval",
    constraints: guidedConstraints(),
    candidates: [measured, failed],
  });
  assert.equal(decision.status, "winner");
  assert.equal(decision.winner?.candidate.runConfigId, "measured");
  assert.ok(decision.candidates[1].ineligibilityReasons.includes("required_workload_failed"));
  assert.ok(!decision.candidates[1].ineligibilityReasons.includes("candidate_coverage_incomplete"));
});

test("right-sized orders capability by total parameters, including total MoE weight", () => {
  const dense = guidedCandidate({
    runConfigId: "dense-fast",
    model: "dense-9b",
    capabilityTotalParams: 9_000_000_000,
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 40 },
    },
  });
  const moe = guidedCandidate({
    runConfigId: "moe-total",
    model: "gemma-26b-a4b",
    capabilityTotalParams: 25_233_142_046,
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 16 },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [dense, moe],
  });
  assert.equal(decision.winner?.candidate.runConfigId, "moe-total");
  assert.equal(decision.winner?.capabilityTotalParams, 25_233_142_046);
});

test("right-sized does not use KV or eval to break equal-total ties across models", () => {
  const first = guidedCandidate({
    runConfigId:"first",
    model:"model-a",
    capabilityTotalParams:9_000_000_000,
    workloads:{ "target-fill":{ ...guidedCandidate().workloads["target-fill"], eval_tps:35 } },
  });
  const second = guidedCandidate({
    runConfigId:"second",
    model:"model-b",
    capabilityTotalParams:9_000_000_000,
    workloads:{ "target-fill":{ ...guidedCandidate().workloads["target-fill"], eval_tps:16 } },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category:"right-sized",
    constraints:guidedConstraints(),
    candidates:[first, second],
  });
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "ambiguous_top_candidates");
});

test("right-sized prefers f16 or bf16, then q8, then q4 within the same model capability", () => {
  const withKv = (id, kv, evalTps) => guidedCandidate({
    runConfigId: id,
    model: "same-model",
    capabilityTotalParams: 9_000_000_000,
    baseline: {
      ...guidedCandidate().baseline,
      requested_cache_type_k: kv,
      requested_cache_type_v: kv,
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        eval_tps: evalTps,
        requested_cache_type_k: kv,
        requested_cache_type_v: kv,
      },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [
      withKv("q4-fastest", "q4_0", 40),
      withKv("q8-faster", "q8_0", 30),
      withKv("f16-quality", "f16", 16),
    ],
  });
  assert.equal(decision.winner?.candidate.runConfigId, "f16-quality");
  assert.equal(decision.winner?.kvProfile, "f16-bf16");
});

test("q4 is winner-eligible only with explicit KV rescue evidence", () => {
  const q4 = guidedCandidate({
    baseline: {
      ...guidedCandidate().baseline,
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        requested_cache_type_k: "q4_0",
        requested_cache_type_v: "q4_0",
      },
    },
  });
  const unproven = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [q4],
  });
  assert.equal(unproven.status, "no-winner");
  assert.ok(unproven.candidates[0].ineligibilityReasons.includes("q4_requires_rescue_evidence"));

  const rescued = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [
      guidedCandidate({
        runConfigId: "primary",
        baseline: {
          ...guidedCandidate().baseline,
          id: "primary-baseline",
          ok: false,
          failure: {
            cause: "cuda_kv_cache_oom",
            phase: "context_init",
            evidence: "failed to allocate buffer for kv cache",
          },
        },
        workloads: {},
      }),
      {
        ...q4,
        runConfigId: "q4-rescue",
        baseline: {
          ...q4.baseline,
          id: "q4-rescue-baseline",
          conditional_kind: "kv_rescue",
          conditional_source_id: "primary-baseline",
        },
      },
    ],
  });
  assert.equal(rescued.status, "winner");
  assert.equal(rescued.winner?.candidate.runConfigId, "q4-rescue");
});

test("q4 rescue accepts direct KV allocation failure from the paired target workload", () => {
  const source = guidedCandidate({
    runConfigId: "primary",
    baseline: { ...guidedCandidate().baseline, id: "primary-baseline" },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        ok: false,
        eval_tps: null,
        failure: {
          cause: "cuda_kv_cache_oom",
          phase: "context_init",
          evidence: "failed to allocate buffer for kv cache",
        },
      },
    },
  });
  const q4 = guidedCandidate({
    runConfigId: "q4-rescue",
    baseline: {
      ...guidedCandidate().baseline,
      id: "q4-rescue-baseline",
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
      conditional_kind: "kv_rescue",
      conditional_source_id: "primary-baseline",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        requested_cache_type_k: "q4_0",
        requested_cache_type_v: "q4_0",
      },
    },
  });

  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [source, q4],
  });
  assert.equal(decision.status, "winner");
  assert.equal(decision.winner?.candidate.runConfigId, "q4-rescue");
});

test("q4 rescue rejects a marker whose source is not the same failed placement", () => {
  const q4 = guidedCandidate({
    runConfigId: "q4-rescue",
    baseline: {
      ...guidedCandidate().baseline,
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
      conditional_kind: "kv_rescue",
      conditional_source_id: "primary-baseline",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        requested_cache_type_k: "q4_0",
        requested_cache_type_v: "q4_0",
      },
    },
  });
  const mismatchedSource = guidedCandidate({
    runConfigId: "primary",
    baseline: {
      ...guidedCandidate().baseline,
      id: "primary-baseline",
      ok: false,
      requested_gpu_layers: 48,
      failure: { cause: "load_oom", phase: "load", evidence: "out of memory" },
    },
    workloads: {},
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [mismatchedSource, q4],
  });
  assert.equal(decision.status, "no-winner");
  const rescueDecision = decision.candidates.find((candidate) => candidate.candidate.runConfigId === "q4-rescue");
  assert.ok(rescueDecision?.ineligibilityReasons.includes("q4_requires_rescue_evidence"));
});

test("q4 rescue preserves MoE placement when that axis is present", () => {
  const source = guidedCandidate({
    runConfigId: "primary",
    baseline: {
      ...guidedCandidate().baseline,
      id: "primary-baseline",
      ok: false,
      requested_n_cpu_moe: 12,
      failure: { cause: "cuda_kv_cache_oom", phase: "context_init", evidence: "out of memory" },
    },
    workloads: {},
  });
  const rescue = guidedCandidate({
    runConfigId: "rescue",
    baseline: {
      ...guidedCandidate().baseline,
      requested_n_cpu_moe: 16,
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
      conditional_kind: "kv_rescue",
      conditional_source_id: "primary-baseline",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        requested_cache_type_k: "q4_0",
        requested_cache_type_v: "q4_0",
      },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [source, rescue],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[1].ineligibilityReasons.includes("q4_requires_rescue_evidence"));
});

test("fastest usable eval ranks only eligible measured target throughput", () => {
  const largeSlow = guidedCandidate({
    runConfigId: "large-slow",
    capabilityTotalParams: 25_233_142_046,
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 16 },
    },
  });
  const smallFast = guidedCandidate({
    runConfigId: "small-fast",
    capabilityTotalParams: 4_000_000_000,
    workloads: {
      "target-fill": { ...guidedCandidate().workloads["target-fill"], eval_tps: 35 },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "fastest-usable-eval",
    constraints: guidedConstraints(),
    candidates: [largeSlow, smallFast],
  });
  assert.equal(decision.winner?.candidate.runConfigId, "small-fast");
});

test("shared pressure and headroom are evidence, not autonomous vetoes", () => {
  const candidate = guidedCandidate({
    baseline: {
      ...guidedCandidate().baseline,
      shared_peak_mib: 1400,
      headroom_mib: 128,
      fit_status: "not_fit",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        shared_peak_mib: 1200,
        headroom_mib: 64,
        kv_pressure: "paging-correlated",
      },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });
  assert.equal(decision.status, "winner");
  assert.ok(decision.winner?.evidence.some((item) => item.code === "shared_allocation"));
  assert.ok(decision.winner?.evidence.some((item) => item.code === "baseline_shared_pressure"));
  assert.ok(decision.winner?.evidence.some((item) => item.code === "paging_correlated"));
  assert.ok(decision.winner?.evidence.some((item) => item.code === "headroom_observed"));
});

test("material shared allocation below pressure level remains neutral decision evidence", () => {
  const candidate = guidedCandidate({
    baseline: { ...guidedCandidate().baseline, shared_peak_mib: 600 },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });
  assert.equal(decision.status, "winner");
  assert.ok(decision.winner?.evidence.some((item) => item.code === "shared_allocation"));
  assert.ok(!decision.winner?.evidence.some((item) => item.code === "baseline_shared_pressure"));
});

test("context and parallelism are explicit eligibility constraints", () => {
  const candidate = guidedCandidate({
    baseline: {
      ...guidedCandidate().baseline,
      requested_context_size: 32768,
      requested_parallel: null,
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("context_mismatch"));
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("parallelism_missing"));
});

test("explicit absolute resource constraints gate candidates and reject percentages", () => {
  const candidate = guidedCandidate({
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        shared_peak_mib: 1200,
      },
    },
  });
  const constrained = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints({
      resourceConstraints: [{
        id: "shared-budget",
        workloadId: "target-fill",
        field: "shared_peak_mib",
        operator: "<=",
        value: 1024,
        unit: "MiB",
        provenance: "user-explicit",
      }],
    }),
    candidates: [candidate],
  });
  assert.equal(constrained.status, "no-winner");
  assert.ok(constrained.candidates[0].ineligibilityReasons.includes("resource_constraint_failed:shared-budget"));

  const percentage = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints({
      resourceConstraints: [{
        id: "shared-percent",
        workloadId: "target-fill",
        field: "shared_pct",
        operator: "<=",
        value: 20,
        unit: "%",
        provenance: "user-explicit",
      }],
    }),
    candidates: [candidate],
  });
  assert.equal(percentage.reason, "invalid_constraints");
  assert.ok(percentage.constraintErrors.includes("resource_constraint_percentage_not_supported"));

  const ratio = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints({
      resourceConstraints: [{
        id: "vram-saturation",
        workloadId: "target-fill",
        field: "wddm_vram_saturation",
        operator: "<=",
        value: 0.9,
        unit: "ratio",
        provenance: "user-explicit",
      }],
    }),
    candidates: [candidate],
  });
  assert.equal(ratio.reason, "invalid_constraints");
  assert.ok(ratio.constraintErrors.includes("resource_constraint_relative_not_supported"));
});

test("right-sized never falls back to a parameter count parsed from the model name", () => {
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [guidedCandidate({
      model: "name-claims-70B",
      capabilityTotalParams: null,
      capabilitySource: null,
    })],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("capability_total_missing"));
});

test("right-sized accepts only exact GGUF tensor-shape capability provenance", () => {
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [guidedCandidate({ capabilitySource: "filename" })],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("capability_provenance_invalid"));
});

test("best-balanced keeps opposing throughput and memory tradeoffs ambiguous", () => {
  const throughputMemory = balancedCandidate("throughput-memory", {
    eval_tps: 12,
    prompt_ms: 120000,
    vram_process_peak_mib: 7800,
    ram_used_peak_mib: 13000,
    shared_peak_mib: 220,
  });
  const vramPreparation = balancedCandidate("vram-preparation", {
    eval_tps: 11,
    prompt_ms: 110000,
    vram_process_peak_mib: 7400,
    ram_used_peak_mib: 13500,
    shared_peak_mib: 220,
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints({
      evalFloorTps: 7,
      evalFloorProfile: "chat",
      evalFloorProvenance: EVAL_FLOOR_PROFILES.chat.provenance,
    }),
    candidates: [throughputMemory, vramPreparation],
  });

  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "ambiguous_balanced_tradeoff");
  assert.deepEqual(decision.balancedFrontier.map((item) => item.candidate.runConfigId), ["throughput-memory", "vram-preparation"]);
  const throughputDecision = decision.candidates.find((item) => item.candidate.runConfigId === "throughput-memory");
  const vramDecision = decision.candidates.find((item) => item.candidate.runConfigId === "vram-preparation");
  assert.equal(throughputDecision?.balancedAxes?.sharedClass, "below-material-shared");
  assert.equal(vramDecision?.balancedAxes?.sharedClass, "below-material-shared");
  assert.deepEqual(throughputDecision?.dominatedByRunConfigIds, []);
  assert.deepEqual(vramDecision?.dominatedByRunConfigIds, []);
  assert.deepEqual(throughputDecision?.tradeoffs[0].betterOn, ["targetEvalTps", "ramUsedPeakMib"]);
  assert.deepEqual(throughputDecision?.tradeoffs[0].worseOn, ["targetPreparationMs", "attributableVramMib"]);
  assert.deepEqual(throughputDecision?.tradeoffs[0].equalOn, ["sharedClass"]);
});

test("best-balanced emits a winner only for a singleton Pareto frontier", () => {
  const dominant = balancedCandidate("dominant", {
    eval_tps: 25,
    prompt_ms: 80000,
    vram_process_peak_mib: 6000,
    ram_used_peak_mib: 10000,
    shared_peak_mib: 499,
  });
  const dominated = balancedCandidate("dominated", {
    eval_tps: 20,
    prompt_ms: 90000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 12000,
    shared_peak_mib: 500,
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [dominated, dominant],
  });

  assert.equal(decision.status, "winner");
  assert.equal(decision.winner?.candidate.runConfigId, "dominant");
  assert.deepEqual(decision.balancedFrontier.map((item) => item.candidate.runConfigId), ["dominant"]);
  assert.deepEqual(decision.candidates[0].dominatedByRunConfigIds, ["dominant"]);
});

test("best-balanced applies the selected 7 or 15 tokens per second floor before Pareto", () => {
  const candidate = balancedCandidate("chat-eligible", { eval_tps: 12 });
  const chat = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints({
      evalFloorTps: 7,
      evalFloorProfile: "chat",
      evalFloorProvenance: EVAL_FLOOR_PROFILES.chat.provenance,
    }),
    candidates: [candidate],
  });
  const fastChat = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });

  assert.equal(chat.status, "winner");
  assert.equal(fastChat.status, "no-winner");
  assert.equal(fastChat.reason, "no_eligible_candidate");
  assert.ok(fastChat.candidates[0].ineligibilityReasons.includes("required_workload_below_eval_floor"));
});

test("best-balanced shared classes use the absolute 500 and 1024 MiB boundaries", () => {
  const sharedValues = [499, 500, 1023, 1024];
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: sharedValues.map((shared) => balancedCandidate(`s${shared}`, { shared_peak_mib: shared })),
  });
  const classes = Object.fromEntries(decision.candidates.map((candidate) => [
    candidate.candidate.runConfigId,
    candidate.balancedAxes?.sharedClass,
  ]));

  assert.equal(decision.winner?.candidate.runConfigId, "s499");
  assert.deepEqual(classes, {
    s499: "below-material-shared",
    s500: "shared-allocated",
    s1023: "shared-allocated",
    s1024: "pressure-evidence",
  });
  const s500 = decision.candidates.find((candidate) => candidate.candidate.runConfigId === "s500");
  const versus1023 = s500?.tradeoffs.find((tradeoff) => tradeoff.againstRunConfigId === "s1023");
  assert.ok(versus1023?.equalOn.includes("sharedClass"));
});

test("best-balanced never uses headroom as a Pareto axis or tie-break", () => {
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [
      balancedCandidate("low-headroom", { headroom_mib: 64 }),
      balancedCandidate("high-headroom", { headroom_mib: 4096 }),
    ],
  });

  assert.equal(decision.reason, "ambiguous_balanced_tradeoff");
  assert.deepEqual(decision.balancedFrontier.map((candidate) => candidate.candidate.runConfigId), [
    "low-headroom",
    "high-headroom",
  ]);
  assert.equal(Object.hasOwn(decision.candidates[0].balancedAxes, "headroom_mib"), false);
});

test("best-balanced applies absolute user constraints before Pareto", () => {
  const fast = balancedCandidate("fast", {
    eval_tps: 25,
    prompt_ms: 80000,
    vram_process_peak_mib: 6000,
    ram_used_peak_mib: 14000,
  });
  const lean = balancedCandidate("lean", {
    eval_tps: 20,
    prompt_ms: 90000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 10000,
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints({
      resourceConstraints: [{
        id: "ram-budget",
        workloadId: "target-fill",
        field: "ram_used_peak_mib",
        operator: "<=",
        value: 12000,
        unit: "MiB",
        provenance: "user-explicit",
      }],
    }),
    candidates: [fast, lean],
  });

  assert.equal(decision.winner?.candidate.runConfigId, "lean");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("resource_constraint_failed:ram-budget"));
  assert.deepEqual(decision.balancedFrontier.map((item) => item.candidate.runConfigId), ["lean"]);
});

test("best-balanced reads every Pareto axis from the target workload, not baseline", () => {
  const misleadingBaseline = {
    ...guidedCandidate().baseline,
    eval_tps: 100,
    vram_process_peak_mib: 1000,
    ram_used_peak_mib: 1000,
    shared_peak_mib: 0,
    prompt_ms: 1,
  };
  const targetSlow = balancedCandidate("target-slow", {
    eval_tps: 18,
    prompt_ms: 120000,
    vram_process_peak_mib: 8000,
    ram_used_peak_mib: 14000,
    shared_peak_mib: 600,
  }, { baseline: misleadingBaseline });
  const targetFast = balancedCandidate("target-fast", {
    eval_tps: 22,
    prompt_ms: 90000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 11000,
    shared_peak_mib: 200,
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [targetSlow, targetFast],
  });

  assert.equal(decision.winner?.candidate.runConfigId, "target-fast");
  assert.equal(decision.candidates[0].balancedAxes?.targetEvalTps, 18);
  assert.equal(decision.candidates[0].balancedAxes?.sharedPeakMib, 600);
});

test("best-balanced reports missing target axes as incomplete evidence", () => {
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [balancedCandidate("missing-preparation", { prompt_ms: null })],
  });

  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "incomplete_balanced_evidence");
  assert.equal(decision.balancedFrontier.length, 0);
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("balanced_metric_missing:targetPreparationMs"));
});

test("best-balanced treats unknown target shared as incomplete while accepting observed zero", () => {
  const unknown = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [balancedCandidate("shared-unknown", { shared_peak_mib: null })],
  });
  assert.equal(unknown.status, "no-winner");
  assert.equal(unknown.reason, "incomplete_balanced_evidence");
  assert.equal(unknown.balancedFrontier.length, 0);
  assert.ok(unknown.candidates[0].ineligibilityReasons.includes("balanced_metric_missing:sharedClass"));

  const observedZero = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [balancedCandidate("shared-zero", { shared_peak_mib: 0 })],
  });
  assert.equal(observedZero.status, "winner");
  assert.equal(observedZero.winner?.balancedAxes?.sharedPeakMib, 0);
  assert.equal(observedZero.winner?.balancedAxes?.sharedClass, "below-material-shared");
});

test("best-balanced attributes VRAM to process peak or total minus baseline", () => {
  const process = balancedCandidate("process", { vram_process_peak_mib: 6100 });
  const fallback = balancedCandidate("fallback", {
    vram_process_peak_mib: null,
    vram_total_peak_mib: 7600,
    vram_baseline_mib: 500,
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [process, fallback],
  });
  const axes = Object.fromEntries(decision.candidates.map((candidate) => [
    candidate.candidate.runConfigId,
    candidate.balancedAxes,
  ]));

  assert.equal(axes.process.attributableVramMib, 6100);
  assert.equal(axes.process.attributableVramSource, "vram_process_peak_mib");
  assert.equal(axes.fallback.attributableVramMib, 7100);
  assert.equal(axes.fallback.attributableVramSource, "vram_total_peak_mib_minus_baseline");
});

test("best-balanced requires one model and one fixed primary KV identity", () => {
  const modelMismatch = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [
      balancedCandidate("model-a", {}, { model: "model-a" }),
      balancedCandidate("model-b", {}, { model: "model-b" }),
    ],
  });
  assert.equal(modelMismatch.reason, "incomplete_balanced_evidence");
  assert.ok(modelMismatch.candidates.every((candidate) =>
    candidate.ineligibilityReasons.includes("balanced_model_mismatch")));

  const f16 = balancedCandidate("f16", {
    requested_cache_type_k: "f16",
    requested_cache_type_v: "f16",
  }, {
    baseline: {
      ...guidedCandidate().baseline,
      requested_cache_type_k: "f16",
      requested_cache_type_v: "f16",
    },
  });
  const kvMismatch = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [balancedCandidate("q8"), f16],
  });
  assert.equal(kvMismatch.reason, "incomplete_balanced_evidence");
  assert.ok(kvMismatch.candidates.every((candidate) =>
    candidate.ineligibilityReasons.includes("balanced_target_identity_mismatch")));
});

test("best-balanced requires strict baseline-target file and placement identity", () => {
  const expectIdentityIncomplete = (candidate) => {
    const decision = evaluateGuidedWinnerPolicy({
      category: "best-balanced-config",
      constraints: guidedConstraints(),
      candidates: [candidate],
    });
    assert.equal(decision.reason, "incomplete_balanced_evidence");
    assert.ok(decision.candidates[0].ineligibilityReasons.includes("balanced_target_identity_mismatch"));
  };

  expectIdentityIncomplete(balancedCandidate("missing-target-path", { model_path: null }));
  expectIdentityIncomplete(balancedCandidate("gpu-one-sided", { requested_gpu_layers: null }));
  expectIdentityIncomplete(balancedCandidate("moe-one-sided", { requested_n_cpu_moe: 12 }));

  const bothPlacementAxesAbsent = balancedCandidate("both-null", {
    requested_gpu_layers: null,
    requested_n_cpu_moe: null,
  }, {
    baseline: {
      ...guidedCandidate().baseline,
      requested_gpu_layers: null,
      requested_n_cpu_moe: null,
    },
  });
  const valid = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [bothPlacementAxesAbsent],
  });
  assert.equal(valid.status, "winner");
  assert.equal(valid.winner?.candidate.runConfigId, "both-null");
});

test("legacy prefill constraints are invalid/read-only and cannot authorize a winner", () => {
  const prefill = {
    ...guidedCandidate().workloads["target-fill"],
    workload_kind: "prefill",
    prefill_target_tokens: 32000,
    workload_prompt_tokens: 32000,
    kv_fill_target_tokens: null,
    kv_fill_cached_tokens: null,
    kv_fill_ms: null,
    server_prefill_ms: 45678,
  };
  const decision = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints({
      requiredWorkloads: [{
        id: "target-prefill",
        kind: "prefill",
        targetTokens: 32000,
        provenance: "guided-run-explicit",
        minimumObservedTokens: 32000,
        minimumObservedTokensProvenance: "guided-run-explicit",
      }],
      rankingWorkloadId: "target-prefill",
    }),
    candidates: [guidedCandidate({ workloads: { "target-prefill": prefill } })],
  });

  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "invalid_constraints");
  assert.ok(decision.constraintErrors.includes("required_workload_invalid"));
  assert.equal(decision.winner, null);
});

test("canonical KV cache fill eligibility is fail-closed on prompt_n and ranks preparation by prompt_ms", () => {
  const constraints = guidedConstraints({
    requiredWorkloads: [{
      id: "kv-cache-fill:65000",
      kind: "kv-cache-fill",
      targetTokens: 65000,
      provenance: "guided-run-explicit",
      minimumObservedTokens: 64000,
      minimumObservedTokensProvenance: "guided-run-explicit",
    }],
    rankingWorkloadId: "kv-cache-fill:65000",
  });
  const target = {
    ...guidedCandidate().workloads["target-fill"],
    workload_id: "kv-cache-fill:65000",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 65000,
    workload_prompt_tokens: 65000,
    prompt_n: null,
    prompt_ms: 43210,
    server_prefill_ms: 99999,
  };
  const missingObservedDepth = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints,
    candidates: [guidedCandidate({ workloads: { "kv-cache-fill:65000": target } })],
  });
  assert.ok(missingObservedDepth.candidates[0].ineligibilityReasons.includes("required_workload_cache_unconfirmed"));

  const observed = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints,
    candidates: [guidedCandidate({
      workloads: { "kv-cache-fill:65000": { ...target, prompt_n: 65000 } },
    })],
  });
  assert.equal(observed.status, "winner");
  assert.equal(observed.winner?.balancedAxes?.targetPreparationMs, 43210);
  assert.equal(observed.winner?.balancedAxes?.targetPreparationSource, "prompt_ms");
});

test("best-balanced admits q4 only as a verified rescue and prefers an available primary", () => {
  const q4 = balancedCandidate("q4-rescue", {
    requested_cache_type_k: "q4_0",
    requested_cache_type_v: "q4_0",
  }, {
    baseline: {
      ...guidedCandidate().baseline,
      id: "q4-rescue-baseline",
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
    },
  });
  const unverified = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [q4],
  });
  assert.equal(unverified.reason, "no_eligible_candidate");
  assert.ok(unverified.candidates[0].ineligibilityReasons.includes("q4_requires_rescue_evidence"));

  const source = guidedCandidate({
    runConfigId: "primary-failed",
    baseline: {
      ...guidedCandidate().baseline,
      id: "primary-failed-baseline",
      ok: false,
      failure: { cause: "cuda_kv_cache_oom", phase: "context_init", evidence: "out of memory" },
    },
    workloads: {},
  });
  const verifiedQ4 = {
    ...q4,
    baseline: {
      ...q4.baseline,
      conditional_kind: "kv_rescue",
      conditional_source_id: "primary-failed-baseline",
    },
  };
  const rescued = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [source, verifiedQ4],
  });
  assert.equal(rescued.winner?.candidate.runConfigId, "q4-rescue");

  const primaryAvailable = evaluateGuidedWinnerPolicy({
    category: "best-balanced-config",
    constraints: guidedConstraints(),
    candidates: [source, verifiedQ4, balancedCandidate("q8-primary")],
  });
  assert.equal(primaryAvailable.winner?.candidate.runConfigId, "q8-primary");
  const rescueDecision = primaryAvailable.candidates.find((candidate) =>
    candidate.candidate.runConfigId === "q4-rescue");
  assert.ok(rescueDecision?.ineligibilityReasons.includes("q4_primary_available"));
});

test("controls remain ineligible as candidate baselines", () => {
  const candidate = guidedCandidate({
    baseline: { ...guidedCandidate().baseline, control_kind: "vanilla", row_role: "raw_control" },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "fastest-usable-eval",
    constraints: guidedConstraints(),
    candidates: [candidate],
  });
  assert.equal(decision.status, "no-winner");
  assert.ok(decision.candidates[0].ineligibilityReasons.includes("baseline_invalid"));
});
function exactModelCandidate(candidate, model, options = {}) {
  const modelPath = options.modelPath ?? "C:/models/" + model + ".gguf";
  const variant = options.variant ?? "Q8_0";
  const stamp = (row) => row ? { ...row, model, variant, model_path: modelPath } : row;
  return {
    ...candidate,
    model,
    baseline: stamp(candidate.baseline),
    workloads: Object.fromEntries(Object.entries(candidate.workloads ?? {})
      .map(([id, row]) => [id, stamp(row)])),
  };
}

function layer2Candidate(runConfigId, model, capabilityTotalParams, targetOverrides = {}, candidateOverrides = {}) {
  const { exactModelPath, exactVariant, ...overrides } = candidateOverrides;
  return exactModelCandidate(balancedCandidate(runConfigId, targetOverrides, {
    model,
    capabilityTotalParams,
    ...overrides,
  }), model, {
    modelPath: exactModelPath,
    variant: exactVariant,
  });
}

function layer2Decision(candidates, overrides = {}) {
  return evaluateGuidedLayer2Policy({
    category: "best-balanced-model",
    constraints: guidedConstraints(),
    candidates,
    ...overrides,
  });
}

test("exact model path normalization preserves POSIX case and folds Windows aliases", () => {
  assert.equal(normalizeExactModelPath("/models/A.gguf"), "/models/A.gguf");
  assert.equal(normalizeExactModelPath("/models/a.gguf"), "/models/a.gguf");
  assert.notEqual(normalizeExactModelPath("/models/A.gguf"), normalizeExactModelPath("/models/a.gguf"));
  assert.equal(
    normalizeExactModelPath("C:\\Models\\A.gguf"),
    normalizeExactModelPath("c:/models/a.gguf"),
  );
  assert.equal(
    normalizeExactModelPath("\\\\Server\\Share\\A.gguf"),
    normalizeExactModelPath("//server/share/a.gguf"),
  );
});

test("best-balanced-model groups exact paths with platform-aware case semantics", () => {
  const posix = layer2Decision([
    layer2Candidate("posix-upper", "same-display", 9_000_000_000, {}, { exactModelPath: "/models/A.gguf" }),
    layer2Candidate("posix-lower", "same-display", 9_000_000_000, {}, { exactModelPath: "/models/a.gguf" }),
  ]).groups[0];
  assert.equal(posix.modelCount, 2);

  const windows = layer2Decision([
    layer2Candidate("windows-upper", "same-display", 9_000_000_000, {}, { exactModelPath: "C:\\Models\\A.gguf" }),
    layer2Candidate("windows-lower", "same-display", 9_000_000_000, {}, { exactModelPath: "c:/models/a.gguf" }),
  ]).groups[0];
  assert.equal(windows.modelCount, 1);
});
test("capability class grouping uses stable absolute total-parameter boundaries", () => {
  assert.deepEqual([
    capabilityClassForTotalParamsB(null),
    capabilityClassForTotalParamsB(0),
    capabilityClassForTotalParamsB(2.999),
    capabilityClassForTotalParamsB(3),
    capabilityClassForTotalParamsB(6.999),
    capabilityClassForTotalParamsB(7),
    capabilityClassForTotalParamsB(13.999),
    capabilityClassForTotalParamsB(14),
    capabilityClassForTotalParamsB(34.999),
    capabilityClassForTotalParamsB(35),
    capabilityClassForTotalParamsB(69.999),
    capabilityClassForTotalParamsB(70),
  ], [
    "unknown",
    "unknown",
    "micro",
    "small",
    "small",
    "medium",
    "medium",
    "large",
    "large",
    "xlarge",
    "xlarge",
    "frontier",
  ]);
});

test("best-balanced-model emits one decision per observed capability class in stable order", () => {
  const decision = layer2Decision([
    layer2Candidate("medium", "model-9b", 9_000_000_000),
    layer2Candidate("micro", "model-2b", 2_000_000_000),
  ]);

  assert.equal(decision.category, "best-balanced-model");
  assert.equal(decision.grouping, "capability-class");
  assert.equal(decision.status, "evaluated");
  assert.deepEqual(decision.availableCapabilityClasses, ["micro", "medium"]);
  assert.deepEqual(decision.groups.map((group) => group.capabilityClass), ["micro", "medium"]);
  assert.deepEqual(decision.groups.map((group) => group.winnerModel), ["model-2b", "model-9b"]);
});

test("best-balanced-model preserves cross-model Pareto alternatives inside one class", () => {
  const fast = layer2Candidate("fast", "fast-8b", 8_000_000_000, {
    eval_tps: 28,
    prompt_ms: 110000,
    vram_process_peak_mib: 7600,
    ram_used_peak_mib: 13000,
    shared_peak_mib: 600,
  });
  const lean = layer2Candidate("lean", "lean-12b", 12_000_000_000, {
    eval_tps: 18,
    prompt_ms: 80000,
    vram_process_peak_mib: 6000,
    ram_used_peak_mib: 10000,
    shared_peak_mib: 200,
  });
  const group = layer2Decision([fast, lean]).groups[0];

  assert.equal(group.capabilityClass, "medium");
  assert.equal(group.status, "no-winner");
  assert.equal(group.reason, "ambiguous_model_tradeoff");
  assert.equal(group.winnerModel, null);
  assert.deepEqual(group.frontier.map((item) => item.candidate.runConfigId), ["fast", "lean"]);
});

test("best-balanced-model never orders models by total parameters within a class", () => {
  const lowerParams = layer2Candidate("lower-dominant", "model-8b", 8_000_000_000, {
    eval_tps: 30,
    prompt_ms: 70000,
    vram_process_peak_mib: 5500,
    ram_used_peak_mib: 9000,
    shared_peak_mib: 100,
  });
  const higherParams = layer2Candidate("higher-dominated", "model-12b", 12_000_000_000, {
    eval_tps: 20,
    prompt_ms: 90000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 12000,
    shared_peak_mib: 700,
  });
  const group = layer2Decision([higherParams, lowerParams]).groups[0];

  assert.equal(group.status, "winner");
  assert.equal(group.winnerModel, "model-8b");
  assert.deepEqual(group.frontier.map((item) => item.candidate.runConfigId), ["lower-dominant"]);
});

test("best-balanced-model can select one model while retaining its local config frontier", () => {
  const modelAFast = layer2Candidate("a-fast", "model-a", 9_000_000_000, {
    eval_tps: 25,
    prompt_ms: 90000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 11000,
    shared_peak_mib: 200,
  });
  const modelALean = layer2Candidate("a-lean", "model-a", 9_000_000_000, {
    eval_tps: 20,
    prompt_ms: 80000,
    vram_process_peak_mib: 6000,
    ram_used_peak_mib: 10000,
    shared_peak_mib: 200,
  });
  const modelB = layer2Candidate("b-dominated", "model-b", 12_000_000_000, {
    eval_tps: 18,
    prompt_ms: 100000,
    vram_process_peak_mib: 7500,
    ram_used_peak_mib: 12000,
    shared_peak_mib: 600,
  });
  const group = layer2Decision([modelB, modelAFast, modelALean]).groups[0];

  assert.equal(group.status, "winner");
  assert.equal(group.winnerModel, "model-a");
  assert.deepEqual(group.frontier.map((item) => item.candidate.runConfigId), ["a-fast", "a-lean"]);
  assert.deepEqual(
    group.modelFrontiers.find((model) => model.model === "model-a")?.frontier
      .map((item) => item.candidate.runConfigId),
    ["a-fast", "a-lean"],
  );
});

test("best-balanced-model keeps an incomplete model visible and blocks its class winner", () => {
  const complete = layer2Candidate("complete", "model-a", 9_000_000_000);
  const incomplete = layer2Candidate(
    "incomplete",
    "model-b",
    12_000_000_000,
    {},
    { workloads: {} },
  );
  const group = layer2Decision([complete, incomplete]).groups[0];

  assert.equal(group.status, "no-winner");
  assert.equal(group.reason, "incomplete_candidate_coverage");
  assert.equal(group.modelCount, 2);
  assert.equal(group.modelFrontiers.length, 2);
  assert.equal(
    group.modelFrontiers.find((model) => model.model === "model-b")?.localDecision.reason,
    "incomplete_candidate_coverage",
  );
});

test("best-balanced-model applies an explicit class filter without changing grouping", () => {
  const decision = layer2Decision([
    layer2Candidate("micro", "model-2b", 2_000_000_000),
    layer2Candidate("medium", "model-9b", 9_000_000_000),
  ], {
    capabilityClassFilter: ["large", "medium"],
  });

  assert.deepEqual(decision.availableCapabilityClasses, ["micro", "medium"]);
  assert.deepEqual(decision.capabilityClassFilter, ["medium", "large"]);
  assert.deepEqual(decision.groups.map((group) => group.capabilityClass), ["medium", "large"]);
  assert.equal(decision.groups[0].winnerModel, "model-9b");
  assert.equal(decision.groups[1].reason, "no_candidates");
});

test("best-balanced-model exposes unverified parameter metadata as an unknown no-winner group", () => {
  const candidate = layer2Candidate(
    "unverified",
    "model-unknown",
    9_000_000_000,
    {},
    { capabilitySource: "filename" },
  );
  const decision = layer2Decision([candidate]);
  const group = decision.groups[0];

  assert.deepEqual(decision.availableCapabilityClasses, ["unknown"]);
  assert.equal(group.capabilityClass, "unknown");
  assert.equal(group.status, "no-winner");
  assert.equal(group.reason, "capability_unavailable");
  assert.equal(group.winnerModel, null);
  assert.deepEqual(group.frontier.map((item) => item.candidate.runConfigId), ["unverified"]);
});
test("best-balanced-model rejects mixed primary KV target identities across models", () => {
  const f16 = layer2Candidate(
    "f16-model",
    "model-a",
    8_000_000_000,
    {
      requested_cache_type_k: "f16",
      requested_cache_type_v: "f16",
    },
    {
      baseline: {
        ...guidedCandidate().baseline,
        requested_cache_type_k: "f16",
        requested_cache_type_v: "f16",
      },
    },
  );
  const q8 = layer2Candidate("q8-model", "model-b", 12_000_000_000);
  const group = layer2Decision([f16, q8]).groups[0];

  assert.equal(group.status, "no-winner");
  assert.equal(group.reason, "target_identity_mismatch");
  assert.deepEqual(group.primaryKvIdentities, ["f16/f16", "q8_0/q8_0"]);
  assert.equal(group.frontier.length, 0);
  assert.deepEqual(
    group.modelFrontiers.map((model) => model.primaryKvIdentities),
    [["f16/f16"], ["q8_0/q8_0"]],
  );
});

test("best-balanced-model suppresses q4 rescue when any class-level primary point is eligible", () => {
  const primary = layer2Candidate("a-primary", "model-a", 8_000_000_000, {
    eval_tps: 18,
    prompt_ms: 90000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 11000,
    shared_peak_mib: 200,
  });
  const failedSource = exactModelCandidate(guidedCandidate({
    runConfigId: "b-primary-failed",
    model: "model-b",
    capabilityTotalParams: 12_000_000_000,
    baseline: {
      ...guidedCandidate().baseline,
      id: "b-primary-baseline",
      ok: false,
      failure: {
        cause: "cuda_kv_cache_oom",
        phase: "context_init",
        evidence: "failed to allocate buffer for kv cache",
      },
    },
    workloads: {},
  }), "model-b");
  const q4Rescue = exactModelCandidate(guidedCandidate({
    runConfigId: "b-q4-rescue",
    model: "model-b",
    capabilityTotalParams: 12_000_000_000,
    baseline: {
      ...guidedCandidate().baseline,
      id: "b-q4-rescue-baseline",
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
      conditional_kind: "kv_rescue",
      conditional_source_id: "b-primary-baseline",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        eval_tps: 30,
        prompt_ms: 60000,
        vram_process_peak_mib: 5000,
        ram_used_peak_mib: 8000,
        shared_peak_mib: 100,
        requested_cache_type_k: "q4_0",
        requested_cache_type_v: "q4_0",
      },
    },
  }), "model-b");
  const group = layer2Decision([primary, failedSource, q4Rescue]).groups[0];

  assert.equal(group.status, "winner");
  assert.equal(group.winnerModel, "model-a");
  assert.deepEqual(group.frontier.map((candidate) => candidate.candidate.runConfigId), ["a-primary"]);
  const q4 = group.evaluatedCandidates.find((candidate) =>
    candidate.candidate.runConfigId === "b-q4-rescue");
  assert.equal(q4?.eligible, false);
  assert.ok(q4?.ineligibilityReasons.includes("q4_primary_available"));
  assert.equal(
    group.modelFrontiers.find((model) => model.model === "model-b")?.frontier[0]?.candidate.runConfigId,
    "b-q4-rescue",
  );
});
test("q4 rescue ignores allocation failure from a non-ranking workload", () => {
  const source = guidedCandidate({
    runConfigId: "primary-with-unrelated-failure",
    baseline: { ...guidedCandidate().baseline, id: "primary-ranked-baseline" },
    workloads: {
      "target-fill": guidedCandidate().workloads["target-fill"],
      "larger-fill": {
        ...guidedCandidate().workloads["target-fill"],
        workload_id: "larger-fill",
        workload_target_tokens: 65400,
        ok: false,
        eval_tps: null,
        failure: {
          cause: "cuda_kv_cache_oom",
          phase: "context_init",
          evidence: "larger diagnostic fill exhausted KV allocation",
        },
      },
    },
  });
  const rescue = guidedCandidate({
    runConfigId: "unrelated-q4-rescue",
    baseline: {
      ...guidedCandidate().baseline,
      id: "unrelated-q4-baseline",
      requested_cache_type_k: "q4_0",
      requested_cache_type_v: "q4_0",
      conditional_kind: "kv_rescue",
      conditional_source_id: "primary-ranked-baseline",
    },
    workloads: {
      "target-fill": {
        ...guidedCandidate().workloads["target-fill"],
        requested_cache_type_k: "q4_0",
        requested_cache_type_v: "q4_0",
      },
    },
  });
  const decision = evaluateGuidedWinnerPolicy({
    category: "right-sized",
    constraints: guidedConstraints(),
    candidates: [source, rescue],
  });
  const q4 = decision.candidates.find((candidate) =>
    candidate.candidate.runConfigId === "unrelated-q4-rescue");
  assert.equal(q4?.eligible, false);
  assert.ok(q4?.ineligibilityReasons.includes("q4_requires_rescue_evidence"));
});

test("best-balanced-model treats duplicate display names as distinct exact variants", () => {
  const fast = layer2Candidate("shared-bf16-fast", "shared-model", 9_000_000_000, {
    eval_tps: 28,
    prompt_ms: 110000,
    vram_process_peak_mib: 7600,
    ram_used_peak_mib: 13000,
    shared_peak_mib: 600,
  }, {
    exactModelPath: "C:/models/shared-model-bf16.gguf",
    exactVariant: "BF16",
  });
  const lean = layer2Candidate("shared-q4-lean", "shared-model", 9_000_000_000, {
    eval_tps: 18,
    prompt_ms: 80000,
    vram_process_peak_mib: 6000,
    ram_used_peak_mib: 10000,
    shared_peak_mib: 200,
  }, {
    exactModelPath: "C:/models/shared-model-q4.gguf",
    exactVariant: "Q4_K_M",
  });
  const group = layer2Decision([fast, lean]).groups[0];

  assert.equal(group.status, "no-winner");
  assert.equal(group.reason, "ambiguous_model_tradeoff");
  assert.equal(group.modelCount, 2);
  assert.deepEqual(group.modelFrontiers.map((model) => ({
    model: model.model,
    variant: model.variant,
    modelPath: model.modelPath,
  })), [
    { model: "shared-model", variant: "BF16", modelPath: "C:/models/shared-model-bf16.gguf" },
    { model: "shared-model", variant: "Q4_K_M", modelPath: "C:/models/shared-model-q4.gguf" },
  ]);
});

test("best-balanced-model keeps conflicting capability metadata in one incomplete model group", () => {
  const first = layer2Candidate("capability-first", "same-exact-model", 8_000_000_000);
  const conflicting = layer2Candidate("capability-conflicting", "same-exact-model", 15_000_000_000);
  const decision = layer2Decision([first, conflicting]);

  assert.deepEqual(decision.availableCapabilityClasses, ["unknown"]);
  assert.equal(decision.groups.length, 1);
  assert.equal(decision.groups[0].modelCount, 1);
  assert.equal(decision.groups[0].status, "no-winner");
  assert.equal(decision.groups[0].reason, "incomplete_balanced_evidence");
  assert.ok(decision.groups[0].modelFrontiers[0].evidenceIssues
    .includes("capability_metadata_inconsistent"));
});

test("best-balanced-model checks target and source identities for q4-only frontiers", () => {
  const pair = (model, totalParams, q4Type) => {
    const sourceId = model + "-primary-baseline";
    const source = exactModelCandidate(guidedCandidate({
      runConfigId: model + "-primary",
      model,
      capabilityTotalParams: totalParams,
      baseline: {
        ...guidedCandidate().baseline,
        id: sourceId,
        ok: false,
        failure: {
          cause: "cuda_kv_cache_oom",
          phase: "context_init",
          evidence: "primary KV allocation failed",
        },
      },
      workloads: {},
    }), model, { variant: "Q4_K_M" });
    const rescue = exactModelCandidate(guidedCandidate({
      runConfigId: model + "-rescue",
      model,
      capabilityTotalParams: totalParams,
      baseline: {
        ...guidedCandidate().baseline,
        id: model + "-rescue-baseline",
        requested_cache_type_k: q4Type,
        requested_cache_type_v: q4Type,
        conditional_kind: "kv_rescue",
        conditional_source_id: sourceId,
      },
      workloads: {
        "target-fill": {
          ...guidedCandidate().workloads["target-fill"],
          requested_cache_type_k: q4Type,
          requested_cache_type_v: q4Type,
        },
      },
    }), model, { variant: "Q4_K_M" });
    return [source, rescue];
  };
  const group = layer2Decision([
    ...pair("q4-model-a", 8_000_000_000, "q4_0"),
    ...pair("q4-model-b", 12_000_000_000, "q4_1"),
  ]).groups[0];

  assert.equal(group.status, "no-winner");
  assert.equal(group.reason, "target_identity_mismatch");
  assert.deepEqual(group.primaryKvIdentities, ["q8_0/q8_0"]);
  assert.deepEqual(group.targetKvIdentities, ["q4_0/q4_0", "q4_1/q4_1"]);
  assert.equal(group.frontier.length, 0);
});
