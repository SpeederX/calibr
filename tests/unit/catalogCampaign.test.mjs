import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DownloadManifestStore, applyDownloadRetention, runCatalogCampaign, selectCatalogScope } from "../../dist/engine/catalog/campaign.js";

const entries = [
  { id: "low-a", model: "Alpha", hf_repo: "x/a", hf_file: "a.gguf", target_dir: "a" },
  { id: "middle-b", model: "Beta", hf_repo: "x/b", hf_file: "b.gguf", target_dir: "b" },
];
const metadata = (path) => ({ role: "model", path, name: "a.gguf", size_bytes: 1, model_size_bytes: 1, size_mib: 0, shard_count: 1, shard_paths: [path], model: "Alpha", series: "Alpha", variant: "unknown", params_b: 0, params_b_source: null, is_moe: false, mmproj: null, dir: "/models", gguf_architecture: null, gguf_context_length: null, gguf_block_count: null, gguf_total_parameter_count: null, gguf_total_parameter_count_source: null, gguf_active_parameter_count: null, gguf_active_parameter_count_source: null, gguf_expert_parameter_count: null, gguf_expert_count: null, gguf_expert_used_count: null, gguf_tensor_count: 0, gguf_tensor_data_offset: null, gguf_tensor_bytes: null, gguf_global_tensor_bytes: null, gguf_expert_tensor_bytes: null, gguf_block_tensor_bytes: [], reasoning_mode: null, template_note: null });

test("catalog scope applies preset, custom id glob and model regex in PowerShell order", () => {
  assert.deepEqual(selectCatalogScope(entries, { preset: { models: ["low-a", "middle-b"] }, catalogId: "low-*", modelRegex: "alp" }).map(x => x.id), ["low-a"]);
  assert.throws(() => selectCatalogScope(entries, { benchmarkScope: "optimize-model" }), /exactly one/);
  assert.throws(() => selectCatalogScope([
    { ...entries[0], id: "a-q4" },
    { ...entries[0], id: "a-q8" },
  ], { benchmarkScope: "optimize-model" }), /exactly one selected catalog entry/);
});

test("catalog campaign fetches projector first, writes each catalog entry and manifests only newly downloaded models", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-catalog-campaign-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = []; const manifest = new DownloadManifestStore(join(root, "downloads.json"));
  const outcomes = await runCatalogCampaign({ entries: [{ ...entries[0], mmproj_file: "mmproj-F16.gguf" }], destinationRoot: root, manifest }, {
    async ensureMmproj() { calls.push("mmproj"); return { ok: true, path: join(root, "mmproj-F16.gguf"), downloaded: true }; },
    async intake() { calls.push("intake"); return { ok: true, downloaded: true, metadata: metadata(join(root, "a.gguf")) }; },
    async writeEntryCatalog() { calls.push("catalog"); }, async runEntry() { calls.push("run"); },
  });
  assert.deepEqual(calls, ["mmproj", "intake", "catalog", "run"]);
  assert.equal(outcomes[0].status, "completed");
  assert.equal((await manifest.read())[0].mmproj_downloaded, true);
});

test("retention never removes an unowned model or an unproven user-owned projector", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calibr-retention-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = new DownloadManifestStore(join(root, "downloads.json")); const removed = [];
  const files = { exists: async () => true, remove: async (p) => { removed.push(p); }, removeDirectoryIfEmpty: async () => {} };
  assert.equal((await applyDownloadRetention({ modelPath: "/user/model.gguf" }, manifest, files)).action, "kept-user-owned");
  await manifest.upsert({ catalog_id: "a", model: "A", model_path: "/ours/model.gguf", mmproj_path: "/user/mmproj.gguf", size_bytes: 1, downloaded_at: "now" });
  const outcome = await applyDownloadRetention({ modelPath: "/ours/model.gguf", mmprojPath: "/user/mmproj.gguf" }, manifest, files);
  assert.equal(outcome.mmprojDeleted, false); assert.deepEqual(removed, ["/ours/model.gguf"]);
});
