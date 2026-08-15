import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canOfferDeepContextValidation,
  deepContextValidationArgs,
} from "../../dist/console/guidedRun/ReportBenchView.js";

test("post-report depth validation is offered only after shallow context sweeps", () => {
  const shallow = [
    "all",
    "-ScanPath", "D:\\models",
    "-WorkloadSweep", "kv-cache-fill",
    "-BenchmarkScope", "exhaustive",
    "-Force",
  ];
  assert.equal(canOfferDeepContextValidation(shallow), true);
  assert.equal(
    canOfferDeepContextValidation([...shallow, "-DeepContextValidation"]),
    false,
  );
  assert.equal(
    canOfferDeepContextValidation(["all", "-BenchmarkScope", "optimize-model"]),
    false,
  );
});

test("the follow-up reuses shallow evidence and enables only explicit depth validation", () => {
  const args = [
    "all",
    "-WorkloadSweep", "kv-cache-fill",
    "-BenchmarkScope", "load-curves",
    "-Force",
  ];
  assert.deepEqual(
    deepContextValidationArgs(args, "session-a"),
    [
      "all",
      "-WorkloadSweep", "kv-cache-fill",
      "-BenchmarkScope", "load-curves",
      "-DeepContextValidation",
      "-ContinueSession", "session-a",
    ],
  );
});
