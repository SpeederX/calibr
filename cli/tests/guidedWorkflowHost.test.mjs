import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseGuidedWorkflowArgs } from "../dist/engine/workflow/guidedWorkflowArgs.js";
import {
  createGuidedWorkflowHost,
  runNodeGuidedWorkflow,
} from "../dist/engine/workflow/guidedWorkflowHost.js";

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
      publish: async () => ({ reportPath: "C:/tmp/report.html", reportV2Path: null, recommendationPath: null, launcherPublication: "not-published" }),
    },
  });
  assert.equal(output.status, "completed");
  assert.equal(output.executedRows, 1);
  assert.ok(lines.some((line) => line === "Report: C:/tmp/report.html"));
});

test("Node host fails setup through Node boundaries instead of spawning PowerShell", async () => {
  const options = parseGuidedWorkflowArgs(["all", "-NonInteractive"]);
  const output = await runNodeGuidedWorkflow(options, {
    effects: { ensureReady: async () => { throw new Error("Node setup unavailable"); } },
  }).catch((error) => error);
  assert.match(String(output), /Node setup unavailable/);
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
  const host = createGuidedWorkflowHost({ paths: { dataDir: root } });

  await assert.rejects(
    () => host.ensureReady(options),
    /Invalid JSON in config file/,
  );
});

test("Node rerun reconstructs the exact workload from its stored result", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-rerun-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultsDir = join(root, "results");
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, "row-1.json"), JSON.stringify({
    id: "row-1",
    label: "stored row",
    model: "Model",
    variant: "Q4_K_M",
    series: "Series",
    sweep: "offload",
    level: "high",
    workload_kind: "kv-fill",
    row_role: "diagnostic",
    model_path: "D:\\models\\model.gguf",
    mmproj_path: null,
    extra_args: "--ctx-size 4096 --gpu-layers 20",
    prefill_target_tokens: 0,
    kv_fill_target_tokens: 4096,
  }), "utf8");

  const host = createGuidedWorkflowHost({
    paths: { dataDir: root, resultsDir },
  });
  const row = await host.loadRerunRow("row-1");
  assert.equal(row.id, "row-1");
  assert.equal(row.run_config_id, "row-1");
  assert.equal(row.workload_id, "kv-fill");
  assert.equal(row.workload_kind, "kv-fill");
  assert.equal(row.kv_fill_target_tokens, 4096);
  assert.equal(row.extra_args, "--ctx-size 4096 --gpu-layers 20");

  writeFileSync(join(resultsDir, "legacy-baseline.json"), JSON.stringify({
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

  writeFileSync(join(resultsDir, "legacy-kv.json"), JSON.stringify({
    id: "legacy-kv",
    label: "legacy KV row",
    model: "Legacy",
    variant: "Q4",
    workload_kind: "kv_fill",
    kv_fill_target_tokens: 2048,
    model_path: "D:\\models\\legacy.gguf",
    extra_args: "--ctx-size 4096",
  }), "utf8");
  assert.equal((await host.loadRerunRow("legacy-kv")).workload_kind, "kv-fill");
  await assert.rejects(() => host.loadRerunRow("missing"), /no longer exists/);
});
