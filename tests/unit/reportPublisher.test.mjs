import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishReport, ReportPublisherError, clearCanonicalLayer2ReportArtifacts } from "../../dist/engine/results/reportPublisher.js";
import { buildReportRows } from "../../dist/engine/results/resultCore.js";
import { buildGuidedWinnerCandidatesFromRows } from "../../dist/engine/results/reportData.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "calibr-report-publisher-"));
  const resultsDir = join(root, "results");
  const runsDir = join(resultsDir, "runs");
  const session = { bench_session_id: "session-a", bench_session_started_at: "2026-07-27T12:00:00.000Z" };
  return { root, resultsDir, runsDir, session, cfg: { hardware: { vram_total_mib: 8192 }, wddm_detection: { shared_delta_confirm_mib: 500 } } };
}

function result(id, session, timestamp, extra = {}) {
  return { id, run_config_id: id, workload_id: "baseline", model: "Model", variant: "Q4", label: id, model_path: `C:\\models\\${id}.gguf`, ok: true, prompt_tps: 12, eval_tps: 8, timestamp, ...session, ...extra };
}

function reportData(path) {
  const html = readFileSync(path, "utf8");
  const match = /const DATA = (.*);\r?\nconst WINNERS/.exec(html);
  assert.ok(match, "report must embed DATA");
  return JSON.parse(match[1]);
}

test("publishes canonical outputs and an external V2 evidence bundle from an explicit session", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  mkdirSync(join(f.root, "bats"), { recursive: true });
  writeFileSync(join(f.root, "bats", "user-launcher.bat"), "user owned");
  writeFileSync(join(f.runsDir, "a.json"), JSON.stringify(result("a", f.session, "2026-07-27T12:01:00.000Z")));
  writeFileSync(join(f.runsDir, "old.json"), JSON.stringify(result("old", { bench_session_id: "old", bench_session_started_at: "2026-07-01T00:00:00.000Z" }, "2026-07-01T00:00:00.000Z")));
  const out = await publishReport({ ...f, archiveDir: join(f.root, "archive"), recommendationCategory: null, evalFloorProfile: null, now: new Date("2026-07-27T12:34:00.000Z") });
  assert.equal(out.launcherPublication, "not-published");
  for (const path of [out.reportPath, out.reportV2Path, out.recommendationPath]) assert.equal(existsSync(path), true);
  assert.match(readFileSync(out.reportV2Path, "utf8"), /session-a/);
  assert.match(readFileSync(out.reportPath, "utf8"), /2026-07-27/);
  assert.equal(JSON.parse(readFileSync(out.recommendationPath, "utf8")).reason, "recommendation_not_requested");
  assert.equal(readFileSync(join(f.root, "bats", "user-launcher.bat"), "utf8"), "user owned");
  assert.ok(out.archivePath && existsSync(join(out.archivePath, "manifest.json")));
  const manifest = JSON.parse(readFileSync(join(out.archivePath, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.files.map((file) => file.path).sort(), ["evidence/a.json", "recommendation.json", "report-v2.html"]);
  assert.ok(manifest.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)));
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.session.bench_session_id, f.session.bench_session_id);
  assert.deepEqual(manifest.run_identity.run_ids, ["a"]);
  assert.deepEqual(manifest.run_identity.run_config_ids, ["a"]);
  assert.match(manifest.created_at, /^2026-|^20\d\d-/);
  assert.equal(manifest.app.name, "calibr");
  assert.equal(manifest.app.package_version, "0.1.8");
  assert.deepEqual(manifest.files.map((file) => file.role).sort(), ["decision", "raw-result", "report"]);
});

