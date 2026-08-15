/**
 * Raw-token protocol for llama.cpp's `/tokenize` and `/completion` endpoints.
 *
 * A single deterministic token master is sliced for every checkpoint. This
 * makes every shorter workload a literal token-id prefix of every longer one.
 * Cache expansion is fail-closed: a tokenizer must reproduce the already
 * cached prefix exactly before the mutable reference is replaced.
 */

export interface RawTokenMaster {
  tokens: number[];
  source_record_count: number;
  source_character_count: number;
  tokenized_token_count: number;
}

export interface RawTokenMasterRef {
  current?: RawTokenMaster | null;
}

export interface RawLlamaTimings {
  cache_n?: number | null;
  prompt_n?: number | null;
  prompt_ms?: number | null;
  prompt_per_second?: number | null;
  predicted_n?: number | null;
  predicted_ms?: number | null;
  predicted_per_second?: number | null;
  [key: string]: unknown;
}

export interface RawPromptProgress {
  total?: number | null;
  cache?: number | null;
  processed?: number | null;
  time_ms?: number | null;
  [key: string]: unknown;
}

export interface RawCompletionRequest {
  prompt: number[];
  n_predict: number;
  temperature: 0;
  stream: true;
  cache_prompt: true;
  id_slot: number;
  seed: number;
  ignore_eos: true;
  timings_per_token: true;
  return_progress: true;
}

export interface RawCompletionMetrics {
  cache_n: number | null;
  prompt_n: number | null;
  prompt_tps: number | null;
  prompt_ms: number | null;
  eval_n: number | null;
  eval_tps: number | null;
}

/**
 * Minimal latency contract for the raw endpoint.
 *
 * Client clocks describe transport-visible events. Server clocks are derived
 * only when llama.cpp supplies the corresponding final/decode timings; no
 * client-clock estimate is substituted for a missing server value.
 */
export interface RawCompletionLatency {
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
  response_frame_count: number;
  content_frame_count: number;
  timings: RawLlamaTimings | null;
}

export interface RawCompletionStreamEvent {
  at_ms: number;
  index: number;
  kind: "stream_open" | "prompt_progress" | "content";
  content?: string;
  timings?: RawLlamaTimings | null;
  prompt_progress?: RawPromptProgress | null;
}

export interface RawStreamingCompletionResult {
  ok: boolean;
  status: number;
  total_request_ms: number;
  content: string;
  generated_token_ids: number[];
  tokens_cached: number | null;
  tokens_evaluated: number | null;
  timings: RawLlamaTimings | null;
  metrics: RawCompletionMetrics;
  latency: RawCompletionLatency;
  error?: string;
}

type StreamPart = Uint8Array | string;
type StreamReader = {
  read(): Promise<{ value?: StreamPart; done: boolean }>;
};
type StreamBody = AsyncIterable<StreamPart> | { getReader(): StreamReader };

export interface RawTokenFetchResponse {
  ok: boolean;
  status: number;
  body?: StreamBody | null;
  json?(): Promise<unknown>;
  text?(): Promise<string>;
}

interface RawTokenRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

export type RawTokenFetch = (
  url: string,
  init: RawTokenRequestInit,
) => Promise<RawTokenFetchResponse>;

export interface EnsureRawTokenMasterOptions {
  baseUrl: string;
  minimumTokens: number;
  cacheRef?: RawTokenMasterRef;
  fetchImpl?: RawTokenFetch;
  timeoutMs?: number;
}

export interface RunStreamingRawCompletionOptions {
  baseUrl: string;
  tokens: readonly number[];
  maxTokens: number;
  slotId?: number;
  seed?: number;
  timeoutMs?: number;
  onStreamEvent?: (event: RawCompletionStreamEvent) => void;
  fetchImpl?: RawTokenFetch;
  nowMs?: () => number;
}

export type RawCompletionSseData =
  | { kind: "done" }
  | { kind: "json"; value: unknown };

const SOURCE_HEADER =
  "calibr deterministic raw-token workload. Retain the ordered records below.\n";
const SOURCE_RECORD =
  "record 0123456789 alpha beta gamma delta epsilon: local inference prompt processing and cache calibration.\n";
