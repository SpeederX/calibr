import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDeterministicRawTokenSource,
  buildRawCompletionRequest,
  ensureRawTokenMaster,
  rawTokenPrefix,
  runStreamingRawCompletion,
} from "../../dist/engine/bench/rawTokenProtocol.js";

async function* streamParts(parts) {
  for (const part of parts) yield part;
}

test("raw token master caches literal prefixes and uses the tokenizer contract", async () => {
  const calls = [];
  const tokenResponses = [
    [11, 12, 13, 14, 15],
    [11, 12, 13, 14, 15, 16, 17],
  ];
  const cacheRef = { current: null };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const tokens = tokenResponses.shift();
    return {
      ok: true,
      status: 200,
      json: async () => ({ tokens }),
    };
  };

  const first = await ensureRawTokenMaster({
    baseUrl: "http://127.0.0.1:8080/",
    minimumTokens: 4,
    cacheRef,
    fetchImpl,
  });
  const cached = await ensureRawTokenMaster({
    baseUrl: "http://127.0.0.1:8080",
    minimumTokens: 2,
    cacheRef,
    fetchImpl,
  });
  const expanded = await ensureRawTokenMaster({
    baseUrl: "http://127.0.0.1:8080",
    minimumTokens: 6,
    cacheRef,
    fetchImpl,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://127.0.0.1:8080/tokenize");
  assert.equal(calls[0].body.add_special, true);
  assert.equal(calls[0].body.parse_special, true);
  assert.equal(typeof calls[0].body.content, "string");
  assert.equal(calls[1].body.content.startsWith(calls[0].body.content), true);
  assert.strictEqual(cached, first);
  assert.deepEqual(first.tokens, [11, 12, 13, 14]);
  assert.deepEqual(rawTokenPrefix(expanded, 4), first.tokens);
  assert.deepEqual(rawTokenPrefix(expanded, 2), [11, 12]);
  assert.deepEqual(expanded.tokens, [11, 12, 13, 14, 15, 16]);
  assert.strictEqual(cacheRef.current, expanded);
});

test("raw token master expansion fails closed when the cached prefix changes", async () => {
  const cacheRef = {
    current: {
      tokens: [1, 2, 3],
      source_record_count: 64,
      source_character_count: 100,
      tokenized_token_count: 5,
    },
  };

  await assert.rejects(
    ensureRawTokenMaster({
      baseUrl: "http://127.0.0.1:8080",
      minimumTokens: 4,
      cacheRef,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ tokens: [1, 99, 3, 4] }),
      }),
    }),
    /changed the cached literal token prefix/,
  );
  assert.deepEqual(cacheRef.current.tokens, [1, 2, 3]);
});

test("deterministic raw-token source grows by literal text append", () => {
  const short = buildDeterministicRawTokenSource(2);
  const long = buildDeterministicRawTokenSource(3);
  assert.equal(long.startsWith(short), true);
});

test("buildRawCompletionRequest emits the exact llama.cpp raw endpoint body", () => {
  assert.deepEqual(
    buildRawCompletionRequest({
      tokens: [7, 8, 9],
      maxTokens: 128,
      slotId: 3,
      seed: 123,
    }),
    {
      prompt: [7, 8, 9],
      n_predict: 128,
      temperature: 0,
      stream: true,
      cache_prompt: true,
      id_slot: 3,
      seed: 123,
      ignore_eos: true,
      timings_per_token: true,
      return_progress: true,
    },
  );
});

