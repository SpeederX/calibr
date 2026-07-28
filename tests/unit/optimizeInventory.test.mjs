import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getOptimizeModelGuidedWinnerPolicyInput,
  initializeOptimizeModelInventory,
  readOptimizeModelInventory,
  setOptimizeModelInventoryStatus,
} from "../../dist/engine/workflow/optimizeInventory.js";
import { optimizeModelTargetFingerprint } from "../../dist/engine/results/resultCore.js";

const session = { id: "session-a", started: "2026-07-27T11:00:00.000Z", llama: "b12345" };
const config = { recommendation: { context_floor_presets: { chat: 4096 }, context_floor_default: "chat" } };

function item(id, workloadId, extra = {}) {
  return {
    id,
    benchmark_scope: "optimize-model",
    run_config_id: "config-a",
    workload_id: workloadId,
    model: "Model-A",
    variant: "Q8_0",
    model_path: "C:/models/model-a.gguf",
    sweep: "context",
    placement_kv_profile: "q8_0",
    extra_args: "--ctx-size 8192",
    target_context_tokens: 8192,
    target_context_provenance: "guided-run-explicit",
    target_parallelism: 1,
    target_parallelism_provenance: "guided-run-explicit",
    target_workload_kind: "kv-cache-fill",
    target_tokens: 8000,
    target_tokens_provenance: "guided-run-explicit",
    target_minimum_observed_tokens: 7800,
    target_minimum_observed_tokens_provenance: "guided-run-explicit",
    target_primary_kv_profile: "q8_0",
    target_primary_kv_profile_provenance: "guided-run-explicit",
    ...extra,
  };
}

async function initialize(root) {
  const inventoryPath = join(root, "optimize-model-inventory.json");
  const items = [item("baseline", "baseline"), item("target", "kv-cache-fill:8000")];
  const inventory = await initializeOptimizeModelInventory({
    items, inventoryPath, config,
    benchSessionId: session.id, benchSessionStartedAt: session.started, llamaServerVersion: session.llama,
    recommendationCategory: "best-balanced-config", evalFloorProfile: "fast-chat",
  });
  return { inventoryPath, items, inventory };
}

function resultFrom(item, fingerprint, overrides = {}) {
  return {
    ...item,
    ok: true,
    bench_session_id: session.id,
    bench_session_started_at: session.started,
    llama_server_version: session.llama,
    target_fingerprint: fingerprint,
    gguf_total_parameter_count: 8_000_000_000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    eval_tps: 20,
    ...overrides,
  };
}

test("optimize inventory writes the canonical two-row v3 coverage schema and fingerprint", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { inventoryPath, items, inventory } = await initialize(root);
  assert.equal(inventory.schema_version, 3);
  assert.equal(inventory.summary.total, 2);
  assert.deepEqual(inventory.summary, { total: 2, planned: 2, observed: 0, failed: 0, skipped: 0, not_applicable: 0 });
  assert.equal(inventory.target_fingerprint, optimizeModelTargetFingerprint(items[0], "best-balanced-config", "fast-chat"));
  assert.equal(inventory.policy_contract.constraints.contextFloorTokens, 4096);
  assert.equal(inventory.policy_contract.constraints.contextFloorProvenance, "preset:chat");
  assert.equal(inventory.entries[1].result_path, "runs/target.json");
  assert.deepEqual(inventory.policy_contract.constraints.requiredWorkloads, [{
    id: "kv-cache-fill:8000",
    kind: "kv-cache-fill",
    targetTokens: 8000,
    provenance: "guided-run-explicit",
    minimumObservedTokens: 7800,
    minimumObservedTokensProvenance: "guided-run-explicit",
  }]);
  assert.equal(existsSync(inventoryPath), true);
  assert.deepEqual(JSON.parse(readFileSync(inventoryPath, "utf8")).summary, inventory.summary);
});

test("reads a v1 inventory once and writes schema 2 paths relative to the results root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inventoryPath = join(root, "inventory.json");
  await writeFile(inventoryPath, JSON.stringify({ schema_version: 1, entries: [{ id: "one", result_path: "results/one.json" }] }), "utf8");
  const migrated = await readOptimizeModelInventory(inventoryPath);
  assert.equal(migrated.schema_version, 2);
  assert.equal(migrated.entries[0].result_path, "runs/one.json");
  assert.equal(JSON.parse(readFileSync(inventoryPath, "utf8")).schema_version, 2);
});

test("reads a legacy v2 inventory without relabelling it as v3", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inventoryPath = join(root, "inventory.json");
  const legacy = { schema_version: 2, entries: [{ id: "one", result_path: "runs/one.json" }] };
  await writeFile(inventoryPath, JSON.stringify(legacy), "utf8");
  const read = await readOptimizeModelInventory(inventoryPath);
  assert.equal(read.schema_version, 2);
  assert.deepEqual(JSON.parse(readFileSync(inventoryPath, "utf8")), legacy);
  await assert.rejects(
    () => setOptimizeModelInventoryStatus(inventoryPath, "one", "observed"),
    /legacy optimize-model inventory is read-only/,
  );
  await assert.rejects(
    () => getOptimizeModelGuidedWinnerPolicyInput(inventoryPath, root, "legacy-session"),
    /legacy optimize-model inventory is read-only/,
  );
});

