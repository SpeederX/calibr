import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-local-scope-data-"));
process.env.CALIBR_STATE_DIR = join(dataDir, "state");
process.env.CALIBR_CACHE_DIR = join(dataDir, "cache");
process.env.CALIBR_RESULTS_DIR = join(dataDir, "results");
process.env.CALIBR_LOG_DIR = join(dataDir, "log");
process.env.CALIBR_CONFIG = join(dataDir, "config.json");
writeFileSync(process.env.CALIBR_CONFIG, JSON.stringify({
  context_candidates: [
    { ctx: 49152, kv: "q8_0" },
    { ctx: 98304, kv: "q8_0" },
  ],
}), "utf8");

const { GuidedRunView } = await import("../../dist/console/guidedRun/GuidedRunView.js");

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("local exhaustive model selection emits the exact GGUF path", async () => {
  const modelDir = mkdtempSync(join(tmpdir(), "calibr local exhaustive-"));
  const firstShard = join(modelDir, "gpt-oss-120b-mxfp4-00001-of-00003.gguf");
  writeFileSync(firstShard, "first");
  writeFileSync(join(modelDir, "gpt-oss-120b-mxfp4-00002-of-00003.gguf"), "second");
  writeFileSync(join(modelDir, "gpt-oss-120b-mxfp4-00003-of-00003.gguf"), "third");
  let captured = null;
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        fetchCatalog: false,
        modelFolder: modelDir,
        benchmarkScope: "exhaustive",
        currentPreset: "all",
        llamaDecision: { kind: "local", path: "C:\\llama\\llama-server.exe" },
      },
      onRun: (args, label) => { captured = { args, label }; },
      onCancel: () => { throw new Error("unexpected cancel"); },
    }),
  );

  try {
    await tick();
    const press = async input => {
      stdin.write(input);
      await tick(15);
    };
    for (let index = 0; index < 20 && !/^>\s+model:/m.test(stripAnsi(lastFrame())); index += 1) {
      await press("\x1B[B");
    }
    assert.match(stripAnsi(lastFrame()), /^>\s+model:\s+all local models/m);
    await press("\r");
    assert.match(lastFrame(), /model:\s+gpt-oss-120b-mxfp4-00001-of-00003\.gguf/);

    for (let index = 0; index < 30 && !/^> > start guided run/m.test(stripAnsi(lastFrame())); index += 1) {
      await press("\x1B[B");
    }
    assert.match(stripAnsi(lastFrame()), /^> > start guided run/m);
    await press("\r");
    await tick(50);

    assert.ok(captured, "onRun should have been called");
    assert.equal(captured.args[captured.args.indexOf("-ModelPath") + 1], firstShard);
    assert.equal(captured.args.includes("-Model"), false);
    assert.equal(captured.args.includes("-FullSpeedCurve"), true);
    assert.match(captured.label, /-ModelPath/);
  } finally {
    unmount();
    rmSync(modelDir, { recursive: true, force: true });
  }
});

