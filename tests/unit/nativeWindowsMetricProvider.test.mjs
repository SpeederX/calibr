import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  createNativeWindowsMetricProvider,
  parseNativeWindowsMetricResponse,
  resolveNativeWindowsDialogHelper,
  resolveNativeWindowsMetricHelper,
} from "../../dist/adapters/windows/metricsAdapter.js";

function response(pid, overrides = {}) {
  const value = {
    ok: true, pid,
    process_working_set_mib: 12.9,
    process_private_bytes_mib: 23.8,
    process_virtual_bytes_mib: -1,
    process_disk_read_bytes: 456.7,
    process_page_faults: 8.1,
    shared_mib: 99.9,
    disk_read_mb_s: -1,
    system_page_reads_per_sec: 3.5,
    system_pages_input_per_sec: 4.5,
    pagefile_usage_pct: 5.5,
  };
  if (overrides.kind === "process") {
    value.shared_mib = -1;
    value.disk_read_mb_s = -1;
    value.system_page_reads_per_sec = -1;
    value.system_pages_input_per_sec = -1;
    value.pagefile_usage_pct = -1;
  } else if (overrides.kind === "system") {
    value.process_working_set_mib = -1;
    value.process_private_bytes_mib = -1;
    value.process_virtual_bytes_mib = -1;
    value.process_disk_read_bytes = -1;
    value.process_page_faults = -1;
  }
  return JSON.stringify({ ...value, ...overrides });
}

function helper(onRequest) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit("close", 0); return true; };
  child.stdin.on("data", (chunk) => onRequest(JSON.parse(String(chunk)), child));
  return child;
}

test("native response parser requires a matching complete numeric response", () => {
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "process" }), 42, "process")?.process_working_set_mib, 12.9);
  assert.equal(parseNativeWindowsMetricResponse(response(41, { kind: "process" }), 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse('{"ok":true,"pid":42}', 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "process", shared_mib: "99" }), 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse(response(42), 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "process" }), 42, "process")?.kind, "process");
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "system" }), 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "other" }), 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "process", shared_mib: 1 }), 42, "process"), null);
  assert.equal(parseNativeWindowsMetricResponse(response(42, { kind: "system", process_working_set_mib: 1 }), 42, "system"), null);
});

test("native provider keeps one persistent helper and maps both provider shapes", async () => {
  let spawns = 0;
  const kinds = [];
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => {
      spawns += 1;
      return helper(({ pid, kind }, child) => {
        kinds.push(kind);
        child.stdout.write(`${response(pid, { kind })}\n`);
      });
    },
  });
  const process = await provider.sampleProcessHostMetrics(42);
  const system = await provider.sampleSystemMetrics();
  assert.equal(spawns, 1);
  assert.deepEqual(kinds, ["process", "system"]);
  assert.deepEqual(process, { process_working_set_mib: 12, process_private_bytes_mib: 23, process_virtual_bytes_mib: -1, process_disk_read_bytes: 456, process_page_faults: 8 });
  assert.deepEqual(system, { shared_mib: 99, disk_read_mb_s: 0, system_page_reads_per_sec: 3.5, system_pages_input_per_sec: 4.5, pagefile_usage_pct: 5.5 });
  provider.close();
});

test("native helper lifecycle is unref'd and drains stderr", async () => {
  let childUnrefs = 0;
  let stderrResumes = 0;
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => {
      const child = helper(({ pid, kind }, current) => current.stdout.write(`${response(pid, { kind })}\n`));
      child.unref = () => { childUnrefs += 1; };
      child.stderr.unref = () => { childUnrefs += 1; };
      child.stderr.resume = () => { stderrResumes += 1; return child.stderr; };
      return child;
    },
  });
  await provider.sampleProcessHostMetrics(66);
  assert.ok(childUnrefs >= 1);
  assert.equal(stderrResumes, 1);
  provider.close();
});

test("native provider serializes requests because the protocol has no request id", async () => {
  const pids = [];
  const kinds = [];
  let releaseFirst;
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => helper(({ pid, kind }, child) => {
      pids.push(pid);
      kinds.push(kind);
      if (pids.length === 1) releaseFirst = () => child.stdout.write(`${response(pid, { kind })}\n`);
      else child.stdout.write(`${response(pid, { kind })}\n`);
    }),
  });
  const first = provider.sampleProcessHostMetrics(101);
  const second = provider.sampleSystemMetrics();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pids, [101]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(pids[0], 101);
  assert.equal(pids[1], process.pid);
  assert.deepEqual(kinds, ["process", "system"]);
  provider.close();
});

