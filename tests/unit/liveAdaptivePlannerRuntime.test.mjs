import { test } from "node:test";
import assert from "node:assert/strict";
import { createLiveAdaptivePlannerRuntime } from "../../dist/engine/planning/liveAdaptivePlannerRuntime.js";

test("live adaptive runtime uses the planner mmap policy and runner argv lexer", async () => {
  const capabilities = {
    executable: "C:\\llama\\llama-server.exe", version: "b9999", options: ["--fit"],
    cacheTypesK: ["q8_0"], cacheTypesV: ["q8_0"], helpExitCode: 0, ok: true, error: null,
  };
  const runtime = await createLiveAdaptivePlannerRuntime({
    executable: capabilities.executable,
    cfg: {
      base_args: '--no-mmap --chat-template "chat ml"',
      hardware: {
        system_ram_available_mib: 4000,
        vram_driver_usable_mib: 2000,
        cpu_cores_physical: 6,
        cpu_threads_logical: 12,
      },
    },
    calibrationDir: "C:\\calibr-data\\calibrations",
    inspectLlama: () => capabilities,
    collectBaseline: async () => ({ gpu_mem_mib: 137 }),
  });

  assert.equal(runtime.executable, capabilities.executable);
  assert.equal(runtime.capabilities, capabilities);
  assert.equal(runtime.calibrationDir, "C:\\calibr-data\\calibrations");
  assert.equal(runtime.currentBaselineVramMib, 137);
  assert.deepEqual(runtime.baseArgsForModel({
    path: "C:\\models\\large.gguf", model: "large", variant: "q4", series: "test",
    size_mib: 5000, mmproj_mib: 1200, is_moe: false,
  }), ["--chat-template", "chat ml", "--threads", "6", "--threads-batch", "12"]);
});

test("live adaptive runtime preserves an unavailable baseline as null for cache reuse", async () => {
  const runtime = await createLiveAdaptivePlannerRuntime({
    executable: "llama-server",
    cfg: {},
    calibrationDir: "C:\\calibr-data\\calibrations",
    inspectLlama: () => ({ executable: "llama-server", version: "unknown", options: [], cacheTypesK: [], cacheTypesV: [], helpExitCode: 0, ok: true, error: null }),
    collectBaseline: async () => ({ gpu_mem_mib: Number.NaN }),
  });
  assert.equal(runtime.currentBaselineVramMib, null);
});
