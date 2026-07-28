// Focused unit tests for the guided-run wizard's trickier pure transitions:
// scope changes, custom-selection persistence, and target-setup derivation.
// These are the same functions GuidedRunView.tsx wires to component state via
// setState/onSessionChange (see applyScopeSelection, stepPresetScope,
// applyTargetContext, and the "targetSetup" activate() case).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTEXT_FLOOR_MANUAL_OPTION,
  GUIDED_RECOMMENDED_TARGET_PROVENANCE,
  GUIDED_TARGET_PROVENANCE,
  computeContextFloorStepPatch,
  computePresetStepPatch,
  computeScopeSelectionPatch,
  computeTargetContextPatch,
  computeTargetSetupTogglePatch,
  contextFloorSelectionLabel,
} from "../../dist/console/guidedRun/guidedRunReducer.js";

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

// --- scope changes: computeScopeSelectionPatch --------------------------

test("scope selection: a single named tier clears custom ids and keeps a still-valid model", () => {
  const patch = computeScopeSelectionPatch(["middle"], "Middle B", false, catalog, presets);
  assert.deepEqual(patch, {
    currentPreset: "middle",
    selectedScopeNames: ["middle"],
    customIds: "",
    customCtxSizes: null,
    model: "Middle B",
  });
});

test("scope selection: a single named tier resets a model that is no longer in scope", () => {
  const patch = computeScopeSelectionPatch(["middle"], "Low A", false, catalog, presets);
  assert.equal(patch.model, null);
});

test("scope selection: choosing 'all' clears custom ids regardless of prior checks", () => {
  const patch = computeScopeSelectionPatch(["all"], null, false, catalog, presets);
  assert.deepEqual(patch, {
    currentPreset: "all",
    selectedScopeNames: ["all"],
    customIds: "",
    customCtxSizes: null,
    model: null,
  });
});

test("scope selection: an empty check set defaults to 'all'", () => {
  const patch = computeScopeSelectionPatch([], null, false, catalog, presets);
  assert.equal(patch.currentPreset, "all");
  assert.equal(patch.customIds, "");
});

test("scope selection: two or more named tiers expand to an explicit catalog id list", () => {
  const patch = computeScopeSelectionPatch(["low", "middle"], null, false, catalog, presets);
  assert.equal(patch.customIds, "low-a-q4,middle-b-q4,middle-b-q8");
  assert.equal(patch.currentPreset, "all");
  assert.deepEqual(patch.selectedScopeNames, ["low", "middle"]);
});

test("scope selection: exact-model (optimize) reconciliation only keeps a fully-qualified catalog selection", () => {
  const multiTier = computeScopeSelectionPatch(["low", "middle"], "catalog:middle-b-q8", true, catalog, presets);
  assert.equal(multiTier.model, "catalog:middle-b-q8");

  const narrowedToLow = computeScopeSelectionPatch(["low"], "catalog:middle-b-q8", true, catalog, presets);
  assert.equal(narrowedToLow.model, null);
});

// --- scope changes: computePresetStepPatch -------------------------------

const presetCycleNames = ["all", "low", "middle", "high"];

test("preset step: right/left cycle through named tiers and wrap at the ends", () => {
  assert.equal(computePresetStepPatch(1, "", presetCycleNames, "low", null, false, catalog, presets).currentPreset, "middle");
  assert.equal(computePresetStepPatch(-1, "", presetCycleNames, "low", null, false, catalog, presets).currentPreset, "all");
  assert.equal(computePresetStepPatch(-1, "", presetCycleNames, "all", null, false, catalog, presets).currentPreset, "high");
  assert.equal(computePresetStepPatch(1, "", presetCycleNames, "high", null, false, catalog, presets).currentPreset, "all");
});

test("preset step: an active custom selection always steps back to 'all' first", () => {
  const patch = computePresetStepPatch(1, "low-a-q4,middle-b-q4", presetCycleNames, "middle", null, false, catalog, presets);
  assert.equal(patch.currentPreset, "all");
  assert.equal(patch.customIds, "");
  assert.deepEqual(patch.selectedScopeNames, ["all"]);
});

test("preset step: a still-valid model survives the step, an invalid one resets to null", () => {
  const kept = computePresetStepPatch(1, "", presetCycleNames, "low", "Middle B", false, catalog, presets);
  assert.equal(kept.currentPreset, "middle");
  assert.equal(kept.model, "Middle B");

  const reset = computePresetStepPatch(1, "", presetCycleNames, "low", "Low A", false, catalog, presets);
  assert.equal(reset.model, null);
});

// --- target-setup derivation: computeTargetContextPatch ------------------

test("target context: Custom mode only changes the context, nothing else", () => {
  const patch = computeTargetContextPatch(99999, true, 512, 128);
  assert.deepEqual(patch, { targetContextTokens: 99999 });
});

test("target context: Recommended mode derives validation depth and minimum evidence", () => {
  const at65536 = computeTargetContextPatch(65536, false, 512, 128);
  assert.deepEqual(at65536, {
    targetContextTokens: 65536,
    targetTokens: 32000,
    targetTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
    targetMinimumObservedTokens: 30976,
    targetMinimumObservedTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
  });

  const at16384 = computeTargetContextPatch(16384, false, 512, 128);
  assert.equal(at16384.targetTokens, 15744);
  assert.equal(at16384.targetMinimumObservedTokens, 14720);
});

