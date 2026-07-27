import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import {
  runFromPayload,
  type BenchRunnerDeps,
  type BenchRunnerOutput,
} from "./benchRunner.js";
import { collectMetricSample, type MetricSample } from "./metricsPoller.js";
import {
  aggregateBenchResult,
  benchItemProvenance,
  deriveStorageDiagnostics,
  finalizeBenchRun,
  getFailureReason,
  type BenchConfig,
  type BenchItem,
  type BenchRun,
  type ResultCoreSession,
} from "../results/resultCore.js";
import { waitForServerReady } from "./serverLifecycle.js";
import type { StreamTelemetryEvent } from "./benchClient.js";
import {
  classifyRuntimeFailure,
  type RuntimeFailure,
} from "./failurePolicy.js";
import {
  inspectLlamaServer,
  supportsOption,
  validateLlamaArgs,
  type LlamaCapabilities,
} from "./llamaCompatibility.js";

export interface BenchCoordinatorPayload {
  item: BenchItem;
  cfg: BenchConfig & {
    bench?: {
      prompt?: string;
      n_predict?: number;
      port?: number;
      wait_sec_ready?: number;
      warmup?: boolean;
    };
  };
  runs: number;
  minimalPolling?: boolean;
  eventFile: string;
  /** Keep an existing campaign event stream and append this config's events. */
  appendEvents?: boolean;
  logFile: string;
  parentPid?: number;
  session?: ResultCoreSession;
}

export interface BenchCoordinatorOutput {
  ok: boolean;
  result: Record<string, unknown>;
  runs: BenchRun[];
  attempts?: BenchRun[];
  error?: string;
  failure?: RuntimeFailure | null;
}

export interface CoordinatorDeps {
  spawnServer?: (executable: string, args: string[]) => ChildProcess;
  waitReady?: typeof waitForServerReady;
  collectSample?: (pid: number) => Promise<MetricSample>;
  runHttp?: typeof runFromPayload;
  httpDeps?: BenchRunnerDeps;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  clockMs?: () => number;
  inspectLlama?: (executable: string) => LlamaCapabilities;
  abortSignal?: AbortSignal;
}

const sleepDefault = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const activeChildren = new Set<ChildProcess>();

function throwIfCoordinatorAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error
    ? reason
    : new Error(typeof reason === "string" ? reason : "bench campaign aborted");
}

export interface ProductionStreamState {
  inferencePhase:
    | "warmup"
    | "kv_fill"
    | "throughput"
    | "latency_prompt"
    | "latency_reasoning"
    | "latency_answer";
  previousServerN: number | null;
  previousServerMs: number | null;
}

export interface ProductionStreamConsumerOptions {
  state: ProductionStreamState;
  minimalPolling: boolean;
  appendTelemetry: (extra: Record<string, unknown>) => void;
  forward?: (event: StreamTelemetryEvent) => void;
}

export function createProductionStreamConsumer(
  options: ProductionStreamConsumerOptions,
): (event: StreamTelemetryEvent) => void {
  return (event) => {
    const state = options.state;
    state.inferencePhase =
      event.kind === "reasoning"
        ? "latency_reasoning"
        : event.kind === "answer"
          ? "latency_answer"
          : "latency_prompt";
    const serverN = finiteNumber(event.timings?.predicted_n);
    const serverMs = finiteNumber(event.timings?.predicted_ms);
    const deltaN =
      serverN !== null && state.previousServerN !== null
        ? serverN - state.previousServerN
        : null;
    const deltaMs =
      serverMs !== null && state.previousServerMs !== null
        ? serverMs - state.previousServerMs
        : null;
    const localTps =
      deltaN !== null && deltaMs !== null && deltaN > 0 && deltaMs >= 0
        ? round(deltaN / Math.max(0.001, deltaMs / 1000), 2)
        : null;
    if (serverN !== null) state.previousServerN = serverN;
    if (serverMs !== null) state.previousServerMs = serverMs;
    if (!options.minimalPolling) {
      options.appendTelemetry({
        event_index: event.index,
        event_kind: event.kind,
        server_predicted_n: serverN,
        server_predicted_ms: serverMs,
        server_tps: localTps,
        delivery_gap_ms: event.delivery_gap_ms ?? null,
        prompt_processed: event.prompt_progress?.processed ?? null,
        prompt_total: event.prompt_progress?.total ?? null,
        prompt_cache: event.prompt_progress?.cache ?? null,
        prompt_time_ms: event.prompt_progress?.time_ms ?? null,
      });
    }
    options.forward?.(event);
  };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export interface PowerSample {
  elapsed_ms: number;
  gpu_power_w: number;
}

export function integrateGpuEnergyWh(
  samples: PowerSample[],
  durationMs?: number,
): number {
  const points = samples
    .filter(
      (sample) =>
        Number.isFinite(sample.elapsed_ms) &&
        Number.isFinite(sample.gpu_power_w),
    )
    .map((sample) => ({
      elapsed_ms: Math.max(0, sample.elapsed_ms),
      gpu_power_w: Math.max(0, sample.gpu_power_w),
    }))
    .sort((a, b) => a.elapsed_ms - b.elapsed_ms);
  if (points.length === 0) return 0;
  const endMs = Math.max(
    points.at(-1)?.elapsed_ms ?? 0,
    Number(durationMs) || 0,
  );
  if (endMs > (points.at(-1)?.elapsed_ms ?? 0)) {
    points.push({
      elapsed_ms: endMs,
      gpu_power_w: points.at(-1)?.gpu_power_w ?? 0,
    });
  }
  let joules = 0;
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1];
    const current = points[i];
    const seconds =
      Math.max(0, current.elapsed_ms - previous.elapsed_ms) / 1000;
    joules += ((previous.gpu_power_w + current.gpu_power_w) / 2) * seconds;
  }
  return joules / 3600;
}

function emit(path: string, line: string): void {
  appendFileSync(path, `${line}\n`, "utf8");
}

