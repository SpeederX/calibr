// Unit tests for the guided-run (`all`) arg builder, focused on the new
// model-filter + runs and their interaction with the preset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_EVAL_FLOOR_PROFILE, DEFAULT_OPTIMIZE_RECOMMENDATION_CATEGORY, GUIDED_SELECTABLE_CAPABILITY_CLASSES, RECOMMENDATION_CATEGORY_VALUES, buildAllArgs, catalogExactModelChoices, catalogIdsForPresetScopes, catalogModelNamesForCatalogIds, catalogModelNamesForScope, catalogModelValuesForScope, countGgufModels, decodeExactModelSelection, evalFloorTps, isSelectableModelGguf, limitedPlacementTargetPolicyForScope, maximumValidValidationDepthTokens, modelNameFromGgufFileName, policyForBenchmarkScope, recommendationCategoryForScope, recommendationCategoryLabel, recommendedMinimumObservedTokens, recommendedValidationDepthTokens, reconcileGuidedModelSelection, scanLocalModelChoices, scanLocalModelNames, targetContextFromSelection } from "../../dist/console/guidedRun/GuidedRunView.js";

const base = {
  decision: null, modelFolder: "", fetchCatalog: true, model: null, customIds: "",
  currentPreset: "low", runs: 0, downloadRetention: "cleanup",
  recommendationCategory: "fastest-usable-eval", evalFloorProfile: "fast-chat",
  minimalPolling: false, rerunAll: false, workloadSweep: "baseline",
};

test("Guided capability filters expose only measured classes", () => {
  assert.deepEqual(GUIDED_SELECTABLE_CAPABILITY_CLASSES, ["micro", "small", "medium", "large", "xlarge", "frontier"]);
});

test("limited-placement target defaults are scope-specific and serialize when selected", () => {
  assert.equal(limitedPlacementTargetPolicyForScope("exhaustive"), "off");
  assert.equal(limitedPlacementTargetPolicyForScope("compare-models"), "off");
  assert.equal(limitedPlacementTargetPolicyForScope("optimize-model"), "fastest-with-slower-retry");
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "exhaustive",
    workloadSweep: "kv-cache-fill",
    limitedPlacementTargetPolicy: "all",
  }).args;
  assert.deepEqual(args.slice(-2), ["-LimitedPlacementTargets", "all"]);
});

test("one selected custom context becomes the targeted context", () => {
  assert.equal(targetContextFromSelection([65536], true), 65536);
  assert.equal(targetContextFromSelection([32768, 65536], true), null);
  assert.equal(targetContextFromSelection([65536], false), null);
});
test("recommended KV evidence uses the approved absolute slack", () => {
  assert.equal(recommendedMinimumObservedTokens(16384), 15360);
  assert.equal(recommendedMinimumObservedTokens(512), 1);
});

test("recommended validation depth uses 32K or the smaller valid context budget", () => {
  assert.equal(maximumValidValidationDepthTokens(65536), 64896);
  assert.equal(recommendedValidationDepthTokens(65536), 32000);
  assert.equal(maximumValidValidationDepthTokens(16384), 15744);
  assert.equal(recommendedValidationDepthTokens(16384), 15744);
  assert.equal(recommendedValidationDepthTokens(32768, 1000, 256), 31512);
});

test("Guided targeted sessions default to chat and expose every usable decode floor", () => {
  assert.equal(DEFAULT_EVAL_FLOOR_PROFILE, "chat");
  assert.deepEqual({
    crawl: evalFloorTps("crawl"),
    slow: evalFloorTps("slow"),
    chat: evalFloorTps("chat"),
    "fast-chat": evalFloorTps("fast-chat"),
    "coding-agent": evalFloorTps("coding-agent"),
    "ultra-fast": evalFloorTps("ultra-fast"),
  }, {
    crawl: 0,
    slow: 3,
    chat: 7,
    "fast-chat": 15,
    "coding-agent": 40,
    "ultra-fast": 100,
  });
});
test("preset path: -FetchCatalog -Preset low", () => {
  assert.deepEqual(buildAllArgs(base).args, ["all", "-FetchCatalog", "-Preset", "low"]);
});

