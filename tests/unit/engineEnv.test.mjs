import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNodeEngineEnv } from "../../dist/engine/bootstrap/environment.js";

const bridgeKeys = [
  "CALIBR_TS_BENCH",
  "CALIBR_TS_COORDINATOR",
  "CALIBR_TS_RESULT_CORE",
  "CALIBR_TS_LIFECYCLE",
  "CALIBR_TS_OFFLOAD_CALIBRATION",
  "CALIBR_TS_MOE_CALIBRATION",
  "CALIBR_TS_DISPATCHER",
  "CALIBR_NODE",
];

function withEnvironment(patch, action) {
  const saved = new Map(
    Object.keys(patch).map((key) => [key, process.env[key]]),
  );
  try {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return action();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("Node child workflows strip every retired bridge control", () => {
  withEnvironment({
    CALIBR_TS_BENCH: "0",
    CALIBR_TS_CAMPAIGN: "custom",
    CALIBR_TS_DISPATCHER: "custom-dispatcher",
    CALIBR_NODE: "custom-node",
  }, () => {
    const env = buildNodeEngineEnv({
      flow: "guided run",
      action: "all",
      message: "guided run > all",
    });
    for (const key of [...bridgeKeys, "CALIBR_TS_CAMPAIGN"]) {
      assert.equal(env[key], undefined, key);
    }
    assert.equal(env.NO_COLOR, "1");
    assert.match(env.CALIBR_TRACE_PARENT, /guided run/);
  });
});
