import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAllArgs } from "../../dist/console/guidedRun/guidedRunReducer.js";
import { parseGuidedWorkflowArgs } from "../../dist/engine/workflow/guidedWorkflowArgs.js";

const base = {
  decision: { kind: "local", path: "C:\\llama\\llama-server.exe" },
  modelFolder: "D:\\models",
  fetchCatalog: true,
  model: "catalog:gpt-oss-120b-q4km",
  customIds: "",
  currentPreset: "all",
  runs: 4,
  downloadRetention: "keep-all",
  recommendationCategory: "best-balanced-config",
  evalFloorProfile: "chat",
  minimalPolling: false,
  rerunAll: true,
  workloadSweep: "baseline",
  fullSpeedCurve: true,
  benchmarkScope: "optimize-model",
  optimizeTarget: {
    contextTokens: 65536,
    parallelism: 1,
    workloadKind: "kv-cache-fill",
    targetTokens: 32000,
    targetTokensProvenance: "guided-run-recommended",
    minimumObservedTokens: 30976,
    minimumObservedTokensProvenance: "guided-run-recommended",
    primaryKvProfile: "f16",
  },
};

test("parses the complete optimize-model vector produced by Guided Run", () => {
  const built = buildAllArgs({
    ...base,
    limitedPlacementTargetPolicy: "fastest-with-slower-retry",
  }).args;
  const parsed = parseGuidedWorkflowArgs([...built, "-Config", "C:\\calibr\\config.json", "-NonInteractive"]);
  assert.equal(parsed.command, "all");
  assert.equal(parsed.llamaServer, base.decision.path);
  assert.deepEqual(parsed.scanPaths, [base.modelFolder]);
  assert.deepEqual(parsed.catalogIds, ["gpt-oss-120b-q4km"]);
  assert.equal(parsed.benchmarkScope, "optimize-model");
  assert.deepEqual(parsed.target, {
    contextTokens: 65536,
    contextProvenance: "guided-run-explicit",
    parallelism: 1,
    parallelismProvenance: "guided-run-explicit",
    workloadKind: "kv-cache-fill",
    tokens: 32000,
    tokensProvenance: "guided-run-recommended",
    minimumObservedTokens: 30976,
    minimumObservedTokensProvenance: "guided-run-recommended",
    primaryKvProfile: "f16",
    primaryKvProfileProvenance: "guided-run-explicit",
  });
  assert.equal(parsed.runs, 4);
  assert.equal(parsed.force, true);
  assert.equal(parsed.fullSpeedCurve, true);
  assert.equal(parsed.limitedPlacementTargets, "fastest-with-slower-retry");
});

test("limited-placement target policy defaults by scope and rejects unknown values", () => {
  assert.equal(parseGuidedWorkflowArgs(["all"]).limitedPlacementTargets, "off");
  assert.equal(parseGuidedWorkflowArgs([
    "all",
    "-BenchmarkScope", "optimize-model",
    "-RecommendationCategory", "best-balanced-config",
    "-EvalFloorProfile", "chat",
  ]).limitedPlacementTargets, "fastest-with-slower-retry");
  assert.equal(parseGuidedWorkflowArgs([
    "all",
    "-BenchmarkScope", "optimize-model",
    "-RecommendationCategory", "best-balanced-config",
    "-EvalFloorProfile", "chat",
    "-LimitedPlacementTargets", "off",
  ]).limitedPlacementTargets, "off");
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-LimitedPlacementTargets", "unsafe"]),
    /unsupported value 'unsafe'/,
  );
});

test("direct catalog target scopes force keep-all retention", () => {
  for (const benchmarkScope of ["optimize-model", "compare-models"]) {
    const parsed = parseGuidedWorkflowArgs([
      "all", "-FetchCatalog", "-BenchmarkScope", benchmarkScope,
      "-RecommendationCategory", "best-balanced-config", "-EvalFloorProfile", "chat",
      "-DownloadRetention", "cleanup",
    ]);
    assert.equal(parsed.downloadRetention, "keep-all");
  }
});

test("parses compare-model exact paths and preserves their identity", () => {
  const args = buildAllArgs({
    ...base,
    decision: null,
    fetchCatalog: false,
    model: null,
    modelPaths: ["D:\\models\\a.gguf", "D:\\models\\b.gguf", "D:\\models\\a.gguf"],
    workloadSweep: "baseline",
    fullSpeedCurve: false,
    benchmarkScope: "compare-models",
    recommendationCategory: "best-balanced-model",
    optimizeTarget: {
      contextTokens: 32768,
      parallelism: 1,
      workloadKind: "kv-cache-fill",
      targetTokens: 16000,
      minimumObservedTokens: 15000,
      primaryKvProfile: "q8_0",
    },
  }).args;
  const parsed = parseGuidedWorkflowArgs(args);
  assert.deepEqual(parsed.modelPaths, ["D:\\models\\a.gguf", "D:\\models\\b.gguf"]);
  assert.deepEqual(parsed.contextSizes, [32768]);
  assert.equal(parsed.target.workloadKind, null);
  assert.equal(parsed.target.primaryKvProfile, "q8_0");
});

