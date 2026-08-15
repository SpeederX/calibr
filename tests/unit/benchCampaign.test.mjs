import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBenchCampaign } from "../../dist/engine/bench/benchCampaign.js";

function row(id, extra = {}) { return { id, run_config_id: id, workload_id: "baseline", model_path: "model.gguf", mmproj_path: null, model: "model", variant: "q4", series: "model", sweep: "moe-cpu", level: "low", reasoning_mode: null, template_note: null, model_size_bytes: null, gguf_context_length: 8192, gguf_architecture: null, gguf_total_parameter_count: null, gguf_total_parameter_count_source: null, gguf_active_parameter_count: null, gguf_active_parameter_count_source: null, workload_kind: "baseline", row_role: "candidate", prefill_target_tokens: 0, kv_fill_target_tokens: 0, label: id, extra_args: "--n-cpu-moe 6 --ctx-size 8192 --cache-type-k q8_0 --cache-type-v q8_0", ...extra }; }
function fixture(plan) { const root = mkdtempSync(join(tmpdir(), "calibr-campaign-")); return { root, payload: { plan, cfg: { planning: { speed_sweep: { descending_points_to_stop: 2 } } }, runs: 1, session: { llama_server_version: "test" }, runsDir: join(root, "runs"), logsDir: join(root, "logs"), eventFile: join(root, "events.log") } }; }

test("20/19/18 dense offload stops the fourth row and persists only executed rows", async (t) => {
  const plan = [row("a"), row("b"), row("c"), row("d")]
    .map((item) => ({ ...item, sweep: "offload" }));
  const { root, payload } = fixture(plan); t.after(() => rmSync(root, { recursive: true, force: true }));
  const values = [20, 19, 18]; let calls = 0;
  const out = await runBenchCampaign(payload, { fileExists: () => true, coordinator: async ({ item }) => ({ ok: true, runs: [], result: { ok: true, id: item.id, eval_tps: values[calls++] } }) });
  assert.equal(out.ok, true); assert.equal(out.aborted, false);
  assert.equal(calls, 3); assert.equal(out.outcomes.at(-1).status, "skip");
  assert.deepEqual(readdirSync(payload.runsDir).sort(), ["a.json", "b.json", "c.json"]);
});

test("completion status exposes aggregated prompt, eval, and VRAM metrics", async (t) => {
  const { root, payload } = fixture([row("a")]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = [];
  await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async ({ item }) => ({
      ok: true,
      runs: [],
      result: {
        ok: true,
        id: item.id,
        prompt_tps: 123.45,
        eval_tps: 20,
        vram_peak_mib: 4096,
      },
    }),
    appendEvent: async (_path, line) => { events.push(line); },
  });
  assert.ok(events.includes(
    "[OK] a | prompt=123.45 tok/s | eval=20 tok/s | VRAM peak=4096 MiB",
  ));
});

test("completion status uses placeholders for unavailable metrics", async (t) => {
  const { root, payload } = fixture([row("a")]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = [];
  await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async ({ item }) => ({
      ok: false,
      runs: [],
      result: {
        ok: false,
        id: item.id,
        failure: {
          cause: "request_timeout",
          action: "skip_config_continue",
          evidence: "timed out",
        },
      },
    }),
    appendEvent: async (_path, line) => { events.push(line); },
  });
  assert.ok(events.includes(
    "[FAIL] a | prompt=- | eval=- | VRAM peak=-",
  ));
});

test("cached rows participate in campaign decisions", async (t) => {
  const plan = [row("a"), row("b"), row("c"), row("d")]
    .map((item) => ({ ...item, sweep: "offload" }));
  const { root, payload } = fixture(plan); t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const first = await runBenchCampaign({ ...payload, plan: [row("a")] }, { fileExists: () => true, coordinator: async ({ item }) => ({ ok: true, runs: [], result: { ok: true, id: item.id, eval_tps: 20, runs: [{}] } }) });
  assert.equal(first.counts.ok, 1);
  const out = await runBenchCampaign(payload, { fileExists: () => true, coordinator: async ({ item }) => ({ ok: true, runs: [], result: { ok: true, id: item.id, eval_tps: [19, 18][calls++], runs: [{}] } }) });
  assert.equal(out.outcomes[0].status, "cached"); assert.equal(calls, 2); assert.equal(out.outcomes.at(-1).status, "skip");
});

