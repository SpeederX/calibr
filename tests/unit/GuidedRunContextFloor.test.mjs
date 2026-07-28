// Rendered (ink-testing-library) tests for the Guided Run context-floor row
// (2026-07-25-guided-run-category-and-floor-selection.md, Part 2): the row
// appears only for the lowest-memory-usable-chat recommendation category,
// cycles preset names read from config (never a hardcoded low|medium|high),
// and both the preset and manual paths must reach the real buildAllArgs()
// used by the "run" row -- not a re-implementation of its logic.
//
// Local config below adds a "team-custom" preset alongside the shipped
// low/medium/high (config.default.json's presets always merge in -- see
// engineHost/engineConfig.ts's deepMerge) so cycling through a
// maintainer-added, non-standard preset name is exercised for real.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-context-floor-data-"));
process.env.CALIBR_STATE_DIR = join(dataDir, "state");
process.env.CALIBR_CACHE_DIR = join(dataDir, "cache");
process.env.CALIBR_RESULTS_DIR = join(dataDir, "results");
process.env.CALIBR_LOG_DIR = join(dataDir, "log");
process.env.CALIBR_CONFIG = join(dataDir, "config.json");
writeFileSync(process.env.CALIBR_CONFIG, JSON.stringify({
  recommendation: {
    context_floor_presets: { "team-custom": 12345 },
    context_floor_default: "medium",
  },
}), "utf8");

