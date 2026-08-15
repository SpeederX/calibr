import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseGuidedWorkflowArgs } from "../../dist/engine/workflow/guidedWorkflowArgs.js";
import {
  createGuidedWorkflowHost,
  runNodeGuidedWorkflow,
} from "../../dist/engine/workflow/guidedWorkflowHost.js";

function sandboxPaths(root) {
  return {
    stateDir: root,
    cacheDir: join(root, "cache"),
    resultsDir: join(root, "results"),
    logsDir: join(root, "log"),
  };
}

function optimizeRow(id, runConfigId, workloadId, extra = {}) {
  const workload_kind = workloadId === "baseline" ? "baseline"
    : "kv-cache-fill";
  return {
    id, run_config_id: runConfigId, workload_id: workloadId, workload_kind,
    benchmark_scope: "optimize-model", model: "MoE", variant: "Q4", series: "MoE",
    model_path: "C:/models/moe.gguf", mmproj_path: null, sweep: "moe-cpu", level: null,
    placement_kv_profile: "q8_0", extra_args: `--ctx-size 8192 --n-cpu-moe ${runConfigId}`,
    label: id, row_role: "candidate", conditional_kind: null, conditional_source_id: null,
    target_context_tokens: 8192, target_context_provenance: "test",
    target_parallelism: 1, target_parallelism_provenance: "test",
    target_workload_kind: "kv-cache-fill", target_tokens: 8000, target_tokens_provenance: "test",
    target_minimum_observed_tokens: 7800, target_minimum_observed_tokens_provenance: "test",
    target_primary_kv_profile: "q8_0", target_primary_kv_profile_provenance: "test",
    ...extra,
  };
}

function optimizePlacement(name, eval_tps, shared_peak_mib) {
  return [
    optimizeRow(`${name}-baseline`, name, "baseline", { eval_tps, shared_peak_mib }),
    optimizeRow(`${name}-target`, name, "kv-cache-fill:8000", { workload_target_tokens: 8000 }),
  ];
}

function campaignFor(items, resultFor) {
  const outcomes = items.map((item) => ({
    item,
    status: "run",
    result: resultFor(item),
  }));
  return {
    ok: true, aborted: false, outcomes, finalItems: items,
    counts: { total: items.length, ok: outcomes.filter((outcome) => outcome.result.ok).length, fail: outcomes.filter((outcome) => !outcome.result.ok).length, skip: 0 },
    failures: [],
  };
}

test("Node workflow host composes injected production boundaries and retains UI event markers", async () => {
  const lines = [];
  const options = parseGuidedWorkflowArgs(["all", "-NonInteractive", "-WorkloadSweep", "baseline"]);
  const output = await runNodeGuidedWorkflow(options, {
    effects: {
      emitRawLine: (line) => lines.push(line),
      ensureReady: async () => ({ cfg: { bench: { runs_per_config: 3 } }, llamaServer: "test-server", backend: "cuda" }),
      discoverLocal: async () => ({ rows: [{ path: "model.gguf" }] }),
      plan: async () => [{ id: "row-1", label: "row one" }],
      executeCampaign: async () => ({
        ok: true, aborted: false, outcomes: [{ item: { id: "row-1" }, status: "run", result: { ok: true } }],
        finalItems: [], counts: { total: 1, ok: 1, fail: 0, skip: 0 }, failures: [],
      }),
      hasSessionResults: async () => true,
      publish: async () => ({ reportV2Path: "C:/tmp/report-v2.html", recommendationPath: null, launcherPublication: "not-published" }),
    },
  });
  assert.equal(output.status, "completed");
  assert.equal(output.executedRows, 1);
  assert.ok(lines.some((line) => line === "Report: C:/tmp/report-v2.html"));
});

