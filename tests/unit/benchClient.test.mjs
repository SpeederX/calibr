import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  analyzeChatCompletionStream,
  buildChatCompletionRequest,
  metricsFromLlamaTimings,
  parseSseDataLines,
  runNonStreamingChatCompletion,
  runStreamingChatCompletion,
} from "../../dist/engine/bench/benchClient.js";

async function* streamParts(parts) {
  for (const part of parts) yield part;
}

async function listenOnLoopback(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test server did not expose a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

test("buildChatCompletionRequest mirrors the llama.cpp chat endpoint shape", () => {
  assert.deepEqual(buildChatCompletionRequest({
    prompt: "hello",
    maxTokens: 32,
    stream: true,
    cachePrompt: false,
    reasoningMode: "off",
  }), {
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 32,
    temperature: 0,
    stream: true,
    cache_prompt: false,
    enable_thinking: false,
  });
});

test("metricsFromLlamaTimings rounds prompt/eval metrics and guards sentinel eval speeds", () => {
  assert.deepEqual(metricsFromLlamaTimings({
    prompt_n: 128,
    prompt_per_second: 1234.567,
    prompt_ms: 98.765,
    predicted_n: 64,
    predicted_per_second: 42.4242,
    predicted_ms: 1508,
  }), {
    prompt_n: 128,
    prompt_tps: 1234.57,
    prompt_ms: 98.77,
    eval_n: 64,
    eval_tps: 42.42,
  });

  assert.equal(metricsFromLlamaTimings({
    predicted_n: 1,
    predicted_per_second: 1000000,
    predicted_ms: 0,
  }).eval_tps, null);
});

test("parseSseDataLines extracts JSON data events and DONE markers", () => {
  const events = parseSseDataLines([
    "event: ignored",
    "data: {\"a\":1}",
    "",
    "data: [DONE]",
  ].join("\n"));

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { kind: "json", value: { a: 1 } });
  assert.deepEqual(events[1], { kind: "done" });
});

test("analyzeChatCompletionStream measures first response and first content separately", () => {
  const chunks = [
    { atMs: 110, text: 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' },
    { atMs: 145, text: 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' },
    {
      atMs: 210,
      text: 'data: {"choices":[{"delta":{"content":" world"}}],"timings":{"prompt_ms":33,"predicted_n":12,"predicted_ms":500,"predicted_per_second":24}}\n\n',
    },
    { atMs: 215, text: "data: [DONE]\n\n" },
  ];

  const metrics = analyzeChatCompletionStream(chunks, 100);
  assert.equal(metrics.ttfr_ms, 10);
  assert.equal(metrics.e2e_ttft_ms, 45);
  assert.equal(metrics.response_chunk_count, 3);
  assert.equal(metrics.content_chunk_count, 2);
  assert.deepEqual(metrics.timings, {
    prompt_ms: 33,
    predicted_n: 12,
    predicted_ms: 500,
    predicted_per_second: 24,
  });
});

test("analyzeChatCompletionStream treats reasoning_content as generated output", () => {
  const chunks = [
    { atMs: 110, text: 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' },
    { atMs: 160, text: 'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n' },
    { atMs: 180, text: 'data: [DONE]\n\n' },
  ];

  const metrics = analyzeChatCompletionStream(chunks, 100);
  assert.equal(metrics.ttfr_ms, 10);
  assert.equal(metrics.e2e_ttft_ms, 60);
  assert.equal(metrics.content_chunk_count, 1);
});

test("runNonStreamingChatCompletion posts a non-streaming request and extracts llama timings", async () => {
  const calls = [];
  const nowValues = [100, 175];
  const result = await runNonStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080/",
    request: buildChatCompletionRequest({
      prompt: "hello",
      maxTokens: 16,
      stream: true,
      cachePrompt: true,
    }),
    nowMs: () => nowValues.shift() ?? 175,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          timings: {
            prompt_n: 4,
            prompt_per_second: 10.111,
            prompt_ms: 20,
            predicted_n: 3,
            predicted_per_second: 30,
            predicted_ms: 100,
          },
        }),
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.total_request_ms, 75);
  assert.equal(result.metrics.prompt_tps, 10.11);
  assert.equal(result.metrics.eval_tps, 30);
  assert.equal(calls[0].url, "http://127.0.0.1:18080/v1/chat/completions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.equal(JSON.parse(calls[0].init.body).stream, false);
});

test("runNonStreamingChatCompletion reports HTTP errors without parsing metrics", async () => {
  const result = await runNonStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 16 }),
    nowMs: () => 100,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
      text: async () => "boom",
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(result.error, "boom");
  assert.equal(result.metrics.eval_tps, null);
});

test("runNonStreamingChatCompletion reports transport errors", async () => {
  const result = await runNonStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 16 }),
    nowMs: () => 100,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.match(result.error ?? "", /network down/);
  assert.equal(result.metrics.prompt_tps, null);
});

