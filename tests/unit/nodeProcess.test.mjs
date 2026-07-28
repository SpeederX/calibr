import { test } from "node:test";
import assert from "node:assert/strict";
import { withWorkflowDefaults } from "../../dist/adapters/process/nodeProcess.js";

test("Node workflow runner injects config and non-interactive defaults", () => {
  const injected = withWorkflowDefaults(["all", "-Force"]);
  assert.equal(injected[0], "all");
  assert.ok(injected.includes("-Config"));
  assert.ok(injected.includes("-NonInteractive"));
  assert.equal(injected.at(-1), "-NonInteractive");

  const explicit = withWorkflowDefaults(["report", "-Config", "custom.json", "-NonInteractive"]);
  assert.deepEqual(explicit, ["report", "-Config", "custom.json", "-NonInteractive"]);
});