const INITIAL_RECORDS = 64;
const ESTIMATED_TOKENS_PER_RECORD_FLOOR = 8;
const MAX_EXPANSION_STEPS = 24;
const MAX_SOURCE_RECORDS = 2 ** 24;

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function defaultFetch(): RawTokenFetch {
  const fetchImpl = globalThis.fetch as unknown as RawTokenFetch | undefined;
  if (!fetchImpl) throw new Error("fetch is not available in this runtime");
  return fetchImpl;
}

function normalizePositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

function normalizeTokenIds(
  value: unknown,
  label = "token sequence",
): number[] {
  if (!Array.isArray(value)) throw new Error(`${label} is not an array`);
  const tokens = value.map((token) => Number(token));
  if (
    !tokens.every(
      (token) => Number.isSafeInteger(token) && token >= 0,
    )
  ) {
    throw new Error(`${label} contains an invalid token id`);
  }
  return tokens;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

interface RequestDeadline {
  signal?: AbortSignal;
  clear(): void;
}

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

async function responseText(response: RawTokenFetchResponse): Promise<string> {
  if (!response.text) return "";
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function hasLiteralPrefix(
  candidate: readonly number[],
  prefix: readonly number[],
): boolean {
  if (candidate.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (candidate[index] !== prefix[index]) return false;
  }
  return true;
}

export function buildDeterministicRawTokenSource(
  recordCount: number,
): string {
  if (!Number.isSafeInteger(recordCount) || recordCount < 0) {
    throw new Error("recordCount must be a non-negative safe integer");
  }
  return SOURCE_HEADER + SOURCE_RECORD.repeat(recordCount);
}

async function tokenizeRawSource(
  baseUrl: string,
  content: string,
  fetchImpl: RawTokenFetch,
  timeoutMs?: number,
): Promise<number[]> {
  const deadline = makeRequestDeadline(timeoutMs);
  try {
    const response = await fetchImpl(
      `${normalizeBaseUrl(baseUrl)}/tokenize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content,
          add_special: true,
          parse_special: true,
        }),
        ...(deadline.signal ? { signal: deadline.signal } : {}),
      },
    );

    if (!response.ok) {
      const detail = await responseText(response);
      throw new Error(
        `/tokenize HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (!response.json) {
      throw new Error("/tokenize response has no JSON reader");
    }

    const body = await response.json();
    const record = isRecord(body) ? body : null;
    return normalizeTokenIds(
      record?.tokens,
      "/tokenize response tokens",
    );
  } finally {
    deadline.clear();
  }
}

/**
 * Returns a cached token master containing at least `minimumTokens` entries.
 * The stored sequence is exactly the longest requested prefix, while
 * `tokenized_token_count` records how much tokenizer headroom was observed.
 */
export async function ensureRawTokenMaster(
  options: EnsureRawTokenMasterOptions,
): Promise<RawTokenMaster> {
  const minimumTokens = normalizePositiveInteger(
    options.minimumTokens,
    "minimumTokens",
  );
  const cached = options.cacheRef?.current ?? null;
  if (cached && cached.tokens.length >= minimumTokens) return cached;

  const fetchImpl = options.fetchImpl ?? defaultFetch();
  const estimatedRecords = Math.max(
    INITIAL_RECORDS,
    Math.ceil(minimumTokens / ESTIMATED_TOKENS_PER_RECORD_FLOOR),
  );
  let recordCount = Math.max(
    estimatedRecords,
    cached ? cached.source_record_count * 2 : 0,
  );

  for (let step = 0; step <= MAX_EXPANSION_STEPS; step += 1) {
    if (recordCount > MAX_SOURCE_RECORDS) break;

    const content = buildDeterministicRawTokenSource(recordCount);
    const candidate = await tokenizeRawSource(
      options.baseUrl,
      content,
      fetchImpl,
      options.timeoutMs,
    );

    if (cached && !hasLiteralPrefix(candidate, cached.tokens)) {
      throw new Error(
        "/tokenize expansion changed the cached literal token prefix",
      );
    }

    if (candidate.length >= minimumTokens) {
      const master: RawTokenMaster = {
        tokens: candidate.slice(0, minimumTokens),
        source_record_count: recordCount,
        source_character_count: content.length,
        tokenized_token_count: candidate.length,
      };
      if (options.cacheRef) options.cacheRef.current = master;
      return master;
    }

    if (recordCount === MAX_SOURCE_RECORDS) break;
    recordCount = Math.min(MAX_SOURCE_RECORDS, recordCount * 2);
  }

  throw new Error(
    `deterministic /tokenize source could not produce ${minimumTokens} tokens within ${MAX_SOURCE_RECORDS} records`,
  );
}

export function rawTokenPrefix(
  master: RawTokenMaster | readonly number[],
  tokenCount: number,
): number[] {
  const normalizedCount = normalizePositiveInteger(tokenCount, "tokenCount");
  const tokens = Array.isArray(master)
    ? master
    : (master as RawTokenMaster).tokens;
  if (tokens.length < normalizedCount) {
    throw new Error(
      `raw token master contains ${tokens.length} tokens; ${normalizedCount} requested`,
    );
  }
  return tokens.slice(0, normalizedCount);
}

export function buildRawCompletionRequest(options: {
  tokens: readonly number[];
  maxTokens: number;
  slotId?: number;
  seed?: number;
}): RawCompletionRequest {
  const prompt = normalizeTokenIds(options.tokens, "raw completion prompt");
  if (prompt.length === 0) {
    throw new Error("raw completion prompt must contain at least one token");
  }

  const maxTokens = normalizePositiveInteger(options.maxTokens, "maxTokens");
  const slotId = options.slotId ?? 0;
  const seed = options.seed ?? 42;
  if (!Number.isSafeInteger(slotId) || slotId < 0) {
    throw new Error("slotId must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(seed)) {
    throw new Error("seed must be a safe integer");
  }

  return {
    prompt,
    n_predict: maxTokens,
    temperature: 0,
    stream: true,
    cache_prompt: true,
    id_slot: slotId,
    seed,
    ignore_eos: true,
    timings_per_token: true,
    return_progress: true,
  };
}

export function parseRawCompletionSseDataLines(
  text: string,
): RawCompletionSseData[] {
  const events: RawCompletionSseData[] = [];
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
      throw new Error(`invalid /completion SSE JSON: ${data.slice(0, 500)}`);
    }
  }
  return events;
}

function extractTimings(value: unknown): RawLlamaTimings | null {
  if (!isRecord(value) || !isRecord(value.timings)) return null;
  return value.timings as RawLlamaTimings;
}

function extractPromptProgress(value: unknown): RawPromptProgress | null {
  if (!isRecord(value) || !isRecord(value.prompt_progress)) return null;
  return value.prompt_progress as RawPromptProgress;
}

function metricsFromTimings(
  timings: RawLlamaTimings | null,
): RawCompletionMetrics {
  const cacheN = finiteNumber(timings?.cache_n);
  const promptN = finiteNumber(timings?.prompt_n);
  const promptMs = finiteNumber(timings?.prompt_ms);
  const promptTps = finiteNumber(timings?.prompt_per_second);
  const predictedN = finiteNumber(timings?.predicted_n);
  const predictedMs = finiteNumber(timings?.predicted_ms);
  const predictedTps = finiteNumber(timings?.predicted_per_second);
  return {
    cache_n: cacheN,
    prompt_n: promptN,
    prompt_tps: promptTps === null ? null : round(promptTps, 2),
    prompt_ms: promptMs === null ? null : round(promptMs, 2),
    eval_n: predictedN,
    eval_tps:
      predictedN !== null &&
      predictedN >= 2 &&
      predictedMs !== null &&
      predictedMs > 0 &&
      predictedTps !== null
        ? round(predictedTps, 2)
        : null,
  };
}

function emptyLatency(): RawCompletionLatency {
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
    response_frame_count: 0,
    content_frame_count: 0,
    timings: null,
  };
}

async function* readStreamParts(body: StreamBody): AsyncGenerator<StreamPart> {
  const iterable = body as {
    [Symbol.asyncIterator]?: () => AsyncIterator<StreamPart>;
  };
  if (typeof iterable[Symbol.asyncIterator] === "function") {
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

export async function runStreamingRawCompletion(
  options: RunStreamingRawCompletionOptions,
): Promise<RawStreamingCompletionResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch();
  const nowMs = options.nowMs ?? Date.now;
  const started = nowMs();
  const request = buildRawCompletionRequest(options);
  const deadline = makeRequestDeadline(options.timeoutMs);
  let responseStatus = 0;

  const fail = (error: string): RawStreamingCompletionResult => ({
    ok: false,
    status: responseStatus,
    total_request_ms: round(nowMs() - started, 2),
    content: "",
    generated_token_ids: [],
    tokens_cached: null,
    tokens_evaluated: null,
    timings: null,
    metrics: metricsFromTimings(null),
    latency: emptyLatency(),
    error,
  });

  try {
    const response = await fetchImpl(
      `${normalizeBaseUrl(options.baseUrl)}/completion`,
      {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
        ...(deadline.signal ? { signal: deadline.signal } : {}),
      },
    );
    responseStatus = response.status;
    const ttfhMs = round(nowMs() - started, 2);

    if (!response.ok) {
      return fail(
        (await responseText(response)) || `HTTP ${response.status}`,
      );
    }
    if (!response.body) {
      return fail("response had no readable stream body");
    }

    const decoder =
      typeof TextDecoder === "undefined" ? null : new TextDecoder();
    const telemetry: RawCompletionStreamEvent[] = [];
    const decodeTimingSamples: RawLlamaTimings[] = [];
    const generatedTokenIds: number[] = [];
    let buffer = "";
    let content = "";
    let finalTimings: RawLlamaTimings | null = null;
    let tokensCached: number | null = null;
    let tokensEvaluated: number | null = null;
    let eventIndex = 0;
    let responseFrameCount = 0;
    let contentFrameCount = 0;
    let streamOpenMs: number | null = null;
    let clientTtftMs: number | null = null;
    let completionMarkerObserved = false;

    const emit = (event: RawCompletionStreamEvent): void => {
      telemetry.push(event);
      options.onStreamEvent?.(event);
    };

    const processText = (text: string, atMs: number): void => {
      for (const parsed of parseRawCompletionSseDataLines(text)) {
        if (parsed.kind === "done") {
          completionMarkerObserved = true;
          continue;
        }
        responseFrameCount += 1;
        if (streamOpenMs === null) {
          streamOpenMs = atMs;
          emit({
            at_ms: atMs,
            index: eventIndex++,
            kind: "stream_open",
          });
        }

        const value = isRecord(parsed.value) ? parsed.value : null;
        // llama.cpp completion streams can terminate with either the common
        // `[DONE]` sentinel or a final JSON frame carrying `stop: true`.
        if (value?.stop === true) completionMarkerObserved = true;
        const timings = extractTimings(value);
        const progress = extractPromptProgress(value);
        if (progress) {
          emit({
            at_ms: atMs,
            index: eventIndex++,
            kind: "prompt_progress",
            timings,
            prompt_progress: progress,
          });
          continue;
        }

        // Progress frames can carry timings from the preceding request. Only
        // non-progress frames are eligible as completion timing samples.
        if (timings) {
          finalTimings = timings;
          if (
            finiteNumber(timings.predicted_n) !== null &&
            finiteNumber(timings.predicted_ms) !== null
          ) {
            decodeTimingSamples.push(timings);
          }
        }

        const delta = typeof value?.content === "string" ? value.content : "";
        if (delta) {
          content += delta;
          contentFrameCount += 1;
          clientTtftMs ??= atMs;
          emit({
            at_ms: atMs,
            index: eventIndex++,
            kind: "content",
            content: delta,
            timings,
          });
        }

        if (Array.isArray(value?.tokens)) {
          generatedTokenIds.push(
            ...normalizeTokenIds(value.tokens, "/completion generated tokens"),
          );
        }
        tokensCached =
          finiteNumber(value?.tokens_cached) ?? tokensCached;
        tokensEvaluated =
          finiteNumber(value?.tokens_evaluated) ?? tokensEvaluated;
      }
    };

    for await (const part of readStreamParts(response.body)) {
      buffer += decodeStreamPart(part, decoder);
      const newlineAt = buffer.lastIndexOf("\n");
      if (newlineAt === -1) continue;
      processText(
        buffer.slice(0, newlineAt + 1),
        round(nowMs() - started, 2),
      );
      buffer = buffer.slice(newlineAt + 1);
    }
    if (decoder) buffer += decoder.decode();
    if (buffer) processText(buffer, round(nowMs() - started, 2));

    const totalMs = round(nowMs() - started, 2);
    // `processText` owns the mutation; restore the declared union here because
    // TypeScript does not follow assignments performed inside nested closures.
    const resolvedTimings =
      finalTimings as RawLlamaTimings | null;
    const cacheN = finiteNumber(resolvedTimings?.cache_n);
    const promptN = finiteNumber(resolvedTimings?.prompt_n);
    const predictedN = finiteNumber(resolvedTimings?.predicted_n);
    const exactPromptCoverage =
      Number.isSafeInteger(cacheN)
      && cacheN! >= 0
      && Number.isSafeInteger(promptN)
      && promptN! >= 0
      && cacheN! + promptN! === request.prompt.length;
    const exactDecodeCoverage =
      Number.isSafeInteger(predictedN)
      && predictedN === request.n_predict;
    if (!completionMarkerObserved) {
      return fail(
        "raw completion stream ended before an explicit completion marker",
      );
    }
    if (!exactPromptCoverage || !exactDecodeCoverage) {
      return fail(
        "raw completion final timings did not prove exact prompt/decode coverage "
          + `(cache_n=${String(cacheN)}, prompt_n=${String(promptN)}, `
          + `predicted_n=${String(predictedN)}, expected_prompt=${request.prompt.length}, `
          + `expected_decode=${request.n_predict})`,
      );
    }
    const promptMs = finiteNumber(resolvedTimings?.prompt_ms);
    const firstToken = decodeTimingSamples.find(
      (sample) => finiteNumber(sample.predicted_n) === 1,
    );
    const lastToken = decodeTimingSamples.at(-1);
    const firstN = finiteNumber(firstToken?.predicted_n);
    const firstMs = finiteNumber(firstToken?.predicted_ms);
    const lastN = finiteNumber(lastToken?.predicted_n);
    const lastMs = finiteNumber(lastToken?.predicted_ms);

    return {
      ok: true,
      status: response.status,
      total_request_ms: totalMs,
      content,
      generated_token_ids: generatedTokenIds,
      tokens_cached: tokensCached,
      tokens_evaluated: tokensEvaluated,
      timings: resolvedTimings,
      metrics: metricsFromTimings(resolvedTimings),
      latency: {
        ttfh_ms: ttfhMs,
        stream_open_ms: streamOpenMs,
        ttfr_ms: streamOpenMs,
        client_ttft_ms: clientTtftMs,
        e2e_ttft_ms: clientTtftMs,
        e2e_first_reasoning_ms: null,
        e2e_first_content_ms: clientTtftMs,
        reasoning_delay_ms: null,
        e2e_latency_ms: totalMs,
        server_prefill_ms:
          promptMs === null ? null : round(promptMs, 2),
        server_ttft_ms:
          promptMs !== null && firstMs !== null
            ? round(promptMs + firstMs, 2)
            : null,
        tpot_ms:
          firstToken &&
          firstN !== null &&
          firstMs !== null &&
          lastN !== null &&
          lastMs !== null &&
          lastN > firstN
            ? round((lastMs - firstMs) / (lastN - firstN), 3)
            : null,
        itl_p95_ms: null,
        delivery_gap_median_ms: null,
        delivery_gap_p95_ms: null,
        delivery_gap_max_ms: null,
        response_chunk_count: responseFrameCount,
        content_chunk_count: contentFrameCount,
        response_frame_count: responseFrameCount,
        content_frame_count: contentFrameCount,
        timings: resolvedTimings,
      },
    };
  } catch (error) {
    return fail(errorMessage(error));
  } finally {
    deadline.clear();
  }
}
