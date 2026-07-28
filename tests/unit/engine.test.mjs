import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dataDir = mkdtempSync(join(tmpdir(), "calibr-engine-"));
process.env.CALIBR_STATE_DIR = join(dataDir, "state");
process.env.CALIBR_CACHE_DIR = join(dataDir, "cache");
process.env.CALIBR_RESULTS_DIR = join(dataDir, "results");
process.env.CALIBR_LOG_DIR = join(dataDir, "log");

const engine = await import(`../../dist/console/api.js?cache=${Date.now()}`);
const { evaluateGuidedLayer2Policy } = await import("../../dist/engine/results/winnerPolicy.js");

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test("engine trace arguments redact local model paths", () => {
  assert.deepEqual(engine.redactEngineArgsForTrace([
    "all",
    "-ScanPath", String.raw`D:\calibr models`,
    "-ModelPath", String.raw`D:\calibr models\one.gguf`,
    "-ModelPathsJson", JSON.stringify([String.raw`D:\calibr models\one.gguf`]),
  ]), [
    "all",
    "-ScanPath", "<model_folder_dir>",
    "-ModelPath", "<model_file>",
    "-ModelPathsJson", "<model_files_json>",
  ]);
});
test("prefers report V2 and falls back to the established report", () => {
  rmSync(engine.CALIBR_REPORT_V2, { force: true });
  rmSync(engine.CALIBR_REPORT, { force: true });
  assert.equal(engine.preferredReportPath(), null);

  writeFileSync(engine.CALIBR_REPORT, "legacy");
  assert.equal(engine.preferredReportPath(), engine.CALIBR_REPORT);

  writeFileSync(engine.CALIBR_REPORT_V2, "v2");
  assert.equal(engine.preferredReportPath(), engine.CALIBR_REPORT_V2);

  rmSync(engine.CALIBR_REPORT_V2, { force: true });
  rmSync(engine.CALIBR_REPORT, { force: true });
});

test("download footprint separates total transfer from peak disk working-set", () => {
  assert.deepEqual(engine.downloadFootprintBytes([
    { size_bytes: 2_000_000_000 },
    { size_bytes: 5_000_000_000 },
    { size_bytes: 3_000_000_000 },
  ]), {
    totalBytes: 10_000_000_000,
    maxFileBytes: 5_000_000_000,
  });
});

test("llama.cpp build input accepts current five-digit build tags", () => {
  assert.equal(engine.normalizeLlamaBuildInput("10103"), "b10103");
  assert.equal(engine.normalizeLlamaBuildInput("b10103"), "b10103");
});