test("external V2 evidence bundle includes the generated winning launcher", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  const modelPath = join(f.root, "model.gguf");
  writeFileSync(modelPath, "model");
  const identity = {
    run_config_id: "cfg",
    model_path: modelPath,
    requested_context_size: 65536,
    requested_parallel: 1,
    requested_gpu_layers: 99,
    requested_cache_type_k: "q8_0",
    requested_cache_type_v: "q8_0",
  };
  const baseline = result("cfg-baseline", f.session, "2026-07-27T12:01:00.000Z", {
    ...identity,
    workload_id: "baseline",
    workload_kind: "baseline",
    eval_tps: 20,
    extra_args: "--ctx-size 65536 --n-gpu-layers 99",
  });
  const target = result("cfg-target", f.session, "2026-07-27T12:02:00.000Z", {
    ...identity,
    workload_id: "kv-cache-fill:65000",
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 65000,
    prompt_n: 65000,
    prompt_ms: 100000,
    eval_tps: 18,
    vram_process_peak_mib: 7000,
    ram_used_peak_mib: 12000,
    shared_peak_mib: 200,
  });
  writeFileSync(join(f.runsDir, "baseline.json"), JSON.stringify(baseline));
  writeFileSync(join(f.runsDir, "target.json"), JSON.stringify(target));

  const out = await publishReport({
    ...f,
    cfg: { ...f.cfg, llama_server_exe: "llama-server" },
    archiveDir: join(f.root, "archive"),
    recommendationCategory: "right-sized",
    evalFloorProfile: "fast-chat",
    guidedWinnerPolicyInput: {
      category: "right-sized",
      constraints: {
        evalFloorTps: 15,
        evalFloorProfile: "fast-chat",
        evalFloorProvenance: "test",
        contextTokens: 65536,
        contextProvenance: "test",
        parallelism: 1,
        parallelismProvenance: "test",
        requiredWorkloads: [{
          id: "kv-cache-fill:65000",
          kind: "kv-cache-fill",
          targetTokens: 65000,
          provenance: "test",
          minimumObservedTokens: 64000,
          minimumObservedTokensProvenance: "test",
        }],
        rankingWorkloadId: "kv-cache-fill:65000",
        resourceConstraints: [],
      },
      candidates: [{
        runConfigId: "cfg",
        model: "Model",
        capabilityTotalParams: 9_000_000_000,
        capabilitySource: "gguf-tensor-shapes",
        baseline,
        workloads: { "kv-cache-fill:65000": target },
      }],
    },
  });

  assert.equal(out.launcherPublication, "published");
  const launcherName = process.platform === "win32" ? "recommended.bat" : "recommended.sh";
  assert.equal(existsSync(join(f.resultsDir, "current", "launchers", launcherName)), true);
  const manifest = JSON.parse(readFileSync(join(out.archivePath, "manifest.json"), "utf8"));
  const launcherEntry = manifest.files.find((entry) => entry.role === "launcher");
  assert.equal(launcherEntry?.path, `launchers/${launcherName}`);
  assert.equal(existsSync(join(out.archivePath, launcherEntry.path)), true);
});

test("V1 keeps bounded timelines only for the report session", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  const telemetry = Array.from({ length: 500 }, (_, index) => ({
    elapsed_ms: index,
    phase: "latency_eval",
    event_kind: "answer",
    vram_total_mib: 5000 + index,
    raw_blob: "x".repeat(1000),
  }));
  telemetry.splice(10, 0, { elapsed_ms: 10.5, phase: "load", raw_blob: "excluded" });
  writeFileSync(join(f.runsDir, "current.json"), JSON.stringify(result(
    "current",
    f.session,
    "2026-07-27T12:01:00.000Z",
    { runs: [{ run_index: 0, eval_tps: 8, telemetry }] },
  )));
  writeFileSync(join(f.runsDir, "historical.json"), JSON.stringify(result(
    "historical",
    { bench_session_id: "old", bench_session_started_at: "2026-07-01T00:00:00.000Z" },
    "2026-07-01T00:00:00.000Z",
    { runs: [{ run_index: 0, eval_tps: 7, telemetry }] },
  )));

  const out = await publishReport(f);
  const rows = reportData(out.reportPath);
  const current = rows.find((row) => row.id === "current");
  const historical = rows.find((row) => row.id === "historical");
  assert.deepEqual(historical.runs, []);
  assert.equal(current.runs.length, 1);
  assert.ok(current.runs[0].telemetry.length <= 241);
  assert.equal(current.runs[0].telemetry.at(-1).elapsed_ms, 499);
  assert.ok(current.runs[0].telemetry.every((sample) => sample.phase === "latency_eval"));
  assert.ok(current.runs[0].telemetry.every((sample) => !("raw_blob" in sample)));
  assert.ok(readFileSync(out.reportPath).length < 500_000);
});

