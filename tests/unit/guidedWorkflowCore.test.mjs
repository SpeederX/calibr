import { test } from "node:test";
import assert from "node:assert/strict";
import { formatGuidedWorkflowEvent, runGuidedWorkflow } from "../../dist/engine/workflow/guidedWorkflowCore.js";

function options(overrides = {}) {
  return {
    command: "all", configPath: null, nonInteractive: true, dryRun: false, force: false,
    model: null, modelPath: null, modelPaths: [], scanPaths: [], excludePatterns: [],
    contextSizes: [], workloadSweep: "baseline", benchmarkScope: "baseline",
    target: {
      contextTokens: 0, contextProvenance: "", parallelism: 0, parallelismProvenance: "",
      workloadKind: null, tokens: 0, tokensProvenance: "", minimumObservedTokens: 0,
      minimumObservedTokensProvenance: "", primaryKvProfile: null, primaryKvProfileProvenance: "",
    },
    llamaServer: null, autoFetchLlama: false, llamaCppBuild: null, fetchCatalog: false,
    catalogIds: [], destination: null, preset: null, minimalPolling: false,
    recommendationCategory: null, evalFloorProfile: null, contextFloor: null,
    contextFloorTokens: 0, guidedLayer2PolicyInputPath: null, guidedDecisionOutputPath: null,
    fullSpeedCurve: false, vramUsageWarningPct: -1, runs: 0, downloadRetention: "cleanup",
    ...overrides,
  };
}

function harness(overrides = {}) {
  const calls = [];
  const events = [];
  const plan = [{ id: "baseline", label: "baseline" }];
  const deps = {
    async ensureReady() { calls.push("ready"); return { cfg: {}, llamaServer: "llama-server", backend: "cuda" }; },
    async createSession() { calls.push("session"); return { bench_session_id: "abc", bench_session_started_at: "2026-07-27T00:00:00.000Z", llama_server_version: "b9999" }; },
    async loadRerunRow(id) { calls.push(`load-rerun:${id}`); return { id, label: `rerun ${id}` }; },
    async discoverLocal() { calls.push("discover"); return { rows: [{ model: "A" }] }; },
    async resolveCatalogEntries() { calls.push("resolve"); return []; },
    async prepareCatalogEntry(entry) { calls.push(`prepare:${entry.id}`); return { entry, catalog: { rows: [{ model: entry.id }] } }; },
    async plan() { calls.push("plan"); return plan; },
    async execute(rows) { calls.push(`execute:${rows.map(row => row.id).join(",")}`); return { ok: true, aborted: false, resultCount: rows.length, evidence: {} }; },
    async selectDiagnostics() { calls.push("diagnostics"); return [{ id: "kv", label: "kv" }]; },
    async completeCatalogEntry(prepared) { calls.push(`complete:${prepared.entry.id}`); },
    async hasSessionResults() { calls.push("has-results"); return true; },
    async publish() { calls.push("publish"); return { reportV2Path: "D:\\data\\report-v2.html" }; },
    async publishExisting() { calls.push("publish-existing"); return { reportV2Path: "D:\\data\\report-v2.html" }; },
    emit(event) { events.push(event); },
    ...overrides,
  };
  return { deps, calls, events };
}

test("local workflow preserves discover -> plan -> bench -> report ordering", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options(), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls, ["ready", "discover", "plan", "session", "execute:baseline", "has-results", "publish"]);
  assert.equal(result.plannedRows, 1);
  assert.equal(result.executedRows, 1);
  assert.equal(formatGuidedWorkflowEvent(h.events.at(-1)), "Report: D:\\data\\report-v2.html");
});

test("unsupported backends fail explicitly before discovery, planning, or benchmark execution", async () => {
  for (const backend of ["vulkan", "metal", "cpu", "unknown"]) {
    const h = harness({
      async ensureReady() {
        h.calls.push("ready");
        return { cfg: {}, llamaServer: "llama-server", backend };
      },
    });
    const result = await runGuidedWorkflow(options(), h.deps);
    assert.equal(result.status, "failed");
    assert.match(result.error, /Platform\/backend not supported by Guided Run/);
    assert.match(result.error, new RegExp(`detected '${backend}'`));
    assert.deepEqual(h.calls, ["ready"]);
  }
});

