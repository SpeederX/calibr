import { test } from "node:test";
import assert from "node:assert/strict";
import { contextFloorDefaultPresetName, contextFloorPresetNames, resolveContextFloor } from "../../dist/engine/results/contextFloor.js";

// Mirrors the shipped config.default.json recommendation block.
function cfg(overrides = {}) {
  return {
    recommendation: {
      context_floor_presets: { low: 8192, medium: 16384, high: 32768 },
      context_floor_default: "medium",
      ...overrides,
    },
  };
}

test("resolves the configured default preset when neither preset nor tokens is supplied", () => {
  assert.deepEqual(resolveContextFloor(cfg()), { tokens: 16384, provenance: "preset:medium" });
});

test("resolves an explicit preset name, overriding the configured default", () => {
  assert.deepEqual(resolveContextFloor(cfg(), "high"), { tokens: 32768, provenance: "preset:high" });
  assert.deepEqual(resolveContextFloor(cfg(), "low"), { tokens: 8192, provenance: "preset:low" });
});

test("resolves an explicit manual token count", () => {
  assert.deepEqual(resolveContextFloor(cfg(), null, 24576), { tokens: 24576, provenance: "manual" });
});

test("an explicit token count always wins over a preset name, even when both are supplied", () => {
  assert.deepEqual(resolveContextFloor(cfg(), "high", 24576), { tokens: 24576, provenance: "manual" });
});

test("an empty/whitespace preset name is treated as not supplied and falls back to the configured default", () => {
  assert.deepEqual(resolveContextFloor(cfg(), ""), { tokens: 16384, provenance: "preset:medium" });
  assert.deepEqual(resolveContextFloor(cfg(), "   "), { tokens: 16384, provenance: "preset:medium" });
  assert.deepEqual(resolveContextFloor(cfg(), undefined), { tokens: 16384, provenance: "preset:medium" });
});

test("an unknown preset name is rejected (null) rather than falling back to the default", () => {
  assert.equal(resolveContextFloor(cfg(), "ultra"), null);
});

test("rejects non-integer, zero, and negative explicit token counts without falling back to a preset", () => {
  for (const bad of [0, -1, 24576.5, NaN, Infinity]) {
    assert.equal(resolveContextFloor(cfg(), "medium", bad), null, String(bad));
  }
});

test("rejects a non-number explicit token count", () => {
  assert.equal(resolveContextFloor(cfg(), null, "24576"), null);
});

test("a missing or non-object config resolves to null rather than throwing", () => {
  assert.equal(resolveContextFloor(undefined), null);
  assert.equal(resolveContextFloor(null), null);
  assert.equal(resolveContextFloor("not an object"), null);
  assert.equal(resolveContextFloor(42), null);
  assert.equal(resolveContextFloor([]), null);
});

test("a config missing the recommendation block resolves to null", () => {
  assert.equal(resolveContextFloor({}), null);
});

test("a config with a malformed presets table resolves to null", () => {
  assert.equal(resolveContextFloor({ recommendation: { context_floor_presets: "nope", context_floor_default: "medium" } }), null);
  assert.equal(resolveContextFloor({ recommendation: { context_floor_default: "medium" } }), null);
});

test("a config with a malformed default preset name resolves to null when no preset is explicitly requested", () => {
  assert.equal(resolveContextFloor(cfg({ context_floor_default: "" })), null);
  assert.equal(resolveContextFloor(cfg({ context_floor_default: 123 })), null);
  assert.equal(resolveContextFloor(cfg({ context_floor_default: null })), null);
});

test("a preset table entry that is not a positive integer resolves to null", () => {
  assert.equal(resolveContextFloor(cfg({ context_floor_presets: { medium: "16384" } }), "medium"), null);
  assert.equal(resolveContextFloor(cfg({ context_floor_presets: { medium: 0 } }), "medium"), null);
  assert.equal(resolveContextFloor(cfg({ context_floor_presets: { medium: -16384 } }), "medium"), null);
  assert.equal(resolveContextFloor(cfg({ context_floor_presets: { medium: 16384.5 } }), "medium"), null);
});

test("explicit tokens are still honored even when the config itself is entirely malformed", () => {
  assert.deepEqual(resolveContextFloor({}, null, 24576), { tokens: 24576, provenance: "manual" });
  assert.deepEqual(resolveContextFloor(undefined, null, 24576), { tokens: 24576, provenance: "manual" });
});

// --- contextFloorPresetNames / contextFloorDefaultPresetName -------------
// Display-only helpers added for the Guided Run wizard's context-floor row
// (2026-07-25-guided-run-category-and-floor-selection.md): the wizard needs
// preset NAMES to render/cycle, but must not gain a second reader of
// recommendation.context_floor_presets / context_floor_default, so these
// live right next to resolveContextFloor() and reuse its own parsing.

test("contextFloorPresetNames lists the configured preset names in declaration order", () => {
  assert.deepEqual(contextFloorPresetNames(cfg()), ["low", "medium", "high"]);
});

test("contextFloorPresetNames reflects whatever the config declares, not a hardcoded low|medium|high", () => {
  assert.deepEqual(
    contextFloorPresetNames(cfg({ context_floor_presets: { tiny: 4096, huge: 65536 } })),
    ["tiny", "huge"],
  );
});

test("contextFloorPresetNames returns an empty list for a missing/malformed config rather than throwing", () => {
  assert.deepEqual(contextFloorPresetNames(undefined), []);
  assert.deepEqual(contextFloorPresetNames({}), []);
  assert.deepEqual(contextFloorPresetNames({ recommendation: { context_floor_presets: "nope" } }), []);
});

test("contextFloorDefaultPresetName returns the configured default when it names a real preset", () => {
  assert.equal(contextFloorDefaultPresetName(cfg()), "medium");
  assert.equal(contextFloorDefaultPresetName(cfg({ context_floor_default: "high" })), "high");
});

test("contextFloorDefaultPresetName returns null when the default does not resolve to a real preset, or the config is malformed", () => {
  assert.equal(contextFloorDefaultPresetName(cfg({ context_floor_default: "ultra" })), null);
  assert.equal(contextFloorDefaultPresetName(cfg({ context_floor_default: "" })), null);
  assert.equal(contextFloorDefaultPresetName(undefined), null);
  assert.equal(contextFloorDefaultPresetName({}), null);
});