test("a catalog model-name filter preserves multi-variant -Model semantics", () => {
  const a = buildAllArgs({ ...base, model: "Qwen3.5-2B" }).args;
  assert.ok(a.includes("-Model"), "should pass -Model");
  assert.ok(!a.includes("-ModelPath"), "catalog model groups must not become local paths");
  assert.ok(!a.includes("-Preset"), "preset must be skipped when a model is fixed");
});

test("runs passes through as -Runs", () => {
  assert.deepEqual(buildAllArgs({ ...base, currentPreset: "all", runs: 5 }).args,
    ["all", "-FetchCatalog", "-Runs", "5"]);
});

test("model + runs together", () => {
  assert.deepEqual(buildAllArgs({ ...base, currentPreset: "all", model: "M", runs: 3 }).args,
    ["all", "-FetchCatalog", "-Model", "M", "-Runs", "3"]);
});

test("preset 'all' emits no -Preset", () => {
  assert.deepEqual(buildAllArgs({ ...base, currentPreset: "all" }).args, ["all", "-FetchCatalog"]);
});

test("catalog model choices can be narrowed by preset scope", () => {
  const catalog = [
    { id: "low-a-q4", model: "Low A", hf_file: "low-a-q4.gguf" },
    { id: "high-b-q4", model: "High B", hf_file: "high-b-q4.gguf" },
    { id: "high-b-q8", model: "High B", hf_file: "high-b-q8.gguf" },
    { id: "mmproj-f16", model: "mmproj-F16", hf_file: "mmproj-F16.gguf" },
  ];
  const presets = {
    low: { label: "Low", models: ["low-*"] },
    high: { label: "High", models: ["high-*"] },
  };
  assert.deepEqual(catalogModelNamesForScope(catalog, presets, "all"), ["High B", "Low A"]);
  assert.deepEqual(catalogModelNamesForScope(catalog, presets, "low"), ["Low A"]);
  assert.deepEqual(catalogModelNamesForScope(catalog, presets, "high"), ["High B"]);
  assert.deepEqual(catalogExactModelChoices(catalog).map(choice => choice.value), [
    "catalog:high-b-q4",
    "catalog:high-b-q8",
    "catalog:low-a-q4",
  ]);
});

test("multi-tier scope expands to an explicit catalog id list", () => {
  const catalog = [
    { id: "low-a-q4", model: "Low A", hf_file: "low-a-q4.gguf" },
    { id: "middle-b-q4", model: "Middle B", hf_file: "middle-b-q4.gguf" },
    { id: "middle-b-q8", model: "Middle B", hf_file: "middle-b-q8.gguf" },
    { id: "high-c-q4", model: "High C", hf_file: "high-c-q4.gguf" },
  ];
  const presets = {
    low: { label: "Low", models: ["low-*"] },
    middle: { label: "Middle", models: ["middle-*"] },
    high: { label: "High", models: ["high-*"] },
  };
  assert.equal(catalogIdsForPresetScopes(catalog, presets, ["low", "middle"]), "low-a-q4,middle-b-q4,middle-b-q8");
  assert.deepEqual(catalogModelNamesForCatalogIds(catalog, "low-a-q4,middle-*"), ["Low A", "Middle B"]);
});

