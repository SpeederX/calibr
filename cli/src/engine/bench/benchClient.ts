export interface ChatCompletionRequestOptions {
  prompt: string;
  maxTokens: number;
  stream?: boolean;
  cachePrompt?: boolean;
  reasoningMode?: "off" | "default";
  temperature?: number;
  seed?: number;
  ignoreEos?: boolean;
  idSlot?: number;
}

export interface ChatCompletionRequest {
  messages: Array<{ role: "user"; content: string }>;
  max_tokens: number;
  temperature: number;
  stream: boolean;
  cache_prompt: boolean;
  enable_thinking?: boolean;
  timings_per_token?: boolean;
  return_progress?: boolean;
  seed?: number;
  ignore_eos?: boolean;
  id_slot?: number;
}

export interface LlamaTimings {
  prompt_n?: number | null;
  prompt_per_second?: number | null;
  prompt_ms?: number | null;
  predicted_n?: number | null;
  predicted_per_second?: number | null;
  predicted_ms?: number | null;
  cache_n?: number | null;
}

export interface BenchTimingMetrics {
  prompt_n: number | null;
  prompt_tps: number | null;
  prompt_ms: number | null;
  eval_n: number | null;
  eval_tps: number | null;
}

export interface TimedStreamChunk {
  atMs: number;
  text: string;
}

export interface StreamLatencyMetrics {
  ttfh_ms: number | null;
  stream_open_ms: number | null;
  ttfr_ms: number | null;
  client_ttft_ms: number | null;
  e2e_ttft_ms: number | null;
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
  response_chunk_count: number;
  content_chunk_count: number;
  timings: LlamaTimings | null;
}

export interface NonStreamingChatCompletionResult {
  ok: boolean;
  status: number;
  total_request_ms: number;
  body: unknown | null;
  timings: LlamaTimings | null;
  metrics: BenchTimingMetrics;
  error?: string;
}

interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

interface PostRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

type FetchLike = (
  url: string,
  init: PostRequestInit,
) => Promise<FetchResponseLike>;

export interface RunNonStreamingChatCompletionOptions {
  baseUrl: string;
  request: ChatCompletionRequest;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  timeoutMs?: number;
}

type ParsedSseData =
  | { kind: "done" }
  | { kind: "json"; value: unknown }
  | { kind: "text"; value: string };

export interface PromptProgress {
  total?: number | null;
  cache?: number | null;
  processed?: number | null;
  time_ms?: number | null;
}

export interface StreamTelemetryEvent {
  at_ms: number;
  index: number;
  kind: "stream_open" | "prefill" | "reasoning" | "answer";
  text?: string;
  timings?: LlamaTimings | null;
  prompt_progress?: PromptProgress | null;
  delivery_gap_ms?: number | null;
}

export interface StreamingChatCompletionResult {
  ok: boolean;
  status: number;
  total_request_ms: number;
  content: string;
  latency: StreamLatencyMetrics;
  metrics: BenchTimingMetrics;
  error?: string;
}

// A streamed body is either an async iterable (Node fetch and test generators)
// or a browser-style ReadableStream exposing getReader().
type StreamPart = Uint8Array | string;
type StreamReader = {
  read(): Promise<{ value?: StreamPart; done: boolean }>;
};
type StreamBody = AsyncIterable<StreamPart> | { getReader(): StreamReader };

interface StreamFetchResponseLike {
  ok: boolean;
  status: number;
  body?: StreamBody | null;
  text?(): Promise<string>;
}

type StreamFetchLike = (
  url: string,
  init: PostRequestInit,
) => Promise<StreamFetchResponseLike>;

export interface RunStreamingChatCompletionOptions {
  baseUrl: string;
  request: ChatCompletionRequest;
  fetchImpl?: StreamFetchLike;
  nowMs?: () => number;
  timeoutMs?: number;
  onStreamEvent?: (event: StreamTelemetryEvent) => void;
  deferEventProcessing?: boolean;
}

