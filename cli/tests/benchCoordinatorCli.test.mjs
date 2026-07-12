import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../dist/engine/bench/benchCoordinatorCli.js", import.meta.url));

test("benchCoordinatorCli writes current-schema failure diagnostics", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-cli-"));
  try {
    const payloadPath = join(root, "payload.json");
    const resultPath = join(root, "result.json");
    writeFileSync(payloadPath, "not-json", "utf8");

    const proc = spawnSync(process.execPath, [script, "--json-file", payloadPath, "--result-file", resultPath], {
      encoding: "utf8",
      windowsHide: true,
    });

    assert.equal(proc.status, 1);
    const output = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.equal(output.ok, false);
    assert.equal(output.result.ok, false);
    assert.equal(output.result.metric_schema_version, 12);
    assert.equal(output.result.model_storage, "not-measured");
    assert.equal(output.result.paging_state, "not-measured");
    assert.equal(output.result.process_virtual_headroom_gap_mib, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
