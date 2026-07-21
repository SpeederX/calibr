import { test } from "node:test";
import assert from "node:assert/strict";
import { coordinatorFailure } from "../dist/engine/bridge/lifecycleOps.js";

// benchCoordinatorCli.ts (the standalone CLI process) is gone - its logic
// moved into cli/src/engine/bridge/lifecycleOps.ts's bench.coordinate op.
// The former integration test spawned the CLI with an unparseable payload
// file solely to reach this same failure() shape (the bridge dispatcher now
// owns envelope/JSON parsing generically, before any op handler runs, so
// that specific reproduction path no longer applies) - test the shape
// directly instead, which is deterministic and exercises exactly what the
// original test cared about.
test("bench.coordinate's failure object carries current-schema diagnostics", () => {
  const output = coordinatorFailure("boom");
  assert.equal(output.ok, false);
  assert.equal(output.error, "boom");
  assert.equal(output.result.ok, false);
  assert.equal(output.result.error, "boom");
  assert.equal(output.result.metric_schema_version, 13);
  assert.equal(output.result.model_storage, "not-measured");
  assert.equal(output.result.paging_state, "not-measured");
  assert.equal(output.result.process_virtual_headroom_gap_mib, null);
  assert.deepEqual(output.runs, []);
  assert.deepEqual(output.attempts, []);
});
