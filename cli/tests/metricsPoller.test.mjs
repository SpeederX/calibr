import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectMetricSample,
  defaultWindowsMetricProvider,
  mapWindowsProcessHostMetrics,
  mapWindowsSystemMetrics,
  metricProviderScope,
  parseComputeAppsQuery,
  parseGpuQuery,
  parseStandardNvidiaSmi,
  powerShellWindowsMetricProvider,
  selectWindowsMetricProvider,
} from "../dist/engine/bench/metricsPoller.js";

test("parseGpuQuery reads nvidia-smi GPU metrics", () => {
  assert.deepEqual(parseGpuQuery("4668, 117.25, 48, 20\n"), {
    gpu_mem_mib: 4668,
    gpu_power_w: 117.25,
    gpu_temp_c: 48,
    gpu_util_pct: 20,
  });
});

test("parseComputeAppsQuery sums matching PID memory", () => {
  const out = [
    "1234, C:\\fake\\llama-server.exe, 2048",
    "9999, C:\\fake\\other.exe, 100",
    "1234, C:\\fake\\llama-server.exe, 512",
  ].join("\n");
  assert.equal(parseComputeAppsQuery(out, 1234), 2560);
  assert.equal(parseComputeAppsQuery(out, 42), -1);
});

test("parseStandardNvidiaSmi falls back to llama-server rows for the target PID", () => {
  const out = `
|    0   N/A  N/A      1234    C+G   C:\\fake\\llama-server.exe       N/A      3150MiB |
|    0   N/A  N/A      12345   C+G   C:\\fake\\not-llama.exe          N/A      7777MiB |
|    0   N/A  N/A      9999    C+G   C:\\fake\\llama-server.exe       N/A      100MiB |
`;
  assert.equal(parseStandardNvidiaSmi(out, 1234), 3150);
  assert.equal(parseStandardNvidiaSmi(out, 123), -1);
});

test("Windows provider selection uses the guarded native default and accepts an injected provider", () => {
  const nativeCandidate = {
    async sampleProcessHostMetrics() { return {}; },
    async sampleSystemMetrics() { return {}; },
  };
  assert.equal(selectWindowsMetricProvider({ platform: "win32" }), defaultWindowsMetricProvider);
  assert.notEqual(defaultWindowsMetricProvider, powerShellWindowsMetricProvider);
  assert.equal(selectWindowsMetricProvider({ platform: "win32", windows: nativeCandidate }), nativeCandidate);
  assert.equal(selectWindowsMetricProvider({ platform: "linux", windows: nativeCandidate }), null);
});

test("Windows provider output mapping preserves metric fields and sentinels", () => {
  assert.deepEqual(mapWindowsProcessHostMetrics("123,456,789,101112,13"), {
    process_working_set_mib: 123,
    process_private_bytes_mib: 456,
    process_virtual_bytes_mib: 789,
    process_disk_read_bytes: 101112,
    process_page_faults: 13,
  });
  assert.deepEqual(mapWindowsProcessHostMetrics("garbage"), {
    process_working_set_mib: -1,
    process_private_bytes_mib: -1,
    process_virtual_bytes_mib: -1,
    process_disk_read_bytes: -1,
    process_page_faults: -1,
  });
  assert.deepEqual(mapWindowsSystemMetrics("321,4.5,6.5,7.5,8.5"), {
    shared_mib: 321,
    disk_read_mb_s: 4.5,
    system_page_reads_per_sec: 6.5,
    system_pages_input_per_sec: 7.5,
    pagefile_usage_pct: 8.5,
  });
});

test("collectMetricSample uses an injected Windows provider without changing result names", async () => {
  let processCalls = 0;
  let systemCalls = 0;
  const provider = {
    async sampleProcessHostMetrics() {
      processCalls += 1;
      return {
        process_working_set_mib: 10,
        process_private_bytes_mib: 20,
        process_virtual_bytes_mib: 30,
        process_disk_read_bytes: 40,
        process_page_faults: 50,
      };
    },
    async sampleSystemMetrics() {
      systemCalls += 1;
      return {
        shared_mib: 60,
        disk_read_mb_s: 70,
        system_page_reads_per_sec: 80,
        system_pages_input_per_sec: 90,
        pagefile_usage_pct: 100,
      };
    },
  };
  const sample = await collectMetricSample(
    987654,
    "missing-nvidia-smi-for-provider-test",
    () => new Date(1000),
    true,
    { platform: "win32", windows: provider },
  );
  assert.equal(processCalls, 1);
  assert.equal(systemCalls, 1);
  assert.equal(sample.process_working_set_mib, 10);
  assert.equal(sample.process_private_bytes_mib, 20);
  assert.equal(sample.process_virtual_bytes_mib, 30);
  assert.equal(sample.process_disk_read_bytes, 40);
  assert.equal(sample.shared_mib, 60);
  assert.equal(sample.disk_read_mb_s, 70);
  assert.equal(sample.system_page_reads_per_sec, 80);
  assert.equal(sample.system_pages_input_per_sec, 90);
  assert.equal(sample.pagefile_usage_pct, 100);
});

test("provider/platform scopes isolate caches and per-PID rate baselines", async () => {
  const makeProvider = (base) => {
    let calls = 0;
    return {
      get calls() { return calls; },
      async sampleProcessHostMetrics() {
        calls += 1;
        return {
          process_working_set_mib: base,
          process_private_bytes_mib: base,
          process_virtual_bytes_mib: base,
          process_disk_read_bytes: base + (calls - 1) * 100,
          process_page_faults: base + (calls - 1) * 10,
        };
      },
      async sampleSystemMetrics() {
        return {
          shared_mib: base,
          disk_read_mb_s: base,
          system_page_reads_per_sec: base,
          system_pages_input_per_sec: base,
          pagefile_usage_pct: base,
        };
      },
    };
  };
  const first = makeProvider(100);
  const second = makeProvider(900);
  const firstOptions = { platform: "win32", windows: first };
  const secondOptions = { platform: "win32", windows: second };

  const a1 = await collectMetricSample(444444, "missing-nvidia-smi-for-provider-test", () => new Date(1000), true, firstOptions);
  const b1 = await collectMetricSample(444444, "missing-nvidia-smi-for-provider-test", () => new Date(1100), true, secondOptions);
  assert.equal(first.calls, 1);
  assert.equal(second.calls, 1);
  assert.equal(a1.shared_mib, 100);
  assert.equal(b1.shared_mib, 900);
  assert.equal(a1.process_disk_read_mb_s, 0);
  assert.equal(b1.process_disk_read_mb_s, 0);
  assert.equal(a1.process_page_faults_per_sec, 0);
  assert.equal(b1.process_page_faults_per_sec, 0);

  const a2 = await collectMetricSample(444444, "missing-nvidia-smi-for-provider-test", () => new Date(2000), true, firstOptions);
  assert.equal(first.calls, 2);
  assert.equal(a2.process_disk_read_mb_s, 100 / 1024 / 1024);
  assert.equal(a2.process_page_faults_per_sec, 10);
  assert.notEqual(metricProviderScope(firstOptions), metricProviderScope(secondOptions));
  assert.notEqual(metricProviderScope(firstOptions), metricProviderScope({ platform: "linux", windows: first }));
});
