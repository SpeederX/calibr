import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildMultiModelDeepStages,
  buildMultiModelLayer2Artifacts,
  buildMultiModelShortlist,
  captureMultiModelDeepSession,
  captureMultiModelShallowSession,
  multiModelResultSessionKeys,
} from "../../dist/console/guidedRun/multiModelCampaign.js";

const target = {
  contextTokens: 65536,
  parallelism: 1,
  workloadKind: "kv-cache-fill",
  targetTokens: 60000,
  targetTokensProvenance: "guided-run-recommended",
  minimumObservedTokens: 59000,
  minimumObservedTokensProvenance: "guided-run-recommended",
  primaryKvProfile: "q8_0",
};

function shallowRow(model, modelPath, capabilityClass, id, evalTps = 20, overrides = {}) {
  return {
    id,
    label: id,
    model,
    variant: "Q4_K_M",
    model_path: modelPath,
    ok: true,
    eval_tps: evalTps,
    row_role: "candidate",
    workload_id: "baseline",
    workload_kind: "baseline",
    run_config_id: `${id}-config`,
    bench_session_id: "shallow-session",
    bench_session_started_at: "2026-07-14T10:00:00.000Z",
    target_context_tokens: 65536,
    target_parallelism: 1,
    target_primary_kv_profile: "q8_0",
    capability_class: capabilityClass,
    ...overrides,
  };
}

function stageFor(model = "Model A", modelPath = "C:\\models\\a.gguf", capabilityClass = "medium") {
  return {
    capabilityClass,
    candidate: {
      capabilityClass,
      model,
      variant: "Q4_K_M",
      modelPath,
      sourceRunConfigIds: ["shallow"],
      shallowResultIds: ["shallow"],
    },
    args: [],
    label: `optimize ${model}`,
  };
}

function observedRows(sessionId, startedAt, model, modelPath, runConfigId) {
  const common = {
    model,
    model_path: modelPath,
    variant: "Q4_K_M",
    ok: true,
    row_role: "candidate",
    run_config_id: runConfigId,
    bench_session_id: sessionId,
    bench_session_started_at: startedAt,
    requested_context_size: 65536,
    requested_parallel: 1,
    requested_gpu_layers: 32,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
    gguf_total_parameter_count: 9_000_000_000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
  };
  return [{
    ...common,
    id: `${runConfigId}-baseline`,
    label: `${runConfigId} baseline`,
    workload_id: "baseline",
    workload_kind: "baseline",
    eval_tps: 20,
  }, {
    ...common,
    id: `${runConfigId}-target`,
    label: `${runConfigId} target`,
    workload_id: "kv-cache-fill:60000",
    workload_kind: "kv-cache-fill",
    eval_tps: 18,
    workload_target_tokens: 60000,
    prompt_n: 60000,
    prompt_ms: 100000,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 12000,
    shared_peak_mib: 200,
  }];
}

function observedPolicyCandidate(rows, runConfigId, model) {
  return {
    runConfigId,
    model,
    capabilityTotalParams: 9_000_000_000,
    capabilitySource: "gguf-tensor-shapes",
    baseline: rows[0],
    workloads: { "kv-cache-fill:60000": rows[1] },
    inventoryStatusByWorkload: {
      baseline: "observed",
      "kv-cache-fill:60000": "observed",
    },
  };
}

const campaign = {
  target,
  evalFloorProfile: "fast-chat",
  evalFloorTps: 15,
  capabilityClassFilter: null,
};

test("shallow capture rejects historical-only results", () => {
  const historical = shallowRow(
    "Historical",
    "C:\\models\\historical.gguf",
    "small",
    "historical",
    20,
    {
      bench_session_id: "historical-session",
      bench_session_started_at: "2026-07-14T09:00:00.000Z",
    },
  );
  const existing = new Set(multiModelResultSessionKeys([historical]));

  const capture = captureMultiModelShallowSession([historical], existing);

  assert.equal(capture.status, "missing");
  assert.equal(capture.rows, null);
});

test("shallow capture returns exactly one new session", () => {
  const historical = shallowRow(
    "Historical",
    "C:\\models\\historical.gguf",
    "small",
    "historical",
    20,
    {
      bench_session_id: "historical-session",
      bench_session_started_at: "2026-07-14T09:00:00.000Z",
    },
  );
  const newRows = [
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "new-a"),
    shallowRow("Model B", "C:\\models\\b.gguf", "medium", "new-b"),
  ];
  const existing = new Set(multiModelResultSessionKeys([historical]));

  const capture = captureMultiModelShallowSession([historical, ...newRows], existing);

  assert.equal(capture.status, "captured");
  assert.equal(capture.benchSessionId, "shallow-session");
  assert.equal(capture.benchSessionStartedAt, "2026-07-14T10:00:00.000Z");
  assert.deepEqual(capture.rows.map((row) => row.id), ["new-a", "new-b"]);
});

