import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeCatalogGuidedRunAdapter } from "../../dist/engine/catalog/guidedRunAdapter.js";

const entries = [
  { id: "a", model: "Alpha", hf_repo: "x/a", hf_file: "a.gguf", target_dir: "shared", mmproj_file: "mmproj-F16.gguf" },
  { id: "b", model: "Beta", hf_repo: "x/b", hf_file: "b.gguf", target_dir: "shared", mmproj_file: "mmproj-F16.gguf" },
];
const workflow = { catalogIds: [], preset: null, model: null, benchmarkScope: "baseline", destination: "/models", downloadRetention: "cleanup" };
const runtime = { cfg: {}, llamaServer: "", backend: "cuda" };

function metadata(entry) {
  const path = `/models/shared/${entry.hf_file}`;
  return { role: "model", path, name: entry.hf_file, size_bytes: 1, model_size_bytes: 1, size_mib: 0, shard_count: 1, shard_paths: [path], model: entry.model, series: entry.model, variant: "unknown", params_b: 0, params_b_source: null, is_moe: false, mmproj: "/models/shared/mmproj-F16.gguf", dir: "/models/shared", gguf_architecture: null, gguf_context_length: null, gguf_block_count: null, gguf_total_parameter_count: null, gguf_total_parameter_count_source: null, gguf_active_parameter_count: null, gguf_active_parameter_count_source: null, gguf_expert_parameter_count: null, gguf_expert_count: null, gguf_expert_used_count: null, gguf_tensor_count: 0, gguf_tensor_data_offset: null, gguf_tensor_bytes: null, gguf_global_tensor_bytes: null, gguf_expert_tensor_bytes: null, gguf_block_tensor_bytes: [], reasoning_mode: null, template_note: null };
}

test("adapter cleans each completed model but retains a shared projector for the next row", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-")); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const present = new Set(["/models/shared/a.gguf", "/models/shared/b.gguf", "/models/shared/mmproj-F16.gguf"]);
  const writes = []; const removed = [];
  let projectorRequests = 0;
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries, stateDir: dataDir, cacheDir: dataDir, catalogPath: join(dataDir, "catalog.json"),
    download: async (payload) => ({
      ok: true,
      action: payload.file.startsWith("mmproj") && ++projectorRequests > 1 ? "skip" : "restart",
      bytes: 1,
      expectedBytes: 1,
      sha: null,
      verified: true,
    }),
    intake: async (entry) => ({ ok: true, downloaded: true, metadata: metadata(entry) }),
    writeCatalog: async (_path, rows) => { writes.push(rows[0].path); },
    retentionFiles: { exists: async (path) => present.has(path), remove: async (path) => { present.delete(path); removed.push(path); }, removeDirectoryIfEmpty: async () => {} },
  });
  const selected = await adapter.resolveCatalogEntries(runtime, workflow);
  const first = await adapter.prepareCatalogEntry(selected[0], runtime, workflow);
  await adapter.completeCatalogEntry(first, { ok: true, aborted: false, resultCount: 1 }, runtime, workflow);
  assert.deepEqual(removed, ["/models/shared/a.gguf"]);
  const second = await adapter.prepareCatalogEntry(selected[1], runtime, workflow);
  await adapter.completeCatalogEntry(second, { ok: true, aborted: false, resultCount: 1 }, runtime, workflow);
  assert.deepEqual(writes, ["/models/shared/a.gguf", "/models/shared/b.gguf"]);
  assert.deepEqual(removed, ["/models/shared/a.gguf", "/models/shared/b.gguf", "/models/shared/mmproj-F16.gguf"]);
});

test("CLI scan path overrides configured catalog destination", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-")); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let intakeRoot = "";
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries: [entries[0]], stateDir: dataDir, cacheDir: dataDir,
    download: async () => ({ ok: true, action: "skip", bytes: 1, expectedBytes: 1, sha: null, verified: true }),
    intake: async (entry, root) => { intakeRoot = root; return { ok: true, downloaded: false, metadata: metadata(entry) }; },
    writeCatalog: async () => {},
  });
  const selected = await adapter.resolveCatalogEntries(
    { ...runtime, cfg: { scan_paths: ["/configured"] } },
    { ...workflow, destination: null, scanPaths: ["/cli"] },
  );
  await adapter.prepareCatalogEntry(selected[0], runtime, { ...workflow, destination: null, scanPaths: ["/cli"] });
  assert.equal(intakeRoot, "/cli");
});

test("default catalog downloads use cache while the ownership manifest stays in state", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-roots-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  const entry = { ...entries[0], target_dir: "alpha", mmproj_file: null };
  const expectedRoot = join(cacheDir, "downloaded-models");
  let intakeRoot = "";
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries: [entry],
    stateDir,
    cacheDir,
    catalogPath: join(stateDir, "catalog.json"),
    intake: async (current, destination) => {
      intakeRoot = destination;
      return {
        ok: true,
        downloaded: true,
        metadata: {
          ...metadata(current),
          path: join(destination, current.target_dir, current.hf_file),
          shard_paths: [join(destination, current.target_dir, current.hf_file)],
          mmproj: null,
          dir: join(destination, current.target_dir),
        },
      };
    },
    writeCatalog: async () => {},
  });
  const uncachedWorkflow = { ...workflow, destination: null, scanPaths: [] };
  const selected = await adapter.resolveCatalogEntries(runtime, uncachedWorkflow);
  await adapter.prepareCatalogEntry(selected[0], runtime, uncachedWorkflow);
  assert.equal(intakeRoot, expectedRoot);
  assert.equal(existsSync(join(stateDir, "downloads.json")), true);
  assert.equal(existsSync(join(cacheDir, "downloads.json")), false);
});