test("optimize-model reuses baseline evidence without rerunning it and retries matching limited bundles", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-limited-targets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = [
    ...optimizePlacement("safe", 10, 100),
    ...optimizePlacement("limited-fast", 15, 600),
    ...optimizePlacement("limited-slower", 12, 700),
  ];
  const options = {
    ...parseGuidedWorkflowArgs(["all"]), benchmarkScope: "optimize-model",
    recommendationCategory: "best-balanced-config", evalFloorProfile: "fast-chat",
    limitedPlacementTargets: "fastest-with-slower-retry",
  };
  const calls = [];
  const phaseRows = [];
  const campaigns = [];
  const host = createGuidedWorkflowHost({
    paths: sandboxPaths(root),
    effects: {
      executeCampaign: async (items) => {
        calls.push(items.map((item) => item.id));
        phaseRows.push(items.map((item) => ({ ...item })));
        const campaign = campaignFor(items, (item) => {
          const baseline = plan.find((row) => row.id === item.id);
          if (baseline?.workload_kind === "baseline") return { ok: true, eval_tps: baseline.eval_tps, prompt_tps: 1, shared_peak_mib: baseline.shared_peak_mib };
          return {
            ok: true,
            prompt_n: item.id === "limited-fast-target" ? 7000 : 8000,
            };
          });
        campaigns.push(campaign);
        return campaign;
      },
    },
  });
  const output = await host.execute(plan, { cfg: { wddm_detection: { shared_delta_confirm_mib: 500 } }, llamaServer: "test", backend: "cuda" },
    { bench_session_id: "s", bench_session_started_at: "2026-07-27T00:00:00.000Z", llama_server_version: "b1" }, options);
  assert.equal(output.ok, true);
  assert.deepEqual(calls, [
    ["safe-baseline", "limited-fast-baseline", "limited-slower-baseline"],
    ["safe-target"],
    ["limited-fast-target"],
    ["limited-slower-target"],
  ]);
  assert.ok(phaseRows[1].every((item) => (
    item.target_selection_kind === "safe-placement"
    && item.target_selection_source_id === "safe-baseline"
    && item.limited_placement_target_policy === "fastest-with-slower-retry"
    && item.target_shared_threshold_mib === 500
  )));
  assert.ok(phaseRows[2].every((item) => (
    item.target_selection_kind === "limited-retry"
    && item.target_selection_rank === 1
    && item.target_selection_source_id === "limited-fast-baseline"
  )));
  assert.ok(phaseRows[3].every((item) => (
    item.target_selection_kind === "limited-retry"
    && item.target_selection_rank === 2
    && item.target_selection_source_id === "limited-slower-baseline"
  )));
  const baselineResults = new Map(campaigns[0].outcomes.map((outcome) => [outcome.item.id, outcome.result]));
  assert.equal(baselineResults.get("safe-baseline").target_selection_kind, "safe-placement");
  assert.equal(baselineResults.get("limited-fast-baseline").target_selection_kind, "limited-retry");
  assert.equal(baselineResults.get("limited-fast-baseline").target_selection_rank, 1);
});

test("optimize-model with limited targets off records their target rows as not applicable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-limited-targets-off-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = [...optimizePlacement("safe", 10, 100), ...optimizePlacement("limited", 15, 600)];
  const options = {
    ...parseGuidedWorkflowArgs(["all"]), benchmarkScope: "optimize-model",
    recommendationCategory: "best-balanced-config", evalFloorProfile: "fast-chat", limitedPlacementTargets: "off",
  };
  const calls = [];
  const host = createGuidedWorkflowHost({
    paths: sandboxPaths(root),
    effects: {
      executeCampaign: async (items) => {
        calls.push(items.map((item) => item.id));
        return campaignFor(items, (item) => item.workload_kind === "baseline"
          ? { ok: true, eval_tps: item.id === "safe-baseline" ? 10 : 15, shared_peak_mib: item.id === "safe-baseline" ? 100 : 600 }
          : { ok: true });
      },
    },
  });
  await host.execute(plan, { cfg: { wddm_detection: { shared_delta_confirm_mib: 500 } }, llamaServer: "test", backend: "cuda" },
    { bench_session_id: "s", bench_session_started_at: "2026-07-27T00:00:00.000Z", llama_server_version: "b1" }, options);
  assert.deepEqual(calls, [
    ["safe-baseline", "limited-baseline"],
    ["safe-target"],
  ]);
  const inventory = JSON.parse(readFileSync(join(root, "optimize-model-inventory.json"), "utf8"));
  assert.equal(inventory.entries.find((entry) => entry.id === "limited-target").status, "not-applicable");
  assert.equal(inventory.summary.planned, 0);
});

