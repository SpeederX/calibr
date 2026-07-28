import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";

import { TargetContextChoiceView, formatContextChoice, targetContextCapacityLabel } from "../../dist/console/guidedRun/TargetContextChoiceView.js";

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

test("context choices are normalized and show the current target", async () => {
  const { lastFrame, unmount } = render(
    React.createElement(TargetContextChoiceView, {
      options: [65536, 16384, 65536, -1],
      current: 65536,
      onSelect: () => {},
      onManual: () => {},
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    const frame = lastFrame();
    assert.match(frame, /\[ \] 16k \(16384 tokens\)/);
    assert.match(frame, /\[x\] 64k \(65536 tokens\)/);
    assert.match(frame, /enter a different context/);
    assert.doesNotMatch(frame, /-1 tokens/);
  } finally {
    unmount();
  }
});

test("a preselected context can be chosen without typing it again", async () => {
  let selected = null;
  const { stdin, unmount } = render(
    React.createElement(TargetContextChoiceView, {
      options: [16384, 32768],
      current: null,
      onSelect: value => { selected = value; },
      onManual: () => {},
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    stdin.write("\x1B[B");
    await tick();
    stdin.write("\r");
    await tick();
    assert.equal(selected, 32768);
  } finally {
    unmount();
  }
});

test("manual context entry is an explicit menu action", async () => {
  let manual = false;
  const { stdin, unmount } = render(
    React.createElement(TargetContextChoiceView, {
      options: [16384, 32768],
      current: null,
      onSelect: () => {},
      onManual: () => { manual = true; },
      onCancel: () => {},
    }),
  );
  try {
    await tick();
    stdin.write("\x1B[B");
    stdin.write("\x1B[B");
    await tick();
    stdin.write("\r");
    await tick();
    assert.equal(manual, true);
  } finally {
    unmount();
  }
});

test("context formatting keeps exact token provenance", () => {
  assert.equal(formatContextChoice(131072), "128k (131072 tokens)");
});
test("the form label explains unresolved multi-context selection", () => {
  assert.equal(
    targetContextCapacityLabel(null, [16384, 32768, 65536, 131072, 262144]),
    "conflict: 5 contexts selected - choose one",
  );
  assert.equal(targetContextCapacityLabel(65536, [16384, 65536]), "65536 tokens");
  assert.equal(targetContextCapacityLabel(null, []), "<choose> tokens");
});
