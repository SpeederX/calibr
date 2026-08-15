import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import {
  Layer2PolicySummary,
  mainMeasurementSummary,
  policySummary,
  residentContextResponseSummary,
  resultRerunRequest,
  workloadFromResult,
} from "../../dist/console/resultMenu/ResultView.js";

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

function candidate(runConfigId, model, variant, modelPath) {
  return {
    candidate: {
      runConfigId,
      model,
      baseline: {
        id: runConfigId + "-baseline",
        run_config_id: runConfigId,
        model,
        variant,
        model_path: modelPath,
      },
    },
  };
}

function modelFrontier(exactModelId, model, variant, modelPath, entries) {
  return {
    exactModelId,
    model,
    variant,
    modelPath,
    frontier: entries,
  };
}

test("diagnostic decisions are described as not evaluated", () => {
  assert.equal(policySummary({
    status: "not-evaluated",
    reason: "recommendation_not_requested",
    category: null,
  }), "not evaluated | recommendation not requested for this diagnostic benchmark");
});

test("crawl policy summaries preserve the exclusive floor operator", () => {
  assert.match(policySummary({
    status: "no-winner",
    reason: "no_eligible_candidate",
    category: "right-sized",
    constraints: { evalFloorProfile: "crawl", evalFloorTps: 0 },
  }), /crawl > 0 tok\/s/);
});

test("the Results rerun action enters the dedicated Node command boundary", () => {
  assert.deepEqual(resultRerunRequest({ id: "row-1" }), {
    args: ["rerun", "-Id", "row-1", "-Force"],
    label: "rerun row-1",
  });
});

test("new KV cache fill rows expose both measured passes and the advisory resident response", () => {
  const row = {
    workload_kind: "kv-cache-fill",
    workload_target_tokens: 65536,
    prompt_n: 65536,
    prompt_ms: 3200,
    prompt_tps: 20480,
    eval_n: 128,
    eval_ms: 640,
    eval_tps: 200,
    resident_context_response: {
      ok: true,
      output_tokens: 8,
      reused_tokens: 65020,
      recomputed_prefix_tokens: 516,
      suffix_tokens: 13,
      prompt_tokens: 529,
      prompt_ms: 26,
      prompt_tps: 20346.2,
      response_latency_ms: 175,
      total_request_ms: 202,
    },
  };
  assert.equal(workloadFromResult(row), "KV cache fill 65536 tok");
  assert.deepEqual(mainMeasurementSummary(row), {
    fill: "KV cache fill: 65536 tokens | 3200.0 ms | 20480.0 tokens/s",
    generation: "generation: 128 tokens | 640.0 ms | 200.0 tokens/s",
  });
  const resident = residentContextResponseSummary(row);
  assert.match(resident.headline, /Resident-context response latency: 175\.0 ms/);
  assert.match(resident.headline, /8 output tokens \| advisory, outside ranking/);
  assert.match(resident.detail, /reused 65020 tokens/);
  assert.doesNotMatch(resident.headline + resident.detail, /eval|generation speed/i);
});

test("historical workload rows are not described as current KV cache fill measurements", () => {
  assert.equal(workloadFromResult({
    workload_kind: "prefill",
    prefill_target_tokens: 8192,
  }), "unsupported historical workload");
  assert.equal(workloadFromResult({
    workload_kind: "kv-fill",
    kv_fill_target_tokens: 12288,
    kv_fill_cached_tokens: 12000,
  }), "unsupported historical workload");
});

test("schema-v16 context rows use their capacity and resident semantics in Ink", () => {
  assert.equal(workloadFromResult({
    workload_kind: "kv-cache-fill",
    workload_mode: "capacity-control",
    configured_context_tokens: 65536,
    workload_target_tokens: 2048,
  }), "configured capacity control 65536 tok");
  assert.equal(workloadFromResult({
    workload_kind: "kv-cache-fill",
    workload_mode: "resident-context",
    workload_target_tokens: 32768,
  }), "resident-context checkpoint 32768 tok");
});

test("Layer 2 results summarize exact winners, alternatives, and no-winner classes", async () => {
  const q8Winner = candidate("q8-winner", "shared-model", "Q8_0", "C:/models/shared-q8.gguf");
  const q4SameName = candidate("q4-other", "shared-model", "Q4_K_M", "C:/models/shared-q4.gguf");
  const bf16Alternative = candidate("bf16-fast", "another-shared-name", "BF16", "C:/models/another-bf16.gguf");
  const q4Alternative = candidate("q4-lean", "another-shared-name", "Q4_K_M", "C:/models/another-q4.gguf");
  const decision = {
    category: "best-balanced-model",
    grouping: "capability-class",
    status: "evaluated",
    reason: "capability_groups_evaluated",
    groups: [
      {
        capabilityClass: "medium",
        status: "winner",
        reason: "winner_model_selected",
        winnerModel: "shared-model",
        winnerVariant: null,
        winnerExactModelId: "c:/models/shared-q8.gguf|q8_0",
        modelFrontiers: [
          modelFrontier(
            "c:/models/shared-q4.gguf|q4_k_m",
            "shared-model",
            "Q4_K_M",
            "C:/models/shared-q4.gguf",
            [q4SameName],
          ),
          modelFrontier(
            "c:/models/shared-q8.gguf|q8_0",
            "shared-model",
            "Q8_0",
            "C:/models/shared-q8.gguf",
            [q8Winner],
          ),
        ],
        frontier: [q8Winner],
      },
      {
        capabilityClass: "large",
        status: "no-winner",
        reason: "ambiguous_model_tradeoff",
        modelFrontiers: [
          modelFrontier(
            "c:/models/another-bf16.gguf|bf16",
            "another-shared-name",
            "BF16",
            "C:/models/another-bf16.gguf",
            [bf16Alternative],
          ),
          modelFrontier(
            "c:/models/another-q4.gguf|q4_k_m",
            "another-shared-name",
            "Q4_K_M",
            "C:/models/another-q4.gguf",
            [q4Alternative],
          ),
        ],
        frontier: [bf16Alternative, q4Alternative],
      },
      {
        capabilityClass: "unknown",
        status: "no-winner",
        reason: "capability_unavailable",
        modelFrontiers: [],
        frontier: [],
      },
    ],
  };

  const view = render(React.createElement(Layer2PolicySummary, { decision }));
  await tick();
  // Each row bolds only the capability-class name (<Text bold>{capabilityClass}</Text>
  // | rest of the line), so Ink emits an SGR reset between the class name and
  // " | winner: ...". Match against the ANSI-stripped frame instead of raw
  // styled output.
  const frame = stripAnsi(view.lastFrame());
  assert.match(frame, /best-balanced models by capability class/);
  assert.match(frame, /medium \| winner: shared-model \| variant Q8_0/);
  assert.match(frame, /large \| alternatives \(2\) \| measured trade-off; no single model dominates/);
  assert.match(frame, /another-shared-name \| variant BF16/);
  assert.match(frame, /another-shared-name \| variant Q4_K_M/);
  assert.match(frame, /unknown \| no winner \| exact capability metadata is unavailable/);
  assert.match(frame, /there is no cross-class winner/);
  assert.doesNotMatch(frame, /global recommendation|recommendation:|launcher/i);
  view.unmount();
});