const { GuidedRunView } = await import("../../dist/console/guidedRun/GuidedRunView.js");

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Fixed-count navigation races under CPU load (this repo has been bitten by
// exactly that -- see GuidedRunLocalScope.test.mjs). Poll for the target
// row/state's rendered text with ANSI stripped instead of assuming an offset
// or a press count.
async function pressUntil(stdin, lastFrame, input, pattern, max = 30, delay = 15) {
  for (let i = 0; i < max && !pattern.test(stripAnsi(lastFrame())); i += 1) {
    stdin.write(input);
    await tick(delay);
  }
}

test("context floor row appears only for lowest-memory-usable-chat, preselected to the configured default", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "optimize-model",
        currentPreset: "all",
        targetContextTokens: 65536,
      },
      onRun: () => { throw new Error("cycling the category should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    await pressUntil(stdin, lastFrame, "\x1B[B", /^>\s+recommendation:/m);
    assert.match(stripAnsi(lastFrame()), /^>\s+recommendation:/m);

    // best-balanced-config (the optimize-model default) has no floor row.
    assert.match(stripAnsi(lastFrame()), /recommendation:\s+best-balanced-config \(experimental\)/);
    assert.doesNotMatch(stripAnsi(lastFrame()), /context floor:/);

    // experimental-frontier is deliberately excluded from this cycle -- see
    // guidedRunReducer.ts's RECOMMENDATION_CATEGORY_VALUES comment.
    const steps = [
      ["best-long-context", "best-long-context"],
      ["lowest-memory-usable-chat", "lowest-memory-usable-chat"],
      ["fastest-usable-eval", "fastest-usable-eval"],
      ["right-sized", "right-sized (experimental)"],
      ["best-balanced-config", "best-balanced-config (experimental)"],
    ];
    for (const [category, label] of steps) {
      const target = new RegExp(`recommendation:\\s+${escapeRegExp(label)}`);
      await pressUntil(stdin, lastFrame, "\r", target);
      const frame = stripAnsi(lastFrame());
      assert.match(frame, target, category);
      if (category === "lowest-memory-usable-chat") {
        // config_floor_default: "medium" from the local config above.
        assert.match(frame, /context floor:\s+medium/, "floor row should show the configured default preset");
      } else {
        assert.doesNotMatch(frame, /context floor:/, `floor row must not appear for ${category}`);
      }
    }
  } finally {
    unmount();
  }
});

test("experimental-frontier never appears while cycling the recommendation row in optimize-model (deliberately excluded, see guidedRunReducer.ts)", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "optimize-model",
        currentPreset: "all",
        targetContextTokens: 65536,
      },
      onRun: () => { throw new Error("cycling the category should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    await pressUntil(stdin, lastFrame, "\x1B[B", /^>\s+recommendation:/m);
    // A full cycle is 5 optimize-model options; press well past that and
    // confirm "experimental-frontier" is never once rendered.
    for (let i = 0; i < 12; i += 1) {
      stdin.write("\r");
      await tick(15);
      assert.doesNotMatch(stripAnsi(lastFrame()), /experimental-frontier/, `press ${i + 1}`);
    }
  } finally {
    unmount();
  }
});

test("context floor row cycles every configured preset, including a non-hardcoded name, then offers manual", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "optimize-model",
        currentPreset: "all",
        targetContextTokens: 65536,
        recommendationCategory: "lowest-memory-usable-chat",
        evalFloorProfile: "chat",
      },
      onRun: () => { throw new Error("cycling the floor row should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    await pressUntil(stdin, lastFrame, "\x1B[B", /^>\s+context floor:/m);
    assert.match(stripAnsi(lastFrame()), /^>\s+context floor:/m);
    assert.match(stripAnsi(lastFrame()), /context floor:\s+medium/); // configured default, preselected

    stdin.write("\r"); await tick(15); // medium -> high
    assert.match(stripAnsi(lastFrame()), /context floor:\s+high/);

    stdin.write("\r"); await tick(15); // high -> team-custom (proves names come from config, not low|medium|high)
    assert.match(stripAnsi(lastFrame()), /context floor:\s+team-custom/);

    stdin.write("\r"); await tick(15); // team-custom -> manual: opens the numeric editor
    let frame = stripAnsi(lastFrame());
    assert.match(frame, /context floor tokens \(manual\)/);
    assert.match(frame, /value:\s+\(empty\)/);

    stdin.write("\x1B"); await tick(15); // esc cancels back to form, selection unchanged (still team-custom)
    frame = stripAnsi(lastFrame());
    assert.doesNotMatch(frame, /context floor tokens \(manual\)/);
    assert.match(frame, /context floor:\s+team-custom/);
  } finally {
    unmount();
  }
});

function makeLocalOptimizeModelSession(modelPath, overrides = {}) {
  return {
    fetchCatalog: false,
    benchmarkScope: "optimize-model",
    currentPreset: "all",
    model: `path:${modelPath}`,
    targetContextTokens: 65536,
    recommendationCategory: "lowest-memory-usable-chat",
    evalFloorProfile: "chat",
    llamaDecision: { kind: "local", path: "C:\\llama\\llama-server.exe" },
    ...overrides,
  };
}

test("context floor: preset selection reaches the real buildAllArgs path as -ContextFloor <preset>", async () => {
  const modelDir = mkdtempSync(join(tmpdir(), "calibr-context-floor-model-"));
  const modelPath = join(modelDir, "Solo-Model-Q4_K_M.gguf");
  writeFileSync(modelPath, "stub");
  let captured = null;
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: makeLocalOptimizeModelSession(modelPath, { modelFolder: modelDir }),
      onRun: (args, label) => { captured = { args, label }; },
      onCancel: () => { throw new Error("unexpected cancel"); },
    }),
  );
  try {
    await tick();
    await pressUntil(stdin, lastFrame, "\x1B[B", /^>\s+context floor:/m);
    assert.match(stripAnsi(lastFrame()), /context floor:\s+medium/);
    stdin.write("\r"); await tick(15); // medium -> high
    assert.match(stripAnsi(lastFrame()), /context floor:\s+high/);

    await pressUntil(stdin, lastFrame, "\x1B[B", /^> > start Optimize model/m);
    assert.match(stripAnsi(lastFrame()), /^> > start Optimize model/m);
    stdin.write("\r");
    await tick(50);

    assert.ok(captured, "onRun should have been called");
    assert.equal(captured.args[captured.args.indexOf("-ContextFloor") + 1], "high");
    assert.equal(captured.args.includes("-ContextFloorTokens"), false);
    assert.equal(captured.args[captured.args.indexOf("-RecommendationCategory") + 1], "lowest-memory-usable-chat");
    assert.match(captured.label, /-ContextFloor high/);
  } finally {
    unmount();
    rmSync(modelDir, { recursive: true, force: true });
  }
});