test("runNonStreamingChatCompletion preserves nested transport cause codes", async () => {
  const cause = Object.assign(new Error("Headers Timeout Error"), {
    code: "UND_ERR_HEADERS_TIMEOUT",
  });
  const result = await runNonStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 16 }),
    nowMs: () => 100,
    fetchImpl: async () => {
      throw new TypeError("fetch failed", { cause });
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /fetch failed/);
  assert.match(result.error ?? "", /UND_ERR_HEADERS_TIMEOUT/);
  assert.match(result.error ?? "", /Headers Timeout Error/);
});

test("default non-streaming transport accepts delayed response headers within the configured deadline", async (t) => {
  const server = createServer((request, response) => {
    request.resume();
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        timings: {
          prompt_n: 4,
          prompt_per_second: 10,
          prompt_ms: 20,
          predicted_n: 2,
          predicted_per_second: 25,
          predicted_ms: 80,
        },
      }));
    }, 75);
  });
  const baseUrl = await listenOnLoopback(server);
  t.after(() => closeServer(server));

  const result = await runNonStreamingChatCompletion({
    baseUrl,
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 1 }),
    timeoutMs: 500,
  });

  assert.equal(result.ok, true);
  assert.equal(result.metrics.prompt_tps, 10);
  assert.equal(result.metrics.eval_tps, 25);
  assert.ok(result.total_request_ms >= 50);
  assert.ok(result.total_request_ms < 500);
});

test("default non-streaming transport uses the configured request deadline", async (t) => {
  const server = createServer((request) => request.resume());
  const baseUrl = await listenOnLoopback(server);
  t.after(() => closeServer(server));

  const started = Date.now();
  const result = await runNonStreamingChatCompletion({
    baseUrl,
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 1 }),
    timeoutMs: 100,
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.match(result.error ?? "", /ABORT_ERR|aborted/i);
  assert.ok(Date.now() - started < 1000);
});

test("runStreamingChatCompletion times first response/content and assembles streamed text", async () => {
  const calls = [];
  const contentEvents = [];
  // now() order: start, headers, one per emitted chunk, total.
  const nowValues = [1000, 1005, 1110, 1145, 1210, 1212, 1215];
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080/",
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 16, stream: false }),
    nowMs: () => nowValues.shift() ?? 1215,
    onStreamEvent: event => contentEvents.push(event),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        body: streamParts([
          'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":" there"}}],"timings":{"prompt_n":5,"prompt_per_second":50,"prompt_ms":40,"predicted_n":8,"predicted_per_second":24.5,"predicted_ms":320}}\n\n',
          "data: [DONE]\n\n",
        ]),
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.total_request_ms, 215);
  assert.equal(result.latency.ttfr_ms, 110);
  assert.equal(result.latency.ttfh_ms, 5);
  assert.equal(result.latency.stream_open_ms, 110);
  assert.equal(result.latency.client_ttft_ms, 145);
  assert.equal(result.latency.e2e_ttft_ms, 145);
  assert.equal(result.latency.response_chunk_count, 3);
  assert.equal(result.latency.content_chunk_count, 2);
  assert.equal(result.content, "hi there");
  assert.equal(result.metrics.prompt_tps, 50);
  assert.equal(result.metrics.eval_tps, 24.5);
  assert.equal(calls[0].url, "http://127.0.0.1:18080/v1/chat/completions");
  assert.equal(JSON.parse(calls[0].init.body).stream, true);
  assert.deepEqual(contentEvents.map(event => [event.at_ms, event.index, event.kind]), [
    [110, 0, "stream_open"],
    [145, 1, "answer"],
    [210, 2, "answer"],
  ]);
});