test("missing models feed campaign failure but never persist a result", async (t) => {
  const { root, payload } = fixture([row("missing")]); t.after(() => rmSync(root, { recursive: true, force: true }));
  const runsDir = payload.runsDir;
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, "missing.json"), JSON.stringify({ ok: true, runs: [{}] }), "utf8");
  const out = await runBenchCampaign(payload, { fileExists: () => false, coordinator: async () => { throw new Error("must not run"); } });
  assert.equal(out.outcomes[0].status, "missing"); assert.equal(existsSync(join(payload.runsDir, "missing.json")), false);
});

test("q4 rescue commands enqueue metadata-preserving dynamic rows", async (t) => {
  const vanilla = row("vanilla", { sweep: "context", control_kind: "vanilla" }); const template = row("template", { sweep: "context" });
  const { root, payload } = fixture([vanilla, template]); t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = [];
  const out = await runBenchCampaign({ ...payload, supportsQ40Kv: true }, { fileExists: () => true, coordinator: async ({ item }) => { seen.push(item); if (item.id === "vanilla") return { ok: false, runs: [], result: { ok: false, id: item.id, gguf_context_length: 8192, failure: { cause: "cuda_kv_cache_oom", action: "reduce_kv_cache_or_context", evidence: "oom" } } }; return { ok: true, runs: [], result: { ok: true, id: item.id, eval_tps: 10 } }; } });
  assert.equal(out.finalItems.length, 4); assert.equal(seen.some((item) => item.dynamic_plan_reason === "vanilla_capacity_rescue"), true);
});