test("optimize-model marks unused slower retries not applicable after a complete faster bundle", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-limited-retry-complete-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = [
    ...optimizePlacement("safe", 10, 100),
    ...optimizePlacement("limited-fast", 15, 600),
    ...optimizePlacement("limited-slower", 12, 700),
  ];
  const options = {
    ...parseGuidedWorkflowArgs(["all"]), benchmarkScope: "optimize-model",
    recommendationCategory: "best-balanced-config", evalFloorProfile: "fast-chat",
    limitedPlacementTargets: "fastest-with-slower-retry",
  };
  const calls = [];
  const host = createGuidedWorkflowHost({
    paths: sandboxPaths(root),
    effects: {
      executeCampaign: async (items) => {
        calls.push(items.map((item) => item.id));
        return campaignFor(items, (item) => {
          const baseline = plan.find((row) => row.id === item.id);
          if (baseline?.workload_kind === "baseline") {
            return {
              ok: true,
              eval_tps: baseline.eval_tps,
              prompt_tps: 1,
              shared_peak_mib: baseline.shared_peak_mib,
            };
          }
          return {
            ok: true,
            prompt_n: 8000,
          };
        });
      },
    },
  });
  await host.execute(
    plan,
    { cfg: { wddm_detection: { shared_delta_confirm_mib: 500 } }, llamaServer: "test", backend: "cuda" },
    { bench_session_id: "s", bench_session_started_at: "2026-07-27T00:00:00.000Z", llama_server_version: "b1" },
    options,
  );

  assert.deepEqual(calls, [
    ["safe-baseline", "limited-fast-baseline", "limited-slower-baseline"],
    ["safe-target"],
    ["limited-fast-target"],
  ]);
  const inventory = JSON.parse(readFileSync(join(root, "optimize-model-inventory.json"), "utf8"));
  assert.equal(inventory.entries.find((entry) => entry.id === "limited-slower-target").status, "not-applicable");
  assert.equal(inventory.summary.planned, 0);
});

test("full-exhaustive diagnostic selection receives shared evidence and the limited policy", async () => {
  const baseline = (id, nCpuMoe) => ({
    ...optimizeRow(id, id, "baseline"),
    benchmark_scope: "exhaustive",
    extra_args: `--ctx-size 4096 --n-cpu-moe ${nCpuMoe}`,
  });
  const safe = baseline("safe", 34);
  const fast = baseline("fast", 30);
  const slower = baseline("slower", 32);
  const plan = [safe, fast, slower];
  const campaign = campaignFor(plan, (item) => ({
    id: item.id,
    ok: true,
    eval_tps: item.id === "safe" ? 10 : item.id === "fast" ? 15 : 12,
    shared_peak_mib: item.id === "safe" ? 100 : 700,
  }));
  const host = createGuidedWorkflowHost();
  const options = {
    ...parseGuidedWorkflowArgs(["all"]),
    benchmarkScope: "exhaustive",
    workloadSweep: "kv-cache-fill",
    limitedPlacementTargets: "fastest-with-slower-retry",
  };
  const diagnostics = await host.selectDiagnostics(
    plan,
    { ok: true, aborted: false, resultCount: 3, evidence: campaign },
    {
      cfg: {
        wddm_detection: { shared_delta_confirm_mib: 500 },
        planning: {
          workload_sweeps: {
            prefill_micro_tokens: [1024],
            kv_fill_ratios: [0.5],
            context_reserve_tokens: 256,
          },
        },
        bench: { n_predict: 128 },
      },
      llamaServer: "test",
      backend: "cuda",
    },
    options,
  );
  assert.deepEqual([...new Set(diagnostics.map((row) => row.target_selection_kind))], [
    "safe-placement",
    "limited-retry",
  ]);
  assert.deepEqual([...new Set(diagnostics
    .filter((row) => row.target_selection_kind === "limited-retry")
    .map((row) => `${row.target_selection_source_id}:${row.target_selection_rank}`))], [
    "fast:1",
    "slower:2",
  ]);
});

test("deep validation continues the exact shallow session instead of rebinding it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-continue-depth-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = sandboxPaths(root);
  const runsDir = join(paths.resultsDir, "runs");
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, "capacity.json"), JSON.stringify({
    id: "capacity",
    bench_session_id: "shallow-session",
    bench_session_started_at: "2026-07-30T10:00:00.000Z",
    llama_server_version: "b9999",
  }));
  const lines = [];
  const host = createGuidedWorkflowHost({
    paths,
    effects: { emitRawLine: (line) => lines.push(line) },
  });
  const options = parseGuidedWorkflowArgs([
    "all",
    "-WorkloadSweep", "kv-cache-fill",
    "-BenchmarkScope", "exhaustive",
    "-DeepContextValidation",
    "-ContinueSession", "shallow-session",
  ]);
  const continued = await host.createSession(
    { cfg: {}, llamaServer: "unused-during-continuation", backend: "cuda" },
    options,
  );
  assert.deepEqual(continued, {
    bench_session_id: "shallow-session",
    bench_session_started_at: "2026-07-30T10:00:00.000Z",
    llama_server_version: "b9999",
  });
  assert.deepEqual(lines, ["[session] id=shallow-session continued=1"]);
});

