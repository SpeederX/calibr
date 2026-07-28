import assert from "node:assert/strict";
import test from "node:test";
import {
  availableLlamaBackends,
  detectLlamaBackends,
  llamaBackendWarnings,
  selectedLlamaBackend,
} from "../../dist/engine/setup/llamaBackends.js";

test("detectLlamaBackends recognizes platform libraries beside llama-server", () => {
  const windows = detectLlamaBackends("C:\\llama\\llama-server.exe", "win32", () => [
    "ggml-base.dll",
    "ggml-cpu.dll",
    "ggml-cuda.dll",
    "ggml-vulkan.so",
  ]);
  assert.deepEqual(windows, {
    cuda: true,
    vulkan: false,
    metal: false,
    hip: false,
    sycl: false,
    cpu: true,
  });
  assert.deepEqual(availableLlamaBackends(windows), ["cpu", "cuda"]);

  const linux = detectLlamaBackends("/opt/llama/llama-server", "linux", () => [
    "libggml-cpu.so",
    "libggml-vulkan.so",
    "README",
  ]);
  assert.equal(linux.vulkan, true);
  assert.equal(linux.cpu, true);
});

test("backend selection honors an available hint and otherwise selects an actual backend", () => {
  const available = {
    cuda: false,
    vulkan: true,
    metal: false,
    hip: false,
    sycl: false,
    cpu: true,
  };
  assert.equal(selectedLlamaBackend(available, "vulkan"), "vulkan");
  assert.equal(selectedLlamaBackend(available, "cuda"), "vulkan");
});

test("backend warnings expose an NVIDIA build mismatch before the campaign", () => {
  const warning = llamaBackendWarnings("NVIDIA GeForce RTX 2070", {
    cuda: false,
    vulkan: true,
    metal: false,
    hip: false,
    sycl: false,
    cpu: true,
  });
  assert.equal(warning.length, 1);
  assert.match(warning[0], /no CUDA backend/i);
  assert.match(warning[0], /does not fall back to Vulkan or CPU/i);

  assert.deepEqual(llamaBackendWarnings("NVIDIA RTX 4090", {
    cuda: true,
    vulkan: false,
    metal: false,
    hip: false,
    sycl: false,
    cpu: true,
  }), []);

  assert.match(llamaBackendWarnings("AMD Radeon", {
    cuda: false,
    vulkan: true,
    metal: false,
    hip: false,
    sycl: false,
    cpu: true,
  })[0], /NVIDIA CUDA only/i);
});