test("shallow capture rejects multiple new sessions as ambiguous", () => {
  const first = shallowRow("Model A", "C:\\models\\a.gguf", "medium", "new-a");
  const second = shallowRow("Model B", "C:\\models\\b.gguf", "medium", "new-b", 20, {
    bench_session_id: "second-session",
    bench_session_started_at: "2026-07-14T10:01:00.000Z",
  });

  const capture = captureMultiModelShallowSession([first, second], new Set());

  assert.equal(capture.status, "ambiguous");
  assert.equal(capture.rows, null);
  assert.match(capture.issue, /2 new shallow result sessions/);
});

test("shallow grouping keeps every eligible exact model and never ranks within a capability class", () => {
  const decision = buildMultiModelShortlist([
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "a", 16),
    shallowRow("Model B", "C:\\models\\b.gguf", "medium", "b", 50),
    shallowRow("Model C", "C:\\models\\c.gguf", "large", "c", 22),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });

  assert.equal(decision.status, "ready");
  assert.deepEqual(decision.groups.map((group) => group.capabilityClass), ["medium", "large"]);
  assert.deepEqual(decision.groups[0].candidates.map((candidate) => candidate.model), ["Model A", "Model B"]);
});

test("shallow crawl floor excludes an unusable zero-throughput row", () => {
  const decision = buildMultiModelShortlist([
    shallowRow("Zero", "C:\\models\\zero.gguf", "micro", "zero", 0),
    shallowRow("Crawl", "C:\\models\\crawl.gguf", "micro", "crawl", 0.1),
  ], { evalFloorProfile: "crawl", evalFloorTps: 0, target });

  assert.equal(decision.status, "ready");
  assert.deepEqual(decision.groups[0].candidates.map((candidate) => candidate.model), ["Crawl"]);
});

test("shallow grouping accepts only a target-aligned linked fair control when the candidate was skipped", () => {
  const commonControl = {
    row_role: "fair_control",
    control_kind: "vanilla-matched",
    fair_control_target_id: "model-a-target",
  };
  const decision = buildMultiModelShortlist([
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "raw", 100, {
      row_role: "raw_control",
      control_kind: "vanilla",
      target_context_tokens: null,
      target_parallelism: null,
      target_primary_kv_profile: null,
      requested_context_size: null,
      requested_parallel: null,
      requested_cache_type_k: null,
      requested_cache_type_v: null,
    }),
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "partial", 30, {
      ...commonControl,
      target_context_tokens: null,
      target_parallelism: null,
      target_primary_kv_profile: null,
      requested_context_size: 65536,
      requested_parallel: null,
      requested_cache_type_k: null,
      requested_cache_type_v: null,
    }),
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "unlinked", 40, {
      ...commonControl,
      fair_control_target_id: null,
    }),
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "exact", 20, {
      ...commonControl,
      target_context_tokens: null,
      target_parallelism: null,
      target_primary_kv_profile: null,
      requested_context_size: 65536,
      requested_parallel: 1,
      requested_cache_type_k: "q8_0",
      requested_cache_type_v: "q8_0",
    }),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });

  assert.equal(decision.status, "ready");
  assert.deepEqual(decision.groups[0].candidates[0].shallowResultIds, ["exact"]);
});

test("shallow grouping uses platform-aware exact path and variant identities", () => {
  const windows = buildMultiModelShortlist([
    shallowRow("Model A", "C:\\Models\\A.gguf", "medium", "windows-a"),
    shallowRow("Model A", "c:/models/a.gguf", "medium", "windows-b"),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });
  assert.equal(windows.status, "ready");
  assert.equal(windows.groups[0].candidates.length, 1);
  assert.deepEqual(windows.groups[0].candidates[0].sourceRunConfigIds, [
    "windows-a-config",
    "windows-b-config",
  ]);

  const posix = buildMultiModelShortlist([
    shallowRow("Model A", "/models/A.gguf", "medium", "posix-upper"),
    shallowRow("Model A", "/models/a.gguf", "medium", "posix-lower"),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });
  assert.equal(posix.status, "ready");
  assert.equal(posix.groups[0].candidates.length, 2);
});