test("full-exhaustive dense capacity controls select one observed edge and append its resident curve", async () => {
  const capacity = (id, context) => ({
    ...optimizeRow(
      id,
      id,
      "kv-cache-fill:capacity-control:2048",
      {
        benchmark_scope: "exhaustive",
        model: "Dense",
        model_path: "C:/models/dense.gguf",
        sweep: "context",
        workload_mode: "capacity-control",
        workload_target_tokens: 2048,
        workload_eval_target_tokens: 128,
        workload_start_tokens: 0,
        configured_context_tokens: context,
        capacity_sweep_id: "dense|Q4|context|ngl=99|kv=f16",
        extra_args: `--ctx-size ${context} --gpu-layers 99 --cache-type-k f16 --cache-type-v f16`,
      },
    ),
  });
  const low = capacity("dense-32k", 32768);
  const edge = capacity("dense-65k", 65536);
  const beyond = capacity("dense-70k", 70000);
  const plan = [low, edge, beyond];
  const headroom = new Map([
    [low.id, 1000],
    [edge.id, 17.7],
    [beyond.id, -180.3],
  ]);
  const campaign = campaignFor(plan, (item) => ({
    id: item.id,
    ok: true,
    workload_mode: "capacity-control",
    configured_context_tokens: item.configured_context_tokens,
    workload_target_tokens: 2048,
    workload_reused_tokens: 0,
    prompt_n: 2048,
    eval_n: 128,
    cuda_buffer_headroom_mib: headroom.get(item.id),
  }));
  const lines = [];
  const host = createGuidedWorkflowHost({
    effects: {
      emitRawLine: (line) => lines.push(line),
      executeCampaign: async () => campaign,
    },
  });
  const options = {
    ...parseGuidedWorkflowArgs(["all"]),
    benchmarkScope: "exhaustive",
    workloadSweep: "kv-cache-fill",
    deepContextValidation: true,
  };
  const diagnostics = await host.selectDiagnostics(
    plan,
    { ok: true, aborted: false, resultCount: 3, evidence: campaign },
    {
      cfg: {
        planning: {
          workload_sweeps: {
            resident_context_checkpoints_tokens: [2048, 32768, 65536],
            context_reserve_tokens: 512,
          },
        },
        bench: { n_predict: 8 },
      },
      llamaServer: "test",
      backend: "cuda",
    },
    options,
  );

  assert.deepEqual(
    diagnostics.map((row) => [
      row.workload_mode,
      row.workload_target_tokens,
      row.workload_start_tokens,
      row.capacity_selected_source_id,
      row.workload_eval_target_tokens,
    ]),
    [
      ["resident-context", 2048, 0, edge.id, 128],
      ["resident-context", 32768, 2048, edge.id, 128],
      ["resident-context", 64896, 32768, edge.id, 128],
    ],
  );
  assert.equal(campaign.outcomes[0].result.capacity_selection_kind, "lower-control");
  assert.equal(campaign.outcomes[1].result.capacity_selection_kind, "selected-edge");
  assert.equal(campaign.outcomes[2].result.capacity_selection_kind, "first-beyond-budget");
  assert.equal(campaign.outcomes[2].result.capacity_relation, "beyond-observed-budget");
  assert.ok(lines.includes("[deep-validation] available=1"));
});

test("full-exhaustive retry completion fails closed on server prompt_n coverage", async () => {
  const rows = [
    {
      ...optimizeRow("limited-target", "limited", "kv-cache-fill:8000", { workload_target_tokens: 8000 }),
      benchmark_scope: "exhaustive",
    },
  ];
  let promptN = 7000;
  const host = createGuidedWorkflowHost({
    effects: {
      executeCampaign: async (items) => campaignFor(items, (item) => ({
        ok: true,
        prompt_n: promptN,
      })),
    },
  });
  const options = {
    ...parseGuidedWorkflowArgs(["all"]),
    benchmarkScope: "exhaustive",
    workloadSweep: "kv-cache-fill",
    limitedPlacementTargets: "fastest-with-slower-retry",
  };
  const runtime = { cfg: {}, llamaServer: "test", backend: "cuda" };
  const session = {
    bench_session_id: "s",
    bench_session_started_at: "2026-07-27T00:00:00.000Z",
    llama_server_version: "b1",
  };

  assert.equal((await host.execute(rows, runtime, session, options)).requiredRowsSucceeded, false);
  promptN = 8000;
  assert.equal((await host.execute(rows, runtime, session, options)).requiredRowsSucceeded, true);
});

test("Node host fails setup through Node boundaries instead of spawning PowerShell", async () => {
  const options = parseGuidedWorkflowArgs(["all", "-NonInteractive"]);
  const output = await runNodeGuidedWorkflow(options, {
    effects: { ensureReady: async () => { throw new Error("Node setup unavailable"); } },
  }).catch((error) => error);
  assert.match(String(output), /Node setup unavailable/);
});

