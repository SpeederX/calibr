import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { render } from "ink-testing-library";
import {
  Layer2PolicySummary,
  policySummary,
  resultRerunRequest,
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