test("Optimize scope reconciliation preserves exact catalog entry identities", () => {
  const catalog = [
    { id: "low-a-q4", model: "Shared Model", hf_file: "low-a-q4.gguf" },
    { id: "middle-a-q8", model: "Shared Model", hf_file: "middle-a-q8.gguf" },
    { id: "high-b-q4", model: "Other Model", hf_file: "high-b-q4.gguf" },
  ];
  const presets = {
    low: { label: "Low", models: ["low-*"] },
    middle: { label: "Middle", models: ["middle-*"] },
  };
  const selected = "catalog:middle-a-q8";

  const multiScopeValues = catalogModelValuesForScope(
    catalog,
    presets,
    "all",
    "low-a-q4,middle-a-q8",
    true,
  );
  assert.equal(reconcileGuidedModelSelection(selected, multiScopeValues), selected);

  const allValues = catalogModelValuesForScope(catalog, presets, "all", "", true);
  assert.equal(reconcileGuidedModelSelection(selected, allValues), selected);

  const lowValues = catalogModelValuesForScope(catalog, presets, "low", "", true);
  assert.equal(reconcileGuidedModelSelection(selected, lowValues), null);
});

test("stale remembered model selection resets to all models", () => {
  assert.equal(reconcileGuidedModelSelection(null, ["A"]), null);
  assert.equal(reconcileGuidedModelSelection("A", ["A", "B"]), "A");
  assert.equal(reconcileGuidedModelSelection("Deleted", ["A", "B"]), null);
  assert.equal(reconcileGuidedModelSelection("Deleted", []), null);
});

test("custom ids used when no model is fixed", () => {
  const a = buildAllArgs({ ...base, currentPreset: "custom", customIds: "a,b" }).args;
  assert.ok(a.includes("-CatalogId"));
});

test("context sizes pass through as -ContextSizes csv", () => {
  const a = buildAllArgs({ ...base, currentPreset: "custom", customIds: "a", contextSizes: [16384, 32768] }).args;
  const i = a.indexOf("-ContextSizes");
  assert.ok(i >= 0, "should include -ContextSizes");
  assert.equal(a[i + 1], "16384,32768");
});

test("remembered custom context sizes do not leak into normal guided runs", () => {
  const presetArgs = buildAllArgs({ ...base, currentPreset: "low", customIds: "", contextSizes: [16384, 32768] }).args;
  assert.equal(presetArgs.includes("-ContextSizes"), false);

  const localArgs = buildAllArgs({ ...base, fetchCatalog: false, currentPreset: "all", customIds: "", contextSizes: [16384, 32768] }).args;
  assert.equal(localArgs.includes("-ContextSizes"), false);
});

test("KV cache fill workload sweep passes through explicitly", () => {
  assert.deepEqual(buildAllArgs({ ...base, workloadSweep: "kv-cache-fill" }).args,
    ["all", "-FetchCatalog", "-Preset", "low", "-WorkloadSweep", "kv-cache-fill", "-BenchmarkScope", "load-curves"]);
});

test("benchmark scope maps to workload and speed-curve policy", () => {
  assert.deepEqual(policyForBenchmarkScope("baseline"), { workloadSweep: "baseline", fullSpeedCurve: false, optimizeModel: false, compareModels: false });
  assert.deepEqual(policyForBenchmarkScope("load-curves"), { workloadSweep: "kv-cache-fill", fullSpeedCurve: false, optimizeModel: false, compareModels: false });
  assert.deepEqual(policyForBenchmarkScope("exhaustive"), { workloadSweep: "kv-cache-fill", fullSpeedCurve: true, optimizeModel: false, compareModels: false });
  assert.deepEqual(policyForBenchmarkScope("optimize-model"), { workloadSweep: "baseline", fullSpeedCurve: true, optimizeModel: true, compareModels: false });
  assert.deepEqual(policyForBenchmarkScope("compare-models"), { workloadSweep: "baseline", fullSpeedCurve: false, optimizeModel: false, compareModels: true });
  assert.deepEqual(buildAllArgs({ ...base, workloadSweep: "kv-cache-fill", fullSpeedCurve: true }).args,
    ["all", "-FetchCatalog", "-Preset", "low", "-WorkloadSweep", "kv-cache-fill", "-FullSpeedCurve", "-BenchmarkScope", "exhaustive"]);
});

