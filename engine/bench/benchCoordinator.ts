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
import type { RawTokenMasterRef } from "./rawTokenProtocol.js";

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
  /** Internal batch-lifecycle plumbing; never persisted in a run config. */
  sharedServer?: ChildProcess;
  sharedServerReady?: boolean;
  retainServer?: boolean;
  lifecycleId?: string;
  /** Pre-load resource baseline shared by every row in one batch lifecycle. */
  lifecycleBaseline?: {
    gpu_mem_mib: number;
    shared_mib: number;
    ram_avail_mib: number;
  };
  /** Absolute shared-memory placement captured when the lifecycle became ready. */
  lifecycleModelReadySharedMib?: number | null;
  /** Mutable process ownership shared by retries and rows in one batch lifecycle. */
  lifecycleServerRef?: {
    current?: ChildProcess;
    ready: boolean;
  };
  /** The first ladder target may replace a failed process; later targets may not. */
  allowLifecycleRespawn?: boolean;
  /** Internal raw-token cache shared by capacity/resident protocol rows. */
  rawTokenMasterRef?: RawTokenMasterRef;
  /** Largest literal token prefix needed by the owning protocol lifecycle. */
  rawTokenMasterTarget?: number;
  /** Internal override used by progressive resident-context checkpoints. */
  eraseBeforeMeasured?: boolean;
}

export interface BenchCoordinatorOutput {
  ok: boolean;
  result: Record<string, unknown>;
  runs: BenchRun[];
  attempts?: BenchRun[];
  error?: string;
  failure?: RuntimeFailure | null;
}

/** Inputs are deliberately rows, rather than a process handle: the coordinator
 * remains the only owner of the llama-server lifecycle. */
