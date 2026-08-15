import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProductionStreamConsumer, integrateGpuEnergyWh, runBenchCoordinator, runBenchCoordinatorBatch } from "../../dist/engine/bench/benchCoordinator.js";

function child() {
  const proc = new EventEmitter();
  proc.pid = 1234;
  proc.exitCode = null;
  proc.stderr = new PassThrough();
  proc.kill = () => {
    proc.exitCode = 0;
    proc.emit("exit", 0);
    return true;
  };
  return proc;
}

const testCapabilities = {
  executable: "llama-server",
  version: "test",
  options: [
    "-m", "--ctx-size", "--port", "--host", "--no-warmup",
    "--cache-ram", "--slot-save-path", "--no-mmap",
  ],
  cacheTypesK: [],
  cacheTypesV: [],
  helpExitCode: 0,
  ok: true,
  error: null,
};

function metricSample(overrides = {}) {
  return {
    at: new Date().toISOString(),
    gpu_mem_mib: 4000,
    gpu_power_w: 100,
    gpu_temp_c: 50,
    gpu_util_pct: 75,
    cpu_util_pct: 30,
    process_vram_mib: 3000,
    process_working_set_mib: 2048,
    process_private_bytes_mib: 1536,
    process_virtual_bytes_mib: 8192,
    process_disk_read_bytes: 1048576,
    process_disk_read_mb_s: 12,
    shared_mib: -1,
    ram_avail_mib: 10000,
    disk_read_mb_s: 0,
    ...overrides,
  };
}

test("integrateGpuEnergyWh integrates sampled board power across elapsed time", () => {
  const wh = integrateGpuEnergyWh([
    { elapsed_ms: 0, gpu_power_w: 100 },
    { elapsed_ms: 1_000, gpu_power_w: 200 },
    { elapsed_ms: 2_000, gpu_power_w: 100 },
  ]);
  assert.equal(wh, 300 / 3600);
});

test("integrateGpuEnergyWh extends final sampled power to the run end", () => {
  const wh = integrateGpuEnergyWh([
    { elapsed_ms: 0, gpu_power_w: 50 },
    { elapsed_ms: 1_000, gpu_power_w: 50 },
  ], 2_000);
  assert.equal(wh, 100 / 3600);
});

test("resident-context SSE frames stay in their advisory timeline phase", () => {
  const state = {
    inferencePhase: "resident_context_response",
    previousServerN: null,
    previousServerMs: null,
  };
  const consume = createProductionStreamConsumer({
    state,
    minimalPolling: true,
    appendTelemetry: () => {},
  });
  consume({ at_ms: 1, index: 0, kind: "stream_open" });
  consume({
    at_ms: 2,
    index: 1,
    kind: "prompt_progress",
    prompt_progress: { total: 1024, processed: 8 },
  });
  consume({ at_ms: 3, index: 2, kind: "answer", text: "ok" });
  assert.equal(state.inferencePhase, "resident_context_response");
});

test("runBenchCoordinator rejects a cancelled campaign before starting work", async () => {
  const abortController = new AbortController();
  abortController.abort(new Error("campaign stopped"));
  await assert.rejects(
    () => runBenchCoordinator({}, { abortSignal: abortController.signal }),
    /campaign stopped/,
  );
});

