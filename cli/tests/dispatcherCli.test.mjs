import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../dist/engine/bridge/dispatcherCli.js", import.meta.url));

function runDispatcher(args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    windowsHide: true,
    ...options,
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "calibr-dispatcher-cli-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeEnvelope(dir, envelope) {
  const path = join(dir, "payload.json");
  writeFileSync(path, JSON.stringify(envelope), "utf8");
  return path;
}

test("bridge.echo returns the payload verbatim and exits 0", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "bridge.echo", payload: { hello: "world", n: 3 } });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.deepEqual(out, { bridge: 1, ok: true, result: { hello: "world", n: 3 } });
  });
});

test("unknown op reports ok:false with error code unknown-op and still exits 0", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "nope.does-not-exist", payload: {} });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "unknown-op");
    assert.match(out.error.message, /nope\.does-not-exist/);
  });
});

test("a payload validation failure reports ok:false with error code bad-payload and exits 0", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "gguf.metadata", payload: {} });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-payload");
  });
});

test("missing --json-file reports ok:false with error code bad-envelope and still exits 0", () => {
  const proc = runDispatcher([]);
  assert.equal(proc.status, 0);
  const out = JSON.parse(proc.stdout.trim());
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "bad-envelope");
});

test("non-JSON payload file reports ok:false with error code bad-envelope and exits 0", () => {
  withTempDir((dir) => {
    const payloadPath = join(dir, "payload.json");
    writeFileSync(payloadPath, "not json", "utf8");
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-envelope");
  });
});

test("a well-formed JSON payload that is not a bridge envelope reports bad-envelope", () => {
  withTempDir((dir) => {
    const payloadPath = join(dir, "payload.json");
    writeFileSync(payloadPath, JSON.stringify({ action: "aggregate" }), "utf8");
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-envelope");
  });
});

test("missing payload file on disk reports bad-envelope and exits 0", () => {
  withTempDir((dir) => {
    const proc = runDispatcher(["--json-file", join(dir, "does-not-exist.json")]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-envelope");
  });
});

test("--result-file writes the response envelope to that file instead of stdout", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "bridge.echo", payload: [1, 2, 3] });
    const resultPath = join(dir, "result.json");
    const proc = runDispatcher(["--json-file", payloadPath, "--result-file", resultPath]);
    assert.equal(proc.status, 0);
    assert.equal(proc.stdout.trim(), "");
    const out = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.deepEqual(out, { bridge: 1, ok: true, result: [1, 2, 3] });
  });
});

test("exit code 2 only when the dispatcher cannot write a response at all", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "bridge.echo", payload: {} });
    const unwritableResultPath = join(dir, "no-such-directory", "result.json");
    const proc = runDispatcher(["--json-file", payloadPath, "--result-file", unwritableResultPath]);
    assert.equal(proc.status, 2);
    assert.equal(proc.stdout.trim(), "");
    assert.match(proc.stderr, /failed to write response/);
  });
});

test("gguf.metadata reads a single path and never throws on a missing file", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, {
      bridge: 1,
      op: "gguf.metadata",
      payload: { path: join(dir, "does-not-exist.gguf") },
    });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(typeof out.result, "object");
  });
});

test("llama.compatibility rejects a payload without an executable as bad-payload", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "llama.compatibility", payload: {} });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-payload");
  });
});

test("llama.compatibility reports ok:false without throwing for a missing executable", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, {
      bridge: 1,
      op: "llama.compatibility",
      payload: { executable: join(dir, "does-not-exist-llama-server") },
    });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.result.ok, false);
  });
});

test("planning.moe-calibration reports a fallback object (not a bridge error) for an incomplete payload", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "planning.moe-calibration", payload: {} });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.result.calibrated, false);
    assert.equal(out.result.mode, "fallback");
    assert.equal(out.result.reason, "missing executable");
  });
});

test("planning.offload-calibration reports a fallback object (not a bridge error) for an incomplete payload", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "planning.offload-calibration", payload: {} });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.result.calibrated, false);
    assert.equal(out.result.mode, "fallback");
    assert.equal(out.result.reason, "missing executable");
  });
});

test("bench.coordinate rejects a non-object payload as bad-payload (no long-running work started)", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "bench.coordinate", payload: null });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-payload");
  });
});

test("bench.metrics-poll rejects a payload missing pid/outFile as bad-payload (no poller started)", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "bench.metrics-poll", payload: {} });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-payload");
  });
});

test("server.lifecycle rejects a non-object payload as bad-payload (no server started)", () => {
  withTempDir((dir) => {
    const payloadPath = writeEnvelope(dir, { bridge: 1, op: "server.lifecycle", payload: "nope" });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "bad-payload");
  });
});

test("gguf.metadata batch mode returns one entry per requested path, including a single path", () => {
  withTempDir((dir) => {
    const onlyPath = join(dir, "solo.gguf");
    const payloadPath = writeEnvelope(dir, {
      bridge: 1,
      op: "gguf.metadata",
      payload: { paths: [onlyPath] },
    });
    const proc = runDispatcher(["--json-file", payloadPath]);
    assert.equal(proc.status, 0);
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.ok(Object.prototype.hasOwnProperty.call(out.result, onlyPath));
  });
});
