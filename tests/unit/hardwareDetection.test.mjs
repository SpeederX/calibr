import assert from "node:assert/strict";
import test from "node:test";
import {
  detectHardware,
  detectNvidiaHardware,
  hydrateHardwareConfig,
} from "../../dist/engine/setup/hardwareDetection.js";

function runner(fixtures) {
  return (command, args) => {
    const key = `${command} ${args.join(" ")}`;
    return fixtures[key] ?? { status: 1, stdout: "" };
  };
}

const nvidiaFixtures = {
  "nvidia-smi --query-gpu=name,memory.total,compute_cap --format=csv,noheader,nounits": {
    status: 0,
    stdout: "NVIDIA GeForce RTX 2070, 8192, 7.5\n",
  },
  "nvidia-smi -q": {
    status: 0,
    stdout: [
      "GPU 00000000:01:00.0",
      "    FB Memory Usage",
      "        Total : 8192 MiB",
      "        Reserved : 186 MiB",
      "        Used : 1000 MiB",
      "        Free : 7006 MiB",
      "    BAR1 Memory Usage",
    ].join("\n"),
  },
};

test("NVIDIA detection preserves the driver-usable VRAM budget provenance", () => {
  const detected = detectNvidiaHardware(runner(nvidiaFixtures));
  assert.deepEqual(detected, {
    vram_total_mib: 8192,
    vram_budget_mib: 8006,
    vram_driver_usable_mib: 8006,
    vram_budget_source: "nvidia_fb_reserved",
    fb_reserved_mib: 186,
    gpu_name: "NVIDIA GeForce RTX 2070",
    gpu_compute_cap: "7.5",
    gpu_backend_hint: "cuda",
  });
});

test("fresh Windows hardware config is hydrated without PowerShell", () => {
  const run = runner({
    ...nvidiaFixtures,
    "wmic cpu get NumberOfCores,NumberOfLogicalProcessors /format:csv": {
      status: 0,
      stdout: "\nNode,NumberOfCores,NumberOfLogicalProcessors\nhost,6,12\n",
    },
  });
  const detected = detectHardware({ platform: "win32", run });
  assert.equal(detected.cpu_cores_physical, 6);
  assert.equal(detected.cpu_threads_logical, 12);

  const cfg = hydrateHardwareConfig({
    hardware: { auto_detect: true },
  }, { platform: "win32", run });
  assert.deepEqual(cfg.hardware, {
    auto_detect: true,
    vram_total_mib: 8192,
    vram_budget_mib: 8006,
    vram_driver_usable_mib: 8006,
    vram_budget_source: "nvidia_fb_reserved",
    fb_reserved_mib: 186,
    gpu_name: "NVIDIA GeForce RTX 2070",
    gpu_compute_cap: "7.5",
    gpu_backend_hint: "cuda",
    memory_unified: false,
    cpu_cores_physical: 6,
    cpu_threads_logical: 12,
  });
});

test("Windows CPU detection sums every WMIC socket row", () => {
  const detected = detectHardware({
    platform: "win32",
    run: runner({
      "wmic cpu get NumberOfCores,NumberOfLogicalProcessors /format:csv": {
        status: 0,
        stdout: [
          "Node,NumberOfCores,NumberOfLogicalProcessors",
          "host,6,12",
          "host,8,16",
        ].join("\n"),
      },
    }),
  });
  assert.equal(detected.cpu_cores_physical, 14);
  assert.equal(detected.cpu_threads_logical, 28);
});

test("explicit hardware remains authoritative and skips auto-detection", () => {
  let calls = 0;
  const cfg = hydrateHardwareConfig({
    hardware: {
      auto_detect: false,
      vram_total_mib: 4096,
      vram_driver_usable_mib: 3900,
      gpu_backend_hint: "cuda",
    },
  }, {
    run: () => {
      calls++;
      return { status: 1, stdout: "" };
    },
  });
  assert.equal(calls, 0);
  assert.deepEqual(cfg.hardware, {
    auto_detect: false,
    vram_total_mib: 4096,
    vram_driver_usable_mib: 3900,
    vram_budget_mib: 3900,
    vram_budget_source: "nvidia_fb_reserved",
    gpu_backend_hint: "cuda",
  });
});
