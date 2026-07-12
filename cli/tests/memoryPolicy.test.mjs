import test from "node:test";
import assert from "node:assert/strict";
import { deriveMemoryPolicies } from "../dist/engine/bench/memoryPolicy.js";

const base = [
  { id: "a", model: "Q", variant: "9B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 32768", vram_peak_mib: 6200, shared_peak_mib: 100 },
  { id: "b", model: "Q", variant: "9B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 65536", vram_peak_mib: 6900, shared_peak_mib: 150 },
  { id: "c", model: "Q", variant: "9B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 131072", vram_peak_mib: 7680, shared_peak_mib: 850 },
];

test("shared growth without KV-fill is risk, not confirmed degradation", () => {
  const policy = deriveMemoryPolicies(base, 8192).get("c");
  assert.equal(policy.memory_state, "spill_risk");
  assert.equal(policy.residency, "spill-risk");
  assert.match(policy.memory_state_reason, /low VRAM headroom/);
  assert.ok(policy.estimated_cliff_tokens > 65536);
});

test("measures context growth from dedicated plus shared memory pressure", () => {
  const policies = deriveMemoryPolicies(base, 8192);
  const policy = policies.get("b");
  assert.equal(policy.context_growth_confidence, "measured");
  assert.ok(policy.context_growth_mib_per_1k > 23);
  assert.ok(policy.context_growth_mib_per_1k < 24);
  assert.ok(policy.next_context_step_cost_mib > 1450);
  assert.equal(policy.next_context_step_risk, "ok");
});

test("does not predict next context risk without comparable sweep data", () => {
  const rows = [
    { id: "one", model: "Q", variant: "9B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 32768", vram_peak_mib: 6200, shared_peak_mib: 100 },
    { id: "two", model: "Q", variant: "9B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 65536", vram_peak_mib: 6900, shared_peak_mib: 150 },
  ];
  const policy = deriveMemoryPolicies(rows, 8192).get("one");
  assert.equal(policy.context_growth_confidence, "unavailable");
  assert.equal(policy.context_growth_mib_per_1k, null);
  assert.equal(policy.next_context_step_risk, "unknown");
});

test("marks next context risk as not applicable at model max context", () => {
  const rows = [
    { id: "a", model: "G", variant: "E4B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 16384", gguf_context_length: 131072, vram_peak_mib: 4200, shared_peak_mib: 100 },
    { id: "b", model: "G", variant: "E4B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 32768", gguf_context_length: 131072, vram_peak_mib: 4400, shared_peak_mib: 120 },
    { id: "c", model: "G", variant: "E4B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 131072", gguf_context_length: 131072, vram_peak_mib: 5600, shared_peak_mib: 200 },
  ];
  const policy = deriveMemoryPolicies(rows, 8192).get("c");
  assert.equal(policy.context_growth_confidence, "measured");
  assert.equal(policy.next_context_step_risk, "not-applicable");
  assert.match(policy.next_context_step_reason, /maximum context/);
});

test("confirms degradation only when KV-fill crosses the cliff with shared allocation", () => {
  const fills = [
    { id: "f1", model: "Q", variant: "9B", sweep: "context", workload_kind: "kv-fill", ok: true, kv_fill_target_tokens: 32000, eval_tps: 40, shared_peak_mib: 100 },
    { id: "f2", model: "Q", variant: "9B", sweep: "context", workload_kind: "kv-fill", ok: true, kv_fill_target_tokens: 65000, eval_tps: 35, shared_peak_mib: 150 },
    { id: "f3", model: "Q", variant: "9B", sweep: "context", workload_kind: "kv-fill", ok: true, kv_fill_target_tokens: 140000, eval_tps: 12, shared_peak_mib: 900 },
  ];
  const policies = deriveMemoryPolicies([...base, ...fills], 8192);
  const baselinePolicy = policies.get("c");
  assert.equal(baselinePolicy.memory_state, "spill_risk");
  assert.equal(baselinePolicy.residency, "shared-allocated");
  assert.equal(baselinePolicy.degradation, "unknown");
  assert.equal(baselinePolicy.cliff_degradation_pct, null);

  const policy = policies.get("f3");
  assert.equal(policy.memory_state, "spill_correlated_degradation");
  assert.equal(policy.residency, "spill-confirmed");
  assert.ok(policy.cliff_degradation_pct > 20);
});

