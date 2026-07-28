import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-custom-persistence-"));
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

test("reopening the custom picker restores applied catalog models and contexts", async () => {
  const { lastFrame, stdin, unmount } = render(
    React.createElement(GuidedRunView, {
      session: {
        currentPreset: "all",
        customIds: "qwen3.5-0.8b-q8,qwen3.5-0.8b-q4xl",
        customCtxSizes: [49152],
      },
      onRun: () => { throw new Error("opening the custom picker should not launch a run"); },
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
    await tick(40);

    // The cursor row is rendered with inverse+color, which prepends an SGR
    // escape before the "> >" text (Ink must emit the style before the
    // characters it styles). Match against the ANSI-stripped frame so the
    // ^ anchor lines up with the literal row text, not the escape codes.
    for (let i = 0; i < 20 && !/^> > custom: pick exact models/m.test(stripAnsi(lastFrame())); i++) {
      stdin.write("\x1B[B");
      await tick(10);
    }
    assert.match(stripAnsi(lastFrame()), /^> > custom: pick exact models/m);
    stdin.write("\r");
    await tick(50);

    const frame = lastFrame();
    assert.match(frame, /custom .* pick models/);
    assert.match(frame, /\[x\] qwen3\.5-0\.8b-q8/);
    assert.match(frame, /\[x\] qwen3\.5-0\.8b-q4xl/);
    assert.match(frame, /\[x\] 48k/);
    assert.match(frame, /\[ \] 96k/);
    assert.equal((frame.match(/\[x\]/g) ?? []).length, 3);
  } finally {
    unmount();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
