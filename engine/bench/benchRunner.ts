// Complete HTTP benchmark sequence: optional warmup, KV reset, then one
// measured streaming request. Its final server timings are the official
// throughput source; the same request also provides latency and per-token
// telemetry.
import {
  buildChatCompletionRequest,
  eraseLlamaSlot,
  runNonStreamingChatCompletion,
  runStreamingChatCompletion,
  type ChatCompletionRequest,
  type LlamaTimings,
  type RunNonStreamingChatCompletionOptions,
  type RunStreamingChatCompletionOptions,
  type StreamLatencyMetrics,
} from "../bench/benchClient.js";
import {
  prepareWorkloadPrompt,
  type WorkloadFetch,
  type WorkloadKind,
} from "../bench/workloadPrompt.js";
import {
  ensureRawTokenMaster,
  rawTokenPrefix,
  runStreamingRawCompletion,
  type RawTokenFetch,
  type RawTokenMasterRef,
} from "./rawTokenProtocol.js";

export interface BenchRunnerPayload {
  baseUrl: string;
  prompt: string;
  maxTokens: number;
  warmup?: boolean;
  warmupMaxTokens?: number;
  slotId?: number;
  seed?: number;
  reasoningOff?: boolean;
  timeoutMs?: number;
  workloadKind?: WorkloadKind;
  workloadMode?: "capacity-control" | "resident-context" | null;
  workloadTargetTokens?: number;
  rawTokenMasterTarget?: number;
  rawTokenMasterRef?: RawTokenMasterRef;
  residentContextResponse?: boolean;
  residentContextOutputTokens?: number;
  eraseBeforeMeasured?: boolean;
}

export interface ResidentContextResponseMetrics {
  ok: boolean;
  output_tokens: number;
  reused_tokens: number | null;
  recomputed_prefix_tokens: number | null;
  suffix_tokens: number | null;
  prompt_tokens: number | null;
  prompt_ms: number | null;
  prompt_tps: number | null;
  response_latency_ms: number | null;
  total_request_ms: number | null;
  error: string | null;
}

export interface BenchRunnerOutput {
  ok: boolean;
  status: number;
  total_request_ms: number;
  timings: LlamaTimings | null;
  ttfr_ms: number | null;
  e2e_ttft_ms: number | null;
  ttfh_ms: number | null;
  stream_open_ms: number | null;
  client_ttft_ms: number | null;
  e2e_first_reasoning_ms: number | null;
  e2e_first_content_ms: number | null;
  reasoning_delay_ms: number | null;
  e2e_latency_ms: number | null;
  server_prefill_ms: number | null;
  server_ttft_ms: number | null;
  tpot_ms: number | null;
  itl_p95_ms: number | null;
  delivery_gap_median_ms: number | null;
  delivery_gap_p95_ms: number | null;
  delivery_gap_max_ms: number | null;
  latency_total_request_ms: number | null;
  warmup_error?: string;
  workload_prepare_ms: number | null;
  workload_prompt_tokens: number | null;
  workload_target_error_tokens: number | null;
  resident_context_response: ResidentContextResponseMetrics | null;
  error?: string;
}