interface RequestDeadline {
  signal?: AbortSignal;
  clear(): void;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function completionUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/v1/chat/completions`;
}

// The same deadline object is shared by each runner's fetch call. Callers clear
// it in finally so completed requests never leave a dangling timer.
function makeRequestDeadline(timeoutMs?: number): RequestDeadline {
  if (
    timeoutMs === undefined ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    typeof AbortController === "undefined"
  ) {
    return { clear: () => undefined };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function responseText(response: {
  text?(): Promise<string>;
}): Promise<string> {
  if (!response.text) return "";
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function defaultFetch<T>(): T | undefined {
  return globalThis.fetch as unknown as T | undefined;
}

export async function eraseLlamaSlot(
  baseUrl: string,
  slotId = 0,
): Promise<string | null> {
  try {
    const response = await fetch(
      `${normalizeBaseUrl(baseUrl)}/slots/${Math.max(0, Math.trunc(slotId))}?action=erase`,
      { method: "POST" },
    );
    return response.ok
      ? null
      : `HTTP ${response.status}: ${await response.text()}`;
  } catch (error) {
    return errorMessage(error);
  }
}

export function buildChatCompletionRequest(
  options: ChatCompletionRequestOptions,
): ChatCompletionRequest {
  const request: ChatCompletionRequest = {
    messages: [{ role: "user", content: options.prompt }],
    max_tokens: options.maxTokens,
    temperature: options.temperature ?? 0,
    stream: options.stream ?? false,
    cache_prompt: options.cachePrompt ?? false,
  };

  if (options.reasoningMode === "off") request.enable_thinking = false;
  if (options.seed !== undefined) request.seed = options.seed;
  if (options.ignoreEos !== undefined) request.ignore_eos = options.ignoreEos;
  if (options.idSlot !== undefined) request.id_slot = options.idSlot;
  return request;
}

export function metricsFromLlamaTimings(
  timings: LlamaTimings | null | undefined,
): BenchTimingMetrics {
  const promptN = finiteNumber(timings?.prompt_n);
  const promptPerSecond = finiteNumber(timings?.prompt_per_second);
  const promptMs = finiteNumber(timings?.prompt_ms);
  const predictedN = finiteNumber(timings?.predicted_n);
  const predictedPerSecond = finiteNumber(timings?.predicted_per_second);
  const predictedMs = finiteNumber(timings?.predicted_ms);

  return {
    prompt_n: promptN,
    prompt_tps: promptPerSecond === null ? null : round(promptPerSecond, 2),
    prompt_ms: promptMs === null ? null : round(promptMs, 2),
    eval_n: predictedN,
    // llama.cpp can report sentinel-level throughput when a response emits too
    // few tokens to time. Mirror the PowerShell guard before reporting it.
    eval_tps:
      predictedN !== null &&
      predictedN >= 2 &&
      predictedMs !== null &&
      predictedMs > 0 &&
      predictedPerSecond !== null
        ? round(predictedPerSecond, 2)
        : null,
  };
}

export function parseSseDataLines(text: string): ParsedSseData[] {
  const events: ParsedSseData[] = [];

  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;

    const data = line.slice("data:".length).trim();
    if (!data) continue;
    if (data === "[DONE]") {
      events.push({ kind: "done" });
      continue;
    }

    try {
      events.push({ kind: "json", value: JSON.parse(data) });
    } catch {
      events.push({ kind: "text", value: data });
    }
  }

  return events;
}

function extractChoiceText(choice: Record<string, unknown>): string {
  const delta = isRecord(choice.delta) ? choice.delta : null;
  const message = isRecord(choice.message) ? choice.message : null;

  if (typeof delta?.content === "string") return delta.content;
  if (typeof delta?.reasoning_content === "string") {
    return delta.reasoning_content;
  }
  if (typeof message?.content === "string") return message.content;
  if (typeof message?.reasoning_content === "string") {
    return message.reasoning_content;
  }
  if (typeof choice.text === "string") return choice.text;
  if (typeof choice.reasoning_content === "string") {
    return choice.reasoning_content;
  }
  return "";
}

function extractContentDelta(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.choices)) return "";

  let output = "";
  for (const choice of value.choices) {
    if (isRecord(choice)) output += extractChoiceText(choice);
  }
  return output;
}

function extractTimings(value: unknown): LlamaTimings | null {
  if (!isRecord(value) || !isRecord(value.timings)) return null;
  return value.timings as LlamaTimings;
}

function extractPromptProgress(value: unknown): PromptProgress | null {
  if (!isRecord(value) || !isRecord(value.prompt_progress)) return null;
  return value.prompt_progress as PromptProgress;
}

function extractTextDeltas(value: unknown): {
  reasoning: string;
  content: string;
} {
  if (!isRecord(value) || !Array.isArray(value.choices)) {
    return { reasoning: "", content: "" };
  }

  let reasoning = "";
  let content = "";
  for (const choice of value.choices) {
    if (!isRecord(choice) || !isRecord(choice.delta)) continue;
    if (typeof choice.delta.reasoning_content === "string") {
      reasoning += choice.delta.reasoning_content;
    }
    if (typeof choice.delta.content === "string") {
      content += choice.delta.content;
    }
  }
  return { reasoning, content };
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1),
  );
  return sorted[index];
}

function firstEventTimestamp(
  events: StreamTelemetryEvent[],
  kind: StreamTelemetryEvent["kind"],
): number | null {
  return events.find((event) => event.kind === kind)?.at_ms ?? null;
}

function tokenIntervals(events: StreamTelemetryEvent[]): number[] {
  const intervals: number[] = [];
  for (let index = 1; index < events.length; index += 1) {
    const previous = events[index - 1].timings;
    const current = events[index].timings;
    const previousN = finiteNumber(previous?.predicted_n) ?? 0;
    const currentN = finiteNumber(current?.predicted_n) ?? 0;
    const previousMs = finiteNumber(previous?.predicted_ms) ?? 0;
    const currentMs = finiteNumber(current?.predicted_ms) ?? 0;
    const deltaN = currentN - previousN;
    const deltaMs = currentMs - previousMs;

    if (deltaN > 0 && deltaMs >= 0) intervals.push(deltaMs / deltaN);
  }
  return intervals;
}

function deriveStreamMetrics(
  events: StreamTelemetryEvent[],
  ttfhMs: number | null,
  totalMs: number,
  timings: LlamaTimings | null,
): StreamLatencyMetrics {
  const streamOpenAt = firstEventTimestamp(events, "stream_open");
  const reasoningAt = firstEventTimestamp(events, "reasoning");
  const contentAt = firstEventTimestamp(events, "answer");
  const firstOutputAt =
    [reasoningAt, contentAt]
      .filter((value): value is number => value !== null)
      .sort((left, right) => left - right)[0] ?? null;

  const timedEvents = events.filter(
    (event) =>
      finiteNumber(event.timings?.predicted_n) !== null &&
      finiteNumber(event.timings?.predicted_ms) !== null,
  );
  const firstToken = timedEvents.find(
    (event) => finiteNumber(event.timings?.predicted_n) === 1,
  );
  const lastToken = timedEvents.at(-1);
  const firstN = finiteNumber(firstToken?.timings?.predicted_n) ?? 0;
  const firstMs = finiteNumber(firstToken?.timings?.predicted_ms) ?? 0;
  const lastN = finiteNumber(lastToken?.timings?.predicted_n) ?? 0;
  const lastMs = finiteNumber(lastToken?.timings?.predicted_ms) ?? 0;

  const intervals = tokenIntervals(timedEvents);
  const deliveryGaps = events
    .filter((event) => event.kind === "reasoning" || event.kind === "answer")
    .map((event) => event.delivery_gap_ms)
    .filter(
      (value): value is number =>
        value !== null && value !== undefined && Number.isFinite(value),
    );

  const prefillMs =
    finiteNumber(firstToken?.timings?.prompt_ms) ??
    finiteNumber(timings?.prompt_ms);
  const intervalP95 = percentile(intervals, 0.95);
  const gapMedian = percentile(deliveryGaps, 0.5);
  const gapP95 = percentile(deliveryGaps, 0.95);

  return {
    ttfh_ms: ttfhMs,
    stream_open_ms: streamOpenAt,
    ttfr_ms: streamOpenAt,
    client_ttft_ms: firstOutputAt,
    e2e_ttft_ms: firstOutputAt,
    e2e_first_reasoning_ms: reasoningAt,
    e2e_first_content_ms: contentAt,
    reasoning_delay_ms:
      reasoningAt !== null && contentAt !== null
        ? round(contentAt - reasoningAt, 2)
        : null,
    e2e_latency_ms: totalMs,
    server_prefill_ms: prefillMs === null ? null : round(prefillMs, 2),
    server_ttft_ms:
      firstToken && prefillMs !== null ? round(prefillMs + firstMs, 2) : null,
    tpot_ms:
      lastN > firstN ? round((lastMs - firstMs) / (lastN - firstN), 3) : null,
    itl_p95_ms: intervalP95 === null ? null : round(intervalP95, 3),
    delivery_gap_median_ms: gapMedian === null ? null : round(gapMedian, 2),
    delivery_gap_p95_ms: gapP95 === null ? null : round(gapP95, 2),
    delivery_gap_max_ms:
      deliveryGaps.length > 0 ? round(Math.max(...deliveryGaps), 2) : null,
    response_chunk_count: events.length,
    content_chunk_count: events.filter(
      (event) => event.kind === "reasoning" || event.kind === "answer",
    ).length,
    timings,
  };
}

export async function runNonStreamingChatCompletion(
  options: RunNonStreamingChatCompletionOptions,
): Promise<NonStreamingChatCompletionResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch<FetchLike>();
  if (!fetchImpl) throw new Error("fetch is not available in this runtime");

  const nowMs = options.nowMs ?? Date.now;
  const started = nowMs();
  const deadline = makeRequestDeadline(options.timeoutMs);

  try {
    const response = await fetchImpl(completionUrl(options.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...options.request, stream: false }),
      ...(deadline.signal ? { signal: deadline.signal } : {}),
    });
    const totalMs = round(nowMs() - started, 2);

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        total_request_ms: totalMs,
        body: null,
        timings: null,
        metrics: metricsFromLlamaTimings(null),
        error: (await responseText(response)) || `HTTP ${response.status}`,
      };
    }

    const body = await response.json();
    const timings = extractTimings(body);
    return {
      ok: true,
      status: response.status,
      total_request_ms: totalMs,
      body,
      timings,
      metrics: metricsFromLlamaTimings(timings),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      total_request_ms: round(nowMs() - started, 2),
      body: null,
      timings: null,
      metrics: metricsFromLlamaTimings(null),
      error: errorMessage(error),
    };
  } finally {
    deadline.clear();
  }
}

export function analyzeChatCompletionStream(
  chunks: TimedStreamChunk[],
  startMs = 0,
): StreamLatencyMetrics {
  let firstResponseAt: number | null = null;
  let firstContentAt: number | null = null;
  let responseChunkCount = 0;
  let contentChunkCount = 0;
  let timings: LlamaTimings | null = null;

  for (const chunk of chunks) {
    for (const event of parseSseDataLines(chunk.text)) {
      if (event.kind === "done") continue;
      responseChunkCount += 1;
      firstResponseAt ??= chunk.atMs;

      if (event.kind !== "json") continue;
      if (extractContentDelta(event.value).length > 0) {
        contentChunkCount += 1;
        firstContentAt ??= chunk.atMs;
      }
      timings = extractTimings(event.value) ?? timings;
    }
  }

  const firstResponseMs =
    firstResponseAt === null ? null : round(firstResponseAt - startMs, 2);
  const firstContentMs =
    firstContentAt === null ? null : round(firstContentAt - startMs, 2);

  return {
    ttfh_ms: null,
    stream_open_ms: firstResponseMs,
    ttfr_ms: firstResponseMs,
    client_ttft_ms: firstContentMs,
    e2e_ttft_ms: firstContentMs,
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
    response_chunk_count: responseChunkCount,
    content_chunk_count: contentChunkCount,
    timings,
  };
}

function emptyLatency(): StreamLatencyMetrics {
  return {
    ttfh_ms: null,
    stream_open_ms: null,
    ttfr_ms: null,
    client_ttft_ms: null,
    e2e_ttft_ms: null,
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
    response_chunk_count: 0,
    content_chunk_count: 0,
    timings: null,
  };
}

async function* readStreamParts(body: StreamBody): AsyncGenerator<StreamPart> {
  const asyncIterable = body as {
    [Symbol.asyncIterator]?: () => AsyncIterator<StreamPart>;
  };
  if (typeof asyncIterable[Symbol.asyncIterator] === "function") {
    for await (const part of body as AsyncIterable<StreamPart>) yield part;
    return;
  }

  const reader = (body as { getReader?: () => StreamReader }).getReader?.();
  if (!reader) return;

  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    if (value !== undefined) yield value;
  }
}

function decodeStreamPart(
  part: StreamPart,
  decoder: TextDecoder | null,
): string {
  if (typeof part === "string") return part;
  return decoder ? decoder.decode(part, { stream: true }) : "";
}

function collectStreamContent(chunks: TimedStreamChunk[]): string {
  let content = "";
  for (const chunk of chunks) {
    for (const event of parseSseDataLines(chunk.text)) {
      if (event.kind === "json") content += extractContentDelta(event.value);
    }
  }
  return content;
}

export async function runStreamingChatCompletion(
  options: RunStreamingChatCompletionOptions,
): Promise<StreamingChatCompletionResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch<StreamFetchLike>();
  if (!fetchImpl) throw new Error("fetch is not available in this runtime");

  const nowMs = options.nowMs ?? Date.now;
  const started = nowMs();
  const deadline = makeRequestDeadline(options.timeoutMs);

  const fail = (
    status: number,
    error: string,
  ): StreamingChatCompletionResult => ({
    ok: false,
    status,
    total_request_ms: round(nowMs() - started, 2),
    content: "",
    latency: emptyLatency(),
    metrics: metricsFromLlamaTimings(null),
    error,
  });

  try {
    const response = await fetchImpl(completionUrl(options.baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({ ...options.request, stream: true }),
      ...(deadline.signal ? { signal: deadline.signal } : {}),
    });
    const ttfhMs = round(nowMs() - started, 2);

    if (!response.ok) {
      return fail(
        response.status,
        (await responseText(response)) || `HTTP ${response.status}`,
      );
    }
    if (!response.body) {
      return fail(response.status, "response had no readable stream body");
    }

    // Timestamp each parsed part as it lands. SSE data lines can be split
    // across transport chunks, so keep the unfinished line in `buffer`.
    const decoder =
      typeof TextDecoder === "undefined" ? null : new TextDecoder();
    const chunks: TimedStreamChunk[] = [];
    const telemetryEvents: StreamTelemetryEvent[] = [];
    let buffer = "";
    let eventIndex = 0;
    let streamOpened = false;
    let lastTextAt: number | null = null;

    const emitTelemetry = (event: StreamTelemetryEvent): void => {
      telemetryEvents.push(event);
      options.onStreamEvent?.(event);
    };

    const processEvents = (text: string, atMs: number): void => {
      for (const parsed of parseSseDataLines(text)) {
        if (parsed.kind !== "json") continue;

        if (!streamOpened) {
          streamOpened = true;
          emitTelemetry({
            at_ms: atMs,
            index: eventIndex++,
            kind: "stream_open",
          });
        }

        const timings = extractTimings(parsed.value);
        const promptProgress = extractPromptProgress(parsed.value);
        if (promptProgress) {
          emitTelemetry({
            at_ms: atMs,
            index: eventIndex++,
            kind: "prefill",
            timings,
            prompt_progress: promptProgress,
          });
        }

        const deltas = extractTextDeltas(parsed.value);
        for (const [kind, textDelta] of [
          ["reasoning", deltas.reasoning],
          ["answer", deltas.content],
        ] as const) {
          if (!textDelta) continue;

          const deliveryGapMs =
            lastTextAt === null ? null : round(atMs - lastTextAt, 2);
          lastTextAt = atMs;
          emitTelemetry({
            at_ms: atMs,
            index: eventIndex++,
            kind,
            text: textDelta,
            timings,
            delivery_gap_ms: deliveryGapMs,
          });
        }
      }
    };

    const recordChunk = (text: string, atMs: number): void => {
      if (!text) return;
      chunks.push({ atMs, text });
      if (!options.deferEventProcessing) processEvents(text, atMs);
    };

    for await (const part of readStreamParts(response.body)) {
      buffer += decodeStreamPart(part, decoder);
      const newlineAt = buffer.lastIndexOf("\n");
      if (newlineAt === -1) continue;

      const atMs = round(nowMs() - started, 2);
      recordChunk(buffer.slice(0, newlineAt + 1), atMs);
      buffer = buffer.slice(newlineAt + 1);
    }

    if (decoder) buffer += decoder.decode();
    if (buffer.length > 0) {
      recordChunk(buffer, round(nowMs() - started, 2));
    }

    if (options.deferEventProcessing) {
      for (const chunk of chunks) processEvents(chunk.text, chunk.atMs);
    }

    const totalMs = round(nowMs() - started, 2);
    const analyzed = analyzeChatCompletionStream(chunks, 0);
    const latency = deriveStreamMetrics(
      telemetryEvents,
      ttfhMs,
      totalMs,
      analyzed.timings,
    );

    return {
      ok: true,
      status: response.status,
      total_request_ms: totalMs,
      content: collectStreamContent(chunks),
      latency,
      metrics: metricsFromLlamaTimings(latency.timings),
    };
  } catch (error) {
    return fail(0, errorMessage(error));
  } finally {
    deadline.clear();
  }
}