test("context floor: manual entry reaches the real buildAllArgs path as -ContextFloorTokens <N>", async () => {
  const modelDir = mkdtempSync(join(tmpdir(), "calibr-context-floor-model-manual-"));
  const modelPath = join(modelDir, "Solo-Model-Q4_K_M.gguf");
  writeFileSync(modelPath, "stub");
  let captured = null;
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: makeLocalOptimizeModelSession(modelPath, { modelFolder: modelDir }),
      onRun: (args, label) => { captured = { args, label }; },
      onCancel: () => { throw new Error("unexpected cancel"); },
    }),
  );
  try {
    await tick();
    await pressUntil(stdin, lastFrame, "\x1B[B", /^>\s+context floor:/m);
    // medium -> high -> team-custom -> manual
    stdin.write("\r"); await tick(15);
    stdin.write("\r"); await tick(15);
    stdin.write("\r"); await tick(15);
    assert.match(stripAnsi(lastFrame()), /context floor tokens \(manual\)/);

    for (const ch of "24576") { stdin.write(ch); await tick(10); }
    stdin.write("\r");
    await tick(30);
    assert.match(stripAnsi(lastFrame()), /context floor:\s+manual \(24576 tokens\)/);

    await pressUntil(stdin, lastFrame, "\x1B[B", /^> > start Optimize model/m);
    stdin.write("\r");
    await tick(50);

    assert.ok(captured, "onRun should have been called");
    assert.equal(captured.args[captured.args.indexOf("-ContextFloorTokens") + 1], "24576");
    assert.equal(captured.args.includes("-ContextFloor"), false);
    assert.match(captured.label, /-ContextFloorTokens 24576/);
  } finally {
    unmount();
    rmSync(modelDir, { recursive: true, force: true });
  }
});

test("context floor selection round-trips through session persistence", async () => {
  // Write leg: interacting with the row reports the new selection through
  // onSessionChange, the same way recommendationCategory/evalFloorProfile do.
  const patches = [];
  const write = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "optimize-model",
        currentPreset: "all",
        targetContextTokens: 65536,
        recommendationCategory: "lowest-memory-usable-chat",
        evalFloorProfile: "chat",
      },
      onSessionChange: patch => patches.push(patch),
      onRun: () => { throw new Error("unexpected run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    await pressUntil(write.stdin, write.lastFrame, "\x1B[B", /^>\s+context floor:/m);
    write.stdin.write("\r"); // medium -> high
    await tick(20);
    const applied = patches.find(p => p.contextFloorSelection?.kind === "preset");
    assert.deepEqual(applied?.contextFloorSelection, { kind: "preset", preset: "high" });
  } finally {
    write.unmount();
  }

  // Read leg: a session that already carries a manual selection (as if
  // restored from a prior run) is honored immediately on mount, not reset
  // to the configured default.
  const read = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "optimize-model",
        currentPreset: "all",
        targetContextTokens: 65536,
        recommendationCategory: "lowest-memory-usable-chat",
        evalFloorProfile: "chat",
        contextFloorSelection: { kind: "manual", tokens: 98304 },
      },
      onRun: () => { throw new Error("unexpected run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    await pressUntil(read.stdin, read.lastFrame, "\x1B[B", /^>\s+context floor:/m);
    assert.match(stripAnsi(read.lastFrame()), /context floor:\s+manual \(98304 tokens\)/);
  } finally {
    read.unmount();
  }
});

test.after(() => rmSync(dataDir, { recursive: true, force: true }));