function workloadKind(value: unknown): "baseline" | "prefill" | "kv-fill" {
  return value === "prefill" || value === "kv-fill" ? value : "baseline";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Tokenization used for the argv passed to llama-server by the Node runner. */
export function splitArgs(value: string | undefined): string[] {
  const input = String(value ?? "");
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  const pushCurrent = () => {
    if (!current) return;
    args.push(current);
    current = "";
  };

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (
        char === "\\" &&
        quote === '"' &&
        index + 1 < input.length &&
        /[\"\\\s]/.test(input[index + 1])
      ) {
        current += input[index + 1];
        index += 1;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      pushCurrent();
    } else if (
      char === "\\" &&
      index + 1 < input.length &&
      /[\"'\\\s]/.test(input[index + 1])
    ) {
      current += input[index + 1];
      index += 1;
    } else {
      current += char;
    }
  }

  pushCurrent();
  return args;
}

function serializeArg(value: string): string {
  if (!/[\s\"']/.test(value)) return value;
  return `"${value.replace(/[\"\\]/g, "\\$&")}"`;
}

function hasArg(value: string | undefined, flag: string): boolean {
  return splitArgs(value).includes(flag);
}

function removeArg(value: string | undefined, flag: string): string {
  return splitArgs(value)
    .filter((arg) => arg !== flag)
    .map(serializeArg)
    .join(" ");
}

function hostAllocationBytes(stderr: string): number | null {
  const matches = [
    ...stderr.matchAll(
      /(?:failed to allocate|alloc(?:ate|ation).*?failed).*?size\s+(\d+)/gi,
    ),
  ];
  const values = matches
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value) && value > 0);
  return values.length ? Math.max(...values) : null;
}

function shouldMmapRescue(item: BenchItem, run: BenchRun): boolean {
  return (
    hasArg(item.extra_args, "--no-mmap") &&
    run.failure?.cause === "load_oom" &&
    run.failure.phase === "load"
  );
}

function mmapRescuePayload(
  payload: BenchCoordinatorPayload,
  failedRun: BenchRun,
): BenchCoordinatorPayload {
  const rescuedItem: BenchItem = {
    ...payload.item,
    extra_args: removeArg(payload.item.extra_args, "--no-mmap"),
    mmap_mode: "mmap-forced-after-oom",
    mmap_policy_reason: "no_mmap_load_oom_rescue",
    mmap_rescue_reason: "host_allocation_failed",
    mmap_rescue_alloc_bytes:
      typeof failedRun.mmap_rescue_alloc_bytes === "number"
        ? failedRun.mmap_rescue_alloc_bytes
        : null,
    mmap_original_extra_args: payload.item.extra_args ?? "",
  };
  return { ...payload, item: rescuedItem };
}

function requestedServerArgs(payload: BenchCoordinatorPayload): string[] {
  const args = ["-m", String(payload.item.model_path ?? "")];
  if (payload.item.mmproj_path) args.push("--mmproj", payload.item.mmproj_path);
  args.push(...splitArgs(payload.item.extra_args));
  args.push(
    "--port",
    String(payload.cfg.bench?.port ?? 18080),
    "--host",
    "127.0.0.1",
  );
  return args;
}

function serverArgs(
  payload: BenchCoordinatorPayload,
  capabilities: LlamaCapabilities,
): string[] {
  const args = requestedServerArgs(payload);
  const slotSavePath = join(dirname(payload.logFile), "slots");
  mkdirSync(slotSavePath, { recursive: true });

  if (supportsOption(capabilities, "--no-warmup")) args.push("--no-warmup");
  if (supportsOption(capabilities, "--cache-ram")) {
    args.push("--cache-ram", "128");
  }
  if (supportsOption(capabilities, "--slot-save-path")) {
    args.push("--slot-save-path", slotSavePath);
  }
  return args;
}

function stopChild(child: ChildProcess): void {
  activeChildren.delete(child);
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
}

export function stopActiveBenchServers(): void {
  for (const child of [...activeChildren]) stopChild(child);
}

function parseTypeperfBytesPerSec(line: string): number | null {
  const trimmed = line.trim();
  if (
    !trimmed ||
    trimmed.includes("PDH-CSV") ||
    trimmed.toLowerCase().includes("exiting") ||
    trimmed.toLowerCase().includes("success")
  )
    return null;
  const match = trimmed.match(/,"?([0-9]+(?:[.,][0-9]+)?)"?\s*$/);
  if (!match) return null;
  const value = Number(match[1].replace(",", "."));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function startWindowsDiskReadSampler(): {
  currentMbS: () => number;
  peakMbS: () => number;
  stop: () => void;
} {
  let current = 0;
  let peak = 0;
  let stopped = false;
  const children: ChildProcess[] = [];
  if (process.platform === "win32") {
    const counters = [
      "\\Disco fisico(_Total)\\Byte letti da disco/sec",
      "\\PhysicalDisk(_Total)\\Disk Read Bytes/sec",
    ];
    for (const counter of counters) {
      try {
        const child = spawn("typeperf", [counter, "-si", "1"], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        children.push(child);
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          for (const line of chunk.split(/\r?\n/)) {
            const bytesPerSec = parseTypeperfBytesPerSec(line);
            if (bytesPerSec === null) continue;
            const mbS = bytesPerSec / 1024 / 1024;
            current = mbS;
            if (mbS > peak) peak = mbS;
          }
        });
        child.on("exit", () => {
          const index = children.indexOf(child);
          if (index >= 0) children.splice(index, 1);
        });
      } catch {
        // best-effort diagnostic sampler
      }
    }
  }
  return {
    currentMbS: () => current,
    peakMbS: () => peak,
    stop: () => {
      if (stopped) return;
      stopped = true;
      for (const child of [...children]) {
        try {
          child.kill();
        } catch {}
      }
    },
  };
}

function emptySample(now = new Date()): MetricSample {
  return {
    at: now.toISOString(),
    gpu_mem_mib: 0,
    gpu_power_w: 0,
    gpu_temp_c: 0,
    gpu_util_pct: -1,
    cpu_util_pct: -1,
    process_vram_mib: -1,
    process_working_set_mib: -1,
    process_private_bytes_mib: -1,
    process_virtual_bytes_mib: -1,
    process_disk_read_bytes: -1,
    process_disk_read_mb_s: -1,
    process_page_faults: -1,
    process_page_faults_per_sec: -1,
    shared_mib: -1,
    ram_avail_mib: Math.trunc(os.freemem() / 1024 / 1024),
    disk_read_mb_s: 0,
    system_page_reads_per_sec: -1,
    system_pages_input_per_sec: -1,
    pagefile_usage_pct: -1,
  };
}

function mergeSample(
  run: BenchRun,
  sample: MetricSample,
  ramBaseline: number,
  sharedBaseline: number,
): void {
  const peak = Number(run.vram_peak_mib ?? 0);
  run.vram_peak_mib = Math.max(peak, sample.gpu_mem_mib);
  run.vram_total_peak_mib = Math.max(
    Number(run.vram_total_peak_mib ?? 0),
    sample.gpu_mem_mib,
  );
  if (sample.process_vram_mib >= 0) {
    run.vram_process_peak_mib = Math.max(
      Number(run.vram_process_peak_mib ?? 0),
      sample.process_vram_mib,
    );
    run.vram_external_peak_mib = Math.max(
      Number(run.vram_external_peak_mib ?? 0),
      Math.max(0, sample.gpu_mem_mib - sample.process_vram_mib),
    );
  }
  run.gpu_power_peak_w = round(
    Math.max(Number(run.gpu_power_peak_w ?? 0), sample.gpu_power_w),
    1,
  );
  run.gpu_temp_peak_c = Math.max(
    Number(run.gpu_temp_peak_c ?? 0),
    sample.gpu_temp_c,
  );
  if (ramBaseline >= 0 && sample.ram_avail_mib >= 0) {
    run.ram_used_peak_mib = Math.max(
      Number(run.ram_used_peak_mib ?? 0),
      ramBaseline - sample.ram_avail_mib,
    );
  }
  if (sample.process_working_set_mib >= 0) {
    run.process_working_set_peak_mib = Math.max(
      Number(run.process_working_set_peak_mib ?? 0),
      sample.process_working_set_mib,
    );
  }
  if (sample.process_private_bytes_mib >= 0) {
    run.process_private_bytes_peak_mib = Math.max(
      Number(run.process_private_bytes_peak_mib ?? 0),
      sample.process_private_bytes_mib,
    );
  }
  if (sample.process_virtual_bytes_mib >= 0) {
    run.process_virtual_bytes_peak_mib = Math.max(
      Number(run.process_virtual_bytes_peak_mib ?? 0),
      sample.process_virtual_bytes_mib,
    );
  }
  if (sample.process_disk_read_mb_s >= 0) {
    run.process_disk_read_peak_mb_s = round(
      Math.max(
        Number(run.process_disk_read_peak_mb_s ?? 0),
        sample.process_disk_read_mb_s,
      ),
      1,
    );
  }
  if (sample.process_page_faults_per_sec >= 0) {
    run.process_page_faults_peak_per_sec = round(
      Math.max(
        Number(run.process_page_faults_peak_per_sec ?? 0),
        sample.process_page_faults_per_sec,
      ),
      1,
    );
  }
  if (sample.shared_mib >= 0) {
    run.shared_total_peak_mib = Math.max(
      Number(run.shared_total_peak_mib ?? sample.shared_mib),
      sample.shared_mib,
    );
  }
  if (sample.shared_mib >= 0 && sharedBaseline >= 0) {
    run.shared_peak_mib = Math.max(
      Number(run.shared_peak_mib ?? 0),
      sample.shared_mib - sharedBaseline,
    );
  }
  run.disk_read_peak_mb_s = round(
    Math.max(Number(run.disk_read_peak_mb_s ?? 0), sample.disk_read_mb_s),
    1,
  );
  if (sample.system_page_reads_per_sec >= 0) {
    run.system_page_reads_peak_per_sec = round(
      Math.max(
        Number(run.system_page_reads_peak_per_sec ?? 0),
        sample.system_page_reads_per_sec,
      ),
      1,
    );
  }
  if (sample.system_pages_input_per_sec >= 0) {
    run.system_pages_input_peak_per_sec = round(
      Math.max(
        Number(run.system_pages_input_peak_per_sec ?? 0),
        sample.system_pages_input_per_sec,
      ),
      1,
    );
  }
  if (sample.pagefile_usage_pct >= 0) {
    run.pagefile_usage_peak_pct = round(
      Math.max(
        Number(run.pagefile_usage_peak_pct ?? 0),
        sample.pagefile_usage_pct,
      ),
      1,
    );
  }
}

function failureResult(
  item: BenchItem,
  cfg: BenchCoordinatorPayload["cfg"],
  run: BenchRun,
  session?: ResultCoreSession,
): Record<string, unknown> {
  const result = {
    ...item,
    ...benchItemProvenance(item),
    ...run,
    ok: false,
    bench_session_id: session?.bench_session_id || "unknown",
    bench_session_started_at: session?.bench_session_started_at || "",
    llama_server_version: session?.llama_server_version || "unknown",
    llama_server_exe: cfg.llama_server_exe || "",
  };
  return {
    ...result,
    ...deriveStorageDiagnostics(result),
    failure_reason: getFailureReason(
      result,
      cfg.wddm_detection?.shared_delta_confirm_mib ?? 500,
    ),
  };
}

const HTTP_LATENCY_FIELDS = [
  "ttfh_ms",
  "stream_open_ms",
  "client_ttft_ms",
  "e2e_first_reasoning_ms",
  "e2e_first_content_ms",
  "reasoning_delay_ms",
  "e2e_latency_ms",
  "server_prefill_ms",
  "server_ttft_ms",
  "tpot_ms",
  "itl_p95_ms",
  "delivery_gap_median_ms",
  "delivery_gap_p95_ms",
  "delivery_gap_max_ms",
] as const;

function applyHttpResult(run: BenchRun, http: BenchRunnerOutput): void {
  run.total_request_ms = http.total_request_ms;
  run.ttfr_ms = http.ttfr_ms;
  run.e2e_ttft_ms = http.e2e_ttft_ms;
  for (const field of HTTP_LATENCY_FIELDS) run[field] = http[field];

  run.workload_prepare_ms = http.workload_prepare_ms;
  run.workload_prompt_tokens = http.workload_prompt_tokens;
  run.workload_target_error_tokens = http.workload_target_error_tokens;
  run.kv_fill_ms = http.kv_fill_ms;
  run.kv_fill_cached_tokens = http.kv_fill_cached_tokens;
  run.latency_total_request_ms = http.latency_total_request_ms;
  run.latency_error = null;
  run.ok = http.ok;
  run.error = http.ok ? null : (http.error ?? "HTTP benchmark failed");

  if (!http.timings) return;
  run.prompt_n = http.timings.prompt_n ?? null;
  run.prompt_tps =
    finiteNumber(http.timings.prompt_per_second) === null
      ? null
      : round(http.timings.prompt_per_second as number, 2);
  run.prompt_ms =
    finiteNumber(http.timings.prompt_ms) === null
      ? null
      : round(http.timings.prompt_ms as number, 2);
  run.eval_n = http.timings.predicted_n ?? null;

  const predictedN = finiteNumber(http.timings.predicted_n) ?? 0;
  const predictedMs = finiteNumber(http.timings.predicted_ms) ?? 0;
  const predictedPerSecond = finiteNumber(http.timings.predicted_per_second);
  run.eval_tps =
    predictedN >= 2 && predictedMs > 0 && predictedPerSecond !== null
      ? round(predictedPerSecond, 2)
      : null;

  const headlineTtft =
    finiteNumber(run.server_ttft_ms) ??
    finiteNumber(run.client_ttft_ms) ??
    finiteNumber(run.e2e_ttft_ms);
  const promptMs = finiteNumber(run.prompt_ms);
  run.ttft_sec =
    headlineTtft !== null
      ? round(headlineTtft / 1_000, 3)
      : promptMs !== null
        ? round(promptMs / 1_000, 3)
        : null;
}

function createInitialRun(
  payload: BenchCoordinatorPayload,
  runIndex: number,
  attemptIndex: number,
  runStartedDate: Date,
  baseline: MetricSample,
): BenchRun {
  const ramBaseline = baseline.ram_avail_mib;
  return {
    run_index: runIndex,
    attempt_index: attemptIndex,
    timestamp: runStartedDate.toISOString().slice(0, 19),
    run_started_at: runStartedDate.toISOString(),
    vram_before_mib: baseline.gpu_mem_mib,
    vram_peak_mib: baseline.gpu_mem_mib,
    vram_baseline_mib: baseline.gpu_mem_mib,
    vram_baseline_pct: payload.cfg.hardware?.vram_total_mib
      ? round(baseline.gpu_mem_mib / payload.cfg.hardware.vram_total_mib, 4)
      : null,
    vram_total_peak_mib: baseline.gpu_mem_mib,
    vram_process_peak_mib: null,
    vram_external_peak_mib: null,
    shared_baseline_mib: baseline.shared_mib >= 0 ? baseline.shared_mib : null,
    shared_model_ready_mib: null,
    shared_total_peak_mib: baseline.shared_mib >= 0 ? baseline.shared_mib : null,
    shared_request_peak_mib: null,
    shared_peak_mib: null,
    load_sec: null,
    load_ms: null,
    ready: false,
    ok: false,
    error: null,
    ttft_sec: null,
    prompt_ms: null,
    ttfr_ms: null,
    e2e_ttft_ms: null,
    ttfh_ms: null,
    stream_open_ms: null,
    client_ttft_ms: null,
    e2e_first_reasoning_ms: null,
    e2e_first_content_ms: null,
    reasoning_delay_ms: null,
    e2e_latency_ms: null,
    server_prefill_ms: null,
    server_ttft_ms: null,
    tpot_ms: null,
    itl_p95_ms: null,
    delivery_gap_median_ms: null,
    delivery_gap_p95_ms: null,
    delivery_gap_max_ms: null,
    total_request_ms: null,
    latency_total_request_ms: null,
    latency_error: null,
    gpu_power_peak_w: baseline.gpu_power_w,
    gpu_temp_peak_c: baseline.gpu_temp_c,
    gpu_util_avg_pct: 0,
    cpu_util_avg_pct: 0,
    ram_baseline_mib: ramBaseline,
    ram_used_peak_mib: 0,
    process_working_set_peak_mib: null,
    process_private_bytes_peak_mib: null,
    process_virtual_bytes_peak_mib: null,
    process_disk_read_bytes_delta: null,
    process_disk_read_peak_mb_s: null,
    process_page_faults_delta: null,
    process_page_faults_peak_per_sec: null,
    disk_read_peak_mb_s: 0,
    system_page_reads_peak_per_sec: null,
    system_pages_input_peak_per_sec: null,
    pagefile_usage_peak_pct: null,
    mmap_mode:
      payload.item.mmap_mode ??
      (hasArg(payload.item.extra_args, "--no-mmap")
        ? "mmap-disabled"
        : "mmap-default"),
    mmap_policy_reason: payload.item.mmap_policy_reason ?? null,
    nommap_required_mib: payload.item.nommap_required_mib ?? null,
    ram_available_before_load_mib:
      payload.item.ram_available_before_load_mib ?? null,
    mmap_rescue_reason: payload.item.mmap_rescue_reason ?? null,
    mmap_rescue_alloc_bytes: payload.item.mmap_rescue_alloc_bytes ?? null,
    mmap_original_extra_args: payload.item.mmap_original_extra_args ?? null,
    telemetry: [],
  };
}

function finalizeRunAttempt(options: {
  payload: BenchCoordinatorPayload;
  run: BenchRun;
  stderr: string;
  executable: string;
  args: string[];
  readinessReason: "ready" | "timeout" | "exited" | "aborted" | null;
  attemptIndex: number;
  maxAttempts: number;
}): BenchRun {
  const {
    payload,
    run,
    stderr,
    executable,
    args,
    readinessReason,
    attemptIndex,
    maxAttempts,
  } = options;

  mkdirSync(dirname(payload.logFile), { recursive: true });
  appendFileSync(
    payload.logFile,
    `===== RUN ${run.run_index} =====\n[CMD] ${executable} ${args
      .map(serializeArg)
      .join(" ")}\n\n===== STDERR (run ${run.run_index}) =====\n${stderr}\n`,
    "utf8",
  );
  emit(payload.eventFile, "[phase] run_complete");

  const finalized = finalizeBenchRun({ run, stderr, cfg: payload.cfg });
  if (hasArg(payload.item.extra_args, "--no-mmap")) {
    const allocationBytes = hostAllocationBytes(stderr);
    if (allocationBytes !== null) {
      finalized.mmap_rescue_reason = "host_allocation_failed";
      finalized.mmap_rescue_alloc_bytes = allocationBytes;
    }
  }

  finalized.failure = classifyRuntimeFailure({
    ok: finalized.ok,
    ready: finalized.ready,
    readinessReason,
    error: finalized.error,
    stderr,
    fitStatus: finalized.fit_status,
    unsupportedArchitecture: finalized.unsupported_architecture,
    workloadKind: payload.item.workload_kind,
    attempt: attemptIndex,
    maxAttempts,
  });
  return finalized;
}

async function runOne(
  payload: BenchCoordinatorPayload,
  runIndex: number,
  capabilities: LlamaCapabilities,
  deps: CoordinatorDeps,
  attemptIndex = 1,
  maxAttempts = 3,
): Promise<BenchRun> {
  const now = deps.now ?? (() => new Date());
  const clockMs = deps.clockMs ?? (() => Date.now());
  const collect =
    deps.collectSample ??
    ((pid: number) =>
      collectMetricSample(pid, "nvidia-smi", () => new Date(), true));
  const waitReady = deps.waitReady ?? waitForServerReady;
  const runHttp = deps.runHttp ?? runFromPayload;
  const sleep = deps.sleep ?? sleepDefault;
  const executable = String(payload.cfg.llama_server_exe ?? "");
  const args = serverArgs(payload, capabilities);
  const baseUrl = `http://127.0.0.1:${payload.cfg.bench?.port ?? 18080}`;
  const timeoutMs = (payload.cfg.bench?.wait_sec_ready ?? 180) * 1000;

  const runStartedDate = now();
  const runStartedMs = clockMs();
  const powerSamples: PowerSample[] = [];
  const recordPower = (sample: MetricSample) => {
    powerSamples.push({
      elapsed_ms: Math.max(0, clockMs() - runStartedMs),
      gpu_power_w: sample.gpu_power_w,
    });
  };
  emit(payload.eventFile, "[phase] loading_model");
  const baseline = await collect(0).catch(() => emptySample(now()));
  recordPower(baseline);
  const ramBaseline = baseline.ram_avail_mib;
  const sharedBaseline = baseline.shared_mib;
  const vramTotal = payload.cfg.hardware?.vram_total_mib ?? 0;
  const baselinePct =
    vramTotal > 0 ? round((baseline.gpu_mem_mib / vramTotal) * 100, 1) : 0;
  const warningPct = Number(
    payload.cfg.preferences?.vram_usage_warning_pct ?? 10,
  );
  emit(
    payload.eventFile,
    `[baseline] vram_used=${baseline.gpu_mem_mib} vram_total=${vramTotal} pct=${baselinePct} threshold=${warningPct}`,
  );
  const run = createInitialRun(
    payload,
    runIndex,
    attemptIndex,
    runStartedDate,
    baseline,
  );
  let stderr = "";
  let child: ChildProcess;

  try {
    child = (
      deps.spawnServer ??
      ((exe, argv) =>
        spawn(exe, argv, {
          windowsHide: true,
          stdio: ["ignore", "ignore", "pipe"],
        }))
    )(executable, args);
  } catch (error) {
    const message = `failed to start server: ${errorMessage(error)}`;
    stderr = message;
    run.error = message;
    const runDurationMs = Math.max(0, clockMs() - runStartedMs);
    const gpuEnergyWh = integrateGpuEnergyWh(powerSamples, runDurationMs);
    run.run_ended_at = now().toISOString();
    run.run_duration_ms = round(runDurationMs, 2);
    run.gpu_energy_wh = round(gpuEnergyWh, 4);
    run.gpu_energy_j = round(gpuEnergyWh * 3600, 2);
    return finalizeRunAttempt({
      payload,
      run,
      stderr,
      executable,
      args,
      readinessReason: "exited",
      attemptIndex,
      maxAttempts,
    });
  }

  activeChildren.add(child);
  let spawnError: string | null = null;
  child.once("error", (error) => {
    spawnError = error.message;
    stderr += `${stderr ? "\n" : ""}spawn error: ${error.message}`;
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const loadStarted = clockMs();
  const diskReadSampler = startWindowsDiskReadSampler();
  const mergeDiskReadSamplerPeak = () => {
    const peak = diskReadSampler.peakMbS();
    if (peak > Number(run.disk_read_peak_mb_s ?? 0))
      run.disk_read_peak_mb_s = round(peak, 1);
  };
  let loadPollStopped = false;
  let utilTotal = 0;
  let utilCount = 0;
  let cpuUtilTotal = 0;
  let cpuUtilCount = 0;
  let processReadStartBytes: number | null = null;
  let processReadLastBytes: number | null = null;
  let processReadApproxBytes = 0;
  let processReadApproxAtMs: number | null = null;
  let processFaultStart: number | null = null;
  let processFaultLast: number | null = null;
  const loadState: { lastSharedMib: number | null } = {
    lastSharedMib: null,
  };
  const mergeObservedSample = (sample: MetricSample, requestPhase = false) => {
    const sampleMs = Date.parse(sample.at);
    const atMs = Number.isFinite(sampleMs) ? sampleMs : clockMs();
    if (sample.process_page_faults >= 0) {
      if (processFaultStart === null)
        processFaultStart = sample.process_page_faults;
      processFaultLast = Math.max(
        processFaultStart,
        sample.process_page_faults,
      );
      run.process_page_faults_delta = Math.max(
        0,
        processFaultLast - processFaultStart,
      );
    }
    if (sample.process_disk_read_bytes >= 0) {
      if (processReadStartBytes === null)
        processReadStartBytes = sample.process_disk_read_bytes;
      processReadLastBytes = Math.max(
        processReadStartBytes,
        sample.process_disk_read_bytes,
      );
      run.process_disk_read_bytes_delta = Math.max(
        0,
        processReadLastBytes - processReadStartBytes,
      );
    } else if (sample.process_disk_read_mb_s >= 0) {
      if (processReadApproxAtMs !== null && atMs > processReadApproxAtMs) {
        processReadApproxBytes +=
          sample.process_disk_read_mb_s *
          1024 *
          1024 *
          ((atMs - processReadApproxAtMs) / 1000);
        run.process_disk_read_bytes_delta = Math.max(
          0,
          Math.round(processReadApproxBytes),
        );
      }
      processReadApproxAtMs = atMs;
    }
    mergeSample(run, sample, ramBaseline, sharedBaseline);
    if (requestPhase && sample.shared_mib >= 0) {
      run.shared_request_peak_mib = Math.max(
        Number(run.shared_request_peak_mib ?? sample.shared_mib),
        sample.shared_mib,
      );
    }
  };
  const loadPoll = async () => {
    while (!loadPollStopped && child.exitCode === null && spawnError === null) {
      const sample = await collect(child.pid ?? 0).catch(() =>
        emptySample(now()),
      );
      if (sample.shared_mib >= 0) loadState.lastSharedMib = sample.shared_mib;
      recordPower(sample);
      mergeObservedSample(sample);
      mergeDiskReadSamplerPeak();
      if (sample.gpu_util_pct >= 0) {
        utilTotal += sample.gpu_util_pct;
        utilCount++;
      }
      if (sample.cpu_util_pct >= 0) {
        cpuUtilTotal += sample.cpu_util_pct;
        cpuUtilCount++;
      }
      if (!payload.minimalPolling) {
        const diskReadMbS = Math.max(
          sample.disk_read_mb_s,
          diskReadSampler.currentMbS(),
        );
        emit(
          payload.eventFile,
          `[poll] gpu_mem=${sample.gpu_mem_mib} gpu_pow=${sample.gpu_power_w} gpu_temp=${sample.gpu_temp_c} gpu_util=${sample.gpu_util_pct} cpu_util=${sample.cpu_util_pct} ram_used=${Math.max(0, ramBaseline - sample.ram_avail_mib)} disk_r=${round(diskReadMbS, 1)}`,
        );
      }
      await sleep(500);
    }
  };
  const loadPollPromise = loadPoll();
  let readiness: Awaited<ReturnType<typeof waitForServerReady>>;
  try {
    readiness = await waitReady(baseUrl, timeoutMs, 250, {
      isExited: () => child.exitCode !== null || spawnError !== null,
      abortSignal: deps.abortSignal,
    });
  } catch (error) {
    const message = `server readiness check failed: ${errorMessage(error)}`;
    stderr += `${stderr ? "\n" : ""}${message}`;
    run.error = message;
    readiness = {
      ready: false,
      loadMs: Math.max(0, clockMs() - loadStarted),
      reason: "exited",
    };
  } finally {
    loadPollStopped = true;
    await loadPollPromise;
  }
  run.load_sec = round(readiness.loadMs / 1000, 2);
  run.load_ms = round(readiness.loadMs, 2);
  run.ready = readiness.ready;

  if (readiness.ready) {
    emit(payload.eventFile, "[phase] server_ready");
    run.shared_model_ready_mib = loadState.lastSharedMib;
    emit(payload.eventFile, "[phase] sending_prompt");
    let inferenceStopped = false;
    const inferenceStartedMs = clockMs();
    const streamState: ProductionStreamState = {
      inferencePhase: "warmup",
      previousServerN: null,
      previousServerMs: null,
    };
    let lastInferenceSample = baseline;
    const appendTelemetry = (
      sample: MetricSample,
      extra: Record<string, unknown> = {},
    ) => {
      const elapsedMs = Math.max(0, clockMs() - inferenceStartedMs);
      const points = run.telemetry ?? (run.telemetry = []);
      const diskReadMbS = Math.max(
        sample.disk_read_mb_s,
        diskReadSampler.currentMbS(),
      );
      points.push({
        elapsed_ms: elapsedMs,
        phase: streamState.inferencePhase,
        ...extra,
        vram_total_mib: Math.max(0, sample.gpu_mem_mib),
        vram_run_mib: Math.max(0, sample.gpu_mem_mib - baseline.gpu_mem_mib),
        ram_used_mib: Math.max(0, ramBaseline - sample.ram_avail_mib),
        process_working_set_mib:
          sample.process_working_set_mib >= 0
            ? sample.process_working_set_mib
            : null,
        process_private_bytes_mib:
          sample.process_private_bytes_mib >= 0
            ? sample.process_private_bytes_mib
            : null,
        process_virtual_bytes_mib:
          sample.process_virtual_bytes_mib >= 0
            ? sample.process_virtual_bytes_mib
            : null,
        process_disk_read_bytes:
          sample.process_disk_read_bytes >= 0
            ? sample.process_disk_read_bytes
            : null,
        process_disk_read_mb_s:
          sample.process_disk_read_mb_s >= 0
            ? round(sample.process_disk_read_mb_s, 2)
            : null,
        process_page_faults:
          sample.process_page_faults >= 0 ? sample.process_page_faults : null,
        process_page_faults_per_sec:
          sample.process_page_faults_per_sec >= 0
            ? round(sample.process_page_faults_per_sec, 2)
            : null,
        disk_read_mb_s: round(diskReadMbS, 2),
        system_page_reads_per_sec:
          sample.system_page_reads_per_sec >= 0
            ? round(sample.system_page_reads_per_sec, 2)
            : null,
        system_pages_input_per_sec:
          sample.system_pages_input_per_sec >= 0
            ? round(sample.system_pages_input_per_sec, 2)
            : null,
        pagefile_usage_pct:
          sample.pagefile_usage_pct >= 0
            ? round(sample.pagefile_usage_pct, 2)
            : null,
        shared_mib:
          sample.shared_mib >= 0 && sharedBaseline >= 0
            ? Math.max(0, sample.shared_mib - sharedBaseline)
            : null,
        gpu_util_pct: sample.gpu_util_pct >= 0 ? sample.gpu_util_pct : null,
        cpu_util_pct: sample.cpu_util_pct >= 0 ? sample.cpu_util_pct : null,
        gpu_power_w: sample.gpu_power_w >= 0 ? sample.gpu_power_w : null,
      });
    };
    const inferencePoll = async () => {
      while (
        !inferenceStopped &&
        child.exitCode === null &&
        spawnError === null
      ) {
        const sample = await collect(child.pid ?? 0).catch(() =>
          emptySample(now()),
        );
        recordPower(sample);
        lastInferenceSample = sample;
        mergeObservedSample(sample, true);
        mergeDiskReadSamplerPeak();
        appendTelemetry(sample);
        if (sample.gpu_util_pct >= 0) {
          utilTotal += sample.gpu_util_pct;
          utilCount++;
        }
        if (sample.cpu_util_pct >= 0) {
          cpuUtilTotal += sample.cpu_util_pct;
          cpuUtilCount++;
        }
        await sleep(150);
      }
    };
    const inferencePollPromise = payload.minimalPolling
      ? Promise.resolve()
      : inferencePoll();
    const consumeProductionStreamEvent = createProductionStreamConsumer({
      state: streamState,
      minimalPolling: Boolean(payload.minimalPolling),
      appendTelemetry: (extra) => appendTelemetry(lastInferenceSample, extra),
      forward: deps.httpDeps?.onStreamEvent,
    });
    let http: Awaited<ReturnType<typeof runFromPayload>> | null = null;
    try {
      http = await runHttp(
        {
          baseUrl,
          prompt: payload.cfg.bench?.prompt ?? "",
          maxTokens: payload.cfg.bench?.n_predict ?? 128,
          workloadKind: workloadKind(payload.item.workload_kind),
          prefillTargetTokens: payload.item.prefill_target_tokens ?? 0,
          kvFillTargetTokens: payload.item.kv_fill_target_tokens ?? 0,
          // b9608 cannot erase slots for multimodal servers. Skip the otherwise
          // optional warmup there so the measured request still starts cold.
          warmup:
            (payload.cfg.bench?.warmup ?? true) && !payload.item.mmproj_path,
          reasoningOff: payload.item.reasoning_mode === "off",
          timeoutMs: 900000,
        },
        {
          ...deps.httpDeps,
          onPhase: (phase) => {
            streamState.inferencePhase = phase;
            deps.httpDeps?.onPhase?.(phase);
          },
          onStreamEvent: consumeProductionStreamEvent,
        },
      );
    } catch (error) {
      const message = `HTTP benchmark failed: ${errorMessage(error)}`;
      stderr += `${stderr ? "\n" : ""}${message}`;
      run.error = message;
      run.ok = false;
    } finally {
      inferenceStopped = true;
      await inferencePollPromise;
    }

    if (http) applyHttpResult(run, http);
  } else {
    run.error ??=
      spawnError !== null
        ? `failed to start server: ${spawnError}`
        : `server did not become ready (${readiness.reason})`;
  }

  const finalSample = await collect(child.pid ?? 0).catch(() =>
    emptySample(now()),
  );
  recordPower(finalSample);
  mergeObservedSample(finalSample, readiness.ready);
  mergeDiskReadSamplerPeak();
  if (finalSample.gpu_util_pct >= 0) {
    utilTotal += finalSample.gpu_util_pct;
    utilCount++;
  }
  if (finalSample.cpu_util_pct >= 0) {
    cpuUtilTotal += finalSample.cpu_util_pct;
    cpuUtilCount++;
  }
  run.gpu_util_avg_pct = utilCount > 0 ? Math.trunc(utilTotal / utilCount) : 0;
  run.cpu_util_avg_pct =
    cpuUtilCount > 0 ? Math.trunc(cpuUtilTotal / cpuUtilCount) : 0;
  diskReadSampler.stop();
  stopChild(child);
  await sleep(300);
  run.load_sec = run.load_sec ?? round((clockMs() - loadStarted) / 1000, 2);
  const runEndedDate = now();
  const runDurationMs = Math.max(0, clockMs() - runStartedMs);
  const gpuEnergyWh = integrateGpuEnergyWh(powerSamples, runDurationMs);
  run.run_ended_at = runEndedDate.toISOString();
  run.run_duration_ms = round(runDurationMs, 2);
  run.gpu_energy_wh = round(gpuEnergyWh, 4);
  run.gpu_energy_j = round(gpuEnergyWh * 3600, 2);

  return finalizeRunAttempt({
    payload,
    run,
    stderr,
    executable,
    args,
    readinessReason: readiness.reason,
    attemptIndex,
    maxAttempts,
  });
}

async function runAttemptSafely(
  payload: BenchCoordinatorPayload,
  runIndex: number,
  capabilities: LlamaCapabilities,
  deps: CoordinatorDeps,
  attemptIndex: number,
  maxAttempts: number,
): Promise<BenchRun> {
  try {
    return await runOne(
      payload,
      runIndex,
      capabilities,
      deps,
      attemptIndex,
      maxAttempts,
    );
  } catch (error) {
    const run: BenchRun = {
      run_index: runIndex,
      attempt_index: attemptIndex,
      timestamp: (deps.now?.() ?? new Date()).toISOString(),
      ready: false,
      ok: false,
      error: errorMessage(error),
    };
    run.failure = classifyRuntimeFailure({
      ok: false,
      ready: false,
      error: run.error,
      workloadKind: payload.item.workload_kind,
      attempt: attemptIndex,
      maxAttempts,
    });
    return run;
  }
}

export async function runBenchCoordinator(
  payload: BenchCoordinatorPayload,
  deps: CoordinatorDeps = {},
): Promise<BenchCoordinatorOutput> {
  throwIfCoordinatorAborted(deps.abortSignal);
  mkdirSync(dirname(payload.eventFile), { recursive: true });
  if (!payload.appendEvents) writeFileSync(payload.eventFile, "", "utf8");
  writeFileSync(payload.logFile, "", "utf8");
  const runs: BenchRun[] = [];
  const attempts: BenchRun[] = [];
  try {
    const executable = String(payload.cfg.llama_server_exe ?? "");
    const capabilities = (deps.inspectLlama ?? inspectLlamaServer)(executable);
    const compatibilityArgs = requestedServerArgs(payload);
    const compatibilityIssues = capabilities.ok
      ? validateLlamaArgs(compatibilityArgs, capabilities)
      : [capabilities.error ?? "could not inspect llama-server arguments"];
    if (compatibilityIssues.length > 0) {
      const run: BenchRun = {
        run_index: 0,
        timestamp: new Date().toISOString(),
        ready: false,
        ok: false,
        error: `llama.cpp compatibility check failed: ${compatibilityIssues.join("; ")}`,
      };
      run.failure = classifyRuntimeFailure({
        ok: false,
        ready: false,
        error: run.error,
        workloadKind: payload.item.workload_kind,
        attempt: 1,
        maxAttempts: 1,
      });
      return {
        ok: false,
        runs: [run],
        attempts: [run],
        result: failureResult(payload.item, payload.cfg, run, payload.session),
        error: String(run.error),
        failure: run.failure,
      };
    }
    const count = Math.max(1, Math.trunc(payload.runs));
    const maxAttempts = 3;
    let effectivePayload = payload;
    for (let i = 0; i < count; i++) {
      throwIfCoordinatorAborted(deps.abortSignal);
      if (count > 1) emit(payload.eventFile, `  run ${i + 1}/${count}`);
      let completed = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        throwIfCoordinatorAborted(deps.abortSignal);
        if (attempt > 1)
          emit(payload.eventFile, `  retry ${attempt}/${maxAttempts}`);
        const run = await runAttemptSafely(
          effectivePayload,
          i,
          capabilities,
          deps,
          attempt,
          maxAttempts,
        );
        throwIfCoordinatorAborted(deps.abortSignal);
        attempts.push(run);
        if (run.ok === true) {
          runs.push(run);
          completed = true;
          break;
        }
        if (shouldMmapRescue(effectivePayload.item, run)) {
          emit(
            payload.eventFile,
            "  mmap rescue: no-mmap load OOM, retrying same config with mmap",
          );
          effectivePayload = mmapRescuePayload(effectivePayload, run);
          throwIfCoordinatorAborted(deps.abortSignal);
          const rescueRun = await runAttemptSafely(
            effectivePayload,
            i,
            capabilities,
            deps,
            attempt,
            maxAttempts,
          );
          throwIfCoordinatorAborted(deps.abortSignal);
          attempts.push(rescueRun);
          if (rescueRun.ok === true) {
            runs.push(rescueRun);
            completed = true;
            break;
          }
          return {
            ok: false,
            runs,
            attempts,
            result: failureResult(
              effectivePayload.item,
              effectivePayload.cfg,
              rescueRun,
              effectivePayload.session,
            ),
            error:
              typeof rescueRun.error === "string"
                ? rescueRun.error
                : "benchmark run failed after mmap rescue",
            failure: rescueRun.failure,
          };
        }
        if (!run.failure?.retryable || run.failure.retry_exhausted) {
          return {
            ok: false,
            runs,
            attempts,
            result: failureResult(
              effectivePayload.item,
              effectivePayload.cfg,
              run,
              effectivePayload.session,
            ),
            error:
              typeof run.error === "string"
                ? run.error
                : "benchmark run failed",
            failure: run.failure,
          };
        }
      }
      if (!completed) {
        const lastAttempt = attempts.at(-1) as BenchRun;
        return {
          ok: false,
          runs,
          attempts,
          result: failureResult(
            payload.item,
            payload.cfg,
            lastAttempt,
            payload.session,
          ),
          error:
            typeof lastAttempt.error === "string"
              ? lastAttempt.error
              : "benchmark run failed",
          failure: lastAttempt.failure ?? null,
        };
      }
    }
    throwIfCoordinatorAborted(deps.abortSignal);
    const result = aggregateBenchResult({
      item: effectivePayload.item,
      cfg: effectivePayload.cfg,
      runs,
      session: effectivePayload.session,
    });
    result.failure_reason = null;
    return { ok: true, result, runs, attempts };
  } finally {
    stopActiveBenchServers();
  }
}