test("local diagnostic scopes preserve the selected exact model file", () => {
  const modelPath = "C:\\models\\gpt-oss-120b\\gpt-oss-120b-mxfp4-00001-of-00003.gguf";
  const cases = [
    { benchmarkScope: "baseline", workloadSweep: "baseline", fullSpeedCurve: false },
    { benchmarkScope: "load-curves", workloadSweep: "kv-cache-fill", fullSpeedCurve: false },
    { benchmarkScope: "exhaustive", workloadSweep: "kv-cache-fill", fullSpeedCurve: true },
  ];
  for (const scope of cases) {
    const args = buildAllArgs({
      ...base,
      modelFolder: "C:\\models",
      fetchCatalog: false,
      model: `path:${modelPath}`,
      limitedPlacementTargetPolicy: "off",
      ...scope,
    }).args;
    assert.equal(args[args.indexOf("-ModelPath") + 1], modelPath, scope.benchmarkScope);
    assert.equal(args.includes("-Model"), false, scope.benchmarkScope);
    assert.equal(args.includes("-FullSpeedCurve"), scope.fullSpeedCurve, scope.benchmarkScope);
    assert.equal(args.includes("-WorkloadSweep"), scope.workloadSweep !== "baseline", scope.benchmarkScope);
  }
});

test("Optimize model defaults to best-balanced config without overriding an explicit policy", () => {
  assert.equal(DEFAULT_OPTIMIZE_RECOMMENDATION_CATEGORY, "best-balanced-config");
  assert.equal(recommendationCategoryForScope("optimize-model", null), "best-balanced-config");
  assert.equal(recommendationCategoryForScope("optimize-model", "best-balanced-model"), "best-balanced-config");
  assert.equal(recommendationCategoryForScope("optimize-model", "right-sized"), "right-sized");
  assert.equal(recommendationCategoryForScope("compare-models", "right-sized"), "best-balanced-model");
  assert.equal(recommendationCategoryForScope("baseline", "best-balanced-model"), null);
});

test("optimize-model emits one exact model target and fresh-run arguments", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    optimizeTarget: {
      contextTokens: 65536,
      parallelism: 1,
      workloadKind: "kv-cache-fill",
      targetTokens: 60000,
      targetTokensProvenance: "guided-run-recommended",
      minimumObservedTokens: 59000,
      minimumObservedTokensProvenance: "guided-run-recommended",
      primaryKvProfile: "q8_0",
    },
  }).args;
  assert.equal(args[args.indexOf("-CatalogId") + 1], "qwen35-4b-q4km");
  assert.equal(args.includes("-Model"), false);
  assert.equal(args[args.indexOf("-BenchmarkScope") + 1], "optimize-model");
  assert.equal(args[args.indexOf("-TargetContextTokens") + 1], "65536");
  assert.equal(args[args.indexOf("-TargetTokensProvenance") + 1], "guided-run-recommended");
  assert.equal(args[args.indexOf("-TargetMinimumObservedTokens") + 1], "59000");
  assert.equal(args[args.indexOf("-TargetMinimumObservedTokensProvenance") + 1], "guided-run-recommended");
  assert.equal(args[args.indexOf("-TargetPrimaryKvProfile") + 1], "q8_0");
  assert.ok(args.includes("-Force"));
});

test("compare-models shallow run carries exact context, non-default parallelism, and f16 KV", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "compare-models",
    model: null,
    downloadRetention: "cleanup",
    optimizeTarget: {
      contextTokens: 65536,
      parallelism: 4,
      workloadKind: "kv-cache-fill",
      targetTokens: 60000,
      minimumObservedTokens: 59000,
      primaryKvProfile: "f16",
    },
  }).args;
  assert.equal(args[args.indexOf("-BenchmarkScope") + 1], "compare-models");
  assert.equal(args[args.indexOf("-ContextSizes") + 1], "65536");
  assert.equal(args[args.indexOf("-TargetParallelism") + 1], "4");
  assert.equal(args[args.indexOf("-TargetPrimaryKvProfile") + 1], "f16");
  assert.equal(args.includes("-TargetWorkloadKind"), false);
  assert.equal(args.includes("-FullSpeedCurve"), false);
  assert.equal(args[args.indexOf("-DownloadRetention") + 1], "keep-all");
  assert.ok(args.includes("-Force"));
});