export interface BenchRunnerDeps {
  fetchImpl?: RunNonStreamingChatCompletionOptions["fetchImpl"];
  streamFetchImpl?: RunStreamingChatCompletionOptions["fetchImpl"];
  eraseSlot?: (baseUrl: string, slotId: number) => Promise<string | null>;
  nowMs?: () => number;
  workloadFetchImpl?: WorkloadFetch;
  rawTokenFetchImpl?: RawTokenFetch;
  onPhase?: (
    phase:
      | "warmup"
      | "cache_reset"
      | "kv_cache_fill"
      | "generation"
      | "resident_context_response"
  ) => void;
  onStreamEvent?: RunStreamingChatCompletionOptions["onStreamEvent"];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestFor(
  payload: BenchRunnerPayload,
  slotId: number,
  prompt: string,
  maxTokens: number,
  stream: boolean,
  cachePrompt: boolean,
): ChatCompletionRequest {
  return {
    ...buildChatCompletionRequest({
      prompt,
      maxTokens,
      stream,
      cachePrompt,
      reasoningMode: payload.reasoningOff ? "off" : "default",
      idSlot: slotId,
      seed: payload.seed ?? 42,
      ignoreEos: true,
    }),
    ...(stream ? { timings_per_token: true, return_progress: true } : {}),
  };
}

export async function runFromPayload(
  payload: BenchRunnerPayload,
  deps: BenchRunnerDeps = {},
): Promise<BenchRunnerOutput> {
  const nowMs = deps.nowMs ?? Date.now;
  const slotId = Math.max(0, Math.trunc(payload.slotId ?? 0));
  const prepareStarted = nowMs();

  let prepared: {
    kind: WorkloadKind;
    measuredPrompt: string;
    residentContextPrompt: string | null;
    targetTokens: number;
    actualTokens: number;
    targetErrorTokens: number;
    rawTokens: number[] | null;
  };
  try {
    if (
      payload.workloadMode === "capacity-control"
      || payload.workloadMode === "resident-context"
    ) {
      const target = Math.max(
        1,
        Math.trunc(payload.workloadTargetTokens ?? 0),
      );
      const masterTarget = Math.max(
        target,
        Math.trunc(payload.rawTokenMasterTarget ?? target),
      );
      const master = await ensureRawTokenMaster({
        baseUrl: payload.baseUrl,
        minimumTokens: masterTarget,
        cacheRef: payload.rawTokenMasterRef,
        fetchImpl: deps.rawTokenFetchImpl,
        timeoutMs: payload.timeoutMs,
      });
      prepared = {
        kind: "kv-cache-fill",
        measuredPrompt: "",
        residentContextPrompt: null,
        targetTokens: target,
        actualTokens: target,
        targetErrorTokens: 0,
        rawTokens: rawTokenPrefix(master, target),
      };
    } else {
      prepared = {
        ...(await prepareWorkloadPrompt({
          baseUrl: payload.baseUrl,
          basePrompt: payload.prompt,
          kind: payload.workloadKind,
          workloadTargetTokens: payload.workloadTargetTokens,
          fetchImpl: deps.workloadFetchImpl,
        })),
        rawTokens: null,
      };
    }
  } catch (error) {
    return failure(errorMessage(error));
  }
  const workloadPrepareMs = Math.max(0, nowMs() - prepareStarted);

  let warmupError: string | undefined;
  if (payload.warmup) {
    deps.onPhase?.("warmup");
    const warmup = await runNonStreamingChatCompletion({
      baseUrl: payload.baseUrl,
      request: requestFor(
        payload,
        slotId,
        payload.prompt,
        payload.warmupMaxTokens ?? 8,
        false,
        true,
      ),
      fetchImpl: deps.fetchImpl,
      nowMs: deps.nowMs,
      timeoutMs: payload.timeoutMs,
    });

    if (!warmup.ok) {
      warmupError = warmup.error ?? `HTTP ${warmup.status}`;
    }
  }

  if (payload.eraseBeforeMeasured !== false) {
    deps.onPhase?.("cache_reset");
    const resetError = await (deps.eraseSlot ?? eraseLlamaSlot)(
      payload.baseUrl,
      slotId,
    );
    if (resetError) {
      return {
        ...failure(`cache reset failed: ${resetError}`),
        status: 0,
        workload_prepare_ms: workloadPrepareMs,
        workload_prompt_tokens:
          prepared.kind === "baseline" ? null : prepared.actualTokens,
        workload_target_error_tokens:
          prepared.kind === "baseline" ? null : prepared.targetErrorTokens,
      };
    }
  }

  deps.onPhase?.(
    prepared.kind === "kv-cache-fill" ? "kv_cache_fill" : "generation",
  );
  let measuredResult: {
    ok: boolean;
    status: number;
    total_request_ms: number;
    error?: string;
  };
  let measuredTimings: LlamaTimings | null;
  let measuredLatency: StreamLatencyMetrics;
  if (prepared.rawTokens) {
    const rawResult = await runStreamingRawCompletion({
        baseUrl: payload.baseUrl,
        tokens: prepared.rawTokens,
        maxTokens: payload.maxTokens,
        slotId,
        seed: payload.seed ?? 42,
        fetchImpl: deps.rawTokenFetchImpl,
        nowMs: deps.nowMs,
        timeoutMs: payload.timeoutMs,
        onStreamEvent: (event) => {
          deps.onStreamEvent?.({
            at_ms: event.at_ms,
            index: event.index,
            kind:
              event.kind === "content"
                ? "answer"
                : event.kind,
            text: event.content,
            timings: event.timings,
            prompt_progress: event.prompt_progress,
          });
        },
      });
    measuredResult = rawResult;
    measuredTimings = rawResult.timings;
    measuredLatency = {
      ...rawResult.latency,
      timings: rawResult.timings,
    };
  } else {
    const chatResult = await runStreamingChatCompletion({
        baseUrl: payload.baseUrl,
        request: requestFor(
          payload,
          slotId,
          prepared.measuredPrompt,
          payload.maxTokens,
          true,
          prepared.kind === "kv-cache-fill",
        ),
        fetchImpl: deps.streamFetchImpl,
        nowMs: deps.nowMs,
        timeoutMs: payload.timeoutMs,
        onStreamEvent: deps.onStreamEvent,
      });
    measuredResult = chatResult;
    measuredTimings = chatResult.latency.timings;
    measuredLatency = chatResult.latency;
  }

  let residentContextResponse: ResidentContextResponseMetrics | null = null;
  if (
    measuredResult.ok
    && prepared.kind === "kv-cache-fill"
    && !payload.workloadMode
    && prepared.residentContextPrompt
    && payload.residentContextResponse !== false
  ) {
    const outputTokens = Math.max(
      1,
      Math.trunc(payload.residentContextOutputTokens ?? 8),
    );
    deps.onPhase?.("resident_context_response");
    const resident = await runStreamingChatCompletion({
      baseUrl: payload.baseUrl,
      request: requestFor(
        payload,
        slotId,
        prepared.residentContextPrompt,
        outputTokens,
        true,
        true,
      ),
      fetchImpl: deps.streamFetchImpl,
      nowMs: deps.nowMs,
      timeoutMs: payload.timeoutMs,
    });
    const timings = resident.latency.timings;
    const reusedTokens =
      typeof timings?.cache_n === "number" && Number.isFinite(timings.cache_n)
        ? timings.cache_n
        : null;
    const promptTokens =
      typeof timings?.prompt_n === "number" && Number.isFinite(timings.prompt_n)
        ? timings.prompt_n
        : null;
    const coldObservedPrefix =
      typeof measuredTimings?.prompt_n === "number"
      && Number.isFinite(measuredTimings.prompt_n)
        ? measuredTimings.prompt_n
        : null;
    const reconstructedPromptTokens =
      reusedTokens !== null && promptTokens !== null
        ? reusedTokens + promptTokens
        : null;
    const responseLatency = resident.latency.client_ttft_ms;
    const responseObserved = resident.ok && responseLatency !== null;
    residentContextResponse = {
      ok: responseObserved,
      output_tokens: outputTokens,
      reused_tokens: responseObserved ? reusedTokens : null,
      recomputed_prefix_tokens:
        !responseObserved
          || reusedTokens === null
          || coldObservedPrefix === null
          ? null
          : Math.max(0, coldObservedPrefix - reusedTokens),
      suffix_tokens:
        !responseObserved
          || reconstructedPromptTokens === null
          || coldObservedPrefix === null
          ? null
          : Math.max(0, reconstructedPromptTokens - coldObservedPrefix),
      prompt_tokens: responseObserved ? promptTokens : null,
      prompt_ms:
        responseObserved
          && typeof timings?.prompt_ms === "number"
          && Number.isFinite(timings.prompt_ms)
          ? timings.prompt_ms
          : null,
      prompt_tps:
        responseObserved
          && typeof timings?.prompt_per_second === "number"
          && Number.isFinite(timings.prompt_per_second)
          ? timings.prompt_per_second
          : null,
      response_latency_ms: responseObserved ? responseLatency : null,
      total_request_ms: responseObserved ? resident.total_request_ms : null,
      error: responseObserved
        ? null
        : resident.error ?? "first visible output was not observed",
    };
  }

  const latency = measuredResult.ok ? measuredLatency : null;
  return {
    ok: measuredResult.ok,
    status: measuredResult.status,
    total_request_ms: measuredResult.total_request_ms,
    timings: latency?.timings ?? null,
    ttfr_ms: latency?.ttfr_ms ?? null,
    e2e_ttft_ms: latency?.e2e_ttft_ms ?? null,
    ttfh_ms: latency?.ttfh_ms ?? null,
    stream_open_ms: latency?.stream_open_ms ?? null,
    client_ttft_ms: latency?.client_ttft_ms ?? null,
    e2e_first_reasoning_ms: latency?.e2e_first_reasoning_ms ?? null,
    e2e_first_content_ms: latency?.e2e_first_content_ms ?? null,
    reasoning_delay_ms: latency?.reasoning_delay_ms ?? null,
    e2e_latency_ms: latency?.e2e_latency_ms ?? null,
    server_prefill_ms: latency?.server_prefill_ms ?? null,
    server_ttft_ms: latency?.server_ttft_ms ?? null,
    tpot_ms: latency?.tpot_ms ?? null,
    itl_p95_ms: latency?.itl_p95_ms ?? null,
    delivery_gap_median_ms: latency?.delivery_gap_median_ms ?? null,
    delivery_gap_p95_ms: latency?.delivery_gap_p95_ms ?? null,
    delivery_gap_max_ms: latency?.delivery_gap_max_ms ?? null,
    workload_prepare_ms: workloadPrepareMs,
    workload_prompt_tokens:
      prepared.kind === "baseline" ? null : prepared.actualTokens,
    workload_target_error_tokens:
      prepared.kind === "baseline" ? null : prepared.targetErrorTokens,
    resident_context_response: residentContextResponse,
    // Legacy alias retained while existing result/report readers still carry
    // the old two-request field name. It now equals total_request_ms.
    latency_total_request_ms: measuredResult.total_request_ms,
    ...(warmupError ? { warmup_error: warmupError } : {}),
    ...(!measuredResult.ok
      ? { error: measuredResult.error ?? `HTTP ${measuredResult.status}` }
      : {}),
  };
}

function failure(error: string): BenchRunnerOutput {
  return {
    ok: false,
    status: 0,
    total_request_ms: 0,
    timings: null,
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
    latency_total_request_ms: null,
    workload_prepare_ms: null,
    workload_prompt_tokens: null,
    workload_target_error_tokens: null,
    resident_context_response: null,
    error,
  };
}
