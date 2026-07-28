import { test } from "node:test";
import assert from "node:assert/strict";
import { selectLimitedPlacementTargets } from "../../dist/engine/bench/limitedPlacementTargets.js";

const row = (id, eval_tps, prompt_tps, originalOrder, overrides = {}) => ({
  id, ok: true, eval_tps, prompt_tps, limited: true, originalOrder, ...overrides,
});

test("limited target policy off keeps no optional placements", () => {
  const output = selectLimitedPlacementTargets({
    policy: "off",
    placements: [row("limited-fast", 12, 90, 1), row("safe", 20, 50, 0, { limited: false })],
  });
  assert.deepEqual(output.selected, []);
  assert.deepEqual(output.excluded, [
    { id: "safe", reason: "not_limited" },
    { id: "limited-fast", reason: "policy_off" },
  ]);
});

test("fastest selects exactly one successful limited placement by stable rank", () => {
  const output = selectLimitedPlacementTargets({
    policy: "fastest",
    placements: [
      row("later", 10, 50, 2),
      row("earlier", 10, 50, 1),
      row("prompt-wins", 10, 51, 3),
      row("failed", 20, 90, 0, { ok: false }),
      row("no-eval", null, 90, 4),
    ],
  });
  assert.deepEqual(output.selected.map((candidate) => candidate.id), ["prompt-wins"]);
  assert.deepEqual(output.excluded, [
    { id: "failed", reason: "baseline_not_successful" },
    { id: "no-eval", reason: "missing_positive_eval" },
    { id: "earlier", reason: "not_fastest_limited" },
    { id: "later", reason: "not_fastest_limited" },
  ]);
});

test("fastest selects nothing when a safe baseline is at least as fast", () => {
  const output = selectLimitedPlacementTargets({
    policy: "fastest",
    bestSafeEval: 10,
    placements: [row("equal", 10, 50, 0), row("slower", 9, 90, 1)],
  });
  assert.deepEqual(output.selected, []);
  assert.deepEqual(output.excluded, [
    { id: "equal", reason: "not_faster_than_best_safe" },
    { id: "slower", reason: "not_faster_than_best_safe" },
  ]);
});

test("retry chain retains only limited placements strictly faster than a safe anchor", () => {
  const output = selectLimitedPlacementTargets({
    policy: "fastest-with-slower-retry",
    bestSafeEval: 8,
    placements: [row("ten", 10, 10, 2), row("eight", 8, 90, 0), row("nine", 9, 1, 1)],
  });
  assert.deepEqual(output.selected.map((candidate) => candidate.id), ["ten", "nine"]);
  assert.deepEqual(output.excluded, [{ id: "eight", reason: "not_faster_than_best_safe" }]);
});

test("retry chain has every successful limited placement when no safe anchor exists", () => {
  const output = selectLimitedPlacementTargets({
    policy: "fastest-with-slower-retry",
    bestSafeEval: null,
    placements: [row("slow", 3, 100, 1), row("fast", 5, 1, 0)],
  });
  assert.deepEqual(output.selected.map((candidate) => candidate.id), ["fast", "slow"]);
  assert.match(output.reason, /no successful safe baseline/);
});

test("all preserves every successful limited candidate even when it is slower than safe", () => {
  const output = selectLimitedPlacementTargets({
    policy: "all",
    bestSafeEval: 100,
    placements: [row("slow", 2, 1, 1), row("faster", 4, 1, 0)],
  });
  assert.deepEqual(output.selected.map((candidate) => candidate.id), ["faster", "slow"]);
  assert.deepEqual(output.excluded, []);
});