test("keeps an explicitly requested older session after a newer duplicate result", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  const older = { bench_session_id: "older-session", bench_session_started_at: "2026-07-20T12:00:00.000Z" };
  const newer = { bench_session_id: "newer-session", bench_session_started_at: "2026-07-21T12:00:00.000Z" };
  const shared = { run_config_id: "shared", workload_id: "baseline", model_path: "C:\\models\\shared.gguf" };
  writeFileSync(join(f.runsDir, "older.json"), JSON.stringify(result("shared", older, "2026-07-20T12:01:00.000Z", { ...shared, label: "older-selected" })));
  writeFileSync(join(f.runsDir, "newer.json"), JSON.stringify(result("shared", newer, "2026-07-21T12:01:00.000Z", { ...shared, label: "newer-history" })));

  const out = await publishReport({ ...f, session: older });
  assert.deepEqual(reportData(out.reportPath).map((row) => row.label), ["newer-history"], "V1 keeps the historical dedupe contract");
  assert.deepEqual(reportData(out.reportV2Path).map((row) => row.label), ["older-selected"], "V2 uses the requested session before dedupe");
  assert.equal(JSON.parse(readFileSync(out.recommendationPath, "utf8")).session.bench_session_id, older.bench_session_id);
});

test("publishes a Layer 2 decision from two referenced deep sessions without collapsing to the latest", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  const constraints = {
    evalFloorTps: 15, evalFloorProfile: "fast-chat", evalFloorProvenance: "test",
    contextTokens: 65536, contextProvenance: "guided-run-explicit",
    parallelism: 1, parallelismProvenance: "guided-run-explicit",
    requiredWorkloads: [{ id: "kv-cache-fill:65000", kind: "kv-cache-fill", targetTokens: 65000, provenance: "guided-run-explicit", minimumObservedTokens: 64000, minimumObservedTokensProvenance: "guided-run-explicit" }],
    rankingWorkloadId: "kv-cache-fill:65000", resourceConstraints: [],
  };
  const deepRows = (name, session) => {
    const common = {
      run_config_id: `config-${name}`, model: name, model_path: `C:\\models\\${name}.gguf`, variant: "Q4_K_M", ok: true,
      requested_context_size: 65536, requested_parallel: 1, requested_gpu_layers: 99,
      requested_cache_type_k: "q8_0", requested_cache_type_v: "q8_0",
      gguf_total_parameter_count: 9_000_000_000, gguf_total_parameter_count_source: "gguf-tensor-shapes",
      target_fingerprint: `target-${name}`, llama_server_version: "b12345", benchmark_scope: "optimize-model",
      target_context_tokens: 65536, target_context_provenance: "guided-run-explicit",
      target_parallelism: 1, target_parallelism_provenance: "guided-run-explicit",
      target_workload_kind: "kv-cache-fill", target_tokens: 65000, target_tokens_provenance: "guided-run-explicit",
      target_minimum_observed_tokens: 64000, target_minimum_observed_tokens_provenance: "guided-run-explicit",
      target_primary_kv_profile: "q8_0", target_primary_kv_profile_provenance: "guided-run-explicit",
      placement_kv_profile: "q8_0", ...session,
    };
    return [
      { ...common, id: `${name}-baseline`, workload_id: "baseline", workload_kind: "baseline", eval_tps: 20 },
      { ...common, id: `${name}-fill`, workload_id: "kv-cache-fill:65000", workload_kind: "kv-cache-fill", workload_target_tokens: 65000, prompt_n: 65000, prompt_ms: 90000, eval_tps: 18, vram_process_peak_mib: 7000, ram_used_peak_mib: 11000, shared_peak_mib: 200 },
    ];
  };
  const firstSession = { bench_session_id: "deep-first", bench_session_started_at: "2026-07-20T10:00:00.000Z" };
  const secondSession = { bench_session_id: "deep-second", bench_session_started_at: "2026-07-21T10:00:00.000Z" };
  const unreferencedLaterSession = { bench_session_id: "deep-first-later", bench_session_started_at: "2026-07-22T10:00:00.000Z" };
  const first = buildReportRows(deepRows("first", firstSession), 8192);
  const second = buildReportRows(deepRows("second", secondSession), 8192);
  const unreferencedLater = buildReportRows(deepRows("first", unreferencedLaterSession), 8192);
  const candidates = [...buildGuidedWinnerCandidatesFromRows(first), ...buildGuidedWinnerCandidatesFromRows(second)];
  for (const candidate of candidates) candidate.inventoryStatusByWorkload = { baseline: "observed", "kv-cache-fill:65000": "observed" };
  for (const row of [...first, ...second]) writeFileSync(join(f.runsDir, `${row.id}.json`), JSON.stringify(row));
  for (const row of unreferencedLater) writeFileSync(join(f.runsDir, `unreferenced-${row.id}.json`), JSON.stringify(row));

  const out = await publishReport({
    ...f,
    guidedLayer2PolicyInput: { category: "best-balanced-model", constraints, candidates },
  });
  const reportV2 = reportData(out.reportV2Path);
  assert.deepEqual(reportV2.map((row) => row.id).sort(), ["first-baseline", "first-fill", "second-baseline", "second-fill"]);
  assert.deepEqual([...new Set(reportV2.map((row) => row.bench_session_id))].sort(), ["deep-first", "deep-second"]);
  const policy = JSON.parse(readFileSync(out.recommendationPath, "utf8"));
  assert.equal(policy.session.selection_mode, "guided-inventory");
  assert.equal(policy.session.bench_session_id, null);
  assert.equal(policy.session.bench_session_started_at, null);
});