test("severe degradation demotes even when resource fit is not at the edge", () => {
  const rows = [
    { id: "a", model: "A", variant: "4B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 16384", vram_peak_mib: 3000, shared_peak_mib: 0 },
    { id: "b", model: "A", variant: "4B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 32768", vram_peak_mib: 5000, shared_peak_mib: 0 },
    { id: "c", model: "A", variant: "4B", sweep: "context", workload_kind: "baseline", ok: true, extra_args: "--ctx-size 65536", vram_peak_mib: 7600, shared_peak_mib: 0 },
    { id: "f1", model: "A", variant: "4B", sweep: "context", workload_kind: "kv-fill", ok: true, kv_fill_target_tokens: 16000, eval_tps: 40, vram_peak_mib: 4500, shared_peak_mib: 0 },
    { id: "f2", model: "A", variant: "4B", sweep: "context", workload_kind: "kv-fill", ok: true, kv_fill_target_tokens: 32000, eval_tps: 39, vram_peak_mib: 4500, shared_peak_mib: 0 },
    { id: "f3", model: "A", variant: "4B", sweep: "context", workload_kind: "kv-fill", ok: true, kv_fill_target_tokens: 98000, eval_tps: 20, vram_peak_mib: 4500, shared_peak_mib: 0 },
  ];
  const policy = deriveMemoryPolicies(rows, 8192).get("f3");
  assert.equal(policy.resource_fit, "comfortable");
  assert.equal(policy.degradation, "severe");
  assert.equal(policy.recommendation, "stretch-compromise");
  assert.equal(policy.measurement_confidence, "noisy");
});

test("keeps MoE shared allocation ambiguous", () => {
  const policy = deriveMemoryPolicies([{
    id: "m", model: "M", variant: "A3B", sweep: "moe-cpu", workload_kind: "baseline",
    ok: true, vram_peak_mib: 7000, shared_peak_mib: 2000,
  }], 8192).get("m");
  assert.equal(policy.memory_state, "moe_shared_ambiguous");
  assert.equal(policy.residency, "mixed-expected");
  assert.match(policy.residency_reason, /diagnostic/);
  assert.notEqual(policy.resource_fit, "stretch");
});

test("uses canonical budget minus baseline for VRAM pressure", () => {
  const [safe, pressure] = [
    { id: "s", model: "D", variant: "4B", sweep: "context", workload_kind: "baseline", ok: true, vram_peak_mib: 6000, vram_baseline_mib: 1000, shared_peak_mib: 0 },
    { id: "p", model: "E", variant: "4B", sweep: "context", workload_kind: "baseline", ok: true, vram_peak_mib: 7100, vram_baseline_mib: 1000, shared_peak_mib: 0 },
  ];
  const policies = deriveMemoryPolicies([safe, pressure], 8192, { vramBudgetMib: 7782 });
  assert.equal(policies.get("s").residency, "vram-only");
  assert.equal(policies.get("p").residency, "vram-pressure");
  assert.equal(policies.get("p").resource_fit, "max-usage");
  assert.equal(policies.get("p").usability, "unusable");
  assert.equal(policies.get("p").vram_available_for_run_mib, 6782);
  assert.ok(policies.get("p").vram_run_headroom_mib < 1024);
});

test("uses canonical VRAM budget and records NVIDIA provenance", () => {
  const row = {
    id: "driver",
    model: "D",
    variant: "4B",
    sweep: "context",
    workload_kind: "baseline",
    ok: true,
    vram_peak_mib: 7200,
    vram_total_peak_mib: 7200,
    vram_baseline_mib: 1000,
    shared_peak_mib: 0,
    eval_tps: 40,
  };
  const policy = deriveMemoryPolicies([row], 8192, {
    vramBudgetMib: 8006,
    vramDriverUsableMib: 8006,
    vramBudgetSource: "nvidia_fb_reserved",
  }).get("driver");
  assert.equal(policy.vram_available_for_run_mib, 7006);
  assert.equal(policy.vram_driver_usable_mib, 8006);
  assert.equal(policy.vram_budget_source, "nvidia_fb_reserved");
  assert.equal(policy.vram_run_headroom_mib, 806);
});