test("runBenchCoordinator aborts instead of producing an eligible result after telemetry failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-telemetry-"));
  let spawned = false;
  try {
    const out = await runBenchCoordinator({
      item: { id: "telemetry", model: "X", model_path: "x.gguf", extra_args: "--ctx-size 16" },
      cfg: { llama_server_exe: "llama-server", bench: { port: 18080 } },
      runs: 1,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawned = true;
        return child();
      },
      collectSample: async () => {
        throw new Error("native telemetry unavailable: helper timed out");
      },
    });
    assert.equal(spawned, false);
    assert.equal(out.ok, false);
    assert.equal(out.runs.length, 0);
    assert.equal(out.failure?.cause, "native_telemetry_unavailable");
    assert.equal(out.failure?.action, "abort_benchmark");
    assert.match(out.error ?? "", /native telemetry unavailable/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBenchCoordinator repeats runs and aggregates in one process", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-"));
  let httpCalls = 0;
  try {
    const out = await runBenchCoordinator({
      item: {
        id: "x",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 16",
      },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        wddm_detection: { shared_delta_confirm_mib: 500 },
        bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1, warmup: true },
      },
      runs: 2,
      minimalPolling: false,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => child(),
      waitReady: async () => ({ ready: true, loadMs: 100, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (_payload, hooks) => {
        httpCalls++;
        hooks.onPhase?.("kv_cache_fill");
        hooks.onStreamEvent?.({ at_ms: 10, index: 1, kind: "reasoning", timings: { predicted_n: 1, predicted_ms: 10 } });
        hooks.onStreamEvent?.({ at_ms: 30, index: 2, kind: "answer", timings: { predicted_n: 2, predicted_ms: 30 }, delivery_gap_ms: 20 });
        return {
          ok: true,
          status: 200,
          total_request_ms: 1000,
          timings: {
            prompt_n: 10,
            prompt_per_second: 100,
            prompt_ms: 100,
            predicted_n: 8,
            predicted_per_second: httpCalls === 1 ? 40 : 50,
            predicted_ms: 200,
          },
          ttfr_ms: 80,
          e2e_ttft_ms: 90,
          latency_total_request_ms: 300,
        };
      },
      sleep: async () => {},
    });

    assert.equal(out.ok, true);
    assert.equal(out.runs.length, 2);
    assert.equal(out.result.run_count, 2);
    assert.equal(out.result.eval_tps, 40);
    assert.equal(httpCalls, 2);
    const tokenPoints = out.runs[0].telemetry.filter(point => point.event_index != null);
    assert.equal(tokenPoints.length, 2);
    assert.equal(tokenPoints[0].phase, "generation_reasoning");
    assert.equal(tokenPoints[1].phase, "generation_answer");
    assert.equal(tokenPoints[1].event_index, 2);
    assert.equal(tokenPoints[1].server_tps, 50);
    assert.equal(tokenPoints[1].delivery_gap_ms, 20);
    assert.equal(out.result.process_working_set_peak_mib, 2048);
    assert.equal(out.result.process_private_bytes_peak_mib, 1536);
    assert.equal(out.result.process_virtual_bytes_peak_mib, 8192);
    assert.equal(out.result.process_disk_read_peak_mb_s, 12);
    assert.equal(out.runs[0].telemetry[0].process_working_set_mib, 2048);
    assert.equal(out.runs[0].telemetry[0].process_virtual_bytes_mib, 8192);
    assert.equal(out.runs[0].telemetry[0].process_disk_read_bytes, 1048576);
    assert.equal(out.runs[0].shared_peak_mib, null);
    assert.equal(out.runs[0].shared_baseline_mib, null);
    assert.equal(out.runs[0].shared_model_ready_mib, null);
    assert.equal(out.runs[0].shared_total_peak_mib, null);
    assert.equal(out.runs[0].shared_request_peak_mib, null);
    assert.equal(out.result.shared_peak_mib, null);
    assert.equal(out.result.shared_baseline_mib, null);
    assert.equal(out.result.shared_model_ready_mib, null);
    assert.equal(out.result.shared_total_peak_mib, null);
    assert.equal(out.result.shared_request_peak_mib, null);
    assert.equal(out.result.wddm_flag_shared_pos, null);
    assert.ok(out.runs[0].telemetry.every((point) => point.shared_mib === null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("canonical kv-cache-fill batch reuses one server per repetition and erases each target", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-batch-"));
  let spawns = 0;
  let warmups = 0;
  let erases = 0;
  try {
    const rows = [1024, 2048, 4096, 8192, 16384].map((target) => ({
      item: { id: `kv-${target}`, model: "X", model_path: "x.gguf", extra_args: "--ctx-size 32768", workload_kind: "kv-cache-fill", workload_target_tokens: target, row_role: "diagnostic" },
      cfg: { llama_server_exe: "llama-server", bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1, warmup: true } },
      runs: 3,
      eventFile: join(root, "events.log"), appendEvents: true, logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => { spawns++; return child(); },
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (payload, deps) => {
        if (payload.warmup) warmups++;
        if (payload.eraseBeforeMeasured !== false) erases++;
        deps.onPhase?.("kv_cache_fill");
        return { ok: true, status: 200, total_request_ms: 10, timings: { prompt_n: payload.workloadTargetTokens, prompt_per_second: 100, prompt_ms: 10, predicted_n: 8, predicted_per_second: 40, predicted_ms: 10 } };
      },
      sleep: async () => {},
    });
    assert.equal(spawns, 3);
    assert.equal(warmups, 3);
    assert.equal(erases, 15);
    assert.equal(out.outputs.length, 5);
    assert.ok(out.outputs.every((row) => row.ok && row.result.run_count === 3));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("capacity-control always runs an exact raw 2048-token gate with 128-token decode", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-capacity-control-"));
  const requests = [];
  try {
    const out = await runBenchCoordinator({
      item: {
        id: "capacity-control",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 32768",
        workload_kind: "kv-cache-fill",
        workload_mode: "capacity-control",
        workload_target_tokens: 999,
        workload_eval_target_tokens: 7,
        workload_start_tokens: 0,
        row_role: "candidate",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: false,
        },
      },
      runs: 2,
      minimalPolling: true,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => child(),
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (payload) => {
        requests.push(payload);
        return {
          ok: true,
          status: 200,
          total_request_ms: 100,
          timings: {
            cache_n: 0,
            prompt_n: 2048,
            prompt_per_second: 1024,
            prompt_ms: 2000,
            predicted_n: 128,
            predicted_per_second: 40,
            predicted_ms: 3200,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(out.ok, true);
    assert.equal(requests.length, 2);
    assert.ok(requests.every((request) => request.workloadMode === "capacity-control"));
    assert.ok(requests.every((request) => request.workloadTargetTokens === 2048));
    assert.ok(requests.every((request) => request.maxTokens === 128));
    assert.ok(requests.every((request) => request.rawTokenMasterTarget === 2048));
    assert.ok(requests.every((request) => request.eraseBeforeMeasured === true));
    assert.ok(requests.every((request) => request.residentContextResponse === false));
    assert.strictEqual(requests[0].rawTokenMasterRef, requests[1].rawTokenMasterRef);
    assert.equal(out.result.workload_target_tokens, 2048);
    assert.equal(out.result.workload_eval_target_tokens, 128);
    assert.equal(out.result.workload_reused_tokens, 0);
    assert.equal(out.result.workload_observed_tokens, 2048);
    assert.equal(out.result.workload_cumulative_prompt_ms, 2000);
    assert.equal(out.result.prompt_n, 2048);
    assert.equal(out.result.eval_n, 128);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resident-context batch extends one raw master and erases only the first checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-resident-context-"));
  const targets = [2048, 32768, 65536];
  const promptMs = new Map([[2048, 10], [32768, 20], [65536, 30]]);
  const requests = [];
  let spawns = 0;
  let warmups = 0;
  let erases = 0;
  try {
    const rows = targets.map((target, index) => ({
      item: {
        id: `resident-${target}`,
        run_config_id: "resident-shared",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 131072",
        workload_kind: "kv-cache-fill",
        workload_mode: "resident-context",
        workload_target_tokens: target,
        workload_eval_target_tokens: 7,
        workload_start_tokens: index === 0 ? 0 : targets[index - 1],
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: true,
        },
      },
      runs: 2,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `resident-${target}.log`),
    }));

    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawns++;
        return child();
      },
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (payload) => {
        requests.push(payload);
        if (payload.warmup) warmups++;
        if (payload.eraseBeforeMeasured !== false) erases++;
        const target = payload.workloadTargetTokens;
        const index = targets.indexOf(target);
        const start = index === 0 ? 0 : targets[index - 1];
        return {
          ok: true,
          status: 200,
          total_request_ms: 100,
          timings: {
            cache_n: start,
            prompt_n: target - start,
            prompt_per_second: 1000,
            prompt_ms: promptMs.get(target),
            predicted_n: 128,
            predicted_per_second: 40,
            predicted_ms: 3200,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(spawns, 2);
    assert.equal(warmups, 2);
    assert.equal(erases, 2);
    assert.equal(requests.length, 6);
    assert.ok(requests.every((request) => request.workloadMode === "resident-context"));
    assert.ok(requests.every((request) => request.maxTokens === 128));
    assert.ok(requests.every((request) => request.rawTokenMasterTarget === 65536));
    assert.ok(requests.every(
      (request) => request.rawTokenMasterRef === requests[0].rawTokenMasterRef,
    ));
    assert.deepEqual(
      requests.slice(0, 3).map((request) => request.eraseBeforeMeasured),
      [true, false, false],
    );
    assert.deepEqual(
      requests.slice(3, 6).map((request) => request.eraseBeforeMeasured),
      [true, false, false],
    );

    assert.equal(out.outputs[0].result.workload_reused_tokens, 0);
    assert.equal(out.outputs[0].result.workload_observed_tokens, 2048);
    assert.equal(out.outputs[0].result.workload_cumulative_prompt_ms, 10);
    assert.equal(out.outputs[1].result.workload_reused_tokens, 2048);
    assert.equal(out.outputs[1].result.workload_observed_tokens, 30720);
    assert.equal(out.outputs[1].result.workload_cumulative_prompt_ms, 30);
    assert.equal(out.outputs[2].result.workload_reused_tokens, 32768);
    assert.equal(out.outputs[2].result.workload_observed_tokens, 32768);
    assert.equal(out.outputs[2].result.workload_cumulative_prompt_ms, 60);
    assert.ok(out.outputs.every(
      (output) => output.result.workload_eval_target_tokens === 128,
    ));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a later resident-context checkpoint never retries on its potentially mutated slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-resident-no-retry-"));
  const targets = [2048, 32768, 65536];
  let httpCalls = 0;
  try {
    const rows = targets.map((target, index) => ({
      item: {
        id: `resident-no-retry-${target}`,
        run_config_id: "resident-no-retry",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 131072",
        workload_kind: "kv-cache-fill",
        workload_mode: "resident-context",
        workload_target_tokens: target,
        workload_eval_target_tokens: 128,
        workload_start_tokens: index === 0 ? 0 : targets[index - 1],
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: false,
        },
      },
      runs: 1,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `resident-no-retry-${target}.log`),
    }));

    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => child(),
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (payload) => {
        httpCalls++;
        if (payload.workloadTargetTokens === 32768) {
          return {
            ok: false,
            status: 500,
            total_request_ms: 10,
            timings: null,
            error: "fetch failed: ECONNRESET",
          };
        }
        return {
          ok: true,
          status: 200,
          total_request_ms: 10,
          timings: {
            cache_n: 0,
            prompt_n: payload.workloadTargetTokens,
            prompt_per_second: 100,
            prompt_ms: 10,
            predicted_n: 128,
            predicted_per_second: 40,
            predicted_ms: 3200,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(httpCalls, 2);
    assert.equal(out.outputs[0].ok, true);
    assert.equal(out.outputs[1].ok, false);
    assert.equal(out.outputs[1].attempts.length, 1);
    assert.equal(out.outputs[1].failure?.cause, "transport_error");
    assert.equal(out.outputs[2].ok, false);
    assert.equal(out.outputs[2].runs.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("first canonical target retries a transport failure on the retained server", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-retry-"));
  let spawns = 0;
  let readyChecks = 0;
  let httpCalls = 0;
  const warmups = [];
  try {
    const rows = [1024, 2048].map((target) => ({
      item: {
        id: `kv-${target}`,
        run_config_id: "shared",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 4096",
        workload_kind: "kv-cache-fill",
        workload_target_tokens: target,
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: true,
        },
      },
      runs: 1,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawns++;
        return child();
      },
      waitReady: async () => {
        readyChecks++;
        return { ready: true, loadMs: 7, reason: "ready" };
      },
      collectSample: async () => spawns === 0
        ? metricSample({
            gpu_mem_mib: 100,
            process_vram_mib: 0,
            shared_mib: 50,
            ram_avail_mib: 20000,
          })
        : metricSample({
            gpu_mem_mib: 5000,
            process_vram_mib: 4000,
            shared_mib: 550,
            ram_avail_mib: 14000,
          }),
      runHttp: async (payload) => {
        httpCalls++;
        warmups.push(payload.warmup);
        if (httpCalls === 1) {
          return {
            ok: false,
            status: 500,
            total_request_ms: 10,
            timings: null,
            error: "fetch failed: ECONNRESET",
          };
        }
        return {
          ok: true,
          status: 200,
          total_request_ms: 10,
          timings: {
            prompt_n: payload.workloadTargetTokens,
            prompt_per_second: 100,
            prompt_ms: 10,
            predicted_n: 8,
            predicted_per_second: 40,
            predicted_ms: 10,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(spawns, 1);
    assert.equal(readyChecks, 1);
    assert.equal(httpCalls, 3);
    assert.deepEqual(warmups, [true, false, false]);
    assert.equal(out.outputs[0].ok, true);
    assert.equal(out.outputs[0].attempts.length, 2);
    assert.equal(out.outputs[0].attempts[0].failure?.cause, "transport_error");
    assert.equal(out.outputs[0].runs[0].load_ms, 7);
    assert.equal(out.outputs[0].runs[0].lifecycle_owner, true);
    assert.equal(out.outputs[0].result.vram_baseline_mib, 100);
    assert.equal(out.outputs[0].result.ram_baseline_mib, 20000);
    assert.equal(out.outputs[0].result.ram_used_peak_mib, 6000);
    assert.equal(out.outputs[1].ok, true);
    assert.equal(out.outputs[1].runs[0].load_ms, null);
    assert.equal(out.outputs[1].result.vram_baseline_mib, 100);
    assert.equal(out.outputs[1].result.ram_baseline_mib, 20000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a dead retained server fails closed instead of respawning midway through a canonical ladder", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-dead-lifecycle-"));
  let spawns = 0;
  let httpCalls = 0;
  let server;
  const warmups = [];
  try {
    const rows = [1024, 2048, 4096].map((target) => ({
      item: {
        id: `kv-${target}`,
        run_config_id: "shared",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 8192",
        workload_kind: "kv-cache-fill",
        workload_target_tokens: target,
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: true,
        },
      },
      runs: 1,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawns++;
        server = child();
        return server;
      },
      waitReady: async () => ({ ready: true, loadMs: 7, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (payload) => {
        httpCalls++;
        warmups.push(payload.warmup);
        if (payload.workloadTargetTokens === 2048) {
          server.exitCode = 1;
          server.emit("exit", 1);
          return {
            ok: false,
            status: 500,
            total_request_ms: 10,
            timings: null,
            error: "fetch failed: ECONNRESET",
          };
        }
        return {
          ok: true,
          status: 200,
          total_request_ms: 10,
          timings: {
            prompt_n: payload.workloadTargetTokens,
            prompt_per_second: 100,
            prompt_ms: 10,
            predicted_n: 8,
            predicted_per_second: 40,
            predicted_ms: 10,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(spawns, 1);
    assert.equal(httpCalls, 2);
    assert.deepEqual(warmups, [true, false]);
    assert.equal(out.outputs[0].ok, true);
    assert.equal(out.outputs[1].ok, false);
    assert.equal(out.outputs[1].attempts.length, 1);
    assert.equal(out.outputs[1].failure?.cause, "transport_error");
    assert.equal(out.outputs[1].failure?.action, "skip_larger_targets");
    assert.equal(out.outputs[1].failure?.retryable, false);
    assert.match(out.outputs[1].failure?.evidence ?? "", /cannot be resumed/);
    assert.equal(out.outputs[2].ok, false);
    assert.match(out.outputs[2].error ?? "", /not run: a lower diagnostic target failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a retained server that exits between retries cannot trigger a TOCTOU respawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-retry-race-"));
  let spawns = 0;
  let httpCalls = 0;
  let server;
  let samplesUntilExit = null;
  const warmups = [];
  try {
    const rows = [1024, 2048, 4096].map((target) => ({
      item: {
        id: `kv-${target}`,
        run_config_id: "shared",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 8192",
        workload_kind: "kv-cache-fill",
        workload_target_tokens: target,
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: true,
        },
      },
      runs: 1,
      minimalPolling: true,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawns++;
        server = child();
        return server;
      },
      waitReady: async () => ({ ready: true, loadMs: 7, reason: "ready" }),
      collectSample: async () => {
        if (samplesUntilExit !== null) {
          samplesUntilExit--;
          if (samplesUntilExit === 0) {
            server.exitCode = 1;
            server.emit("exit", 1);
            samplesUntilExit = null;
          }
        }
        return metricSample();
      },
      runHttp: async (payload) => {
        httpCalls++;
        warmups.push(payload.warmup);
        if (payload.workloadTargetTokens === 2048) {
          // One final sample still belongs to this attempt. Exit on the next
          // attempt's initial baseline sample, after the retry was authorized.
          samplesUntilExit = 2;
          return {
            ok: false,
            status: 500,
            total_request_ms: 10,
            timings: null,
            error: "fetch failed: ECONNRESET",
          };
        }
        return {
          ok: true,
          status: 200,
          total_request_ms: 10,
          timings: {
            prompt_n: payload.workloadTargetTokens,
            prompt_per_second: 100,
            prompt_ms: 10,
            predicted_n: 8,
            predicted_per_second: 40,
            predicted_ms: 10,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(spawns, 1);
    assert.equal(httpCalls, 2);
    assert.deepEqual(warmups, [true, false]);
    assert.equal(out.outputs[0].ok, true);
    assert.equal(out.outputs[1].ok, false);
    assert.equal(out.outputs[1].attempts.length, 2);
    assert.equal(out.outputs[1].failure?.action, "skip_larger_targets");
    assert.equal(out.outputs[1].failure?.retryable, false);
    assert.match(out.outputs[1].failure?.evidence ?? "", /cannot be resumed/);
    assert.equal(out.outputs[2].ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reused KV cache fill rows preserve the lifecycle pre-load resource baseline", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-baseline-"));
  let spawns = 0;
  try {
    const rows = [1024, 2048].map((target) => ({
      item: {
        id: `kv-${target}`,
        run_config_id: "shared",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 4096",
        workload_kind: "kv-cache-fill",
        workload_target_tokens: target,
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: true,
        },
      },
      runs: 1,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawns++;
        return child();
      },
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => spawns === 0
        ? metricSample({
            gpu_mem_mib: 100,
            process_vram_mib: 0,
            shared_mib: 50,
            ram_avail_mib: 20000,
          })
        : metricSample({
            gpu_mem_mib: 5000,
            process_vram_mib: 4000,
            shared_mib: 550,
            ram_avail_mib: 14000,
          }),
      runHttp: async (payload, deps) => {
        deps.onPhase?.("kv_cache_fill");
        return {
          ok: true,
          status: 200,
          total_request_ms: 10,
          timings: {
            prompt_n: payload.workloadTargetTokens,
            prompt_per_second: 100,
            prompt_ms: 10,
            predicted_n: 8,
            predicted_per_second: 40,
            predicted_ms: 10,
          },
        };
      },
      sleep: async () => {},
    });

    assert.equal(spawns, 1);
    for (const output of out.outputs) {
      assert.equal(output.ok, true);
      assert.equal(output.result.vram_baseline_mib, 100);
      assert.equal(output.result.shared_baseline_mib, 50);
      assert.equal(output.result.shared_model_ready_mib, 550);
      assert.equal(output.result.shared_peak_mib, 500);
      assert.equal(output.result.ram_used_peak_mib, 6000);
    }
    assert.equal(out.outputs[0].result.load_ms, 1);
    assert.equal(out.outputs[1].result.load_ms, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reused KV cache fill rows preserve GPU and RAM baselines when WDDM shared memory is unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-baseline-no-shared-"));
  let spawns = 0;
  try {
    const rows = [1024, 2048].map((target) => ({
      item: {
        id: `kv-${target}`,
        run_config_id: "shared",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 4096",
        workload_kind: "kv-cache-fill",
        workload_target_tokens: target,
        row_role: "diagnostic",
      },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        bench: {
          prompt: "hi",
          n_predict: 8,
          port: 18080,
          wait_sec_ready: 1,
          warmup: true,
        },
      },
      runs: 1,
      eventFile: join(root, "events.log"),
      appendEvents: true,
      logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => {
        spawns++;
        return child();
      },
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => spawns === 0
        ? metricSample({
            gpu_mem_mib: 100,
            process_vram_mib: 0,
            shared_mib: -1,
            ram_avail_mib: 20000,
          })
        : metricSample({
            gpu_mem_mib: 5000,
            process_vram_mib: 4000,
            shared_mib: -1,
            ram_avail_mib: 14000,
          }),
      runHttp: async (payload) => ({
        ok: true,
        status: 200,
        total_request_ms: 10,
        timings: {
          prompt_n: payload.workloadTargetTokens,
          prompt_per_second: 100,
          prompt_ms: 10,
          predicted_n: 8,
          predicted_per_second: 40,
          predicted_ms: 10,
        },
      }),
      sleep: async () => {},
    });

    assert.equal(spawns, 1);
    for (const output of out.outputs) {
      assert.equal(output.ok, true);
      assert.equal(output.result.vram_baseline_mib, 100);
      assert.equal(output.result.ram_baseline_mib, 20000);
      assert.equal(output.result.ram_used_peak_mib, 6000);
      assert.equal(output.result.shared_baseline_mib, null);
      assert.equal(output.result.shared_model_ready_mib, null);
      assert.equal(output.result.shared_peak_mib, null);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a higher-target batch failure still completes lower targets in later repetitions", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-kv-batch-fail-"));
  let spawns = 0;
  const callsByTarget = new Map();
  try {
    const rows = [1024, 2048, 4096, 8192].map((target) => ({
      item: { id: `kv-${target}`, run_config_id: "shared", model: "X", model_path: "x.gguf", extra_args: "--ctx-size 16384", workload_kind: "kv-cache-fill", workload_target_tokens: target, row_role: "diagnostic", sweep: "context" },
      cfg: { llama_server_exe: "llama-server", bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1, warmup: true } },
      runs: 3,
      eventFile: join(root, "events.log"), appendEvents: true, logFile: join(root, `kv-${target}.log`),
    }));
    const out = await runBenchCoordinatorBatch(rows, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => { spawns++; return child(); },
      waitReady: async () => ({ ready: true, loadMs: 1, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async (payload) => {
        const target = payload.workloadTargetTokens;
        const count = (callsByTarget.get(target) ?? 0) + 1;
        callsByTarget.set(target, count);
        if (target === 4096 && count === 2) {
          return {
            ok: false,
            status: 500,
            total_request_ms: 10,
            timings: null,
            error: "failed to allocate buffer for kv cache: out of memory",
          };
        }
        return {
          ok: true,
          status: 200,
          total_request_ms: 10,
          timings: { prompt_n: target, prompt_per_second: 100, prompt_ms: 10, predicted_n: 8, predicted_per_second: 40, predicted_ms: 10 },
        };
      },
      sleep: async () => {},
    });

    assert.equal(spawns, 3);
    assert.equal(out.outputs[0].ok, true);
    assert.equal(out.outputs[0].result.run_count, 3);
    assert.equal(out.outputs[1].ok, true);
    assert.equal(out.outputs[1].result.run_count, 3);
    assert.equal(out.outputs[2].ok, false);
    assert.equal(out.outputs[2].failure?.cause, "cuda_kv_cache_oom");
    assert.equal(out.outputs[3].ok, false);
    assert.match(out.outputs[3].error ?? "", /incomplete: a diagnostic target failed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("canonical kv batch rejects mismatched launch signatures", async () => {
  const base = { cfg: { llama_server_exe: "llama-server", bench: { port: 18080 } }, runs: 1, eventFile: "events", logFile: "log" };
  await assert.rejects(() => runBenchCoordinatorBatch([
    { ...base, item: { id: "a", model_path: "a.gguf", workload_kind: "kv-cache-fill", workload_target_tokens: 10, row_role: "diagnostic" } },
    { ...base, item: { id: "b", model_path: "b.gguf", workload_kind: "kv-cache-fill", workload_target_tokens: 20, row_role: "diagnostic" } },
  ]), /identical llama-server launch signature/);
});

test("runBenchCoordinator preserves a genuinely observed zero shared delta", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-shared-zero-"));
  try {
    const out = await runBenchCoordinator({
      item: {
        id: "shared-zero",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 16",
      },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        wddm_detection: { shared_delta_confirm_mib: 500 },
        bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1, warmup: false },
      },
      runs: 1,
      minimalPolling: false,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => child(),
      waitReady: async () => ({ ready: true, loadMs: 100, reason: "ready" }),
      collectSample: async () => metricSample({ shared_mib: 0 }),
      runHttp: async () => ({
        ok: true,
        status: 200,
        total_request_ms: 1000,
        timings: {
          prompt_n: 10,
          prompt_per_second: 100,
          prompt_ms: 100,
          predicted_n: 8,
          predicted_per_second: 40,
          predicted_ms: 200,
        },
        ttfr_ms: 80,
        e2e_ttft_ms: 90,
        latency_total_request_ms: 300,
      }),
      sleep: async () => {},
    });

    assert.equal(out.ok, true);
    assert.equal(out.runs[0].shared_peak_mib, 0);
    assert.equal(out.runs[0].shared_baseline_mib, 0);
    assert.equal(out.runs[0].shared_model_ready_mib, 0);
    assert.equal(out.runs[0].shared_total_peak_mib, 0);
    assert.equal(out.runs[0].shared_request_peak_mib, 0);
    assert.equal(out.result.shared_peak_mib, 0);
    assert.equal(out.result.shared_baseline_mib, 0);
    assert.equal(out.result.shared_model_ready_mib, 0);
    assert.equal(out.result.shared_total_peak_mib, 0);
    assert.equal(out.result.shared_request_peak_mib, 0);
    assert.equal(out.result.wddm_flag_shared_pos, false);
    assert.ok(out.runs[0].telemetry.every((point) => point.shared_mib === 0));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBenchCoordinator preserves absolute shared baseline, ready, and request peaks without changing the delta", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-shared-absolute-"));
  let sampleIndex = 0;
  const sharedSamples = [100, 900, 800]; // baseline, final load sample, final request sample
  try {
    const out = await runBenchCoordinator({
      item: { id: "shared-absolute", model: "X", model_path: "x.gguf", extra_args: "--ctx-size 16" },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        wddm_detection: { shared_delta_confirm_mib: 500 },
        bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1, warmup: false },
      },
      runs: 1,
      minimalPolling: true,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => child(),
      waitReady: async () => ({ ready: true, loadMs: 100, reason: "ready" }),
      collectSample: async () => metricSample({ shared_mib: sharedSamples[Math.min(sampleIndex++, sharedSamples.length - 1)] }),
      runHttp: async () => ({
        ok: true,
        status: 200,
        total_request_ms: 1000,
        timings: { prompt_n: 10, prompt_per_second: 100, prompt_ms: 100, predicted_n: 8, predicted_per_second: 40, predicted_ms: 200 },
        ttfr_ms: 80,
        e2e_ttft_ms: 90,
        latency_total_request_ms: 300,
      }),
      sleep: async () => {},
    });

    assert.equal(out.runs[0].shared_baseline_mib, 100);
    assert.equal(out.runs[0].shared_model_ready_mib, 900);
    assert.equal(out.runs[0].shared_total_peak_mib, 900);
    assert.equal(out.runs[0].shared_request_peak_mib, 800);
    assert.equal(out.runs[0].shared_peak_mib, 800);
    assert.equal(out.result.shared_baseline_mib, 100);
    assert.equal(out.result.shared_model_ready_mib, 900);
    assert.equal(out.result.shared_total_peak_mib, 900);
    assert.equal(out.result.shared_request_peak_mib, 800);
    assert.equal(out.result.shared_peak_mib, 800);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBenchCoordinator retries a failed measured run without aggregating failed attempts", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-fail-"));
  let httpCalls = 0;
  try {
    const out = await runBenchCoordinator({
      item: {
        id: "x",
        model: "X",
        model_path: "x.gguf",
        benchmark_scope: "optimize-model",
        target_context_tokens: 65536,
        target_context_provenance: "guided-run-explicit",
        target_parallelism: 1,
        target_parallelism_provenance: "guided-run-explicit",
        target_workload_kind: "kv-fill",
        target_tokens: 65000,
        target_tokens_provenance: "guided-run-explicit",
        target_minimum_observed_tokens: 64000,
        target_minimum_observed_tokens_provenance: "guided-run-explicit",
        target_primary_kv_profile: "q8_0",
        target_primary_kv_profile_provenance: "guided-run-explicit",
        placement_kv_profile: "q8_0",
        diagnostic_source_id: "source-x",
        target_fingerprint: "campaign-target-fingerprint",
      },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        wddm_detection: { shared_delta_confirm_mib: 500 },
        bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1 },
      },
      runs: 3,
      minimalPolling: true,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: () => child(),
      waitReady: async () => ({ ready: true, loadMs: 100, reason: "ready" }),
      collectSample: async () => metricSample(),
      runHttp: async () => {
        httpCalls++;
        return {
          ok: false,
          status: 500,
          total_request_ms: 10,
          timings: null,
          ttfr_ms: null,
          e2e_ttft_ms: null,
          latency_total_request_ms: null,
          error: "boom",
        };
      },
      sleep: async () => {},
    });
    assert.equal(out.ok, false);
    assert.equal(out.runs.length, 0);
    assert.equal(out.attempts.length, 3);
    assert.equal(httpCalls, 3);
    assert.equal(out.failure?.cause, "unknown");
    assert.equal(out.failure?.retry_exhausted, true);
    assert.equal(out.result.benchmark_scope, "optimize-model");
    assert.equal(out.result.target_context_tokens, 65536);
    assert.equal(out.result.target_workload_kind, "kv-fill");
    assert.equal(out.result.target_tokens, 65000);
    assert.equal(out.result.target_primary_kv_profile, "q8_0");
    assert.equal(out.result.placement_kv_profile, "q8_0");
    assert.equal(out.result.diagnostic_source_id, "source-x");
    assert.equal(out.result.target_fingerprint, "campaign-target-fingerprint");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBenchCoordinator rejects unsupported sweep arguments before spawning llama-server", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-compat-"));
  let spawned = false;
  try {
    const out = await runBenchCoordinator({
      item: {
        id: "x",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 16 --n-cpu-moe 4",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: { port: 18080 },
      },
      runs: 1,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => ({
        ...testCapabilities,
        options: testCapabilities.options.filter((option) => option !== "--n-cpu-moe"),
      }),
      spawnServer: () => {
        spawned = true;
        return child();
      },
    });
    assert.equal(out.ok, false);
    assert.equal(spawned, false);
    assert.equal(out.result.failure_reason, "unsupported_argument");
    assert.equal(out.result.model_storage, "not-measured");
    assert.equal(out.result.paging_state, "not-measured");
    assert.match(out.error, /--n-cpu-moe/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBenchCoordinator appends to a campaign event stream when requested", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-append-"));
  const eventFile = join(root, "events.log");
  writeFileSync(eventFile, "[campaign] started\n", "utf8");
  try {
    await runBenchCoordinator({
      item: {
        id: "x",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 16 --n-cpu-moe 4",
      },
      cfg: {
        llama_server_exe: "llama-server",
        bench: { port: 18080 },
      },
      runs: 1,
      eventFile,
      appendEvents: true,
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => ({
        ...testCapabilities,
        options: testCapabilities.options.filter((option) => option !== "--n-cpu-moe"),
      }),
    });
    assert.match(readFileSync(eventFile, "utf8"), /^\[campaign\] started\n/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBenchCoordinator rescues no-mmap host allocation OOM by retrying with mmap", async () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-coordinator-mmap-"));
  let spawnCalls = 0;
  let httpCalls = 0;
  try {
    const out = await runBenchCoordinator({
      item: {
        id: "x",
        model: "X",
        model_path: "x.gguf",
        extra_args: "--ctx-size 16 --no-mmap",
        mmap_mode: "mmap-disabled",
      },
      cfg: {
        llama_server_exe: "llama-server",
        hardware: { vram_total_mib: 8192 },
        wddm_detection: { shared_delta_confirm_mib: 500 },
        bench: { prompt: "hi", n_predict: 8, port: 18080, wait_sec_ready: 1 },
      },
      runs: 1,
      minimalPolling: true,
      eventFile: join(root, "events.log"),
      logFile: join(root, "bench.log"),
    }, {
      inspectLlama: () => testCapabilities,
      spawnServer: (_exe, args) => {
        spawnCalls++;
        const proc = child();
        if (args.includes("--no-mmap")) {
          proc.exitCode = 1;
          queueMicrotask(() => {
            proc.stderr.write("E alloc_tensor_range: failed to allocate CUDA_Host buffer of size 61688655360\n");
            proc.stderr.end();
            proc.emit("exit", 1);
          });
        }
        return proc;
      },
      waitReady: async (_base, _timeout, _interval, opts) => (
        opts?.isExited?.()
          ? { ready: false, loadMs: 25, reason: "exited" }
          : { ready: true, loadMs: 100, reason: "ready" }
      ),
      collectSample: async () => metricSample(),
      runHttp: async () => {
        httpCalls++;
        return {
          ok: true,
          status: 200,
          total_request_ms: 1000,
          timings: {
            prompt_n: 10,
            prompt_per_second: 100,
            prompt_ms: 100,
            predicted_n: 8,
            predicted_per_second: 42,
            predicted_ms: 190,
          },
          ttfr_ms: 80,
          e2e_ttft_ms: 90,
          latency_total_request_ms: 300,
        };
      },
      sleep: async () => {},
    });

    assert.equal(out.ok, true);
    assert.equal(spawnCalls, 2);
    assert.equal(httpCalls, 1);
    assert.equal(out.result.mmap_mode, "mmap-forced-after-oom");
    assert.equal(out.result.mmap_rescue_reason, "host_allocation_failed");
    assert.equal(out.result.mmap_rescue_alloc_bytes, 61688655360);
    assert.equal(out.result.extra_args, "--ctx-size 16");
    assert.equal(out.attempts.length, 2);
    assert.equal(out.attempts[0].failure?.cause, "load_oom");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