test("runStreamingChatCompletion buffers SSE events split across stream parts", async () => {
  const nowValues = [0, 50, 90, 120];
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hi", maxTokens: 8 }),
    nowMs: () => nowValues.shift() ?? 120,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"choices":[{"delta":{"content":"par',
        'tial"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.content, "partial");
  assert.equal(result.latency.content_chunk_count, 1);
});

test("runStreamingChatCompletion can drain the socket before processing SSE events", async () => {
  let drained = false;
  const callbackStates = [];
  async function* deferredParts() {
    yield 'data: {"choices":[{"delta":{"content":"a"}}],"timings":{"predicted_n":1,"predicted_ms":10}}\n\n';
    yield 'data: {"choices":[{"delta":{"content":"b"}}],"timings":{"predicted_n":2,"predicted_ms":20}}\n\n';
    drained = true;
  }
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hi", maxTokens: 2, stream: true }),
    deferEventProcessing: true,
    onStreamEvent: () => callbackStates.push(drained),
    fetchImpl: async () => ({ ok: true, status: 200, body: deferredParts() }),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(callbackStates, [true, true, true]);
  assert.equal(result.content, "ab");
});

test("runStreamingChatCompletion separates server timing from client delivery", async () => {
  let clock = 0;
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hi", maxTokens: 8 }),
    nowMs: () => (clock += 10),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"choices":[{"delta":{"role":"assistant","content":null}}]}\n\n',
        'data: {"choices":[{"delta":{"content":null}}],"prompt_progress":{"total":10,"cache":0,"processed":10,"time_ms":100}}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"think"}}],"timings":{"prompt_ms":100,"predicted_n":1,"predicted_ms":20}}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":" more"}}],"timings":{"prompt_ms":100,"predicted_n":2,"predicted_ms":40}}\n\n',
        'data: {"choices":[{"delta":{"content":"answer"}}],"timings":{"prompt_ms":100,"predicted_n":4,"predicted_ms":100}}\n\n',
        "data: [DONE]\n\n",
      ]),
    }),
  });

  assert.equal(result.latency.ttfh_ms, 10);
  assert.equal(result.latency.stream_open_ms, 20);
  assert.equal(result.latency.client_ttft_ms, 40);
  assert.equal(result.latency.e2e_first_reasoning_ms, 40);
  assert.equal(result.latency.e2e_first_content_ms, 60);
  assert.equal(result.latency.reasoning_delay_ms, 20);
  assert.equal(result.latency.server_prefill_ms, 100);
  assert.equal(result.latency.server_ttft_ms, 120);
  assert.equal(result.latency.tpot_ms, 26.667);
  assert.equal(result.latency.itl_p95_ms, 30);
  assert.equal(result.latency.delivery_gap_median_ms, 10);
  assert.equal(result.latency.delivery_gap_p95_ms, 10);
  assert.equal(result.latency.delivery_gap_max_ms, 10);
  assert.equal(result.latency.e2e_latency_ms, 80);
});

test("runStreamingChatCompletion keeps measured timings after stale prior-request progress", async () => {
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hi", maxTokens: 4 }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"choices":[{"delta":{"content":null}}],"prompt_progress":{"total":4087,"processed":4087,"time_ms":914.53},"timings":{"prompt_ms":914.53,"predicted_n":1,"predicted_ms":0.2}}\n\n',
        'data: {"choices":[{"delta":{"content":null}}],"timings":{"prompt_ms":162.07,"prompt_per_second":75,"predicted_n":1,"predicted_ms":5.2,"predicted_per_second":192.3}}\n\n',
        'data: {"choices":[{"delta":{"content":"a"}}],"timings":{"prompt_ms":162.07,"prompt_per_second":75,"predicted_n":2,"predicted_ms":10.4,"predicted_per_second":192.3}}\n\n',
        'data: {"choices":[{"delta":{"content":"bc"}}],"timings":{"prompt_ms":162.07,"prompt_per_second":75,"predicted_n":4,"predicted_ms":20.8,"predicted_per_second":192.3}}\n\n',
        'data: {"choices":[{"delta":{"content":null}}],"prompt_progress":{"total":4087,"processed":4087,"time_ms":914.53},"timings":{"prompt_ms":914.53,"prompt_per_second":4.47,"predicted_n":1,"predicted_ms":0.2,"predicted_per_second":5000}}\n\n',
        "data: [DONE]\n\n",
      ]),
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.latency.server_prefill_ms, 162.07);
  assert.equal(result.latency.server_ttft_ms, 167.27);
  assert.equal(result.latency.tpot_ms, 5.2);
  assert.equal(result.latency.itl_p95_ms, 5.2);
  assert.equal(result.metrics.prompt_tps, 75);
  assert.equal(result.metrics.eval_tps, 192.3);
});

test("runStreamingChatCompletion leaves TTFT and TPOT null without a measured first-token sample", async () => {
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hi", maxTokens: 3 }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"choices":[{"delta":{"content":null}}],"prompt_progress":{"total":4087,"processed":4087,"time_ms":914.53},"timings":{"prompt_ms":914.53,"predicted_n":1,"predicted_ms":0.2}}\n\n',
        'data: {"choices":[{"delta":{"content":null}}],"timings":{"prompt_ms":162.07,"predicted_n":2,"predicted_ms":10.4}}\n\n',
        'data: {"choices":[{"delta":{"content":"a"}}],"timings":{"prompt_ms":162.07,"predicted_n":3,"predicted_ms":15.6}}\n\n',
        "data: [DONE]\n\n",
      ]),
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.latency.server_prefill_ms, 162.07);
  assert.equal(result.latency.server_ttft_ms, null);
  assert.equal(result.latency.tpot_ms, null);
  assert.equal(result.latency.itl_p95_ms, 5.2);
});

test("runStreamingChatCompletion reports HTTP errors", async () => {
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 16 }),
    nowMs: () => 100,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      body: null,
      text: async () => "unavailable",
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.error, "unavailable");
  assert.equal(result.latency.ttfr_ms, null);
  assert.equal(result.content, "");
});

test("runStreamingChatCompletion reports transport errors", async () => {
  const result = await runStreamingChatCompletion({
    baseUrl: "http://127.0.0.1:18080",
    request: buildChatCompletionRequest({ prompt: "hello", maxTokens: 16 }),
    nowMs: () => 100,
    fetchImpl: async () => {
      throw new Error("connection refused");
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.match(result.error ?? "", /connection refused/);
});
