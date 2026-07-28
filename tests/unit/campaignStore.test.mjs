import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CampaignResultStore,
  CampaignStoreError,
  missingModelFiles,
  preflightModelFiles,
} from "../../dist/engine/bench/campaignStore.js";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "calibr-campaign-store-"));
  return { dir, store: new CampaignResultStore(dir) };
}

function session(overrides = {}) {
  return {
    bench_session_id: "current-session",
    bench_session_started_at: "2026-07-27T12:00:00.000Z",
    llama_server_version: "b9000",
    ...overrides,
  };
}

test("campaign result store writes atomically and reads its JSON object", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await store.write("model_0", { ok: true, runs: [{ ok: true }], prompt_tps: 12 });
  assert.deepEqual(await store.read("model_0"), { ok: true, runs: [{ ok: true }], prompt_tps: 12 });
  assert.equal(existsSync(join(dir, "model_0.json")), true);
  assert.equal(existsSync(join(dir, "model_0.json.tmp")), false);
  await store.remove("model_0");
  assert.equal(await store.read("model_0"), null);
});

test("campaign result store returns null for a missing result and rejects unsafe or malformed files", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await store.read("missing"), null);
  await assert.rejects(() => store.read("../escape"), (error) => error instanceof CampaignStoreError && error.code === "invalid-result-id");
  writeFileSync(join(dir, "broken.json"), "not-json", "utf8");
  await assert.rejects(() => store.read("broken"), (error) => error instanceof CampaignStoreError && error.code === "malformed-result");
});

test("cache parity: force and optimize-model always run fresh", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await store.write("item", { ok: true, runs: [{}] });
  assert.equal(await store.reusable({ id: "item", requestedRuns: 1, force: true, session: session() }), null);
  assert.equal(await store.reusable({ id: "item", requestedRuns: 1, benchmarkScope: "optimize-model", session: session() }), null);
});

test("cache parity: successful entries require the requested run count, except legacy N=1", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await store.write("multi", { ok: true, runs: [{}, {}] });
  assert.equal(await store.reusable({ id: "multi", requestedRuns: 3, session: session() }), null);
  assert.equal((await store.reusable({ id: "multi", requestedRuns: 2, session: session() }))?.reused, true);
  await store.write("legacy", { ok: true });
  assert.equal((await store.reusable({ id: "legacy", requestedRuns: 1, session: session() }))?.reused, true);
  assert.equal(await store.reusable({ id: "legacy", requestedRuns: 2, session: session() }), null);
});

test("cache parity: failures are reused only for the same llama-server version and restamped", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await store.write("failure", {
    ok: false,
    llama_server_version: "b9000",
    bench_session_id: "original-session",
    bench_session_started_at: "2026-07-01T00:00:00.000Z",
  });
  assert.equal(await store.reusable({ id: "failure", requestedRuns: 3, session: session({ llama_server_version: "b9001" }) }), null);
  const hit = await store.reusable({ id: "failure", requestedRuns: 3, session: session(), item: { workload_kind: "baseline" } });
  assert.equal(hit?.reused, true);
  assert.deepEqual(hit?.result.measurement_session_id, "original-session");
  assert.deepEqual(hit?.result.measurement_session_started_at, "2026-07-01T00:00:00.000Z");
  assert.equal(hit?.result.bench_session_id, "current-session");
  assert.equal(hit?.result.cache_reused, true);
  assert.equal(hit?.result.row_role, "candidate");
  assert.match(readFileSync(join(dir, "failure.json"), "utf8"), /"cache_reused": true/);
});

test("model preflight reports missing model or projector without writing any benchmark result", () => {
  const present = new Set(["model.gguf"]);
  const fileExists = (path) => present.has(path);
  assert.deepEqual(missingModelFiles({ model_path: "model.gguf", mmproj_path: "missing.gguf" }, fileExists), ["missing.gguf"]);
  assert.deepEqual(preflightModelFiles({ model_path: "missing.gguf" }, fileExists), { ok: false, missing: ["missing.gguf"] });
  assert.deepEqual(preflightModelFiles({ model_path: "model.gguf" }, fileExists), { ok: true, missing: [] });
});