test("status updates atomically preserve coverage accounting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { inventoryPath } = await initialize(root);
  const updated = await setOptimizeModelInventoryStatus(inventoryPath, "target", "not-applicable", "capacity rescue was unnecessary");
  assert.equal(updated.entries[1].status, "not-applicable");
  assert.equal(updated.entries[1].status_reason, "capacity rescue was unnecessary");
  assert.deepEqual(updated.summary, { total: 2, planned: 1, observed: 0, failed: 0, skipped: 0, not_applicable: 1 });
  assert.equal((await readdir(root)).some((name) => name.endsWith(".tmp")), false);
});

test("guided winner input rejects a stale or substituted result but marks a missing file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { inventoryPath, items, inventory } = await initialize(root);
  await setOptimizeModelInventoryStatus(inventoryPath, "baseline", "observed");
  await setOptimizeModelInventoryStatus(inventoryPath, "target", "observed");
  await mkdir(join(root, "runs"), { recursive: true });
  await writeFile(join(root, "runs", "baseline.json"), JSON.stringify(resultFrom(items[0], inventory.target_fingerprint)), "utf8");
  await writeFile(join(root, "runs", "target.json"), JSON.stringify(resultFrom(items[1], inventory.target_fingerprint)), "utf8");
  const input = await getOptimizeModelGuidedWinnerPolicyInput(inventoryPath, root, session.id);
  assert.equal(input.candidates.length, 1);
  assert.equal(input.candidates[0].inventoryStatusByWorkload["kv-cache-fill:8000"], "observed");

  await writeFile(join(root, "runs", "target.json"), JSON.stringify(resultFrom(items[1], inventory.target_fingerprint, { bench_session_id: "old-session" })), "utf8");
  await assert.rejects(() => getOptimizeModelGuidedWinnerPolicyInput(inventoryPath, root, session.id), /does not belong to the inventory session/);

  await writeFile(join(root, "runs", "target.json"), JSON.stringify(resultFrom(items[1], inventory.target_fingerprint)), "utf8");
  await rm(join(root, "runs", "target.json"));
  const missing = await getOptimizeModelGuidedWinnerPolicyInput(inventoryPath, root, session.id);
  assert.equal(missing.candidates[0].inventoryStatusByWorkload["kv-cache-fill:8000"], "missing");
  assert.equal(missing.candidates[0].workloads["kv-cache-fill:8000"], null);
});

test("winner input omits baseline-only placements whose target bundle is not applicable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inventoryPath = join(root, "optimize-model-inventory.json");
  const primary = [
    item("baseline", "baseline"),
    item("target", "kv-cache-fill:8000"),
  ];
  const omitted = [
    item("limited-baseline", "baseline", { run_config_id: "config-b" }),
    item("limited-target", "kv-cache-fill:8000", { run_config_id: "config-b" }),
  ];
  const inventory = await initializeOptimizeModelInventory({
    items: [...primary, ...omitted], inventoryPath, config,
    benchSessionId: session.id, benchSessionStartedAt: session.started,
    llamaServerVersion: session.llama,
    recommendationCategory: "best-balanced-config", evalFloorProfile: "fast-chat",
  });
  for (const row of primary) await setOptimizeModelInventoryStatus(inventoryPath, row.id, "observed");
  await setOptimizeModelInventoryStatus(inventoryPath, "limited-baseline", "observed");
  await setOptimizeModelInventoryStatus(inventoryPath, "limited-target", "not-applicable", "policy off");
  await mkdir(join(root, "runs"), { recursive: true });
  for (const row of primary) {
    await writeFile(
      join(root, "runs", `${row.id}.json`),
      JSON.stringify(resultFrom(row, inventory.target_fingerprint)),
      "utf8",
    );
  }

  const input = await getOptimizeModelGuidedWinnerPolicyInput(inventoryPath, root, session.id);
  assert.deepEqual(input.candidates.map((candidate) => candidate.runConfigId), ["config-a"]);
});

test("inventory initialization refuses mixed targets and incomplete placement coverage", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calibr-optimize-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const common = { inventoryPath: join(root, "inventory.json"), config, benchSessionId: session.id, benchSessionStartedAt: session.started, llamaServerVersion: session.llama, recommendationCategory: "best-balanced-config", evalFloorProfile: "fast-chat" };
  await assert.rejects(() => initializeOptimizeModelInventory({ ...common, items: [item("baseline", "baseline")] }), /baseline and one KV cache fill target workload/);
  await assert.rejects(() => initializeOptimizeModelInventory({ ...common, items: [item("baseline", "baseline"), item("target", "kv-cache-fill:8000", { variant: "Q4_0" })] }), /exactly one model_path\/variant/);
});