test("rejects an absent explicit session and malformed result JSON", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  writeFileSync(join(f.runsDir, "a.json"), JSON.stringify(result("a", { bench_session_id: "other", bench_session_started_at: "x" }, "2026-07-27T12:01:00.000Z")));
  await assert.rejects(() => publishReport(f), ReportPublisherError);
  writeFileSync(join(f.runsDir, "bad.json"), "not-json");
  await assert.rejects(() => publishReport({ ...f, session: { bench_session_id: "other", bench_session_started_at: "x" } }), /Malformed benchmark result/);
});

test("migrates legacy family and quant rows without cumulatively archiving V1", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  const legacy = result("legacy", f.session, "2026-07-27T12:01:00.000Z", { model: null, variant: null, family: "Qwen-3.5-4B", quant: "Q4_K_M" });
  writeFileSync(join(f.runsDir, "legacy.json"), JSON.stringify(legacy));
  mkdirSync(join(f.root, "results", "current"), { recursive: true });
  writeFileSync(join(f.root, "results", "current", "report.html"), "previous report", "utf8");
  const out = await publishReport(f);
  const migrated = JSON.parse(readFileSync(join(f.runsDir, "legacy.json"), "utf8"));
  assert.equal(migrated.model, "Qwen-3.5-4B");
  assert.equal(migrated.variant, "Q4_K_M");
  assert.equal(migrated.series, "Qwen-3.5");
  assert.equal("family" in migrated, false);
  assert.equal("quant" in migrated, false);
  assert.equal(out.archivePath, null);
});

test("publishes a guided decision without replacing canonical report artifacts", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  writeFileSync(join(f.runsDir, "a.json"), JSON.stringify(result("a", f.session, "2026-07-27T12:01:00.000Z")));
  const decisionPath = join(f.root, "results", "decisions", "stage.json");
  const out = await publishReport({
    ...f,
    guidedDecisionOutputPath: decisionPath,
    guidedWinnerPolicyInput: { category: "right-sized", constraints: { evalFloorTps: 7, evalFloorProfile: "chat", evalFloorProvenance: "test", contextTokens: null, contextProvenance: null, parallelism: null, parallelismProvenance: null, requiredWorkloads: [], rankingWorkloadId: null }, candidates: [] },
  });
  assert.equal(out.guidedDecisionPath, decisionPath);
  assert.equal(existsSync(decisionPath), true);
  assert.equal(existsSync(join(f.root, "results", "current", "report.html")), false);
});

test("invalid Layer 2 input clears stale canonical artifacts and generated launchers", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(f.runsDir, { recursive: true });
  mkdirSync(join(f.root, "results", "current", "launchers"), { recursive: true });
  for (const name of ["report.html", "report-v2.html", "recommendation.json"]) writeFileSync(join(f.root, "results", "current", name), "stale");
  writeFileSync(join(f.root, "results", "current", "launchers", "recommended.bat"), "stale");
  writeFileSync(join(f.root, "results", "current", "launchers", "user-launcher.bat"), "user owned");
  await assert.rejects(() => publishReport({
    ...f,
    guidedLayer2PolicyInput: { category: "wrong", constraints: {}, candidates: [] },
  }), /Guided Layer 2 policy input category/);
  for (const name of ["report.html", "report-v2.html", "recommendation.json", join("launchers", "recommended.bat")]) {
    assert.equal(existsSync(join(f.root, "results", "current", name)), false);
  }
  assert.equal(readFileSync(join(f.root, "results", "current", "launchers", "user-launcher.bat"), "utf8"), "user owned");
});

test("Layer 2 cleanup helper is safe when artifacts are already absent", async (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual(await clearCanonicalLayer2ReportArtifacts(join(f.root, "results")), { removed: [
    join(f.root, "results", "current", "recommendation.json"), join(f.root, "results", "current", "report.html"), join(f.root, "results", "current", "report-v2.html"),
  ] });
});