test("local Compare scope applies exact files and restores them when reopened", async () => {
  const modelDir = mkdtempSync(join(tmpdir(), "calibr models, local-"));
  const alphaPath = join(modelDir, "Alpha Model-Q4_K_M.gguf");
  const betaPath = join(modelDir, "Beta,Model-Q8_0.gguf");
  writeFileSync(alphaPath, "alpha");
  writeFileSync(betaPath, "beta");
  writeFileSync(join(process.env.CALIBR_STATE_DIR, "catalog.json"), JSON.stringify([
    {
      path: alphaPath,
      model_size_bytes: 5,
      gguf_total_parameter_count: 4_000_000_000,
      gguf_total_parameter_count_source: "gguf-tensor-shapes",
      gguf_expert_count: null,
      gguf_expert_tensor_bytes: 0,
    },
    {
      path: betaPath,
      model_size_bytes: 4,
      gguf_total_parameter_count: 2_000_000_000,
      gguf_total_parameter_count_source: "gguf-tensor-shapes",
      gguf_expert_count: 8,
      gguf_expert_tensor_bytes: 1,
    },
  ]));
  const patches = [];
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        fetchCatalog: false,
        modelFolder: modelDir,
        benchmarkScope: "compare-models",
        currentPreset: "all",
        targetContextTokens: 49152,
        targetTokens: 16384,
        recommendationCategory: "best-balanced-model",
        evalFloorProfile: "chat",
      },
      onSessionChange: patch => patches.push(patch),
      onRun: () => { throw new Error("local scope selection must not launch a run"); },
      onCancel: () => {},
    }),
  );

  try {
    await tick();
    const press = async input => {
      stdin.write(input);
      await tick(15);
    };
    assert.match(lastFrame(), /scope:\s+all local files/);

    // Fixed-count navigation here raced under heavy concurrent load (cursor
    // updates can lag a render behind under CPU contention): poll for the
    // "scope" row's cursor instead of assuming a 3-press offset, matching the
    // robust pattern already used below for the "apply selected" row.
    for (let index = 0; index < 20 && !/^>\s+scope:/m.test(stripAnsi(lastFrame())); index += 1) {
      await press("\x1B[B");
    }
    assert.match(stripAnsi(lastFrame()), /^>\s+scope:/m);
    await press("\r");

    let frame = lastFrame();
    assert.match(frame, /custom - pick models \+ target context/);
    assert.match(frame, /Alpha Model-Q4_K_M\.gguf/);
    assert.match(frame, /Beta,Model-Q8_0\.gguf/);
    assert.match(frame, /dense \| 0\.00 GB \| small/);
    assert.match(frame, /MoE \| 0\.00 GB \| micro/);
    assert.match(frame, /\[x\] 48k/);
    assert.match(frame, /\[ \] 96k/);
    assert.doesNotMatch(frame, /save preset/);

    await press("\r"); // Alpha
    await press("\x1B[B");
    await press("\r"); // Beta
    // The cursor row is <Text inverse color="cyan"|"green">, so Ink emits the
    // SGR escape before the "> >" text it styles. Strip ANSI so the ^ anchor
    // lines up with the literal row text instead of the leading escape.
    for (let index = 0; index < 20 && !/^> > apply selected/m.test(stripAnsi(lastFrame())); index += 1) {
      await press("\x1B[B");
    }
    assert.match(stripAnsi(lastFrame()), /^> > apply selected/m);
    await press("\r"); // apply

    assert.match(lastFrame(), /scope:\s+custom selection - 2 local files/);
    const applied = patches.find(patch => Array.isArray(patch.customModelPaths));
    assert.deepEqual(applied?.customModelPaths, [alphaPath, betaPath]);
    assert.deepEqual(applied?.customCtxSizes, [49152]);

    await press("\r"); // reopen scope; cursor remains on the scope row
    frame = lastFrame();
    assert.equal((frame.match(/\[x\]/g) ?? []).length, 3); // two files + 48k context
    assert.match(frame, /\[x\] Alpha Model-Q4_K_M\.gguf/);
    assert.match(frame, /\[x\] Beta,Model-Q8_0\.gguf/);
    assert.match(frame, /\[x\] 48k/);
  } finally {
    unmount();
    rmSync(modelDir, { recursive: true, force: true });
  }
});

test("local Compare campaign propagates only the selected exact paths", async () => {
  const modelDir = mkdtempSync(join(tmpdir(), "calibr local campaign-"));
  const alphaPath = join(modelDir, "Alpha Model-Q4_K_M.gguf");
  const betaPath = join(modelDir, "Beta,Model-Q8_0.gguf");
  writeFileSync(alphaPath, "alpha");
  writeFileSync(betaPath, "beta");
  let campaign = null;
  const { stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        fetchCatalog: false,
        modelFolder: modelDir,
        benchmarkScope: "compare-models",
        currentPreset: "all",
        customModelPaths: [alphaPath, betaPath],
        targetContextTokens: 65536,
        targetTokens: 16384,
        recommendationCategory: "best-balanced-model",
        evalFloorProfile: "chat",
        llamaDecision: { kind: "local", path: "C:\\llama\\llama-server.exe" },
      },
      onCampaign: value => { campaign = value; },
      onRun: () => { throw new Error("Compare must use the campaign runner"); },
      onCancel: () => {},
    }),
  );

  try {
    await tick();
    for (let index = 0; index < 30; index += 1) {
      stdin.write("\x1B[B");
      await tick(5);
    }
    stdin.write("\x1B[A"); // cancel -> run
    await tick(10);
    stdin.write("\r");
    await tick();

    assert.ok(campaign);
    const pathsIndex = campaign.shallowArgs.indexOf("-ModelPathsJson");
    assert.ok(pathsIndex >= 0);
    assert.deepEqual(JSON.parse(campaign.shallowArgs[pathsIndex + 1]), [alphaPath, betaPath]);
    assert.equal(campaign.shallowArgs.includes("-Model"), false);
    assert.equal(campaign.shallowArgs.includes("-CatalogId"), false);
  } finally {
    unmount();
    rmSync(modelDir, { recursive: true, force: true });
  }
});
test.after(() => rmSync(dataDir, { recursive: true, force: true }));