test("native provider permanently rejects after malformed helper output and closes the child", async () => {
  let spawns = 0;
  let killed = 0;
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => {
      spawns += 1;
      const child = helper((_request, current) => current.stdout.write('{"ok":true}\n'));
      const originalKill = child.kill;
      child.kill = () => { killed += 1; return originalKill(); };
      return child;
    },
  });
  await assert.rejects(() => provider.sampleProcessHostMetrics(7), /native telemetry unavailable/i);
  await assert.rejects(() => provider.sampleSystemMetrics(), /native telemetry unavailable/i);
  assert.equal(spawns, 1);
  assert.equal(killed, 1);
});

test("native provider rejects after helper crash or timeout without leaving a child running", async () => {
  let crashKilled = 0;
  const crashProvider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => {
      const child = helper((_request, current) => { current.exitCode = 1; current.emit("close", 1); });
      const originalKill = child.kill;
      child.kill = () => { crashKilled += 1; return originalKill(); };
      return child;
    },
  });
  await assert.rejects(() => crashProvider.sampleProcessHostMetrics(8), /native telemetry unavailable/i);
  assert.equal(crashKilled, 0);

  let timeoutKilled = 0;
  const timeoutProvider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true, timeoutMs: 10,
    spawn: () => {
      const child = helper(() => {});
      const originalKill = child.kill;
      child.kill = () => { timeoutKilled += 1; return originalKill(); };
      return child;
    },
  });
  await assert.rejects(() => timeoutProvider.sampleSystemMetrics(), /native telemetry unavailable/i);
  assert.equal(timeoutKilled, 1);
});

test("native provider never spawns outside Windows x64", async () => {
  let spawns = 0;
  const provider = createNativeWindowsMetricProvider({
    platform: "linux", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => { spawns += 1; throw new Error("must not spawn"); },
  });
  await assert.rejects(() => provider.sampleSystemMetrics(), /native telemetry unavailable/i);
  assert.equal(spawns, 0);
  assert.equal(provider.nativeAvailable, false);
  assert.match(resolveNativeWindowsMetricHelper().replace(/\\/g, "/"), /bin\/win32-x64\/calibr-metrics-adapter\.exe$/);
  assert.match(resolveNativeWindowsDialogHelper().replace(/\\/g, "/"), /bin\/win32-x64\/calibr-dialog-adapter\.exe$/);
});

test("missing Windows helper immediately rejects with telemetry unavailable", async () => {
  let spawns = 0;
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/missing.exe", exists: () => false,
    spawn: () => { spawns += 1; throw new Error("must not spawn"); },
  });
  await assert.rejects(() => provider.sampleProcessHostMetrics(77), /native telemetry unavailable/i);
  await assert.rejects(() => provider.sampleSystemMetrics(), /native telemetry unavailable/i);
  assert.equal(spawns, 0);
  assert.equal(provider.nativeAvailable, false);
});

test("native provider disables and rejects when helper stdout exceeds the protocol bound", async () => {
  let killed = 0;
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => {
      const child = helper((_request, current) => current.stdout.write("x".repeat(300 * 1024)));
      const originalKill = child.kill;
      child.kill = () => { killed += 1; return originalKill(); };
      return child;
    },
  });
  await assert.rejects(() => provider.sampleProcessHostMetrics(88), /native telemetry unavailable/i);
  assert.equal(killed, 1);
  assert.equal(provider.nativeAvailable, false);
});

test("native provider rejects one newline-terminated response above the line bound", async () => {
  let killed = 0;
  const provider = createNativeWindowsMetricProvider({
    platform: "win32", arch: "x64", helperPath: "C:/helper.exe", exists: () => true,
    spawn: () => {
      const child = helper((_request, current) => current.stdout.write(`${"x".repeat(17 * 1024)}\n`));
      const originalKill = child.kill;
      child.kill = () => { killed += 1; return originalKill(); };
      return child;
    },
  });
  await assert.rejects(() => provider.sampleSystemMetrics(), /native telemetry unavailable/i);
  assert.equal(killed, 1);
  assert.equal(provider.nativeAvailable, false);
});
