import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLocalCatalog, runLocalDiscovery } from "../../dist/engine/discover/localDiscovery.js";

const header = {
  architecture: "llama", context_length: 4096, block_count: 2,
  total_parameter_count: 2_000_000_000, total_parameter_count_source: "gguf-tensor-shapes",
  active_parameter_count: null, active_parameter_count_source: null, expert_parameter_count: null,
  expert_count: null, expert_used_count: null, tensor_count: 2, tensor_data_offset: 128,
  tensor_bytes: 10, global_tensor_bytes: 2, expert_tensor_bytes: 0,
  block_tensor_bytes: [{ block: 0, bytes: 8, expert_bytes: 0 }],
};

test("local discovery keeps only complete first-shard entries and emits the planner catalog shape", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const models = join(root, "models"); mkdirSync(models);
  for (const name of ["Qwen3-8B-Q4_K_M-00001-of-00002.gguf", "Qwen3-8B-Q4_K_M-00002-of-00002.gguf", "partial-00001-of-00002.gguf", "mmproj-F16.gguf"]) writeFileSync(join(models, name), "x");
  const result = await discoverLocalCatalog({ config: { scan_paths: [models], dense_overrides: ["Qwen3-8B"] } }, {
    readHeader: async () => header,
    readDir: async (path) => (await import("node:fs/promises")).readdir(path, { withFileTypes: true }),
    fileSize: async () => 10,
  });
  const model = result.catalog.find((entry) => entry.name.startsWith("Qwen3"));
  assert.equal(model?.shard_count, 2);
  assert.equal(model?.size_bytes, 20);
  assert.equal(model?.model, "Qwen3-8B");
  assert.equal(model?.variant, "Q4_K_M");
  assert.equal(model?.is_moe, false);
  assert.equal(model?.mmproj, join(models, "mmproj-F16.gguf"));
  assert.equal(result.catalog.some((entry) => entry.name.startsWith("partial")), false);
  assert.equal(result.issues.some((issue) => issue.kind === "incomplete-shards"), true);
});

test("local discovery canonicalizes a complete GPT-OSS MXFP4 shard set", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-discovery-gpt-oss-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const models = join(root, "models"); mkdirSync(models);
  const names = [
    "gpt-oss-120b-mxfp4-00001-of-00003.gguf",
    "gpt-oss-120b-mxfp4-00002-of-00003.gguf",
    "gpt-oss-120b-mxfp4-00003-of-00003.gguf",
  ];
  for (const name of names) writeFileSync(join(models, name), "x");
  const result = await discoverLocalCatalog({ config: { scan_paths: [models] } }, {
    readHeader: async () => header,
    readDir: async (path) => (await import("node:fs/promises")).readdir(path, { withFileTypes: true }),
    fileSize: async () => 10,
  });
  assert.equal(result.catalog.length, 1);
  assert.equal(result.catalog[0]?.path, join(models, names[0]));
  assert.equal(result.catalog[0]?.model, "gpt-oss-120b");
  assert.equal(result.catalog[0]?.variant, "mxfp4");
  assert.deepEqual(result.catalog[0]?.shard_paths, names.map(name => join(models, name)));
});

test("local discovery replaces catalog.json atomically as a JSON array", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-discovery-write-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const models = join(root, "models"); mkdirSync(models);
  writeFileSync(join(models, "Tiny-1B-Q4_K_M.gguf"), "x");
  const catalogPath = join(root, "data", "catalog.json");
  await runLocalDiscovery({ catalogPath, config: { scan_paths: [models] } }, {
    readHeader: async () => header,
    readDir: async (path) => (await import("node:fs/promises")).readdir(path, { withFileTypes: true }),
    fileSize: async () => 4,
  });
  const parsed = JSON.parse(readFileSync(catalogPath, "utf8"));
  assert.equal(Array.isArray(parsed), true);
  assert.equal(parsed[0].model, "Tiny-1B");
});