test("config reads fail closed for malformed existing files", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-config-read-"));
  try {
    const missing = join(root, "missing.json");
    const malformed = join(root, "malformed.json");
    const nonObject = join(root, "array.json");
    writeFileSync(malformed, "{\"broken\":");
    writeFileSync(nonObject, "[]");

    assert.deepEqual(engine.readConfigJson(missing, true), {});
    assert.throws(() => engine.readConfigJson(missing), /Config file not found/);
    assert.throws(() => engine.readConfigJson(malformed, true), /Invalid JSON in config file/);
    assert.throws(() => engine.readConfigJson(nonObject, true), /must contain one JSON object/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("catalog download plan counts only missing or mismatched files as transfer", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-download-plan-"));
  try {
    mkdirSync(join(root, "cached"), { recursive: true });
    mkdirSync(join(root, "wrong"), { recursive: true });
    writeFileSync(join(root, "cached", "ok.gguf"), Buffer.alloc(10));
    writeFileSync(join(root, "wrong", "bad.gguf"), Buffer.alloc(3));
    assert.deepEqual(engine.catalogDownloadPlanBytes([
      { id: "cached", target_dir: "cached", hf_file: "ok.gguf", size_bytes: 10 },
      { id: "wrong", target_dir: "wrong", hf_file: "bad.gguf", size_bytes: 20 },
      { id: "missing", target_dir: "missing", hf_file: "new.gguf", size_bytes: 30 },
    ], root), {
      totalBytes: 50,
      maxFileBytes: 30,
      cachedCount: 1,
      toDownload: 2,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("list/delete cached llama.cpp builds under CALIBR_CACHE_DIR", () => {
  const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const flavorDir = join(dataDir, "cache", "llama", "b9360", "vulkan");
  mkdirSync(flavorDir, { recursive: true });
  const server = join(flavorDir, binName);
  writeFileSync(server, "stub");

  const archiveDir = join(dataDir, "cache", "llama", "archives", "b0000");
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(join(archiveDir, binName), "ignored");

  const builds = engine.listCachedLlamaBuilds();
  assert.equal(builds.length, 1);
  assert.equal(builds[0].tag, "b9360");
  assert.equal(builds[0].flavor, "vulkan");
  assert.equal(builds[0].path, server);

  engine.deleteCachedLlamaBuild(builds[0]);
  assert.equal(existsSync(flavorDir), false);
});

test("traceAction writes JSONL and human log with redacted paths", () => {
  engine.traceSessionStart();
  engine.traceAction({
    flow: "guided run",
    action: "llama.cpp download",
    status: "selected",
    message: "guided run > llama.cpp > download selected (latest)",
    details: { build: "latest", path: join(dataDir, "cache", "llama", "b9360") },
  });

  assert.equal(existsSync(engine.CALIBR_ACTION_TRACE), true);
  const lines = readFileSync(engine.CALIBR_ACTION_TRACE, "utf8").trim().split(/\r?\n/);
  const entry = JSON.parse(lines.at(-1));
  assert.equal(entry.source, "cli");
  assert.equal(entry.flow, "guided run");
  assert.equal(entry.action, "llama.cpp download");
  assert.equal(entry.status, "selected");
  assert.equal(entry.details.build, "latest");
  assert.equal(entry.details.path, join("<CALIBR_CACHE_DIR>", "llama", "b9360"));

  assert.equal(existsSync(engine.CALIBR_ACTION_TRACE_LOG), true);
  const human = readFileSync(engine.CALIBR_ACTION_TRACE_LOG, "utf8");
  assert.match(human, /SESSION /);
  assert.match(human, /TIME\s+\| SOURCE\s+\| FLOW/);
  assert.match(human, /guided run/);
  assert.match(human, /llama\.cpp download/);
  assert.match(human, /<CALIBR_CACHE_DIR>/);
  assert.doesNotMatch(human, new RegExp(dataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("listBenchmarkLogs excludes action traces and exposes per-config run counts", () => {
  mkdirSync(engine.CALIBR_LOGS_DIR, { recursive: true });
  writeFileSync(join(engine.CALIBR_LOGS_DIR, "config-a.log"),
    "===== RUN 0 =====\nfirst\n===== RUN 1 =====\nsecond\n");
  writeFileSync(join(engine.CALIBR_LOGS_DIR, "campaign.out.log"), "campaign output\n");
  writeFileSync(join(engine.CALIBR_LOGS_DIR, "action-trace.log"), "trace\n");

  const logs = engine.listBenchmarkLogs();
  const config = logs.find((entry) => entry.name === "config-a.log");
  assert.equal(config.runCount, 2);
  assert.equal(config.kind, "config");
  assert.equal(config.configId, "config-a");
  assert.equal(logs.some((entry) => entry.name === "action-trace.log"), false);
  assert.deepEqual(engine.readBenchmarkLogTail(config.path, 2), ["===== RUN 1 =====", "second"]);
});

test("groupByModel marks only the precomputed global recommendation", () => {
  const rows = [
    {
      id: "small-fast",
      model: "Qwen",
      variant: "Q4",
      ok: true,
      eval_tps: 100,
      shared_peak_mib: 0,
      vram_peak_mib: 2400,
      extra_args: "--ctx-size 16384",
    },
    {
      id: "large-near",
      model: "Qwen",
      variant: "Q4",
      ok: true,
      eval_tps: 97,
      shared_peak_mib: 0,
      vram_peak_mib: 2600,
      extra_args: "--ctx-size 65536",
    },
  ];
  const groups = engine.groupByModel(rows, {
    status: "winner",
    category: "fastest-usable-eval",
    winner: { candidate: { runConfigId: "large-near", baseline: { id: "large-near" } } },
  });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].winner.id, "large-near");
  assert.equal(groups[0].reference.id, "small-fast");
});

test("groupByModel keeps diagnostic references without inventing a per-model winner", () => {
  const groups = engine.groupByModel([
    {
      id: "vanilla",
      model: "Gemma",
      series: "Gemma-4",
      variant: "Q4",
      ok: true,
      eval_tps: 56,
      control_kind: "vanilla",
      workload_kind: "baseline",
    },
    {
      id: "prefill",
      model: "Gemma",
      series: "Gemma-4",
      variant: "Q4",
      ok: true,
      eval_tps: 22,
      workload_kind: "prefill",
      prefill_target_tokens: 117964,
    },
  ], { status: "no-winner", reason: "invalid_constraints" });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].winner, null);
  assert.equal(groups[0].reference.id, "vanilla");
  assert.equal(groups[0].series, "Gemma-4");
});

test("groupByModel separates exact path variants and preserves legacy name grouping", () => {
  const row = (id, modelPath, variant = "Q8_0") => ({
    id,
    model: "same-display",
    model_path: modelPath,
    variant,
    ok: true,
    eval_tps: 20,
  });
  const groups = engine.groupByModel([
    row("posix-upper", "/models/A.gguf"),
    row("posix-lower", "/models/a.gguf"),
    row("windows-upper", "C:\\Models\\A.gguf"),
    row("windows-lower", "c:/models/a.gguf"),
    row("windows-q4", "c:/models/a.gguf", "Q4_K_M"),
    row("legacy-a", null),
    row("legacy-b", null),
  ], { status: "no-winner", reason: "test" });

  assert.equal(groups.length, 5);
  assert.equal(groups.find((group) => group.configs.some((item) => item.id === "windows-upper"))?.configs.length, 2);
  assert.equal(groups.find((group) => group.configs.some((item) => item.id === "legacy-a"))?.configs.length, 2);
  assert.notEqual(
    groups.find((group) => group.configs.some((item) => item.id === "posix-upper"))?.identityKey,
    groups.find((group) => group.configs.some((item) => item.id === "posix-lower"))?.identityKey,
  );
  assert.notEqual(
    groups.find((group) => group.configs.some((item) => item.id === "windows-upper"))?.identityKey,
    groups.find((group) => group.configs.some((item) => item.id === "windows-q4"))?.identityKey,
  );
});
test("material shared allocation is distinct from corroborated pressure", () => {
  assert.equal(engine.classifyResult({ ok:true, shared_peak_mib:500 }, 500), "shared");
  assert.equal(engine.classifyResult({ ok:true, shared_peak_mib:1200, residency:"spill-risk" }, 500), "pressure");
  assert.equal(engine.classifyResult({ ok:true, shared_peak_mib:200, kv_pressure:"paging-correlated" }, 500), "correlated");
});

test("recommendation-not-requested does not require winner provenance", () => {
  const decision = engine.validateRecommendationSession({
    status: "not-evaluated",
    reason: "recommendation_not_requested",
    category: null,
    winner: null,
  }, []);
  assert.equal(decision.status, "not-evaluated");
  assert.equal(decision.reason, "recommendation_not_requested");
});

test("persisted recommendation is accepted only for the latest benchmark session", () => {
  const results = [
    { id:"old", model:"M", label:"old", variant:"Q8", ok:true, bench_session_id:"s1", bench_session_started_at:"2026-07-13T10:00:00.000Z" },
    { id:"new", model:"M", label:"new", variant:"Q8", ok:true, bench_session_id:"s2", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
  ];
  const decision = {
    status:"winner", reason:"winner_selected",
    session:{ bench_session_id:"s2", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
    winner:{ candidate:{ runConfigId:"new", baseline:results[1] } },
  };
  assert.equal(engine.validateRecommendationSession(decision, results).status, "winner");
  const stale = engine.validateRecommendationSession({
    ...decision,
    session:{ bench_session_id:"s1", bench_session_started_at:"2026-07-13T10:00:00.000Z" },
  }, results);
  assert.equal(stale.status, "no-winner");
  assert.equal(stale.reason, "recommendation_session_mismatch");
  assert.equal(stale.winner, null);
});

test("inventory-scoped recommendation accepts its exact measured session even when another timestamp is later", () => {
  const results = [
    { id:"target", run_config_id:"target", model:"M", ok:true, bench_session_id:"s1", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
    { id:"imported", model:"X", ok:true, bench_session_id:"future", bench_session_started_at:"2027-01-01T00:00:00.000Z" },
  ];
  const decision = {
    status:"winner", reason:"winner_selected",
    session:{
      bench_session_id:"s1",
      bench_session_started_at:"2026-07-14T10:00:00.000Z",
      selection_mode:"guided-inventory",
    },
    winner:{ candidate:{ runConfigId:"target", baseline:results[0] } },
  };
  assert.equal(engine.validateRecommendationSession(decision, results).status, "winner");
  assert.equal(engine.validateRecommendationSession(decision, results.slice(1)).reason, "recommendation_session_mismatch");
  assert.equal(engine.validateRecommendationSession(decision, [
    { id:"unrelated", model:"M", ok:true, bench_session_id:"s1", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
    results[1],
  ]).reason, "recommendation_session_mismatch");
});

test("inventory-scoped recommendation requires every balanced frontier candidate to remain linked", () => {
  const session = {
    bench_session_id:"s1",
    bench_session_started_at:"2026-07-14T10:00:00.000Z",
    selection_mode:"guided-inventory",
  };
  const rows = [
    { id:"baseline-a", run_config_id:"placement-a", model:"M", ok:true, ...session },
    { id:"target-a", run_config_id:"placement-a", model:"M", ok:true, ...session },
    { id:"baseline-b", run_config_id:"placement-b", model:"M", ok:true, ...session },
    { id:"target-b", run_config_id:"placement-b", model:"M", ok:true, ...session },
    { id:"baseline-c", run_config_id:"placement-c", model:"M", ok:true, ...session },
    { id:"target-c", run_config_id:"placement-c", model:"M", ok:false, ...session },
  ];
  const decision = {
    status:"no-winner",
    reason:"ambiguous_balanced_tradeoff",
    category:"best-balanced-config",
    session,
    winner:null,
    candidates:[
      { candidate:{ runConfigId:"placement-a", baseline:{ id:"baseline-a" }, workloads:{ target:{ id:"target-a" } } } },
      { candidate:{ runConfigId:"placement-b", baseline:{ id:"baseline-b" }, workloads:{ target:{ id:"target-b" } } } },
      { candidate:{ runConfigId:"placement-c", baseline:{ id:"baseline-c" }, workloads:{ target:{ id:"target-c" } } } },
    ],
    balancedFrontier:[
      { candidate:{ runConfigId:"placement-a", baseline:{ id:"baseline-a" }, workloads:{ target:{ id:"target-a" } } } },
      { candidate:{ runConfigId:"placement-b", baseline:{ id:"baseline-b" }, workloads:{ target:{ id:"target-b" } } } },
    ],
  };

  assert.equal(engine.validateRecommendationSession(decision, rows), decision);
  assert.equal(
    engine.validateRecommendationSession(decision, rows.filter(row => row.id !== "target-a")).reason,
    "recommendation_session_mismatch",
  );
  assert.equal(
    engine.validateRecommendationSession(decision, [
      ...rows.filter(row => row.id !== "baseline-b"),
      { ...rows.find(row => row.id === "baseline-b"), run_config_id:"different-placement" },
    ]).reason,
    "recommendation_session_mismatch",
  );
  assert.equal(
    engine.validateRecommendationSession(decision, rows.filter(row => row.id !== "target-c")).reason,
    "recommendation_session_mismatch",
  );
});

test("persisted recommendation without session provenance is rejected", () => {
  const decision = engine.validateRecommendationSession(
    { status:"winner", reason:"winner_selected", winner:{ candidate:{ runConfigId:"x" } } },
    [{ id:"x", model:"M", label:"x", variant:"Q8", ok:true, bench_session_id:"s", bench_session_started_at:"2026-07-14T10:00:00.000Z" }],
  );
  assert.equal(decision.status, "no-winner");
  assert.equal(decision.reason, "recommendation_session_provenance_missing");
});

test("mixed or missing IDs in the latest timestamp invalidate session provenance", () => {
  const decision = {
    status:"winner", reason:"winner_selected",
    session:{ bench_session_id:"s2", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
    winner:{ candidate:{ runConfigId:"new" } },
  };
  const mixed = engine.validateRecommendationSession(decision, [
    { id:"a", bench_session_id:"s2", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
    { id:"b", bench_session_id:"s3", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
  ]);
  assert.equal(mixed.status, "no-winner");
  assert.equal(mixed.reason, "latest_session_provenance_missing");

  const missing = engine.validateRecommendationSession(decision, [
    { id:"a", bench_session_id:"s2", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
    { id:"b", bench_session_started_at:"2026-07-14T10:00:00.000Z" },
  ]);
  assert.equal(missing.status, "no-winner");
  assert.equal(missing.reason, "latest_session_provenance_missing");
});
test("Layer 2 recommendation provenance follows exact rows across deep sessions", () => {
  const constraints = {
    evalFloorTps: 15,
    evalFloorProfile: "fast-chat",
    evalFloorProvenance: "maintainer-approved-v1-absolute-constraint",
    contextTokens: 65536,
    contextProvenance: "guided-run-explicit",
    parallelism: 1,
    parallelismProvenance: "guided-run-explicit",
    requiredWorkloads: [{
      id: "target-fill",
      kind: "kv-fill",
      targetTokens: 65000,
      provenance: "guided-run-explicit",
      minimumObservedTokens: 64000,
      minimumObservedTokensProvenance: "guided-run-explicit",
    }],
    rankingWorkloadId: "target-fill",
    resourceConstraints: [],
  };
  const makeCandidate = (model, sessionId, startedAt, axes) => {
    const key = model.toLowerCase();
    const runConfigId = "config-" + key;
    const modelPath = "C:/models/" + key + "-q8.gguf";
    const fingerprint = "fingerprint-" + key;
    const common = {
      run_config_id: runConfigId,
      model,
      variant: "Q8_0",
      model_path: modelPath,
      requested_context_size: 65536,
      requested_parallel: 1,
      requested_gpu_layers: 99,
      requested_cache_type_k: "q8_0",
      requested_cache_type_v: "q8_0",
      gguf_total_parameter_count: model === "A" ? 8_000_000_000 : 12_000_000_000,
      gguf_total_parameter_count_source: "gguf-tensor-shapes",
      bench_session_id: sessionId,
      bench_session_started_at: startedAt,
      target_fingerprint: fingerprint,
      llama_server_version: "b12345",
      benchmark_scope: "optimize-model",
      target_context_tokens: 65536,
      target_parallelism: 1,
      target_workload_kind: "kv-fill",
      target_tokens: 65000,
      target_minimum_observed_tokens: 64000,
      target_primary_kv_profile: "q8_0",
      placement_kv_profile: "q8_0",
    };
    const baseline = {
      ...common,
      id: "baseline-" + key,
      workload_id: "baseline",
      workload_kind: "baseline",
      ok: true,
      eval_tps: 20,
    };
    const target = {
      ...common,
      id: "target-" + key,
      workload_id: "target-fill",
      workload_kind: "kv-fill",
      ok: true,
      eval_tps: axes.eval,
      kv_fill_target_tokens: 65000,
      kv_fill_cached_tokens: 65000,
      kv_fill_ms: axes.fill,
      vram_process_peak_mib: axes.vram,
      ram_used_peak_mib: axes.ram,
      shared_peak_mib: axes.shared,
    };
    return {
      candidate: {
        runConfigId,
        model,
        capabilityTotalParams: common.gguf_total_parameter_count,
        capabilitySource: "gguf-tensor-shapes",
        baseline,
        workloads: { "target-fill": target },
        inventoryStatusByWorkload: { baseline: "observed", "target-fill": "observed" },
      },
      rows: [baseline, target],
    };
  };
  const a = makeCandidate("A", "deep-a", "2026-07-14T10:00:00.000Z", {
    eval: 28, fill: 110000, vram: 7600, ram: 13000, shared: 600,
  });
  const b = makeCandidate("B", "deep-b", "2026-07-14T11:00:00.000Z", {
    eval: 18, fill: 80000, vram: 6000, ram: 10000, shared: 200,
  });
  const rows = [...a.rows, ...b.rows];
  const decision = evaluateGuidedLayer2Policy({
    category: "best-balanced-model",
    constraints,
    candidates: [a.candidate, b.candidate],
  });

  assert.equal(engine.validateRecommendationSession(decision, rows), decision);
  const windowsAliasRows = rows.map((row) => ({
    ...row,
    model_path: row.model_path.replaceAll("/", "\\").toUpperCase(),
    variant: row.variant.toLowerCase(),
  }));
  assert.equal(engine.validateRecommendationSession(decision, windowsAliasRows), decision);
  const missing = engine.validateRecommendationSession(
    decision,
    rows.filter((row) => row.id !== "target-b"),
  );
  assert.equal(missing.status, "invalid");
  assert.equal(missing.reason, "recommendation_candidate_provenance_mismatch");

  const incompleteBundle = structuredClone(decision);
  incompleteBundle.groups[0].modelFrontiers[1].candidateCount = 2;
  assert.equal(
    engine.validateRecommendationSession(incompleteBundle, rows).reason,
    "recommendation_candidate_provenance_mismatch",
  );

  const sameIdsNewSession = rows.map((row) => ({
    ...row,
    bench_session_id: row.bench_session_id + "-new",
    bench_session_started_at: "2026-07-15T10:00:00.000Z",
  }));
  assert.equal(
    engine.validateRecommendationSession(decision, sameIdsNewSession).reason,
    "recommendation_candidate_provenance_mismatch",
  );

  for (const [field, value] of [
    ["llama_server_version", "b99999"],
    ["target_fingerprint", "different-target"],
    ["model_path", "C:/models/replaced.gguf"],
    ["workload_id", "another-target"],
    ["eval_tps", 19.5],
  ]) {
    const changed = rows.map((row) => row.id === "target-b" ? { ...row, [field]: value } : row);
    assert.equal(
      engine.validateRecommendationSession(decision, changed).reason,
      "recommendation_candidate_provenance_mismatch",
      field,
    );
  }
});