test("local compare-models passes exact GGUF paths as JSON without scalar model filters", () => {
  const modelPaths = [
    "D:\\calibr models\\Qwen,3.5-4B-Q4_K_M.gguf",
    "D:\\calibr models\\Gemma E2B-Q8_0.gguf",
  ];
  const result = buildAllArgs({
    ...base,
    fetchCatalog: false,
    benchmarkScope: "compare-models",
    model: "must-not-leak",
    modelPaths,
    customIds: "must-not-leak",
    optimizeTarget: {
      contextTokens: 65536,
      parallelism: 1,
      workloadKind: "kv-cache-fill",
      targetTokens: 16384,
      minimumObservedTokens: 15360,
      primaryKvProfile: "f16",
    },
  });
  const pathsIndex = result.args.indexOf("-ModelPathsJson");
  assert.ok(pathsIndex >= 0);
  assert.deepEqual(JSON.parse(result.args[pathsIndex + 1]), modelPaths);
  assert.equal(result.args.includes("-Model"), false);
  assert.equal(result.args.includes("-ModelPath"), false);
  assert.equal(result.args.includes("-CatalogId"), false);
  assert.match(result.label, /-ModelPathsJson <2 exact paths>/);
  assert.doesNotMatch(result.label, /Qwen,3\.5/);
});
test("local optimize-model selects one exact GGUF path instead of a shared model name", () => {
  const modelPath = "D:\\models\\Qwen3.5-4B-Q8_0.gguf";
  const args = buildAllArgs({
    ...base,
    fetchCatalog: false,
    benchmarkScope: "optimize-model",
    model: `path:${modelPath}`,
    optimizeTarget: {
      contextTokens: 65536,
      parallelism: 1,
      workloadKind: "kv-cache-fill",
      targetTokens: 32000,
      minimumObservedTokens: 31000,
      primaryKvProfile: "f16",
    },
  }).args;
  assert.equal(args[args.indexOf("-ModelPath") + 1], modelPath);
  assert.equal(args.includes("-Model"), false);
  assert.deepEqual(decodeExactModelSelection(`path:${modelPath}`), { modelPath });
});

test("optimize-model rejects minimal polling because balanced RAM evidence would be missing", () => {
  assert.throws(() => buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    minimalPolling: true,
    optimizeTarget: {
      contextTokens: 65536,
      parallelism: 1,
      workloadKind: "kv-cache-fill",
      targetTokens: 60000,
      minimumObservedTokens: 59000,
      primaryKvProfile: "q8_0",
    },
  }), /require full telemetry/);
});

test("catalog optimize-model keeps the selected file so a unique launcher can remain usable", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "Qwen3.5-4B",
    optimizeTarget: {
      contextTokens: 65536,
      parallelism: 1,
      workloadKind: "kv-cache-fill",
      targetTokens: 60000,
      minimumObservedTokens: 59000,
      primaryKvProfile: "q8_0",
    },
  }).args;
  assert.equal(args[args.indexOf("-DownloadRetention") + 1], "keep-all");
});

test("download retention passes through as -DownloadRetention", () => {
  assert.deepEqual(buildAllArgs({ ...base, downloadRetention: "keep-all" }).args,
    ["all", "-FetchCatalog", "-Preset", "low", "-DownloadRetention", "keep-all"]);
});

test("VRAM warning threshold passes through as a run-scoped override", () => {
  assert.deepEqual(buildAllArgs({ ...base, vramUsageWarningPct: 15 }).args,
    ["all", "-FetchCatalog", "-Preset", "low", "-VramUsageWarningPct", "15"]);
});

test("model folder passes through as scan path and download destination", () => {
  assert.deepEqual(buildAllArgs({ ...base, modelFolder: "D:\\models" }).args,
    ["all", "-ScanPath", "D:\\models", "-Destination", "D:\\models", "-FetchCatalog", "-Preset", "low"]);
});

