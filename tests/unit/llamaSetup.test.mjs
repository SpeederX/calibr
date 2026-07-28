import { test } from "node:test";
import assert from "node:assert/strict";
import { detectNvidiaDriverVersion, selectCudaForDriver, selectLlamaAssets, setupLlamaServer } from "../../dist/engine/setup/llamaSetup.js";
import { join } from "node:path";

const assets = [
  { name: "llama-b9999-bin-win-cuda-12.4-x64.zip", browser_download_url: "cuda", size: 10 },
  { name: "cudart-llama-bin-win-cuda-12.4-x64.zip", browser_download_url: "runtime", size: 3 },
  { name: "llama-b9999-bin-win-vulkan-x64.zip", browser_download_url: "vulkan", size: 8 },
  { name: "llama-b9999-bin-win-cpu-x64.zip", browser_download_url: "cpu", size: 7 },
];
const release = { tag_name: "b9999", assets };
const okFetch = async () => ({ ok: true, json: async () => release });

test("setup validates an explicit LlamaServer and preserves a valid configured path", async () => {
  const exists = p => p === "good";
  assert.deepEqual(await setupLlamaServer({ cacheDir: "cache", hardware: {}, llamaServer: "good", deps: { exists } }), { llama_server_exe: "good", source: "override" });
  await assert.rejects(() => setupLlamaServer({ cacheDir: "cache", hardware: {}, llamaServer: "bad", deps: { exists } }), /does not exist/);
  assert.deepEqual(await setupLlamaServer({ cacheDir: "cache", hardware: {}, existingLlamaServer: "good", deps: { exists } }), { llama_server_exe: "good", source: "existing" });
});

test("asset selection accepts only NVIDIA driver-compatible CUDA", () => {
  assert.equal(selectCudaForDriver("550.40", ["13.0", "12.4"]), "12.4");
  assert.equal(selectLlamaAssets(release, { gpu_name: "NVIDIA RTX" }, "win32", "550").flavor, "cuda");
  assert.throws(() => selectLlamaAssets(release, { gpu_name: "AMD Radeon" }, "win32", "550"), /NVIDIA CUDA only/);
  assert.throws(() => selectLlamaAssets(release, { gpu_name: "" }, "win32", "550"), /NVIDIA CUDA only/);
  assert.throws(() => selectLlamaAssets(release, { gpu_name: "NVIDIA RTX" }, "win32", "500"), /compatible with NVIDIA driver/);
});

test("production driver detection reads the first nvidia-smi row", async () => {
  assert.equal(await detectNvidiaDriverVersion(async () => "610.47\n611.00\n"), "610.47");
  assert.equal(await detectNvidiaDriverVersion(async () => { throw new Error("missing"); }), "");
});

test("pinned and latest release URLs select the returned official build", async () => {
  const urls = [];
  let finds = 0;
  const common = { cacheDir: "cache", hardware: { gpu_name: "NVIDIA RTX" }, autoFetch: true, platform: "win32", deps: { fetch: async url => { urls.push(String(url)); return okFetch(); }, driverVersion: async () => "550", findServer: async () => ++finds >= 3 ? ["server"] : [], download: async () => {}, extract: async () => {} } };
  assert.equal((await setupLlamaServer({ ...common, build: "9999" })).source, "fetched");
  assert.match(urls[0], /tags\/b9999$/);
  urls.length = 0;
  finds = 0; await setupLlamaServer({ ...common });
  assert.match(urls[0], /releases\/latest$/);
});

test("current five-digit build tags resolve to the pinned release", async () => {
  const urls = [];
  let finds = 0;
  const fiveDigitRelease = {
    ...release,
    tag_name: "b10103",
    assets: assets.map(asset => ({
      ...asset,
      name: asset.name.replace("b9999", "b10103"),
    })),
  };
  const out = await setupLlamaServer({
    cacheDir: "cache",
    hardware: { gpu_name: "NVIDIA RTX" },
    autoFetch: true,
    platform: "win32",
    build: "10103",
    deps: {
      fetch: async url => {
        urls.push(String(url));
        return { ok: true, json: async () => fiveDigitRelease };
      },
      driverVersion: async () => "550",
      findServer: async () => ++finds >= 3 ? ["server"] : [],
      download: async () => {},
      extract: async () => {},
    },
  });
  assert.equal(out.source, "fetched");
  assert.match(urls[0], /tags\/b10103$/);
});