test("result rerun loads and executes exactly one stored row without discovery, planning, diagnostics, or report", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({
    command: "rerun",
    rerunId: "row-1",
    force: true,
    workloadSweep: "kv-cache-fill",
  }), h.deps);
  assert.equal(result.status, "completed");
  assert.equal(result.plannedRows, 1);
  assert.equal(result.executedRows, 1);
  assert.deepEqual(h.calls, [
    "ready",
    "load-rerun:row-1",
    "session",
    "execute:row-1",
  ]);
  assert.equal(h.calls.includes("publish"), false);
});

test("dry-run result rerun resolves the stored row but performs no benchmark write", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({
    command: "rerun",
    rerunId: "row-1",
    dryRun: true,
  }), h.deps);
  assert.equal(result.status, "completed");
  assert.equal(result.plannedRows, 1);
  assert.equal(result.executedRows, 0);
  assert.deepEqual(h.calls, ["ready", "load-rerun:row-1"]);
});

test("load-curve workflow keeps the current explicit diagnostic selector as a second pass", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({ workloadSweep: "all", benchmarkScope: "exhaustive" }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls.filter(call => call.startsWith("execute")), ["execute:baseline", "execute:kv"]);
  assert.ok(h.calls.indexOf("diagnostics") > h.calls.indexOf("execute:baseline"));
  assert.ok(h.calls.indexOf("diagnostics") < h.calls.indexOf("execute:kv"));
});