test("diagnostic scopes omit recommendation arguments", () => {
  const args = buildAllArgs({
    ...base,
    recommendationCategory: "right-sized",
    evalFloorProfile: "chat",
  }).args;
  assert.equal(args.includes("-RecommendationCategory"), false);
  assert.equal(args.includes("-EvalFloorProfile"), false);
});

test("targeted scopes require and emit recommendation arguments", () => {
  const target = {
    contextTokens: 65536,
    parallelism: 1,
    workloadKind: "kv-cache-fill",
    targetTokens: 60000,
    minimumObservedTokens: 59000,
    primaryKvProfile: "f16",
  };
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: "right-sized",
    evalFloorProfile: "chat",
    optimizeTarget: target,
  }).args;
  assert.equal(evalFloorTps("chat"), 7);
  assert.equal(args[args.indexOf("-RecommendationCategory") + 1], "right-sized");
  assert.equal(args[args.indexOf("-EvalFloorProfile") + 1], "chat");
  assert.throws(() => buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: null,
    evalFloorProfile: null,
    optimizeTarget: target,
  }), /require a recommendation category and generation floor profile/);
});

// --- best-long-context and lowest-memory-usable-chat, landed by
// 2026-07-25-reachable-categories-and-context-floor.md, now wired into the
// wizard's own selectable set. experimental-frontier (also landed by that
// branch) is deliberately NOT part of RECOMMENDATION_CATEGORY_VALUES -- see
// the comment on that constant and the final report for this branch:
// optimize-model inventory requires exactly one model_path/variant per
// session, so the category's only
// axis (maximize total GGUF parameters across candidates) is structurally a
// no-op in the only wizard flow that could host it. It remains reachable
// via -RecommendationCategory experimental-frontier against a real
// multi-model catalog/preset scope on the raw CLI. ----------------------

test("the wizard's recommendation category set includes both new optimize-model categories, grouped ahead of the compare-models-only value; experimental-frontier is excluded", () => {
  assert.deepEqual(RECOMMENDATION_CATEGORY_VALUES, [
    "fastest-usable-eval",
    "right-sized",
    "best-balanced-config",
    "best-long-context",
    "lowest-memory-usable-chat",
    "best-balanced-model",
  ]);
  assert.equal(RECOMMENDATION_CATEGORY_VALUES.includes("experimental-frontier"), false);
});

test("recommendationCategoryLabel: the two new categories read bare, matching README's un-tagged description", () => {
  assert.equal(recommendationCategoryLabel("fastest-usable-eval"), "fastest-usable-eval");
  assert.equal(recommendationCategoryLabel("best-long-context"), "best-long-context");
  assert.equal(recommendationCategoryLabel("lowest-memory-usable-chat"), "lowest-memory-usable-chat");
});

test("recommendationCategoryForScope keeps forcing/defaulting exactly as before with the widened category set", () => {
  assert.equal(recommendationCategoryForScope("compare-models", "lowest-memory-usable-chat"), "best-balanced-model");
  assert.equal(recommendationCategoryForScope("optimize-model", null), "best-balanced-config");
  assert.equal(recommendationCategoryForScope("optimize-model", "best-long-context"), "best-long-context");
  assert.equal(recommendationCategoryForScope("optimize-model", "lowest-memory-usable-chat"), "lowest-memory-usable-chat");
  // Non-targeted scopes only null out the compare-models-only value; every
  // other current selection -- including the two new categories -- passes
  // through unchanged. Pre-existing behavior (the third branch keys only on
  // "=== best-balanced-model"), unmodified by this branch; asserted here so
  // the widened set is proven not to have disturbed it.
  assert.equal(recommendationCategoryForScope("baseline", "lowest-memory-usable-chat"), "lowest-memory-usable-chat");
  assert.equal(recommendationCategoryForScope("baseline", "best-long-context"), "best-long-context");
  assert.equal(recommendationCategoryForScope("baseline", "best-balanced-model"), null);
});

