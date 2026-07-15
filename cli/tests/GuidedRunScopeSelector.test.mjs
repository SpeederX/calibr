import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-scope-"));
process.env.CALIBR_DATA_DIR = dataDir;
process.env.CALIBR_CONFIG = join(dataDir, "config.json");

const { GuidedRunView } = await import("../dist/guidedRun/GuidedRunView.js");

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

test("scope row opens the guided catalog scope selector", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      onRun: () => { throw new Error("scope selector navigation should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    stdin.write("\x1B[B"); // folder
    await tick(15);
    stdin.write("\x1B[B"); // source
    await tick(15);
    stdin.write("\x1B[B"); // scope
    await tick(15);
    stdin.write("\r");
    await tick(50);
    const frame = lastFrame();
    assert.match(frame, /benchmark scope/);
    assert.match(frame, /Pick one or more catalog tiers/);
    assert.match(frame, /custom: pick exact models/);
  } finally {
    unmount();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("scope row keeps quick left/right tier cycling", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      onRun: () => { throw new Error("scope arrow navigation should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    stdin.write("\x1B[B"); // folder
    await tick(15);
    stdin.write("\x1B[B"); // source
    await tick(15);
    stdin.write("\x1B[B"); // scope
    await tick(15);
    stdin.write("\x1B[C"); // right: low -> middle
    await tick(50);
    assert.match(lastFrame(), /scope:\s+desktop-consumer-middle/);
  } finally {
    unmount();
  }
});

test("scope arrow from a custom selection resets to all models", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: { currentPreset: "all", customIds: "qwen3-0.6b-q4km" },
      onRun: () => { throw new Error("scope arrow navigation should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    assert.match(lastFrame(), /custom selection/);
    stdin.write("\x1B[B"); // folder
    await tick(15);
    stdin.write("\x1B[B"); // source
    await tick(15);
    stdin.write("\x1B[B"); // scope
    await tick(15);
    stdin.write("\x1B[C"); // right: custom -> all
    await tick(50);
    assert.match(lastFrame(), /scope:\s+all/);
    assert.doesNotMatch(lastFrame(), /custom selection/);
  } finally {
    unmount();
  }
});
test("diagnostic setup does not ask for recommendation controls", async () => {
  const { lastFrame, unmount } = render(
    React.createElement(GuidedRunView, {
      session: { benchmarkScope: "baseline" },
      onRun: () => { throw new Error("rendering diagnostic setup should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    const frame = lastFrame();
    assert.match(frame, /guided run - configure/);
    assert.doesNotMatch(frame, /recommendation:/);
    assert.doesNotMatch(frame, /eval floor:/);
    assert.match(frame, /start guided run/);
  } finally {
    unmount();
  }
});

test("targeted Recommended setup exposes derived defaults without extra inputs", async () => {
  const { lastFrame, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "compare-models",
        currentPreset: "all",
        targetContextTokens: 65536,
        targetTokens: 16384,
        recommendationCategory: "best-balanced-model",
        evalFloorProfile: "chat",
      },
      onRun: () => { throw new Error("rendering target defaults should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    const frame = lastFrame();
    assert.match(frame, /compare models - configure/);
    assert.match(frame, /target setup:\s+Recommended/);
    assert.match(frame, /context capacity:\s+65536 tokens/);
    assert.match(frame, /validation depth:\s+16384 tokens/);
    assert.match(frame, /kv-fill - parallel 1 - KV f16 - cached evidence >= 15360 tokens/);
    assert.match(frame, /start Compare models/);
  } finally {
    unmount();
  }
});

test("multi-context targeted scope reports a conflict and offers selected contexts before manual entry", async () => {
  const sessionPatches = [];
  const contexts = [16384, 32768, 65536, 131072, 262144];
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        benchmarkScope: "compare-models",
        currentPreset: "all",
        customIds: "qwen3-0.6b-q4km",
        customCtxSizes: contexts,
        targetContextTokens: null,
        targetTokens: 16384,
        recommendationCategory: "best-balanced-model",
        evalFloorProfile: "chat",
      },
      onSessionChange: patch => sessionPatches.push(patch),
      onRun: () => { throw new Error("context selection should not launch a run"); },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    assert.match(lastFrame(), /context capacity:\s+conflict: 5 contexts selected - choose one/);

    for (let index = 0; index < 7; index += 1) {
      stdin.write("\x1B[B");
      await tick(10);
    }
    stdin.write("\r");
    await tick();

    const choiceFrame = lastFrame();
    assert.match(choiceFrame, /Choose one context already selected for this scope/);
    assert.match(choiceFrame, /16k \(16384 tokens\)/);
    assert.match(choiceFrame, /256k \(262144 tokens\)/);
    assert.match(choiceFrame, /enter a different context/);

    stdin.write("\x1B[B");
    await tick(10);
    stdin.write("\x1B[B");
    await tick(10);
    stdin.write("\r");
    await tick();

    assert.match(lastFrame(), /context capacity:\s+65536 tokens/);
    assert.ok(sessionPatches.some(patch => patch.targetContextTokens === 65536));
  } finally {
    unmount();
  }
});