test("explicit depth validation reuses shallow rows but forces a fresh resident diagnostic", async () => {
  const forceByPhase = [];
  const h = harness({
    async selectDiagnostics() {
      h.calls.push("diagnostics");
      return [{ id: "resident", label: "resident", workload_mode: "resident-context" }];
    },
    async execute(rows, _runtime, _session, runOptions) {
      h.calls.push(`execute:${rows.map((row) => row.id).join(",")}`);
      forceByPhase.push({ ids: rows.map((row) => row.id), force: runOptions.force });
      return { ok: true, aborted: false, resultCount: rows.length };
    },
  });
  const result = await runGuidedWorkflow(options({
    workloadSweep: "kv-cache-fill",
    benchmarkScope: "exhaustive",
    deepContextValidation: true,
    continueSessionId: "abc",
  }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(forceByPhase, [
    { ids: ["baseline"], force: false },
    { ids: ["resident"], force: true },
  ]);
});

test("limited diagnostic retry keeps source bundles intact and stops after the first complete slower bundle", async () => {
  const diagnostics = [
    { id: "safe-target", label: "safe target", workload_kind: "kv-cache-fill", target_selection_kind: "safe-placement", target_selection_source_id: "safe" },
    { id: "fast-target", label: "fast target", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 1, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "fast" },
    { id: "slower-target", label: "slower target", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 2, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "slower" },
    { id: "never-target", label: "never target", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 3, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "never" },
  ];
  const h = harness({
    async selectDiagnostics() { h.calls.push("diagnostics"); return diagnostics; },
    async execute(rows) {
      const ids = rows.map((row) => row.id).join(",");
      h.calls.push(`execute:${ids}`);
      if (ids === "baseline") return { ok: true, aborted: false, resultCount: 1 };
      return {
        ok: true, aborted: false, resultCount: rows.length,
        requiredRowsSucceeded: ids.startsWith("slower-"),
      };
    },
  });
  const result = await runGuidedWorkflow(options({ workloadSweep: "kv-cache-fill", benchmarkScope: "exhaustive" }), h.deps);
  assert.equal(result.status, "completed");
  assert.equal(result.plannedRows, 5);
  assert.equal(result.executedRows, 4);
  assert.deepEqual(h.calls.filter((call) => call.startsWith("execute:")), [
    "execute:baseline",
    "execute:safe-target",
    "execute:fast-target",
    "execute:slower-target",
  ]);
});

test("catalog execution uses the same limited diagnostic retry helper", async () => {
  const h = harness({
    async resolveCatalogEntries() { h.calls.push("resolve"); return [{ id: "a" }]; },
    async selectDiagnostics() {
      h.calls.push("diagnostics");
      return [
        { id: "first-target", label: "first", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 1, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "first" },
        { id: "second-target", label: "second", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 2, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "second" },
      ];
    },
    async execute(rows) {
      const ids = rows.map((row) => row.id).join(",");
      h.calls.push(`execute:${ids}`);
      return { ok: true, aborted: false, resultCount: rows.length, requiredRowsSucceeded: ids.startsWith("second-") };
    },
  });
  const result = await runGuidedWorkflow(options({ fetchCatalog: true, workloadSweep: "kv-cache-fill", benchmarkScope: "exhaustive" }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls.filter((call) => call.startsWith("execute:")), [
    "execute:baseline",
    "execute:first-target",
    "execute:second-target",
  ]);
  assert.equal(h.calls.includes("complete:a"), true);
});

test("limited retry stops independently for each model path", async () => {
  const diagnostics = [
    { id: "a-target", label: "A", model_path: "C:/a.gguf", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 1, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "a" },
    { id: "b-target", label: "B", model_path: "C:/b.gguf", workload_kind: "kv-cache-fill", target_selection_kind: "limited-placement", target_selection_rank: 1, limited_placement_target_policy: "fastest-with-slower-retry", target_selection_source_id: "b" },
  ];
  const h = harness({
    async selectDiagnostics() { h.calls.push("diagnostics"); return diagnostics; },
    async execute(rows) {
      const ids = rows.map((row) => row.id).join(",");
      h.calls.push(`execute:${ids}`);
      if (ids === "baseline") return { ok: true, aborted: false, resultCount: 1 };
      return { ok: true, aborted: false, resultCount: rows.length, requiredRowsSucceeded: ids.startsWith("a-") || ids.startsWith("b-") };
    },
  });
  const result = await runGuidedWorkflow(options({ workloadSweep: "kv-cache-fill", benchmarkScope: "exhaustive" }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls.filter((call) => call.startsWith("execute:")), [
    "execute:baseline",
    "execute:a-target",
    "execute:b-target",
  ]);
});

test("dry-run stops after local planning without creating a session, executing, or publishing", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({ dryRun: true }), h.deps);
  assert.equal(result.status, "completed");
  assert.equal(result.plannedRows, 1);
  assert.equal(result.executedRows, 0);
  assert.deepEqual(h.calls, ["ready", "discover", "plan"]);
  assert.match(h.events.at(-1).message, /Dry run complete/);
});

test("catalog workflow interleaves prepare, plan, and execution and keeps one session", async () => {
  let tick = 100;
  const h = harness({
    async resolveCatalogEntries() { h.calls.push("resolve"); return [{ id: "a" }, { id: "b" }]; },
    nowMs() { tick += 10; return tick; },
  });
  const result = await runGuidedWorkflow(options({ fetchCatalog: true }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls, [
    "ready", "resolve",
    "prepare:a", "plan", "session", "execute:baseline", "complete:a",
    "prepare:b", "plan", "execute:baseline", "complete:b",
    "has-results", "publish",
  ]);
  assert.equal(h.calls.filter(call => call === "session").length, 1);
  assert.deepEqual(
    h.events.filter(event => event.kind.startsWith("sample")).map(formatGuidedWorkflowEvent),
    ["[sample 1/2] a", "[sample-done 1/2] a elapsed_ms=10", "[sample 2/2] b", "[sample-done 2/2] b elapsed_ms=10"],
  );
});

test("catalog dry-run plans each resolved entry but skips execution, publication, and retention completion", async () => {
  const h = harness({
    async resolveCatalogEntries() { h.calls.push("resolve"); return [{ id: "a" }, { id: "b" }]; },
  });
  const result = await runGuidedWorkflow(options({ fetchCatalog: true, dryRun: true }), h.deps);
  assert.equal(result.status, "completed");
  assert.equal(result.plannedRows, 2);
  assert.equal(result.executedRows, 0);
  assert.deepEqual(h.calls, ["ready", "resolve", "prepare:a", "plan", "prepare:b", "plan"]);
  assert.equal(h.calls.some((call) => call.startsWith("execute") || call === "session" || call === "publish" || call.startsWith("complete:")), false);
});

test("catalog completion runs before failed and aborted executions return", async () => {
  for (const execution of [
    { ok: false, aborted: false, resultCount: 0, error: "benchmark failed" },
    { ok: false, aborted: true, resultCount: 0, error: "cancelled" },
  ]) {
    const h = harness({
      async resolveCatalogEntries() { h.calls.push("resolve"); return [{ id: "a" }]; },
      async execute() { h.calls.push("execute:baseline"); return execution; },
    });
    const result = await runGuidedWorkflow(options({ fetchCatalog: true }), h.deps);
    assert.equal(result.status, execution.aborted ? "aborted" : "failed");
    assert.deepEqual(h.calls.slice(-2), ["execute:baseline", "complete:a"]);
  }
});

test("catalog cleanup errors do not mask failed or aborted benchmark outcomes", async () => {
  for (const execution of [
    { ok: false, aborted: false, resultCount: 0, error: "benchmark failed" },
    { ok: false, aborted: true, resultCount: 0, error: "cancelled" },
  ]) {
    const h = harness({
      async resolveCatalogEntries() { h.calls.push("resolve"); return [{ id: "a" }]; },
      async execute() { h.calls.push("execute:baseline"); return execution; },
      async completeCatalogEntry() { h.calls.push("complete:a"); throw new Error("rotation denied"); },
    });
    const result = await runGuidedWorkflow(options({ fetchCatalog: true }), h.deps);
    assert.equal(result.status, execution.aborted ? "aborted" : "failed");
    assert.equal(result.error, execution.error);
    assert.match(h.events.at(-2).message, /Catalog retention cleanup failed/);
  }
});

test("infrastructure execution errors still stop before report publication", async () => {
  const h = harness({
    async execute() {
      h.calls.push("execute:baseline");
      throw new Error("native telemetry unavailable");
    },
  });
  await assert.rejects(
    runGuidedWorkflow(options({ workloadSweep: "kv-cache-fill", benchmarkScope: "exhaustive" }), h.deps),
    /native telemetry unavailable/,
  );
  assert.equal(h.calls.includes("diagnostics"), false);
  assert.equal(h.calls.includes("publish"), false);
});

test("catalog cleanup errors do not mask an earlier planning exception", async () => {
  const h = harness({
    async resolveCatalogEntries() { h.calls.push("resolve"); return [{ id: "a" }]; },
    async plan() { h.calls.push("plan"); throw new Error("planner evidence invalid"); },
    async completeCatalogEntry() { h.calls.push("complete:a"); throw new Error("rotation denied"); },
  });
  await assert.rejects(
    runGuidedWorkflow(options({ fetchCatalog: true }), h.deps),
    /planner evidence invalid/,
  );
  assert.deepEqual(h.calls.slice(-2), ["plan", "complete:a"]);
  assert.match(h.events.at(-2).message, /Catalog retention cleanup failed/);
});

test("compare-models stops before report publication", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({ benchmarkScope: "compare-models" }), h.deps);
  assert.equal(result.status, "completed");
  assert.equal(h.calls.includes("publish"), false);
  assert.match(h.events.at(-1).message, /initial check complete/);
});

test("abort stops before report and keeps an explicit partial result", async () => {
  const controller = new AbortController();
  const h = harness({
    async execute() {
      h.calls.push("execute:baseline");
      controller.abort("cancelled from Ink");
      return { ok: false, aborted: true, resultCount: 0, error: "cancelled from Ink" };
    },
  });
  const result = await runGuidedWorkflow(options(), h.deps, controller.signal);
  assert.equal(result.status, "aborted");
  assert.equal(result.error, "cancelled from Ink");
  assert.equal(h.calls.includes("publish"), false);
});

test("abort during planning stops before session creation or benchmark execution", async () => {
  const controller = new AbortController();
  const h = harness({
    async plan() {
      h.calls.push("plan");
      controller.abort("cancelled during planning");
      return [{ id: "baseline", label: "baseline" }];
    },
  });
  const result = await runGuidedWorkflow(options(), h.deps, controller.signal);
  assert.equal(result.status, "aborted");
  assert.equal(result.error, "cancelled during planning");
  assert.equal(result.plannedRows, 1);
  assert.deepEqual(h.calls, ["ready", "discover", "plan"]);
});

test("report command publishes without setup, discovery, planning, or bench", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({ command: "report" }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls, ["publish-existing"]);
});

test("dry-run report command does not publish an existing report", async () => {
  const h = harness();
  const result = await runGuidedWorkflow(options({ command: "report", dryRun: true }), h.deps);
  assert.equal(result.status, "completed");
  assert.deepEqual(h.calls, []);
  assert.match(h.events.at(-1).message, /report publication skipped/);
});