test("decode usability stays primary while response usability reports interactivity", () => {
  const row = {
    id: "slow-response",
    model: "L",
    variant: "8B",
    ok: true,
    vram_peak_mib: 3000,
    shared_peak_mib: 0,
    eval_tps: 35,
    e2e_ttft_ms: 12_000,
  };
  const policy = deriveMemoryPolicies([row], 8192).get("slow-response");
  assert.equal(policy.decode_usability, "fast-chat");
  assert.equal(policy.response_usability, "background");
  assert.equal(policy.usability, "fast-chat");
  assert.equal(policy.response_usability_ms, 12_000);
});

test("minor shared below threshold stays dedicated and limited rows are not right-sized", () => {
  const rows = [
    { id: "minor", model: "Q", variant: "0.8B", ok: true, vram_peak_mib: 4100, vram_baseline_mib: 0, shared_peak_mib: 346, eval_tps: 83 },
    { id: "limited", model: "Q", variant: "0.8B", ok: true, vram_peak_mib: 2900, vram_baseline_mib: 0, shared_peak_mib: 541, eval_tps: 62, extra_args: "--cache-type-k q5_1 --cache-type-v q5_1" },
    {
      id: "q51-noisy",
      model: "Q",
      variant: "0.8B",
      ok: true,
      vram_peak_mib: 3500,
      vram_baseline_mib: 0,
      shared_peak_mib: 0,
      eval_tps: 62,
      eval_spread_pct: 20,
      extra_args: "--cache-type-k q5_1 --cache-type-v q5_1",
    },
  ];
  const policies = deriveMemoryPolicies(rows, 8192, { vramBudgetMib: 8006 });
  assert.equal(policies.get("minor").memory_state, "dedicated");
  assert.equal(policies.get("minor").residency, "vram-only");
  assert.equal(policies.get("minor").measurement_confidence, "reliable");
  assert.equal(policies.get("limited").memory_state, "dedicated");
  assert.equal(policies.get("limited").residency, "vram-only");
  assert.equal(policies.get("limited").resource_fit, "light-fit");
  assert.equal(policies.get("limited").measurement_confidence, "limited");
  assert.equal(policies.get("limited").recommendation, "edge-candidate");
  assert.equal(policies.get("q51-noisy").measurement_confidence, "limited");
  assert.equal(policies.get("q51-noisy").recommendation, "edge-candidate");
});

test("derives recommendation axes from resource fit and usability", () => {
  const rows = [
    { id: "light", model: "R", variant: "1B", ok: true, vram_peak_mib: 1000, vram_baseline_mib: 0, shared_peak_mib: 0, eval_tps: 80 },
    { id: "loaded", model: "S", variant: "4B", ok: true, vram_peak_mib: 6200, vram_baseline_mib: 0, shared_peak_mib: 0, eval_tps: 40 },
    { id: "crawl", model: "T", variant: "120B", ok: true, vram_peak_mib: 7600, vram_baseline_mib: 0, shared_peak_mib: 2200, eval_tps: 1.5 },
  ];
  const policies = deriveMemoryPolicies(rows, 8192, { vramBudgetMib: 7782 });
  assert.equal(policies.get("light").resource_fit, "light-fit");
  assert.equal(policies.get("light").recommendation, "efficient-candidate");
  assert.equal(policies.get("loaded").resource_fit, "loaded");
  assert.equal(policies.get("loaded").recommendation, "right-sized-candidate");
  assert.equal(policies.get("crawl").usability, "crawl");
  assert.equal(policies.get("crawl").recommendation, "experimental");
});

test("CUDA allocation failures are failed and unusable, not stretch", () => {
  const policy = deriveMemoryPolicies([{
    id: "cuda-oom",
    model: "O",
    variant: "35B",
    ok: false,
    ready: false,
    error: "cudaMalloc failed: out of memory; failed to allocate buffer for kv cache",
    vram_peak_mib: 7900,
    shared_peak_mib: 1800,
    eval_tps: null,
  }], 8192, { vramBudgetMib: 8006 }).get("cuda-oom");
  assert.equal(policy.residency, "memory-failed");
  assert.equal(policy.resource_fit, "unknown");
  assert.equal(policy.usability, "unusable");
  assert.equal(policy.measurement_confidence, "failed");
  assert.equal(policy.recommendation, "failed");
});