test("Node report refresh uses the published snapshot before config or latest-session lookup", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-refresh-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const currentDir = join(root, "results", "current");
  mkdirSync(currentDir, { recursive: true });
  const reportPath = join(currentDir, "report-v2.html");
  writeFileSync(reportPath, [
    "<!doctype html><script>",
    "const DATA = [{\"id\":\"saved\"}];",
    "const WINNERS = [];",
    "const CFG = {\"saved\":true};",
    "const POLICY_DECISION = {\"status\":\"not-evaluated\"};",
    "const GENERATED_AT = \"2026-07-27 10:00\";",
    "</script>",
  ].join("\n"), "utf8");
  const host = createGuidedWorkflowHost({
    paths: sandboxPaths(root),
    effects: {
      loadConfig() { throw new Error("refresh must not hydrate config"); },
      now: () => new Date(2026, 6, 27, 12, 34),
    },
  });

  const publication = await host.publishExisting(
    parseGuidedWorkflowArgs(["report", "-RefreshCurrent"]),
  );

  assert.equal(publication.reportV2Path, reportPath);
  assert.match(readFileSync(reportPath, "utf8"), /^const DATA = \[{"id":"saved"}\];$/m);
  assert.match(readFileSync(reportPath, "utf8"), /^const GENERATED_AT = "2026-07-27 12:34";$/m);
});

test("Node workflow fails closed on a malformed explicit config", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-invalid-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config.json");
  writeFileSync(configPath, "{\"bench\":", "utf8");
  const options = parseGuidedWorkflowArgs([
    "all",
    "-Config",
    configPath,
    "-NonInteractive",
  ]);
  const host = createGuidedWorkflowHost({ paths: sandboxPaths(root) });

  await assert.rejects(
    () => host.ensureReady(options),
    /Invalid JSON in config file/,
  );
});

test("Node rerun reconstructs only canonical workloads and rejects legacy target rows", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-rerun-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultsDir = join(root, "results");
  const runsDir = join(resultsDir, "runs");
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, "row-1.json"), JSON.stringify({
    id: "row-1",
    label: "stored row",
    model: "Model",
    variant: "Q4_K_M",
    series: "Series",
    sweep: "offload",
    level: "high",
    workload_kind: "kv-cache-fill",
    row_role: "diagnostic",
    model_path: "D:\\models\\model.gguf",
    mmproj_path: null,
    extra_args: "--ctx-size 4096 --gpu-layers 20",
    workload_target_tokens: 4096,
  }), "utf8");

  const host = createGuidedWorkflowHost({
    paths: { ...sandboxPaths(root), resultsDir },
  });
  const row = await host.loadRerunRow("row-1");
  assert.equal(row.id, "row-1");
  assert.equal(row.run_config_id, "row-1");
  assert.equal(row.workload_id, "kv-cache-fill");
  assert.equal(row.workload_kind, "kv-cache-fill");
  assert.equal(row.workload_target_tokens, 4096);
  assert.equal(row.extra_args, "--ctx-size 4096 --gpu-layers 20");

  writeFileSync(join(runsDir, "legacy-baseline.json"), JSON.stringify({
    id: "legacy-baseline",
    label: "legacy row",
    model: "Legacy",
    variant: "Q4",
    model_path: "D:\\models\\legacy.gguf",
    extra_args: "--ctx-size 2048",
  }), "utf8");
  assert.equal(
    (await host.loadRerunRow("legacy-baseline")).workload_kind,
    "baseline",
  );

  writeFileSync(join(runsDir, "legacy-kv.json"), JSON.stringify({
    id: "legacy-kv",
    label: "legacy KV row",
    model: "Legacy",
    variant: "Q4",
    workload_kind: "kv-fill",
    kv_fill_target_tokens: 2048,
    model_path: "D:\\models\\legacy.gguf",
    extra_args: "--ctx-size 4096",
  }), "utf8");
  await assert.rejects(() => host.loadRerunRow("legacy-kv"), /legacy workload 'kv-fill' is read-only/);
  writeFileSync(join(runsDir, "legacy-prefill.json"), JSON.stringify({
    id: "legacy-prefill", label: "legacy prefill", model: "Legacy", variant: "Q4",
    workload_kind: "prefill", prefill_target_tokens: 2048,
    model_path: "D:\\models\\legacy.gguf", extra_args: "--ctx-size 4096",
  }), "utf8");
  await assert.rejects(() => host.loadRerunRow("legacy-prefill"), /legacy workload 'prefill' is read-only/);
  await assert.rejects(() => host.loadRerunRow("missing"), /no longer exists/);
});