test("cache reuse avoids download and extraction", async () => {
  let downloads = 0, extracts = 0;
  const out = await setupLlamaServer({ cacheDir: "cache", hardware: { gpu_name: "NVIDIA RTX" }, autoFetch: true, platform: "win32", deps: { fetch: okFetch, driverVersion: async () => "550", findServer: async () => ["cache/llama/b9999/cuda-12.4/cached-server"], download: async () => downloads++, extract: async () => extracts++ } });
  assert.equal(out.source, "cached"); assert.equal(downloads, 0); assert.equal(extracts, 0);
});

test("auto-fetch ignores cached Vulkan and CPU builds", async () => {
  let fetches = 0;
  let finds = 0;
  const out = await setupLlamaServer({
    cacheDir: "cache",
    hardware: { gpu_name: "NVIDIA RTX" },
    autoFetch: true,
    platform: "win32",
    deps: {
      fetch: async () => { fetches++; return okFetch(); },
      driverVersion: async () => "550",
      findServer: async () => {
        finds++;
        if (finds === 1) {
          return ["cache/llama/b9999/vulkan/llama-server.exe", "cache/llama/b9999/cpu/llama-server.exe"];
        }
        return finds >= 3 ? ["installed-server"] : [];
      },
      download: async () => {},
      extract: async () => {},
    },
  });
  assert.equal(out.source, "fetched");
  assert.equal(fetches, 1);
});

test("fresh setup verifies archives, extracts every selected asset, and discovers the server", async () => {
  const downloaded = [], extracted = []; let finds = 0;
  const out = await setupLlamaServer({ cacheDir: "cache", hardware: { gpu_name: "NVIDIA" }, autoFetch: true, platform: "win32", deps: { fetch: okFetch, driverVersion: async () => "550", findServer: async () => ++finds > 2 ? ["installed-server"] : [], download: async (url, dest, size) => downloaded.push([url, dest, size]), extract: async (archive, dest) => extracted.push([archive, dest]) } });
  assert.equal(out.source, "fetched"); assert.equal(out.llama_server_exe, "installed-server");
  assert.equal(downloaded.length, 2); assert.equal(extracted.length, 2); assert.equal(downloaded[0][2], 10);
  assert.equal(downloaded[0][1], join("cache", "llama", "archives", assets[0].name));
  assert.equal(extracted[0][1], join("cache", "llama", "b9999", "cuda-12.4"));
});

test("un-pinned reuse, force, build precedence, and pinned persistence match setup semantics", async () => {
  let fetches = 0, saved = null;
  const base = { cacheDir: "cache", hardware: { gpu_name: "NVIDIA RTX" }, autoFetch: true, platform: "win32", deps: { fetch: async () => { fetches++; return okFetch(); }, driverVersion: async () => "550", findServer: async () => ["cache/llama/b9999/cuda-12.4/old-server"] } };
  assert.equal((await setupLlamaServer(base)).source, "cached");
  await setupLlamaServer({ ...base, force: true, build: "9999", deps: { ...base.deps, findServer: async () => ["fresh"], download: async () => {}, extract: async () => {} } });
  assert.ok(fetches > 0);
  const pinned = await setupLlamaServer({ ...base, build: "9999", envBuild: "8888", preferredBuild: "7777", force: true, persistPreferredBuild: async tag => { saved = tag; }, deps: { ...base.deps, findServer: async () => ["fresh"], download: async () => {}, extract: async () => {} } });
  assert.equal(saved, "b9999"); assert.equal(pinned.preferred_build_saved, "b9999");
});

test("a cached explicit pinned build persists the preference without network access", async () => {
  let saved = null;
  let fetched = false;
  const out = await setupLlamaServer({
    cacheDir: "cache", hardware: { gpu_name: "NVIDIA RTX" }, autoFetch: true, platform: "win32", build: "9999",
    persistPreferredBuild: async tag => { saved = tag; },
    deps: {
      fetch: async () => { fetched = true; return okFetch(); },
      findServer: async () => ["cache/llama/b9999/cuda-12.4/cached-pinned-server"],
    },
  });
  assert.equal(out.source, "cached");
  assert.equal(saved, "b9999");
  assert.equal(out.preferred_build_saved, "b9999");
  assert.equal(fetched, false);
});

test("missing assets and unsupported platforms are explicit", async () => {
  await assert.rejects(() => setupLlamaServer({ cacheDir: "cache", hardware: {}, autoFetch: true, platform: "darwin", deps: { fetch: okFetch } }), /unsupported/);
  await assert.rejects(() => setupLlamaServer({
    cacheDir: "cache",
    hardware: { gpu_name: "NVIDIA RTX" },
    autoFetch: true,
    platform: "win32",
    deps: {
      driverVersion: async () => "550",
      findServer: async () => [],
      fetch: async () => ({ ok: true, json: async () => ({ tag_name: "b1", assets: [] }) }),
    },
  }), /No official/);
});
