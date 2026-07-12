import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  groupWinners,
  isBetterWinner,
  isSafe,
  winnerScore,
  kvQualityValue,
  kvStabilityRank,
} from "../dist/engine/results/winnerPolicy.js";

test("KV quality ranks mixed q8/q5 above the q4 rescue profile", () => {
  const standard = kvQualityValue({ extra_args: "--cache-type-k q8_0 --cache-type-v q8_0" });
  const compromise = kvQualityValue({ extra_args: "--cache-type-k q8_0 --cache-type-v q5_1" });
  const rescue = kvQualityValue({ extra_args: "--cache-type-k q4_0 --cache-type-v q4_0" });
  assert.ok(standard > compromise);
  assert.ok(compromise > rescue);
});

test("vanilla controls never participate in winner selection", () => {
  const winner = groupWinners([
    { model: "m", id: "vanilla", ok: true, eval_tps: 100, control_kind: "vanilla" },
    { model: "m", id: "tuned", ok: true, eval_tps: 80 },
  ], "speed").m;
  assert.equal(winner.id, "tuned");
});

const fixturePath = join(process.cwd(), "..", "tests", "fixtures", "winner-policy-cases.json");
const CASES = JSON.parse(readFileSync(fixturePath, "utf8"));

function pick(candidates, profile) {
  const withModel = candidates.map((c) => ({ ...c, model: "fixture", ok: true }));
  return groupWinners(withModel, profile, { confirmMib: 500 }).fixture;
}

for (const c of CASES) {
  test(`winner policy: ${c.name}`, () => {
    assert.equal(pick(c.candidates, c.profile).id, c.expected);
  });
}

test("isSafe uses the shared-memory confirmation threshold", () => {
  assert.equal(isSafe({ shared_peak_mib: 500 }, 500), true);
  assert.equal(isSafe({ shared_peak_mib: 501 }, 500), false);
});

test("isSafe does not treat inferred MoE shared allocation as confirmed spill", () => {
  assert.equal(isSafe({
    sweep: "moe-cpu",
    shared_peak_mib: 10_000,
    fit_status: "failed_but_running",
    fit_status_source: "inferred",
  }, 500), true);
  assert.equal(isSafe({
    sweep: "moe-cpu",
    shared_peak_mib: 10_000,
    fit_status: "failed_but_running",
    fit_status_source: "llama.cpp",
  }, 500), false);
});

test("winnerScore disqualifies efficiency when power is unavailable", () => {
  assert.equal(winnerScore({ eval_tps: 100, gpu_power_peak_w: 0 }, "efficiency"), -Infinity);
});

test("isBetterWinner accepts the first candidate", () => {
  assert.equal(isBetterWinner({ id: "a", eval_tps: 1 }, null, "speed"), true);
});

test("safety winner prefers clean KV pressure inside the near-tie band", () => {
  const winners = groupWinners([
    {
      id: "ncpumoe24",
      model: "gemma",
      ok: true,
      eval_tps: 12.69,
      shared_peak_mib: 576,
      kv_pressure: "ram-pressure",
      extra_args: "--ctx-size 131072 --cache-type-k q8_0 --cache-type-v q8_0 --n-cpu-moe 24",
    },
    {
      id: "ncpumoe25",
      model: "gemma",
      ok: true,
      eval_tps: 12.60,
      shared_peak_mib: 219,
      kv_pressure: "low",
      extra_args: "--ctx-size 131072 --cache-type-k q8_0 --cache-type-v q8_0 --n-cpu-moe 25",
    },
  ], "safety");
  assert.equal(winners.gemma.id, "ncpumoe25");
});

test("unsafe KV pressure cannot become a normal or fallback winner", () => {
  const winners = groupWinners([
    { id: "expected", model: "m", ok: true, eval_tps: 200, kv_pressure: "expected-oom", measurement_confidence: "reliable" },
    { id: "paging", model: "m", ok: true, eval_tps: 180, kv_pressure: "paging-correlated", measurement_confidence: "limited" },
    { id: "safe", model: "m", ok: true, eval_tps: 20, kv_pressure: "low", measurement_confidence: "reliable" },
  ], "speed");
  assert.equal(winners.m.id, "safe");
});

test("kvStabilityRank orders clean KV above pressure and failures", () => {
  assert.ok(kvStabilityRank({ kv_pressure: "low" }) > kvStabilityRank({ kv_pressure: "ram-pressure" }));
  assert.ok(kvStabilityRank({ kv_pressure: "ram-pressure" }) > kvStabilityRank({ kv_pressure: "expected-oom" }));
  assert.ok(kvStabilityRank({ kv_pressure: "expected-oom" }) > kvStabilityRank({ kv_pressure: "allocation-failed" }));
});

test("diagnostic workloads never replace a baseline winner", () => {
  const winners = groupWinners([
    { id: "baseline", model: "m", ok: true, eval_tps: 50, workload_kind: "baseline" },
    { id: "prefill", model: "m", ok: true, eval_tps: 500, workload_kind: "prefill" },
    { id: "kv", model: "m", ok: true, eval_tps: 600, workload_kind: "kv-fill" },
  ], "speed");
  assert.equal(winners.m.id, "baseline");
});

test("explicit row roles control winner eligibility", () => {
  const winners = groupWinners([
    { id: "fair", model: "m", ok: true, eval_tps: 500, row_role: "fair_control" },
    { id: "diag", model: "m", ok: true, eval_tps: 400, row_role: "diagnostic" },
    { id: "candidate", model: "m", ok: true, eval_tps: 50, row_role: "candidate" },
  ], "speed");
  assert.equal(winners.m.id, "candidate");
});

test("limited confidence only wins as an explicit fallback", () => {
  const withReliable = groupWinners([
    { id: "limited-fast", model: "m", ok: true, eval_tps: 100, measurement_confidence: "limited" },
    { id: "reliable-slower", model: "m", ok: true, eval_tps: 50, measurement_confidence: "reliable" },
  ], "speed");
  assert.equal(withReliable.m.id, "reliable-slower");
  assert.equal(withReliable.m._fallback, undefined);

  const onlyLimited = groupWinners([
    { id: "limited-fast", model: "m", ok: true, eval_tps: 100, measurement_confidence: "limited" },
    { id: "limited-slow", model: "m", ok: true, eval_tps: 50, measurement_confidence: "limited" },
    { id: "partial", model: "m", ok: true, eval_tps: 500, measurement_confidence: "partial" },
  ], "speed");
  assert.equal(onlyLimited.m.id, "limited-fast");
  assert.equal(onlyLimited.m._fallback, true);
});

test("crawl and unusable decode bands are not winner eligible", () => {
  const withUsable = groupWinners([
    { id: "crawl-fast", model: "m", ok: true, eval_tps: 100, decode_usability: "crawl" },
    { id: "chat-slower", model: "m", ok: true, eval_tps: 20, decode_usability: "chat" },
  ], "speed");
  assert.equal(withUsable.m.id, "chat-slower");

  const onlyCrawl = groupWinners([
    { id: "crawl", model: "m", ok: true, eval_tps: 100, decode_usability: "crawl" },
    { id: "unusable", model: "m", ok: true, eval_tps: 500, decode_usability: "unusable" },
  ], "speed");
  assert.equal(onlyCrawl.m, undefined);
});