test("KV cache fill scopes are inferred for direct commands and deep validation is explicit", () => {
  assert.equal(
    parseGuidedWorkflowArgs(["all", "-WorkloadSweep", "kv-cache-fill"]).benchmarkScope,
    "load-curves",
  );
  assert.equal(
    parseGuidedWorkflowArgs([
      "all",
      "-WorkloadSweep", "kv-cache-fill",
      "-FullSpeedCurve",
    ]).benchmarkScope,
    "exhaustive",
  );
  const deep = parseGuidedWorkflowArgs([
    "all",
    "-WorkloadSweep", "kv-cache-fill",
    "-BenchmarkScope", "exhaustive",
    "-DeepContextValidation",
    "-ContinueSession", "session-a",
  ]);
  assert.equal(deep.deepContextValidation, true);
  assert.equal(deep.continueSessionId, "session-a");
  assert.throws(
    () => parseGuidedWorkflowArgs([
      "all",
      "-WorkloadSweep", "kv-cache-fill",
      "-DeepContextValidation",
    ]),
    /requires -ContinueSession/,
  );
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-ContinueSession", "session-a"]),
    /requires -DeepContextValidation/,
  );
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-DeepContextValidation", "-ContinueSession", "session-a"]),
    /requires an all run with a load-curves or exhaustive KV cache fill scope/,
  );
});

test("accepts only runnable canonical workload values", () => {
  assert.equal(parseGuidedWorkflowArgs(["all", "-WorkloadSweep", "kv-cache-fill"]).workloadSweep, "kv-cache-fill");
  assert.throws(() => parseGuidedWorkflowArgs(["all", "-WorkloadSweep", "all"]), /unsupported value 'all'/);
  assert.throws(() => parseGuidedWorkflowArgs(["all", "-WorkloadSweep", "prefill"]), /unsupported value 'prefill'/);
  assert.throws(() => parseGuidedWorkflowArgs(["all", "-WorkloadSweep", "kv-fill"]), /unsupported value 'kv-fill'/);
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-TargetWorkloadKind", "kv-fill"]),
    /unsupported value 'kv-fill'/,
  );
});

test("accepts report publication inputs and PowerShell-compatible defaults", () => {
  const parsed = parseGuidedWorkflowArgs([
    "report",
    "-GuidedLayer2PolicyInputPath", "D:\\run\\layer2.json",
    "-RecommendationCategory", "best-balanced-model",
    "-EvalFloorProfile", "chat",
  ]);
  assert.equal(parsed.command, "report");
  assert.equal(parsed.guidedLayer2PolicyInputPath, "D:\\run\\layer2.json");
  assert.equal(parsed.workloadSweep, "baseline");
  assert.equal(parsed.runs, 0);
  assert.equal(parsed.vramUsageWarningPct, -1);
  assert.equal(parsed.downloadRetention, "cleanup");
  assert.equal(parsed.refreshCurrentReport, false);
});

test("parses report snapshot refresh only for the report command", () => {
  const parsed = parseGuidedWorkflowArgs(["report", "-RefreshCurrent"]);
  assert.equal(parsed.command, "report");
  assert.equal(parsed.refreshCurrentReport, true);
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-RefreshCurrent"]),
    /supported only by the Node report command/,
  );
});

test("parses one exact Node rerun and rejects raw or ambiguous forms", () => {
  const parsed = parseGuidedWorkflowArgs([
    "rerun",
    "-Id",
    "row-1",
    "-Force",
    "-Config",
    "C:\\calibr\\config.json",
    "-NonInteractive",
  ]);
  assert.equal(parsed.command, "rerun");
  assert.equal(parsed.rerunId, "row-1");
  assert.equal(parsed.force, true);
  assert.throws(() => parseGuidedWorkflowArgs(["rerun"]), /requires -Id/);
  assert.throws(() => parseGuidedWorkflowArgs(["all", "-Id", "row-1"]), /only.*rerun/);
  assert.throws(() => parseGuidedWorkflowArgs(["bench", "-Id", "row-1"]), /supports/);
});

test("fails loudly on unsupported or incomplete arguments", () => {
  assert.throws(() => parseGuidedWorkflowArgs(["all", "-Unknown"]), /unsupported/);
  assert.throws(() => parseGuidedWorkflowArgs(["all", "-Runs"]), /requires a value/);
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-ContextFloor", "medium", "-ContextFloorTokens", "16384"]),
    /mutually exclusive/,
  );
  assert.throws(
    () => parseGuidedWorkflowArgs(["all", "-GuidedDecisionOutputPath", "x.json"]),
    /optimize-model/,
  );
});