test("target context: Recommended mode with no valid depth budget nulls both derived fields", () => {
  const patch = computeTargetContextPatch(500, false, 512, 128);
  assert.equal(patch.targetTokens, null);
  assert.equal(patch.targetMinimumObservedTokens, null);
  assert.equal(patch.targetTokensProvenance, GUIDED_RECOMMENDED_TARGET_PROVENANCE);
});

// --- target-setup derivation: computeTargetSetupTogglePatch --------------

test("target setup toggle: switching to Custom leaves every other target field untouched", () => {
  const patch = computeTargetSetupTogglePatch(false, 65536, 512, 128);
  assert.deepEqual(patch, { targetCustom: true });
});

test("target setup toggle: switching back to Recommended resets parallelism/workload/KV and re-derives depth", () => {
  const patch = computeTargetSetupTogglePatch(true, 65536, 512, 128);
  assert.deepEqual(patch, {
    targetCustom: false,
    targetParallelism: 1,
    targetWorkloadKind: "kv-cache-fill",
    targetPrimaryKvProfile: "f16",
    targetTokens: 32000,
    targetTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
    targetMinimumObservedTokens: 30976,
    targetMinimumObservedTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
  });
});

test("target setup toggle: switching back to Recommended with no context yet nulls the derived depth", () => {
  const patch = computeTargetSetupTogglePatch(true, null, 512, 128);
  assert.equal(patch.targetTokens, null);
  assert.equal(patch.targetMinimumObservedTokens, null);
  assert.equal(patch.targetParallelism, 1);
});

// --- custom-selection persistence: the CustomScopeView submit path -------
// GuidedRunView derives a single targeted context from the custom picker's
// selected sizes (targetContextFromSelection), then feeds it through the same
// computeTargetContextPatch used above. GUIDED_TARGET_PROVENANCE marks an
// explicit (non-recommended) validation-depth override that a reopened
// picker must not silently clobber back to a recommended value.

test("custom-selection persistence: an explicit validation-depth override keeps its provenance", () => {
  assert.equal(GUIDED_TARGET_PROVENANCE, "guided-run-explicit");
  assert.equal(GUIDED_RECOMMENDED_TARGET_PROVENANCE, "guided-run-recommended");
  assert.notEqual(GUIDED_TARGET_PROVENANCE, GUIDED_RECOMMENDED_TARGET_PROVENANCE);
});

// --- context floor: computeContextFloorStepPatch / contextFloorSelectionLabel ---
// Mirrors the GuidedRunView "contextFloor" activate() case: a single flat
// cycle over [...presetNames, "manual"], where landing on "manual" always
// returns a fresh (tokens: null) selection -- GuidedRunView is the one that
// turns that into an open numeric editor; this function never opens UI.

const floorPresets = ["low", "medium", "high"];

test("context floor step: cycles preset -> preset -> ... -> manual -> wraps to the first preset", () => {
  assert.deepEqual(computeContextFloorStepPatch(null, floorPresets), { kind: "preset", preset: "low" });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "preset", preset: "low" }, floorPresets), { kind: "preset", preset: "medium" });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "preset", preset: "medium" }, floorPresets), { kind: "preset", preset: "high" });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "preset", preset: "high" }, floorPresets), { kind: "manual", tokens: null });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "manual", tokens: 24576 }, floorPresets), { kind: "preset", preset: "low" });
});

test("context floor step: an unconfigured preset name in the current selection recovers to the first cycle position", () => {
  assert.deepEqual(computeContextFloorStepPatch({ kind: "preset", preset: "deleted-preset" }, floorPresets), { kind: "preset", preset: "low" });
});

test("context floor step: the cycle domain is whatever presetNames names, not a hardcoded low|medium|high", () => {
  assert.deepEqual(computeContextFloorStepPatch(null, ["tiny", "huge"]), { kind: "preset", preset: "tiny" });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "preset", preset: "tiny" }, ["tiny", "huge"]), { kind: "preset", preset: "huge" });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "preset", preset: "huge" }, ["tiny", "huge"]), { kind: "manual", tokens: null });
});

test("context floor step: zero configured presets still offers manual on every activation", () => {
  assert.deepEqual(computeContextFloorStepPatch(null, []), { kind: "manual", tokens: null });
  assert.deepEqual(computeContextFloorStepPatch({ kind: "manual", tokens: 8192 }, []), { kind: "manual", tokens: null });
});

test("context floor label: <choose>, a bare preset name, and a manual token count or pending state", () => {
  assert.equal(contextFloorSelectionLabel(null), "<choose>");
  assert.equal(contextFloorSelectionLabel({ kind: "preset", preset: "medium" }), "medium");
  assert.equal(contextFloorSelectionLabel({ kind: "manual", tokens: null }), "manual (<choose>)");
  assert.equal(contextFloorSelectionLabel({ kind: "manual", tokens: 24576 }), "manual (24576 tokens)");
});

test("CONTEXT_FLOOR_MANUAL_OPTION is the reserved cycle sentinel", () => {
  assert.equal(CONTEXT_FLOOR_MANUAL_OPTION, "manual");
});