// --- context floor: buildAllArgs wiring (Part 2) -------------------------
// lowest-memory-usable-chat's context floor: buildAllArgs must emit
// -ContextFloor for a preset selection or -ContextFloorTokens for a manual
// one, NEVER both, and neither flag for any other category.

const floorTarget = {
  contextTokens: 65536,
  parallelism: 1,
  workloadKind: "kv-cache-fill",
  targetTokens: 60000,
  minimumObservedTokens: 59000,
  primaryKvProfile: "f16",
};

test("context floor: a preset selection emits -ContextFloor <name>, never -ContextFloorTokens", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: "lowest-memory-usable-chat",
    evalFloorProfile: "chat",
    optimizeTarget: floorTarget,
    contextFloorSelection: { kind: "preset", preset: "medium" },
  }).args;
  assert.equal(args[args.indexOf("-ContextFloor") + 1], "medium");
  assert.equal(args.includes("-ContextFloorTokens"), false);
});

test("context floor: a manual selection emits -ContextFloorTokens <N>, never -ContextFloor", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: "lowest-memory-usable-chat",
    evalFloorProfile: "chat",
    optimizeTarget: floorTarget,
    contextFloorSelection: { kind: "manual", tokens: 24576 },
  }).args;
  assert.equal(args[args.indexOf("-ContextFloorTokens") + 1], "24576");
  assert.equal(args.includes("-ContextFloor"), false);
});

test("context floor: a manual selection with no entered value yet (tokens: null) emits neither flag", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: "lowest-memory-usable-chat",
    evalFloorProfile: "chat",
    optimizeTarget: floorTarget,
    contextFloorSelection: { kind: "manual", tokens: null },
  }).args;
  assert.equal(args.includes("-ContextFloor"), false);
  assert.equal(args.includes("-ContextFloorTokens"), false);
});

test("context floor: a JS-constructed selection carrying both a preset and a stray tokens key still emits exactly one flag (kind alone drives the branch)", () => {
  // TypeScript's discriminated union makes "both set" unconstructible from
  // guidedRunReducer.ts/GuidedRunView.tsx, but this plain .mjs test isn't
  // type-checked -- assert the runtime branch is exclusive on `kind`
  // regardless, as defense in depth alongside the type-level guarantee.
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: "lowest-memory-usable-chat",
    evalFloorProfile: "chat",
    optimizeTarget: floorTarget,
    contextFloorSelection: { kind: "preset", preset: "high", tokens: 999 },
  }).args;
  assert.equal(args[args.indexOf("-ContextFloor") + 1], "high");
  assert.equal(args.includes("-ContextFloorTokens"), false);
});

test("context floor: no selection at all emits neither flag (an absent floor is a valid, floor-free run)", () => {
  const args = buildAllArgs({
    ...base,
    benchmarkScope: "optimize-model",
    model: "catalog:qwen35-4b-q4km",
    recommendationCategory: "lowest-memory-usable-chat",
    evalFloorProfile: "chat",
    optimizeTarget: floorTarget,
  }).args;
  assert.equal(args.includes("-ContextFloor"), false);
  assert.equal(args.includes("-ContextFloorTokens"), false);
});

test("context floor: any category other than lowest-memory-usable-chat emits neither flag, even when a selection is supplied", () => {
  // experimental-frontier is excluded from the wizard entirely (see
  // guidedRunReducer.ts); the categories below are exactly the wizard's
  // remaining optimize-model-reachable, non-floor categories.
  for (const category of ["fastest-usable-eval", "right-sized", "best-balanced-config", "best-long-context"]) {
    const args = buildAllArgs({
      ...base,
      benchmarkScope: "optimize-model",
      model: "catalog:qwen35-4b-q4km",
      recommendationCategory: category,
      evalFloorProfile: "chat",
      optimizeTarget: floorTarget,
      contextFloorSelection: { kind: "preset", preset: "medium" },
    }).args;
    assert.equal(args.includes("-ContextFloor"), false, category);
    assert.equal(args.includes("-ContextFloorTokens"), false, category);
  }
});