export interface BenchCoordinatorBatchOutput {
  outputs: BenchCoordinatorOutput[];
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

class LostCanonicalLifecycleError extends Error {
  constructor() {
    super(
      "retained llama-server exited; the canonical ladder repetition "
      + "cannot be resumed on a different process",
    );
    this.name = "LostCanonicalLifecycleError";
  }
}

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
    | "cache_reset"
    | "kv_cache_fill"
    | "generation"
    | "generation_reasoning"
    | "generation_answer"
    | "resident_context_response";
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
    // The nested advisory request stays one distinct timeline phase. Its SSE
    // frames must not be relabelled as a second cold fill or main generation.
    if (state.inferencePhase !== "resident_context_response") {
      state.inferencePhase =
        event.kind === "reasoning"
          ? "generation_reasoning"
          : event.kind === "answer"
            ? "generation_answer"
            : "kv_cache_fill";
    }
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

function workloadKind(value: unknown): "baseline" | "kv-cache-fill" {
  if (
    value === undefined
    || value === null
    || value === ""
    || value === "baseline"
  ) return "baseline";
  if (value === "kv-cache-fill") return value;
  throw new Error(
    `legacy workload ${String(value)} is read-only and cannot be executed`,
  );
}

function isCanonicalDiagnosticItem(item: BenchItem): boolean {
  return item.workload_kind === "kv-cache-fill"
    && item.row_role === "diagnostic"
    && !item.conditional_kind
    && !item.mmproj_path;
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
  "server_ttft_ms",
  "tpot_ms",
  "itl_p95_ms",
  "delivery_gap_median_ms",
  "delivery_gap_p95_ms",
  "delivery_gap_max_ms",
] as const;

function applyHttpResult(
  run: BenchRun,
  http: BenchRunnerOutput,
  item?: BenchItem,
): void {
  run.total_request_ms = http.total_request_ms;
  run.ttfr_ms = http.ttfr_ms;
  run.e2e_ttft_ms = http.e2e_ttft_ms;
  for (const field of HTTP_LATENCY_FIELDS) run[field] = http[field];

  run.workload_prepare_ms = http.workload_prepare_ms;
  run.workload_prompt_tokens = http.workload_prompt_tokens;
  run.workload_target_error_tokens = http.workload_target_error_tokens;
  run.resident_context_response = http.resident_context_response;
  run.latency_total_request_ms = http.latency_total_request_ms;
  run.latency_error = null;
  run.ok = http.ok;
  run.error = http.ok ? null : (http.error ?? "HTTP benchmark failed");

  if (item?.workload_mode) {
    run.workload_start_tokens =
      finiteNumber(item.workload_start_tokens) ?? 0;
    run.workload_reused_tokens =
      finiteNumber(http.timings?.cache_n);
    run.workload_observed_tokens =
      finiteNumber(http.timings?.prompt_n);
    run.workload_cumulative_prompt_ms =
      finiteNumber(http.timings?.prompt_ms) === null
        ? null
        : round(http.timings?.prompt_ms as number, 2);
  }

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
  run.eval_ms = predictedMs > 0 ? round(predictedMs, 2) : null;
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
    eval_ms: null,
    ttfr_ms: null,
    e2e_ttft_ms: null,
    ttfh_ms: null,
    stream_open_ms: null,
    client_ttft_ms: null,
    e2e_first_reasoning_ms: null,
    e2e_first_content_ms: null,
    reasoning_delay_ms: null,
    e2e_latency_ms: null,
    server_ttft_ms: null,
    tpot_ms: null,
    itl_p95_ms: null,
    delivery_gap_median_ms: null,
    delivery_gap_p95_ms: null,
    delivery_gap_max_ms: null,
    total_request_ms: null,
    latency_total_request_ms: null,
    latency_error: null,
    resident_context_response: null,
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
    canonicalDiagnostic: isCanonicalDiagnosticItem(payload.item),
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
  let telemetryFailure: string | null = null;
  const collectFullTelemetry = async (pid: number): Promise<MetricSample | null> => {
    try {
      return await collect(pid);
    } catch (error) {
      const message = errorMessage(error);
      telemetryFailure ??= /^native telemetry unavailable:/i.test(message)
        ? message
        : `native telemetry unavailable: ${message}`;
      emit(payload.eventFile, `[failure] ${telemetryFailure}`);
      return null;
    }
  };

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
  const sampledBaseline = await collectFullTelemetry(0);
  if (sampledBaseline === null) {
    throw new Error(telemetryFailure ?? "native telemetry unavailable");
  }
  recordPower(sampledBaseline);
  const baseline = payload.lifecycleBaseline
    ? {
        ...sampledBaseline,
        gpu_mem_mib: payload.lifecycleBaseline.gpu_mem_mib,
        shared_mib: payload.lifecycleBaseline.shared_mib,
        ram_avail_mib: payload.lifecycleBaseline.ram_avail_mib,
      }
    : sampledBaseline;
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
  const lifecycleServerRef = payload.lifecycleServerRef;
  let sharedServerAtStart =
    lifecycleServerRef?.current ?? payload.sharedServer;
  if (sharedServerAtStart && sharedServerAtStart.exitCode !== null) {
    stopChild(sharedServerAtStart);
    if (
      lifecycleServerRef
      && lifecycleServerRef.current === sharedServerAtStart
    ) {
      lifecycleServerRef.current = undefined;
      lifecycleServerRef.ready = false;
    }
    sharedServerAtStart = undefined;
  }
  const reusedServerAtStart = Boolean(
    sharedServerAtStart
    && (lifecycleServerRef
      ? lifecycleServerRef.ready
      : payload.sharedServerReady),
  );

  try {
    if (sharedServerAtStart) {
      child = sharedServerAtStart;
    } else {
      if (
        lifecycleServerRef
        && payload.allowLifecycleRespawn === false
      ) {
        throw new LostCanonicalLifecycleError();
      }
      child = (
        deps.spawnServer ??
        ((exe, argv) =>
          spawn(exe, argv, {
            windowsHide: true,
            stdio: ["ignore", "ignore", "pipe"],
          }))
      )(executable, args);
      if (lifecycleServerRef) {
        lifecycleServerRef.current = child;
        lifecycleServerRef.ready = false;
        child.once("exit", () => {
          if (lifecycleServerRef.current === child) {
            lifecycleServerRef.current = undefined;
            lifecycleServerRef.ready = false;
          }
        });
      }
    }
  } catch (error) {
    if (error instanceof LostCanonicalLifecycleError) throw error;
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
      const sample = await collectFullTelemetry(child.pid ?? 0);
      if (sample === null) {
        stopChild(child);
        break;
      }
      if (sample.shared_mib >= 0) loadState.lastSharedMib = sample.shared_mib;
      recordPower(sample);
      mergeObservedSample(sample);
      if (sample.gpu_util_pct >= 0) {
        utilTotal += sample.gpu_util_pct;
        utilCount++;
      }
      if (sample.cpu_util_pct >= 0) {
        cpuUtilTotal += sample.cpu_util_pct;
        cpuUtilCount++;
      }
      if (!payload.minimalPolling) {
        const diskReadMbS = Math.max(0, sample.disk_read_mb_s);
        emit(
          payload.eventFile,
          `[poll] gpu_mem=${sample.gpu_mem_mib} gpu_pow=${sample.gpu_power_w} gpu_temp=${sample.gpu_temp_c} gpu_util=${sample.gpu_util_pct} cpu_util=${sample.cpu_util_pct} ram_used=${Math.max(0, ramBaseline - sample.ram_avail_mib)} disk_r=${round(diskReadMbS, 1)}`,
        );
      }
      await sleep(500);
    }
  };
  const loadPollPromise = reusedServerAtStart ? Promise.resolve() : loadPoll();
  let readiness: Awaited<ReturnType<typeof waitForServerReady>>;
  try {
    readiness = reusedServerAtStart ? {
      ready: true,
      loadMs: 0,
      reason: "ready" as const,
    } : await waitReady(baseUrl, timeoutMs, 250, {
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
  if (lifecycleServerRef) {
    if (readiness.ready) {
      lifecycleServerRef.current = child;
      lifecycleServerRef.ready = true;
    } else if (
      child.exitCode !== null
      || spawnError !== null
      || telemetryFailure !== null
    ) {
      lifecycleServerRef.current = undefined;
      lifecycleServerRef.ready = false;
    }
  }
  run.load_sec = round(readiness.loadMs / 1000, 2);
  run.load_ms = round(readiness.loadMs, 2);
  run.ready = readiness.ready;
  let includeInHeadlineTelemetry = true;
  let headlineDurationMs: number | null = null;

  if (readiness.ready && telemetryFailure === null) {
    emit(payload.eventFile, "[phase] server_ready");
    run.shared_model_ready_mib = reusedServerAtStart
      ? (payload.lifecycleModelReadySharedMib ?? null)
      : loadState.lastSharedMib;
    emit(payload.eventFile, "[phase] sending_prompt");
    let inferenceStopped = false;
    const inferenceStartedMs = clockMs();
    const streamState: ProductionStreamState = {
      inferencePhase: "warmup",
      previousServerN: null,
      previousServerMs: null,
    };
    let lastInferenceSample = sampledBaseline;
    const appendTelemetry = (
      sample: MetricSample,
      extra: Record<string, unknown> = {},
    ) => {
      const elapsedMs = Math.max(0, clockMs() - inferenceStartedMs);
      const points = run.telemetry ?? (run.telemetry = []);
      const diskReadMbS = Math.max(0, sample.disk_read_mb_s);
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
        const sample = await collectFullTelemetry(child.pid ?? 0);
        if (sample === null) {
          inferenceStopped = true;
          stopChild(child);
          break;
        }
        lastInferenceSample = sample;
        appendTelemetry(sample);
        if (includeInHeadlineTelemetry) {
          recordPower(sample);
          mergeObservedSample(sample, true);
          if (sample.gpu_util_pct >= 0) {
            utilTotal += sample.gpu_util_pct;
            utilCount++;
          }
          if (sample.cpu_util_pct >= 0) {
            cpuUtilTotal += sample.cpu_util_pct;
            cpuUtilCount++;
          }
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
      const workloadMode = payload.item.workload_mode ?? null;
      const capacityControl = workloadMode === "capacity-control";
      const workloadTargetTokens = capacityControl
        ? 2_048
        : (payload.item.workload_target_tokens ?? 0);
      const maxTokens = capacityControl
        ? 128
        : workloadMode === "resident-context"
          ? 128
          : (payload.cfg.bench?.n_predict ?? 128);
      http = await runHttp(
        {
          baseUrl,
          prompt: payload.cfg.bench?.prompt ?? "",
          maxTokens,
          workloadKind: workloadKind(payload.item.workload_kind),
          workloadMode,
          workloadTargetTokens,
          rawTokenMasterTarget:
            payload.rawTokenMasterTarget ?? workloadTargetTokens,
          rawTokenMasterRef: payload.rawTokenMasterRef,
          residentContextResponse:
            !workloadMode
            && payload.item.workload_kind === "kv-cache-fill",
          residentContextOutputTokens: 8,
          // Multimodal builds that cannot erase a slot are measured only on a
          // fresh, non-batched server lifecycle.
          eraseBeforeMeasured:
            payload.eraseBeforeMeasured ?? !payload.item.mmproj_path,
          // b9608 cannot erase slots for multimodal servers. Skip the otherwise
          // optional warmup there so the measured request still starts cold.
          warmup:
            (payload.cfg.bench?.warmup ?? true)
            && !payload.item.mmproj_path
            && !reusedServerAtStart,
          reasoningOff: payload.item.reasoning_mode === "off",
          timeoutMs: 900000,
        },
        {
          ...deps.httpDeps,
          onPhase: (phase) => {
            if (
              phase === "resident_context_response"
              && includeInHeadlineTelemetry
            ) {
              headlineDurationMs = Math.max(0, clockMs() - runStartedMs);
              includeInHeadlineTelemetry = false;
            }
            streamState.inferencePhase = phase;
            if (phase === "resident_context_response") {
              streamState.previousServerN = null;
              streamState.previousServerMs = null;
            }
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

    if (http) applyHttpResult(run, http, payload.item);
  } else {
    run.error ??=
      spawnError !== null
        ? `failed to start server: ${spawnError}`
        : `server did not become ready (${readiness.reason})`;
  }

  let finalSample = emptySample(now());
  if (telemetryFailure === null) {
    const collectedFinal = await collectFullTelemetry(child.pid ?? 0);
    if (collectedFinal !== null) finalSample = collectedFinal;
  }
  if (includeInHeadlineTelemetry) {
    recordPower(finalSample);
    mergeObservedSample(finalSample, readiness.ready);
    if (finalSample.gpu_util_pct >= 0) {
      utilTotal += finalSample.gpu_util_pct;
      utilCount++;
    }
    if (finalSample.cpu_util_pct >= 0) {
      cpuUtilTotal += finalSample.cpu_util_pct;
      cpuUtilCount++;
    }
  }
  run.gpu_util_avg_pct = utilCount > 0 ? Math.trunc(utilTotal / utilCount) : 0;
  run.cpu_util_avg_pct =
    cpuUtilCount > 0 ? Math.trunc(cpuUtilTotal / cpuUtilCount) : 0;
  if (!payload.retainServer) stopChild(child);
  await sleep(300);
  run.load_sec = run.load_sec ?? round((clockMs() - loadStarted) / 1000, 2);
  const runEndedDate = now();
  const runDurationMs = Math.max(0, clockMs() - runStartedMs);
  const gpuEnergyWh = integrateGpuEnergyWh(
    powerSamples,
    headlineDurationMs ?? runDurationMs,
  );
  run.run_ended_at = runEndedDate.toISOString();
  run.run_duration_ms = round(runDurationMs, 2);
  run.gpu_energy_wh = round(gpuEnergyWh, 4);
  run.gpu_energy_j = round(gpuEnergyWh * 3600, 2);
  if (telemetryFailure !== null) {
    stderr += `${stderr ? "\n" : ""}${telemetryFailure}`;
    run.error = telemetryFailure;
    run.ok = false;
  }

  const finalized = finalizeRunAttempt({
    payload,
    run,
    stderr,
    executable,
    args,
    readinessReason: readiness.reason,
    attemptIndex,
    maxAttempts,
  });
  if (payload.lifecycleId) {
    finalized.lifecycle_id = payload.lifecycleId;
    finalized.lifecycle_owner = !reusedServerAtStart;
    // A reused server did not load for this row. Null keeps the lifecycle cost
    // from being copied or presented as a zero-millisecond model load.
    if (reusedServerAtStart) {
      finalized.load_ms = null;
      finalized.load_sec = null;
    }
  }
  return finalized;
}

/** Exact behavioral identity for a reusable llama-server process. */
export function llamaServerLaunchSignature(payload: BenchCoordinatorPayload): string {
  return JSON.stringify({
    executable: String(payload.cfg.llama_server_exe ?? ""),
    model_path: payload.item.model_path ?? null,
    mmproj_path: payload.item.mmproj_path ?? null,
    argv: requestedServerArgs(payload),
    port: payload.cfg.bench?.port ?? 18080,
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
    run.failure = error instanceof LostCanonicalLifecycleError
      ? {
          phase: "kv_cache_fill",
          cause: "transport_error",
          evidence: error.message,
          action: "skip_larger_targets",
          retryable: false,
          attempts: attemptIndex,
          retry_exhausted: false,
        }
      : classifyRuntimeFailure({
          ok: false,
          ready: false,
          error: run.error,
          workloadKind: payload.item.workload_kind,
          canonicalDiagnostic: isCanonicalDiagnosticItem(payload.item),
          attempt: attemptIndex,
          maxAttempts,
        });
    return run;
  }
}

const lifecycleLoadFields = [
  "load_ms",
  "load_sec",
  "cpu_model_mib",
  "cuda_model_mib",
  "kv_cache_mib",
  "compute_cuda_mib",
  "compute_host_mib",
  "layers_offloaded",
  "effective_context_size",
  "effective_parallel_slots",
  "effective_n_parallel",
  "flash_attention_state",
  "fit_status",
  "fit_status_source",
  "shared_model_ready_mib",
] as const;

/**
 * A measured-request retry can succeed on the server loaded by an earlier
 * failed attempt. Keep the lifecycle load provenance on the successful run
 * without copying any failed request measurements.
 */
function inheritLifecycleLoad(
  run: BenchRun,
  attemptsForRun: readonly BenchRun[],
): void {
  if (run.lifecycle_owner === true) return;
  const owner = attemptsForRun.find(
    (attempt) => attempt !== run && attempt.lifecycle_owner === true,
  );
  if (!owner) return;
  const target = run as Record<string, unknown>;
  const source = owner as Record<string, unknown>;
  for (const field of lifecycleLoadFields) {
    if (
      (target[field] === null || target[field] === undefined)
      && source[field] !== null
      && source[field] !== undefined
    ) {
      target[field] = source[field];
    }
  }
  run.lifecycle_owner = true;
}

function lifecycleBaselineFromRun(
  run: BenchRun,
): NonNullable<BenchCoordinatorPayload["lifecycleBaseline"]> | undefined {
  const gpuMem = finiteNumber(run.vram_baseline_mib);
  const shared = finiteNumber(run.shared_baseline_mib);
  const ram = finiteNumber(run.ram_baseline_mib);
  if (gpuMem === null || ram === null) return undefined;
  return {
    gpu_mem_mib: gpuMem,
    shared_mib: shared ?? -1,
    ram_avail_mib: ram,
  };
}

function markLostCanonicalLifecycle(run: BenchRun): void {
  if (!run.failure) return;
  run.failure = {
    ...run.failure,
    action: "skip_larger_targets",
    retryable: false,
    retry_exhausted: false,
    evidence:
      `${run.failure.evidence}; retained llama-server exited, so the canonical `
      + "ladder repetition cannot be resumed on a different process",
  };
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
        canonicalDiagnostic: isCanonicalDiagnosticItem(payload.item),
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
    // A later resident-context checkpoint intentionally extends a live slot
    // without erasing it. A transport failure may still have committed some or
    // all of that prompt work server-side, so retrying the request on the same
    // slot would measure only the residual work and corrupt the cumulative
    // curve. Cold capacity controls and the erased first resident checkpoint
    // remain safe to retry.
    const maxAttempts =
      payload.item.workload_mode === "resident-context"
      && payload.eraseBeforeMeasured === false
        ? 1
        : 3;
    const rawProtocol =
      payload.item.workload_mode === "capacity-control"
      || payload.item.workload_mode === "resident-context";
    let effectivePayload: BenchCoordinatorPayload =
      rawProtocol
        ? {
            ...payload,
            item: {
              ...payload.item,
              workload_eval_target_tokens: 128,
              ...(payload.item.workload_mode === "capacity-control"
                ? {
                    workload_target_tokens: 2_048,
                    workload_start_tokens: 0,
                  }
                : {}),
            },
            rawTokenMasterRef:
              payload.rawTokenMasterRef ?? { current: null },
            rawTokenMasterTarget:
              payload.item.workload_mode === "capacity-control"
                ? 2_048
                : Math.max(
                    1,
                    Math.trunc(
                      payload.rawTokenMasterTarget
                      ?? payload.item.workload_target_tokens
                      ?? 0,
                    ),
                  ),
          }
        : payload;
    for (let i = 0; i < count; i++) {
      throwIfCoordinatorAborted(deps.abortSignal);
      if (count > 1) emit(payload.eventFile, `  run ${i + 1}/${count}`);
      let completed = false;
      const attemptsForRun: BenchRun[] = [];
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
        attemptsForRun.push(run);
        if (run.ok === true) {
          inheritLifecycleLoad(run, attemptsForRun);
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
          attemptsForRun.push(rescueRun);
          if (rescueRun.ok === true) {
            inheritLifecycleLoad(rescueRun, attemptsForRun);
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
        const lifecycleServerRef = effectivePayload.lifecycleServerRef;
        if (
          run.failure?.retryable
          && isCanonicalDiagnosticItem(effectivePayload.item)
          && effectivePayload.sharedServerReady === true
          && (
            !lifecycleServerRef?.current
            || lifecycleServerRef.current.exitCode !== null
          )
        ) {
          markLostCanonicalLifecycle(run);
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
                : "canonical diagnostic lifecycle was lost",
            failure: run.failure,
          };
        }
        if (
          lifecycleServerRef?.ready
          && lifecycleServerRef.current
          && lifecycleServerRef.current.exitCode === null
        ) {
          effectivePayload = {
            ...effectivePayload,
            sharedServer: lifecycleServerRef.current,
            sharedServerReady: true,
            lifecycleBaseline:
              lifecycleBaselineFromRun(run)
              ?? effectivePayload.lifecycleBaseline,
            lifecycleModelReadySharedMib:
              finiteNumber(run.shared_model_ready_mib)
              ?? effectivePayload.lifecycleModelReadySharedMib,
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
    if (!payload.retainServer) stopActiveBenchServers();
  }
}

/**
 * Executes canonical KV cache fill rows with one server lifecycle per repetition.
 * This is intentionally a narrow API: callers must already have selected
 * canonical diagnostic rows and keep campaign gating outside this function.
 */
export async function runBenchCoordinatorBatch(
  payloads: readonly BenchCoordinatorPayload[],
  deps: CoordinatorDeps = {},
): Promise<BenchCoordinatorBatchOutput> {
  if (payloads.length === 0) return { outputs: [] };
  const signature = llamaServerLaunchSignature(payloads[0]);
  const runConfigId = payloads[0].item.run_config_id;
  const requestedRuns = Math.max(1, Math.trunc(payloads[0].runs));
  const residentProtocol = payloads.every(
    (payload) => payload.item.workload_mode === "resident-context",
  );
  const hasExplicitProtocol = payloads.some(
    (payload) => payload.item.workload_mode !== null
      && payload.item.workload_mode !== undefined,
  );
  if (hasExplicitProtocol && !residentProtocol) {
    throw new Error(
      "shared lifecycle cannot mix resident-context rows with another workload mode",
    );
  }
  let previousTarget = 0;
  if (payloads.some((payload) =>
    payload.item.workload_kind !== "kv-cache-fill"
    || payload.item.row_role !== "diagnostic"
    || Boolean(payload.item.mmproj_path)
    || payload.item.run_config_id !== runConfigId
    || Math.max(1, Math.trunc(payload.runs)) !== requestedRuns
    || llamaServerLaunchSignature(payload) !== signature,
  )) {
    throw new Error("shared lifecycle requires non-multimodal canonical kv-cache-fill rows with an identical llama-server launch signature");
  }
  for (const payload of payloads) {
    const target = Math.max(
      0,
      Math.trunc(payload.item.workload_target_tokens ?? 0),
    );
    if (target <= previousTarget) {
      throw new Error(
        "shared lifecycle requires strictly ascending KV cache fill targets",
      );
    }
    previousTarget = target;
  }
  const rawTokenMasterRef: RawTokenMasterRef | undefined =
    residentProtocol ? { current: null } : undefined;
  const rawTokenMasterTarget = residentProtocol ? previousTarget : undefined;
  const protocolItem = (item: BenchItem): BenchItem =>
    residentProtocol
      ? { ...item, workload_eval_target_tokens: 128 }
      : item;
  const runs = requestedRuns;
  const outputs: Array<Partial<BenchCoordinatorOutput> & Pick<BenchCoordinatorOutput, "runs" | "attempts">> = payloads.map(() => ({ runs: [], attempts: [] }));
  const lifecycleBase = `kv-lifecycle-${Date.now().toString(36)}`;
  let haltedAt: number | null = null;
  try {
    for (let repetition = 0; repetition < runs; repetition++) {
      const targetLimit = haltedAt ?? payloads.length;
      if (targetLimit === 0) break;
      const lifecycleServerRef: NonNullable<
        BenchCoordinatorPayload["lifecycleServerRef"]
      > = {
        current: undefined,
        ready: false,
      };
      let lifecycleBaseline:
        | NonNullable<BenchCoordinatorPayload["lifecycleBaseline"]>
        | undefined;
      let lifecycleModelReadySharedMib: number | null | undefined;
      let cumulativePromptMs: number | null = 0;
      for (let index = 0; index < targetLimit; index++) {
        const source = payloads[index];
        const sourceItem = protocolItem(source.item);
        const lifecycleId = `${lifecycleBase}-${repetition + 1}`;
        const warmup = index === 0
          ? source.cfg.bench?.warmup
          : false;
        const batchPayload: BenchCoordinatorPayload = {
          ...source,
          item: sourceItem,
          runs: 1,
          retainServer: true,
          sharedServer: lifecycleServerRef.current,
          sharedServerReady: lifecycleServerRef.ready,
          lifecycleId,
          lifecycleBaseline,
          lifecycleModelReadySharedMib,
          lifecycleServerRef,
          allowLifecycleRespawn: index === 0,
          ...(residentProtocol
            ? {
                rawTokenMasterRef,
                rawTokenMasterTarget,
                // The first checkpoint starts from an erased slot; every
                // subsequent literal prefix extends the same resident cache.
                eraseBeforeMeasured: index === 0,
              }
            : {}),
          cfg: { ...source.cfg, bench: { ...source.cfg.bench, warmup } },
        };
        const out = await runBenchCoordinator(batchPayload, deps);
        if (residentProtocol && out.ok) {
          for (const run of out.runs) {
            const promptMs = finiteNumber(run.prompt_ms);
            cumulativePromptMs =
              cumulativePromptMs === null || promptMs === null
                ? null
                : round(cumulativePromptMs + promptMs, 2);
            run.workload_cumulative_prompt_ms = cumulativePromptMs;
          }
        }
        outputs[index].runs.push(...out.runs);
        outputs[index].attempts?.push(...(out.attempts ?? out.runs));
        if (index === 0 && out.ok && out.runs[0]) {
          const baselineRun = out.attempts?.[0] ?? out.runs[0];
          lifecycleBaseline = lifecycleBaselineFromRun(baselineRun);
          lifecycleModelReadySharedMib =
            finiteNumber(out.runs[0].shared_model_ready_mib);
        }
        if (!out.ok) {
          outputs[index].ok = false;
          outputs[index].error = out.error;
          outputs[index].failure = out.failure;
          outputs[index].result = failureResult(sourceItem, source.cfg, out.attempts?.at(-1) ?? {
            run_index: repetition,
            ready: false,
            ok: false,
            error: out.error ?? "benchmark run failed",
          }, source.session);
          haltedAt = index;
          // An A failure is returned to campaign policy immediately. Do not
          // advance to a potentially unsafe higher target. Later repetitions
          // may still finish the already-proven lower targets.
          break;
        }
      }
      if (lifecycleServerRef.current) stopChild(lifecycleServerRef.current);
    }
  } finally {
    stopActiveBenchServers();
  }
  return {
    outputs: outputs.map((out, index) => {
      if (out.ok === false) return out as BenchCoordinatorOutput;
      const source = payloads[index];
      const sourceItem = protocolItem(source.item);
      if (haltedAt !== null && (index > haltedAt || out.runs.length < runs)) {
        return {
          ok: false,
          runs: out.runs,
          attempts: out.attempts,
          result: failureResult(sourceItem, source.cfg, {
            run_index: 0,
            ready: false,
            ok: false,
            error: out.runs.length > 0
              ? "incomplete: a diagnostic target failed before all repetitions completed"
              : "not run: a lower diagnostic target failed",
          }, source.session),
          error: out.runs.length > 0
            ? "incomplete: a diagnostic target failed before all repetitions completed"
            : "not run: a lower diagnostic target failed",
          failure: null,
        };
      }
      const result = aggregateBenchResult({ item: sourceItem, cfg: source.cfg, runs: out.runs, session: source.session });
      result.failure_reason = null;
      return { ok: true, result, runs: out.runs, attempts: out.attempts };
    }),
  };
}
