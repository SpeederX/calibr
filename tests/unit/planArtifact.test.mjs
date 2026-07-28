import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPlanArtifact,
  planAndWriteArtifact,
  planAndWriteLiveAdaptiveArtifact,
} from "../../dist/engine/planning/planArtifact.js";
import { invokePlan } from "../../dist/engine/planning/planCore.js";

const meta = { path: "C:/models/test.gguf", model: "test", variant: "Q4_K_M", series: "test", size_mib: 1000, is_moe: false, gguf_context_length: 8192 };
const cfg = { hardware: { vram_budget_mib: 12000, cpu_cores_physical: 4, cpu_threads_logical: 8, system_ram_available_mib: 32000 }, base_args: "--no-mmap", context_candidates: [{ ctx: 4096, kv: "q8_0" }, { ctx: 8192, kv: "q8_0" }], planning: { workload_sweeps: { prefill_micro_tokens: [2048], kv_fill_ratios: [0.5], context_reserve_tokens: 512 } }, bench: { n_predict: 128 } };
const catalogs = { modelsCatalog: [], presets: {} };
const compareTarget = { contextTokens: 4096, contextProvenance: "test", parallelism: 1, parallelismProvenance: "test", primaryKvProfile: "q8_0", primaryKvProfileProvenance: "test" };
const optimizeTarget = { ...compareTarget, workloadKind: "kv-cache-fill", targetTokens: 2048, targetTokensProvenance: "test", minimumObservedTokens: 1024, minimumObservedTokensProvenance: "test" };

test("artifact identity parity covers baseline, load-curves, exhaustive, optimize, and compare contracts", () => {
  const options = [
    { benchmarkScope: "baseline" },
    { benchmarkScope: "load-curves", workloadSweep: "kv-cache-fill" },
    { benchmarkScope: "exhaustive", workloadSweep: "kv-cache-fill" },
    { benchmarkScope: "optimize-model", model: "test", optimizeTarget },
    { benchmarkScope: "compare-models", compareTarget },
  ];
  for (const opts of options) {
    const expected = invokePlan([meta], cfg, catalogs.modelsCatalog, catalogs.presets, opts);
    const actual = buildPlanArtifact({ catalog: [meta], cfg, ...catalogs, options: opts });
    assert.deepEqual(actual.plan, expected);
    assert.equal(actual.probeItems.length, 0);
    assert.equal(actual.roundTwoItems.length, 0);
  }
});

test("policy seams append only explicitly returned rows and expose the initial plan to round two", () => {
  const output = buildPlanArtifact({
    catalog: [meta], cfg, ...catalogs,
    options: { benchmarkScope: "baseline" },
    policy: {
      generateProbes: ({ initialPlan }) => [{ ...initialPlan[0], id: "probe", label: "probe" }],
      selectRoundTwo: ({ probes }) => [{ ...probes[0], id: "round-two", label: "round-two" }],
    },
  });
  assert.deepEqual(output.plan.slice(-2).map((item) => item.id), ["probe", "round-two"]);
});

test("plan artifact write is atomic and leaves a valid plan JSON", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calibr-plan-artifact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const planPath = join(dir, "nested", "plan.json");
  const output = await planAndWriteArtifact({ catalog: [meta], cfg, ...catalogs, options: { benchmarkScope: "baseline" }, planPath });
  assert.equal(existsSync(planPath), true);
  assert.deepEqual(JSON.parse(readFileSync(planPath, "utf8")), JSON.parse(JSON.stringify(output.plan)));
});

test("live adaptive resolution receives only metas selected by regex, exact paths, and level", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calibr-live-plan-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const selected = { ...meta, path: "C:/models/selected.gguf", model: "pick-selected" };
  const wrongPath = { ...meta, path: "C:/models/not-requested.gguf", model: "pick-not-requested" };
  const wrongLevel = { ...meta, path: "C:/models/wrong-level.gguf", model: "pick-wrong-level" };
  const modelsCatalog = [
    { id: "selected", hf_file: "selected.gguf" },
    { id: "wrong-level", hf_file: "wrong-level.gguf" },
  ];
  const presets = {
    middle: { models: ["selected"] },
    high: { models: ["wrong-level"] },
  };
  let resolvedMetas = null;
  const output = await planAndWriteLiveAdaptiveArtifact({
    catalog: [selected, wrongPath, wrongLevel],
    cfg,
    modelsCatalog,
    presets,
    options: {
      benchmarkScope: "compare-models",
      model: "^pick-",
      modelPaths: [selected.path, wrongLevel.path],
      level: "middle",
      compareTarget,
    },
    planPath: join(dir, "plan.json"),
  }, {}, {
    async resolveCalibrations(metas) {
      resolvedMetas = metas;
      return { calibrations: {}, supportsFit: false, supportsMoe: true };
    },
  });
  assert.deepEqual(resolvedMetas?.map((item) => item.path), [selected.path]);
  assert.deepEqual([...new Set(output.plan.map((item) => item.model_path))], [selected.path]);
});