test("runStreamingRawCompletion parses root progress, content, and final timings", async () => {
  const calls = [];
  const events = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return {
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"prompt_progress":{"total":4,"cache":2,"processed":2,"time_ms":7},"timings":{"cache_n":2,"prompt_n":2,"predicted_n":1,"predicted_ms":999}}\n',
        '\ndata: {"content":"A","tokens":[100],"timings":{"cache_n":2,"prompt_n":2,"prompt_ms":8,"prompt_per_second":250,"predicted_n":1,"predicted_ms":4,"predicted_per_second":250}}\n\n',
        'data: {"content":"B","tokens":[101],"tokens_cached":2,"tokens_evaluated":2,"timings":{"cache_n":2,"prompt_n":2,"prompt_ms":8,"prompt_per_second":250,"predicted_n":2,"predicted_ms":10,"predicted_per_second":200}}\n\n',
        "data: [DONE]\n\n",
      ]),
    };
  };

  let clock = 0;
  const result = await runStreamingRawCompletion({
    baseUrl: "http://127.0.0.1:8080/",
    tokens: [20, 21, 22, 23],
    maxTokens: 2,
    slotId: 0,
    seed: 42,
    timeoutMs: 1_000,
    fetchImpl,
    nowMs: () => {
      clock += 5;
      return clock;
    },
    onStreamEvent: (event) => events.push(event),
  });

  assert.equal(calls[0].url, "http://127.0.0.1:8080/completion");
  assert.equal(calls[0].headers.accept, "text/event-stream");
  assert.deepEqual(calls[0].body.prompt, [20, 21, 22, 23]);
  assert.equal(calls[0].body.cache_prompt, true);
  assert.equal(calls[0].body.ignore_eos, true);
  assert.equal(calls[0].body.timings_per_token, true);
  assert.equal(calls[0].body.return_progress, true);

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.content, "AB");
  assert.deepEqual(result.generated_token_ids, [100, 101]);
  assert.equal(result.tokens_cached, 2);
  assert.equal(result.tokens_evaluated, 2);
  assert.deepEqual(result.timings, {
    cache_n: 2,
    prompt_n: 2,
    prompt_ms: 8,
    prompt_per_second: 250,
    predicted_n: 2,
    predicted_ms: 10,
    predicted_per_second: 200,
  });
  assert.deepEqual(result.metrics, {
    cache_n: 2,
    prompt_n: 2,
    prompt_tps: 250,
    prompt_ms: 8,
    eval_n: 2,
    eval_tps: 200,
  });
  assert.equal(result.latency.server_prefill_ms, 8);
  assert.equal(result.latency.server_ttft_ms, 12);
  assert.equal(result.latency.tpot_ms, 6);
  assert.equal(result.latency.response_frame_count, 3);
  assert.equal(result.latency.content_frame_count, 2);
  assert.equal(
    events.some(
      (event) =>
        event.kind === "prompt_progress" &&
        event.prompt_progress?.cache === 2,
    ),
    true,
  );
});

test("runStreamingRawCompletion rejects a clean partial EOF without a completion marker", async () => {
  const result = await runStreamingRawCompletion({
    baseUrl: "http://127.0.0.1:8080",
    tokens: [20, 21, 22, 23],
    maxTokens: 2,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"content":"A","timings":{"cache_n":0,"prompt_n":4,"prompt_ms":8,"predicted_n":2,"predicted_ms":10}}\n\n',
      ]),
    }),
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /before an explicit completion marker/);
});

test("runStreamingRawCompletion rejects completed streams whose final timings are partial", async () => {
  const result = await runStreamingRawCompletion({
    baseUrl: "http://127.0.0.1:8080",
    tokens: [20, 21, 22, 23],
    maxTokens: 2,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"content":"A","timings":{"cache_n":1,"prompt_n":2,"prompt_ms":8,"predicted_n":1,"predicted_ms":4}}\n\n',
        "data: [DONE]\n\n",
      ]),
    }),
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /did not prove exact prompt\/decode coverage/);
});

test("runStreamingRawCompletion accepts llama.cpp stop frames as completion markers", async () => {
  const result = await runStreamingRawCompletion({
    baseUrl: "http://127.0.0.1:8080",
    tokens: [20, 21, 22, 23],
    maxTokens: 2,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: streamParts([
        'data: {"content":"AB","stop":true,"timings":{"cache_n":1,"prompt_n":3,"prompt_ms":8,"predicted_n":2,"predicted_ms":10}}\n\n',
      ]),
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.timings.cache_n, 1);
  assert.equal(result.timings.prompt_n, 3);
  assert.equal(result.timings.predicted_n, 2);
});
