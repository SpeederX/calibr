import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("preferences view exposes the VRAM warning preference", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calibr-preferences-"));
  process.env.CALIBR_CONFIG = join(dir, "config.json");
  writeFileSync(process.env.CALIBR_CONFIG, "{}", "utf8");
  const { PreferencesView } = await import(`../../dist/console/preferences/PreferencesView.js?cache=${Date.now()}`);
  try {
    const { lastFrame, unmount } = render(
      React.createElement(PreferencesView, { onExit: () => {} })
    );
    await tick();
    // Labels and their values render as separate <Text color="gray"> spans,
    // so Ink puts an SGR escape between e.g. "planning: " and the value.
    // Match against the ANSI-stripped frame rather than raw styled output.
    const frame = stripAnsi(lastFrame());
    assert.match(frame, /preferences/);
    assert.match(frame, /saved defaults/);
    assert.match(frame, /vram usage warning/);
    assert.match(frame, /10%/);
    assert.match(frame, /VRAM used before the run \/ total VRAM x 100/);
    assert.match(frame, /1500 \/ 8192 = 18\.3%/);
    assert.match(frame, /planned advanced defaults/);
    assert.match(frame, /gpu offload planning: adaptive around N_fit/);
    assert.match(frame, /Short load-only probes find the local VRAM cliff/);
    assert.match(frame, /cpu moe planning: load anchor .* performance range/);
    assert.match(frame, /polling interval/);
    assert.match(frame, /left\/right or -\/\+/);
    unmount();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
