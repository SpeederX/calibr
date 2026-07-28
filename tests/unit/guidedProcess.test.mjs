import assert from "node:assert/strict";
import test from "node:test";
import {
  guidedEngineOwner,
  guidedRerunArgs,
} from "../../dist/adapters/process/guidedProcess.js";

test("Guided Run and report always have one Node owner", () => {
  assert.equal(guidedEngineOwner(["report"]), "node");
  assert.equal(guidedEngineOwner(["all"]), "node");
  assert.equal(guidedEngineOwner(["rerun", "-Id", "row-1"]), "node");
  assert.equal(guidedEngineOwner(
    ["all", "-LlamaServer", "C:\\llama-cpu\\llama-server.exe"],
  ), "node");
  assert.equal(guidedEngineOwner(
    ["all", "-LlamaServer", "C:\\custom\\llama-server.exe"],
  ), "node");
});

test("result reruns use the dedicated Node command", () => {
  assert.deepEqual(guidedRerunArgs(" row-1 "), [
    "rerun",
    "-Id",
    "row-1",
    "-Force",
  ]);
  assert.throws(() => guidedRerunArgs(" "), /exact result ID/);
});

test("non-Guided commands cannot enter the Guided Run process boundary", () => {
  for (const verb of ["discover", "plan", "bench", "doctor", "init"]) {
    assert.throws(
      () => guidedEngineOwner([verb]),
      /not a Guided Run command/,
    );
  }
});
