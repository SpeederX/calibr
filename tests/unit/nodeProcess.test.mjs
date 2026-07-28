import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  nodeWorkflowProcessArgs,
  withWorkflowDefaults,
} from "../../dist/adapters/process/nodeProcess.js";
import {
  CALIBR_DIST_DIR,
  CALIBR_NODE_GUIDED_WORKFLOW,
} from "../../dist/engine/bootstrap/paths.js";

test("Node workflow runner injects config and non-interactive defaults", () => {
  const injected = withWorkflowDefaults(["all", "-Force"]);
  assert.equal(injected[0], "all");
  assert.ok(injected.includes("-Config"));
  assert.ok(injected.includes("-NonInteractive"));
  assert.equal(injected.at(-1), "-NonInteractive");

  const explicit = withWorkflowDefaults(["report", "-Config", "custom.json", "-NonInteractive"]);
  assert.deepEqual(explicit, ["report", "-Config", "custom.json", "-NonInteractive"]);
});

test("compiled workflow runner resolves its packaged JavaScript entrypoint", () => {
  assert.equal(
    CALIBR_NODE_GUIDED_WORKFLOW,
    join(CALIBR_DIST_DIR, "engine", "workflow", "guidedWorkflowCli.js"),
  );
  assert.equal(existsSync(CALIBR_NODE_GUIDED_WORKFLOW), true);
  assert.equal(
    nodeWorkflowProcessArgs(["all", "-Force"])[0],
    CALIBR_NODE_GUIDED_WORKFLOW,
  );
});

test("source-mode Guided Run launches the TypeScript worker instead of a missing JavaScript sibling", () => {
  const runtimeRoot = mkdtempSync(join(tmpdir(), "calibr-source-worker-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        resolve("tests", "fixtures", "sourceGuidedWorkerProbe.ts"),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          CALIBR_STATE_DIR: join(runtimeRoot, "state"),
          CALIBR_CACHE_DIR: join(runtimeRoot, "cache"),
          CALIBR_RESULTS_DIR: join(runtimeRoot, "results"),
          CALIBR_LOG_DIR: join(runtimeRoot, "log"),
          CALIBR_CONFIG: join(runtimeRoot, "config", "config.json"),
        },
      },
    );
    assert.equal(
      result.status,
      0,
      `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
    assert.match(result.stdout ?? "", /source Guided worker probe: PASS/);
  } finally {
    rmSync(runtimeRoot, { recursive: true, force: true });
  }
});