test("model folder scan returns 0 for empty or missing paths", () => {
  assert.equal(countGgufModels(""), 0);
  assert.deepEqual(scanLocalModelNames(""), []);
  assert.equal(countGgufModels(join(tmpdir(), "calibr-missing-model-folder")), 0);
});

test("model folder scan counts local gguf files and exposes model names", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-model-folder-"));
  try {
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "Qwen3.5-9B-Q4_K_M.gguf"), "stub");
    writeFileSync(join(root, "nested", "Gemma-4-E2B-it.F16.gguf"), "stub");
    writeFileSync(join(root, "nested", "mmproj-F16.gguf"), "stub");
    writeFileSync(join(root, "notes.txt"), "ignore");
    assert.equal(countGgufModels(root), 2);
    assert.deepEqual(scanLocalModelNames(root), ["Gemma-4-E2B-it", "Qwen3.5-9B"]);
    assert.deepEqual(scanLocalModelChoices(root).map(choice => choice.label), [
      "Gemma-4-E2B-it.F16.gguf",
      "Qwen3.5-9B-Q4_K_M.gguf",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mmproj gguf files are support assets, not selectable models", () => {
  assert.equal(isSelectableModelGguf("mmproj-F16.gguf"), false);
  assert.equal(isSelectableModelGguf("MMProj-model-f16-12B.gguf"), false);
  assert.equal(isSelectableModelGguf("Gemma-4-E2B-it.F16.gguf"), true);
});

test("local model name parser mirrors common variant suffixes", () => {
  assert.equal(modelNameFromGgufFileName("Qwen3.5-9B-Q4_K_M.gguf"), "Qwen3.5-9B");
  assert.equal(modelNameFromGgufFileName("Phi-4-mini-instruct.Q8_0.gguf"), "Phi-4-mini-instruct");
  assert.equal(
    modelNameFromGgufFileName("gpt-oss-120b-mxfp4-00001-of-00003.gguf"),
    "gpt-oss-120b",
  );
  assert.equal(
    modelNameFromGgufFileName("Qwen3.5-122B-A10B-UD-Q3_K_XL-00001-of-00002.gguf"),
    "Qwen3.5-122B-A10B",
  );
});

test("local model scan exposes one entry for a complete GGUF shard set", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-model-shards-"));
  try {
    const first = "Qwen3.5-122B-A10B-UD-Q3_K_XL-00001-of-00002.gguf";
    const second = "Qwen3.5-122B-A10B-UD-Q3_K_XL-00002-of-00002.gguf";
    writeFileSync(join(root, first), "stub");
    writeFileSync(join(root, second), "stub");

    assert.equal(isSelectableModelGguf(first), true);
    assert.equal(isSelectableModelGguf(second), false);
    assert.equal(countGgufModels(root), 1);
    assert.deepEqual(scanLocalModelChoices(root).map(choice => ({
      label: choice.label,
      model: choice.model,
      modelPath: choice.modelPath,
      modelSizeBytes: choice.modelSizeBytes,
      shardPaths: choice.shardPaths,
    })), [{
      label: first,
      model: "Qwen3.5-122B-A10B",
      modelPath: join(root, first),
      modelSizeBytes: 8,
      shardPaths: [join(root, first), join(root, second)],
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local model scan omits incomplete GGUF shard sets", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-incomplete-shards-"));
  try {
    writeFileSync(
      join(root, "Gemma-4-27B-Q4_K_M-00001-of-00003.gguf"),
      "stub",
    );
    writeFileSync(
      join(root, "Gemma-4-27B-Q4_K_M-00003-of-00003.gguf"),
      "stub",
    );

    assert.equal(countGgufModels(root), 0);
    assert.deepEqual(scanLocalModelChoices(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