test("shallow grouping marks an eligible row with a missing variant as incomplete", () => {
  const decision = buildMultiModelShortlist([
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "complete"),
    shallowRow("Model B", "C:\\models\\b.gguf", "medium", "missing-variant", 20, { variant: " " }),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });
  assert.equal(decision.status, "incomplete");
  assert.equal(decision.reason, "incomplete_capability_coverage");
  assert.equal(decision.groups[0].candidates.length, 1);
  assert.match(decision.issues[0], /path, variant, or measured capability class/);
});
test("shallow grouping rejects a model whose candidate rows do not match the target identity", () => {
  const decision = buildMultiModelShortlist([
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "a", 20, { target_parallelism: 4 }),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });
  assert.equal(decision.status, "incomplete");
  assert.match(decision.issues[0], /no shallow baseline matches target context, parallelism, and KV profile/);
});

test("deep stages retain exact model paths and the complete target contract", () => {
  const shortlist = buildMultiModelShortlist([
    shallowRow("Model A", "C:\\models\\a.gguf", "medium", "a"),
  ], { evalFloorProfile: "fast-chat", evalFloorTps: 15, target });
  const [stage] = buildMultiModelDeepStages(shortlist, {
    modelFolder: "C:\\models",
    target,
    evalFloorProfile: "fast-chat",
    runs: 2,
    vramUsageWarningPct: null,
    limitedPlacementTargetPolicy: "fastest",
  });
  assert.equal(stage.args[stage.args.indexOf("-ModelPath") + 1], "C:\\models\\a.gguf");
  assert.equal(stage.args[stage.args.indexOf("-TargetParallelism") + 1], "1");
  assert.equal(stage.args[stage.args.indexOf("-TargetTokensProvenance") + 1], "guided-run-recommended");
  assert.equal(stage.args[stage.args.indexOf("-TargetMinimumObservedTokensProvenance") + 1], "guided-run-recommended");
  assert.equal(stage.args[stage.args.indexOf("-RecommendationCategory") + 1], "best-balanced-config");
  assert.ok(stage.args.includes("-FullSpeedCurve"));
  assert.equal(stage.args[stage.args.indexOf("-DownloadRetention") + 1], "keep-all");
  assert.equal(stage.args[stage.args.indexOf("-LimitedPlacementTargets") + 1], "fastest");
});

test("deep capture binds the new session to its canonical inventory-backed candidates", () => {
  const stage = stageFor();
  const rows = observedRows("deep-session", "2026-07-14T11:00:00.000Z", "Model A", stage.candidate.modelPath, "observed");
  const candidate = observedPolicyCandidate(rows, "observed", "Model A");
  const recommendation = {
    category: "best-balanced-config",
    session: {
      bench_session_id: "deep-session",
      bench_session_started_at: "2026-07-14T11:00:00.000Z",
      selection_mode: "guided-inventory",
    },
    candidates: [{ candidate }],
  };
  const capture = captureMultiModelDeepSession(rows, new Set(), stage, recommendation);
  assert.equal(capture.status, "captured");
  assert.equal(capture.session.policyCandidates[0].inventoryStatusByWorkload.baseline, "observed");
  assert.deepEqual(multiModelResultSessionKeys(rows).length, 1);
});

test("a planned missing placement remains in Layer 2 input and blocks a false class winner", () => {
  const stage = stageFor();
  const rows = observedRows("deep-session", "2026-07-14T11:00:00.000Z", "Model A", stage.candidate.modelPath, "observed");
  const observed = observedPolicyCandidate(rows, "observed", "Model A");
  const plannedMissing = {
    runConfigId: "planned-missing",
    model: "Model A",
    capabilityTotalParams: null,
    capabilitySource: null,
    baseline: null,
    workloads: { "kv-cache-fill:60000": null },
    inventoryStatusByWorkload: {
      baseline: "planned",
      "kv-cache-fill:60000": "planned",
    },
  };
  const artifacts = buildMultiModelLayer2Artifacts([{
    stage,
    benchSessionId: "deep-session",
    benchSessionStartedAt: "2026-07-14T11:00:00.000Z",
    rows,
    policyCandidates: [observed, plannedMissing],
  }], campaign);

  assert.equal(artifacts.input.candidates.length, 2);
  assert.equal(artifacts.input.candidates[1].inventoryStatusByWorkload.baseline, "planned");
  assert.equal(artifacts.input.candidates[1].capabilitySource, "gguf-tensor-shapes");
  assert.equal(artifacts.decision.groups[0].status, "no-winner");
  assert.equal(artifacts.decision.groups[0].reason, "incomplete_candidate_coverage");
});