test("exact rerun executes one selected row without eligibility skips or rescue expansion", async (t) => {
  const selected = row("rescue", {
    benchmark_scope: "optimize-model",
    workload_kind: "kv-fill",
    workload_id: "kv-fill",
    run_config_id: "base",
    sweep: "context",
    control_kind: "vanilla",
    conditional_kind: "kv_rescue",
    conditional_source_id: "base",
  });
  const { root, payload } = fixture([selected]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const out = await runBenchCampaign({
    ...payload,
    exactRerun: true,
    force: true,
    supportsQ40Kv: true,
  }, {
    fileExists: () => true,
    coordinator: async ({ item }) => {
      calls++;
      return {
        ok: false,
        runs: [],
        result: {
          ok: false,
          id: item.id,
          failure: {
            cause: "cuda_kv_cache_oom",
            action: "reduce_kv_cache_or_context",
            evidence: "oom",
          },
        },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(out.finalItems.length, 1);
  assert.equal(out.outcomes.length, 1);
  assert.equal(out.outcomes[0].status, "run");
  assert.equal(out.outcomes[0].item.id, "rescue");
  assert.equal(out.counts.skip, 0);
});

test("an inherited optimize baseline can trigger and complete its same-placement Q4 rescue", async (t) => {
  const primary = row("primary-kv", {
    benchmark_scope: "optimize-model",
    run_config_id: "primary-config",
    workload_kind: "kv-fill",
    workload_id: "kv-fill:4096",
  });
  const rescueBaseline = row("rescue-baseline", {
    benchmark_scope: "optimize-model",
    run_config_id: "rescue-config",
    conditional_kind: "kv_rescue",
    conditional_source_id: "primary-baseline",
  });
  const rescuePrefill = row("rescue-prefill", {
    benchmark_scope: "optimize-model",
    run_config_id: "rescue-config",
    workload_kind: "prefill",
    workload_id: "prefill:4096",
    conditional_kind: "kv_rescue",
    conditional_source_id: "primary-baseline",
  });
  const { root, payload } = fixture([primary, rescueBaseline, rescuePrefill]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = [];
  const out = await runBenchCampaign({
    ...payload,
    initialBaselineReadyRunConfigIds: ["primary-config"],
    initialPrimarySourceByRunConfig: { "primary-config": "primary-baseline" },
  }, {
    fileExists: () => true,
    coordinator: async ({ item }) => {
      seen.push(item.id);
      if (item.id === "primary-kv") {
        return {
          ok: false,
          runs: [],
          result: {
            ok: false,
            id: item.id,
            failure: {
              cause: "cuda_kv_cache_oom",
              action: "reduce_kv_cache_or_context",
              evidence: "primary KV did not fit",
            },
          },
        };
      }
      return { ok: true, runs: [], result: { ok: true, id: item.id, eval_tps: 10 } };
    },
  });
  assert.equal(out.ok, true);
  assert.deepEqual(seen, ["primary-kv", "rescue-baseline", "rescue-prefill"]);
  assert.equal(out.counts.skip, 0);
});

test("optimize-model always keeps the complete speed curve", async (t) => {
  const plan = [row("a"), row("b"), row("c"), row("d")]
    .map((item) => ({ ...item, benchmark_scope: "optimize-model" }));
  const { root, payload } = fixture(plan);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const values = [20, 19, 18, 17];
  let calls = 0;
  const out = await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async ({ item }) => ({
      ok: true,
      runs: [],
      result: { ok: true, id: item.id, eval_tps: values[calls++] },
    }),
  });
  assert.equal(out.ok, true);
  assert.equal(calls, 4);
  assert.equal(out.counts.skip, 0);
});

test("abort_benchmark returns a structured partial campaign without scheduling later rows", async (t) => {
  const { root, payload } = fixture([row("a"), row("b")]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const out = await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async ({ item }) => {
      calls++;
      return {
        ok: false,
        runs: [],
        result: {
          ok: false,
          id: item.id,
          failure: {
            cause: "persistence_error",
            action: "abort_benchmark",
            evidence: "cannot persist",
          },
        },
      };
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.aborted, true);
  assert.match(out.error, /cannot persist/);
  assert.equal(calls, 1);
  assert.equal(out.outcomes.length, 1);
});

test("campaign cancellation preserves completed accounting and schedules no later row", async (t) => {
  const { root, payload } = fixture([row("a"), row("b")]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const abortController = new AbortController();
  let calls = 0;
  const out = await runBenchCampaign(payload, {
    abortSignal: abortController.signal,
    fileExists: () => true,
    coordinator: async ({ item }) => {
      calls++;
      return {
        ok: true,
        runs: [],
        result: { ok: true, id: item.id, eval_tps: 20 },
      };
    },
    appendEvent: async (_path, line) => {
      if (line.startsWith("[OK] a |")) abortController.abort("user stopped campaign");
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.aborted, true);
  assert.match(out.error, /user stopped campaign/);
  assert.equal(calls, 1);
  assert.equal(out.outcomes.length, 1);
  assert.equal(out.outcomes[0].item.id, "a");
  assert.equal(existsSync(join(payload.runsDir, "a.json")), true);
  assert.equal(existsSync(join(payload.runsDir, "b.json")), false);
});

test("consecutive canonical diagnostics use one batch and persist each row", async (t) => {
  const diagnostics = [1024, 2048, 4096].map((target) => row(`kv-${target}`, {
    run_config_id: "shared", workload_kind: "kv-cache-fill", workload_id: `kv-cache-fill:${target}`,
    workload_target_tokens: target, row_role: "diagnostic", sweep: "context",
  }));
  const { root, payload } = fixture(diagnostics); t.after(() => rmSync(root, { recursive: true, force: true }));
  let batches = 0;
  const out = await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async () => { throw new Error("canonical rows should batch"); },
    coordinatorBatch: async (rows) => {
      batches++;
      assert.equal(rows.length, 3);
      return { outputs: rows.map(({ item }) => ({ ok: true, runs: [{ ok: true }], attempts: [], result: { ok: true, id: item.id, eval_tps: 10, runs: [{}] } })) };
    },
  });
  assert.equal(batches, 1);
  assert.equal(out.counts.ok, 3);
  assert.deepEqual(out.outcomes.map((entry) => entry.item.id), ["kv-1024", "kv-2048", "kv-4096"]);
  assert.deepEqual(readdirSync(payload.runsDir).sort(), ["kv-1024.json", "kv-2048.json", "kv-4096.json"]);
});

test("resident-context cache reuse is lane-atomic across a partial cache hit", async (t) => {
  const targets = [2048, 32768, 64896];
  const diagnostics = targets.map((target, index) => row(`resident-${target}`, {
    run_config_id: "resident-shared",
    workload_kind: "kv-cache-fill",
    workload_id: `kv-cache-fill:resident-context:${target}`,
    workload_mode: "resident-context",
    workload_target_tokens: target,
    workload_eval_target_tokens: 128,
    workload_start_tokens: index === 0 ? 0 : targets[index - 1],
    configured_context_tokens: 65536,
    capacity_sweep_id: "model.gguf|q4|context|ngl=99|kv=f16",
    capacity_selected_source_id: "capacity-edge",
    capacity_relation: "within-observed-budget",
    row_role: "diagnostic",
    sweep: "context",
    extra_args: "--ctx-size 65536 --gpu-layers 99 --cache-type-k f16 --cache-type-v f16",
  }));
  const { root, payload } = fixture(diagnostics);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(payload.runsDir, { recursive: true });
  writeFileSync(
    join(payload.runsDir, `${diagnostics[0].id}.json`),
    JSON.stringify({ ok: true, id: diagnostics[0].id, runs: [{}] }),
    "utf8",
  );

  let batches = 0;
  let singles = 0;
  const fresh = await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async () => {
      singles++;
      throw new Error("resident-context rows must not run separately");
    },
    coordinatorBatch: async (rows) => {
      batches++;
      assert.deepEqual(rows.map(({ item }) => item.id), diagnostics.map(({ id }) => id));
      return {
        outputs: rows.map(({ item }) => ({
          ok: true,
          runs: [{ ok: true }],
          attempts: [],
          result: {
            ok: true,
            id: item.id,
            eval_tps: 10,
            runs: [{}],
          },
        })),
      };
    },
  });
  assert.equal(batches, 1);
  assert.equal(singles, 0);
  assert.deepEqual(fresh.outcomes.map(({ status }) => status), ["run", "run", "run"]);

  const reused = await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async () => {
      throw new Error("a complete cached resident lane must not run");
    },
    coordinatorBatch: async () => {
      throw new Error("a complete cached resident lane must not rerun");
    },
  });
  assert.deepEqual(
    reused.outcomes.map(({ status }) => status),
    ["cached", "cached", "cached"],
  );
});

test("different launch signatures and conditional diagnostics never join a batch", async (t) => {
  const first = row("kv-a", { run_config_id: "shared", workload_kind: "kv-cache-fill", workload_target_tokens: 1024, row_role: "diagnostic", sweep: "context" });
  const different = row("kv-b", { run_config_id: "shared", workload_kind: "kv-cache-fill", workload_target_tokens: 2048, row_role: "diagnostic", sweep: "context", extra_args: "--ctx-size 16384" });
  const { root, payload } = fixture([first, different]); t.after(() => rmSync(root, { recursive: true, force: true }));
  let singles = 0; let batches = 0;
  await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinator: async ({ item }) => { singles++; return { ok: true, runs: [], result: { ok: true, id: item.id, eval_tps: 10 } }; },
    coordinatorBatch: async () => { batches++; throw new Error("must not batch"); },
  });
  assert.equal(batches, 0); assert.equal(singles, 2);
});

test("a batched diagnostic failure is recorded and higher targets are skipped", async (t) => {
  const diagnostics = [1024, 2048, 4096].map((target) => row(`fail-${target}`, {
    run_config_id: "shared", workload_kind: "kv-cache-fill", workload_target_tokens: target,
    row_role: "diagnostic", sweep: "context",
  }));
  const { root, payload } = fixture(diagnostics); t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = await runBenchCampaign(payload, {
    fileExists: () => true,
    coordinatorBatch: async (rows) => ({ outputs: rows.map(({ item }, index) => index === 0
      ? { ok: false, runs: [], attempts: [], failure: { cause: "cuda_kv_cache_oom", action: "skip_larger_targets", evidence: "oom" }, result: { ok: false, id: item.id, failure: { cause: "cuda_kv_cache_oom", action: "skip_larger_targets", evidence: "oom" } } }
      : { ok: false, runs: [], attempts: [], result: { ok: false, id: item.id } }) }),
  });
  assert.equal(out.counts.fail, 1); assert.equal(out.counts.skip, 2);
  assert.deepEqual(out.outcomes.map((entry) => entry.status), ["run", "skip", "skip"]);
});