test("adapter preserves target-scope downloads even when a direct caller requests cleanup", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-")); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const present = new Set(["/models/shared/a.gguf", "/models/shared/mmproj-F16.gguf"]);
  const removed = [];
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries: [entries[0]], stateDir: dataDir, cacheDir: dataDir,
    download: async () => ({ ok: true, action: "restart", bytes: 1, expectedBytes: 1, sha: null, verified: true }),
    intake: async (entry) => ({ ok: true, downloaded: true, metadata: metadata(entry) }),
    writeCatalog: async () => {},
    retentionFiles: { exists: async (path) => present.has(path), remove: async (path) => { present.delete(path); removed.push(path); }, removeDirectoryIfEmpty: async () => {} },
  });
  const targetWorkflow = { ...workflow, benchmarkScope: "optimize-model" };
  const selected = await adapter.resolveCatalogEntries(runtime, targetWorkflow);
  const prepared = await adapter.prepareCatalogEntry(selected[0], runtime, targetWorkflow);
  await adapter.completeCatalogEntry(prepared, { ok: false, aborted: true, resultCount: 0 }, runtime, targetWorkflow);
  assert.deepEqual(removed, []);
});

test("adapter retains a shared projector when an earlier user-owned model remains", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-")); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const present = new Set(["/models/shared/a.gguf", "/models/shared/b.gguf", "/models/shared/mmproj-F16.gguf"]);
  const removed = [];
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries, stateDir: dataDir, cacheDir: dataDir,
    download: async () => ({ ok: true, action: "restart", bytes: 1, expectedBytes: 1, sha: null, verified: true }),
    intake: async (entry) => ({ ok: true, downloaded: entry.id === "b", metadata: metadata(entry) }),
    writeCatalog: async () => {},
    retentionFiles: { exists: async (path) => present.has(path), remove: async (path) => { present.delete(path); removed.push(path); }, removeDirectoryIfEmpty: async () => {} },
  });
  const selected = await adapter.resolveCatalogEntries(runtime, workflow);
  const first = await adapter.prepareCatalogEntry(selected[0], runtime, workflow);
  await adapter.completeCatalogEntry(first, { ok: true, aborted: false, resultCount: 1 }, runtime, workflow);
  const second = await adapter.prepareCatalogEntry(selected[1], runtime, workflow);
  await adapter.completeCatalogEntry(second, { ok: true, aborted: false, resultCount: 1 }, runtime, workflow);
  assert.deepEqual(removed, ["/models/shared/b.gguf"]);
  assert.equal(present.has("/models/shared/mmproj-F16.gguf"), true);
});

test("adapter uses per-selection retention identity when catalog IDs repeat", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-")); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const repeated = entries.map((entry) => ({ ...entry, id: "same-id" }));
  const present = new Set(["/models/shared/a.gguf", "/models/shared/b.gguf", "/models/shared/mmproj-F16.gguf"]);
  const removed = [];
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries: repeated, stateDir: dataDir, cacheDir: dataDir,
    download: async () => ({ ok: true, action: "restart", bytes: 1, expectedBytes: 1, sha: null, verified: true }),
    intake: async (entry) => ({ ok: true, downloaded: true, metadata: metadata(entry) }),
    writeCatalog: async () => {},
    retentionFiles: { exists: async (path) => present.has(path), remove: async (path) => { present.delete(path); removed.push(path); }, removeDirectoryIfEmpty: async () => {} },
  });
  const selected = await adapter.resolveCatalogEntries(runtime, workflow);
  const first = await adapter.prepareCatalogEntry(selected[0], runtime, workflow);
  await adapter.completeCatalogEntry(first, { ok: true, aborted: false, resultCount: 1 }, runtime, workflow);
  assert.deepEqual(removed, ["/models/shared/a.gguf"], "the later duplicate still protects the shared projector");
  const second = await adapter.prepareCatalogEntry(selected[1], runtime, workflow);
  await adapter.completeCatalogEntry(second, { ok: true, aborted: false, resultCount: 1 }, runtime, workflow);
  assert.deepEqual(removed, ["/models/shared/a.gguf", "/models/shared/b.gguf", "/models/shared/mmproj-F16.gguf"]);
});

test("adapter removes a newly downloaded orphan projector when intake fails under cleanup", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-guided-catalog-")); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const projectorPath = join("/models", "shared", "mmproj-F16.gguf");
  const present = new Set([projectorPath]);
  const removed = [];
  const adapter = createNodeCatalogGuidedRunAdapter({
    entries: [entries[0]], stateDir: dataDir, cacheDir: dataDir,
    download: async () => ({ ok: true, action: "restart", bytes: 1, expectedBytes: 1, sha: null, verified: true }),
    intake: async () => ({ ok: false, error: "header failed" }),
    writeCatalog: async () => {},
    retentionFiles: { exists: async (path) => present.has(path), remove: async (path) => { present.delete(path); removed.push(path); }, removeDirectoryIfEmpty: async () => {} },
  });
  const selected = await adapter.resolveCatalogEntries(runtime, workflow);
  assert.equal(await adapter.prepareCatalogEntry(selected[0], runtime, workflow), null);
  assert.deepEqual(removed, [projectorPath]);
});
