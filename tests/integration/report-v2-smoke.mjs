import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const template = await readFile(join(root, "templates", "reports", "v2", "generated-template.html"), "utf8");
const scriptMatch = template.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "V2 template must contain one script block");

const session = { bench_session_id:"v2-smoke", bench_session_started_at:"2026-07-14T12:00:00.000Z" };
const baseline = (id, evalTps, vram, ram) => ({
  id, model:"Gemma 4 26B A4B", ok:true, eval_tps:evalTps,
  requested_context_size:131072, requested_parallel:1,
  requested_cache_type_k:"q8_0", requested_cache_type_v:"q8_0",
  vram_total_peak_mib:vram, vram_baseline_mib:800,
  ram_used_peak_mib:ram, shared_peak_mib:120,
  shared_baseline_mib:50, shared_model_ready_mib:140,
  shared_total_peak_mib:180, shared_request_peak_mib:170,
  extra_args:`--ctx-size 131072 --gpu-layers ${id === "internal-a" ? 25 : 26} --cache-type-k q8_0 --cache-type-v q8_0`,
  ...session,
});
const rows = [baseline("internal-a", 12.4, 7900, 5300), baseline("internal-b", 12.1, 7500, 5800)];
const candidate = (index, axes, betterOn, worseOn) => ({
  candidate:{
    runConfigId:rows[index].id, model:rows[index].model,
    capabilityTotalParams:26_000_000_000, capabilitySource:"gguf-tensor-shapes",
    baseline:rows[index], workloads:{ "kv-cache-fill:131072":rows[index] },
    inventoryStatusByWorkload:{ "kv-cache-fill:131072":"observed" },
  },
  eligible:true, baselineStatus:"observed", rankingEvalTps:axes.targetEvalTps,
  workloads:[{ definition:{ id:"kv-cache-fill:131072", kind:"kv-cache-fill", targetTokens:131072 }, status:"observed", result:rows[index] }],
  balancedAxes:axes,
  tradeoffs:[{ againstRunConfigId:rows[1 - index].id, betterOn, worseOn, equalOn:["sharedClass"] }],
  dominatedByRunConfigIds:[],
});
const alternatives = [
  candidate(0, { targetEvalTps:12.4, targetPreparationMs:9100, targetPreparationSource:"prompt_ms", attributableVramMib:7100, ramUsedPeakMib:5300, sharedPeakMib:120, sharedClass:"below-material-shared" }, ["targetEvalTps","ramUsedPeakMib"], ["targetPreparationMs","attributableVramMib"]),
  candidate(1, { targetEvalTps:12.1, targetPreparationMs:8700, targetPreparationSource:"prompt_ms", attributableVramMib:6700, ramUsedPeakMib:5800, sharedPeakMib:118, sharedClass:"below-material-shared" }, ["targetPreparationMs","attributableVramMib"], ["targetEvalTps","ramUsedPeakMib"]),
];
const policy = {
  status:"no-winner", reason:"ambiguous_balanced_tradeoff", category:"best-balanced-config", session,
  constraints:{
    evalFloorTps:7, evalFloorProfile:"chat", contextTokens:131072, parallelism:1,
    requiredWorkloads:[{ id:"kv-cache-fill:131072", kind:"kv-cache-fill", targetTokens:131072 }],
    rankingWorkloadId:"kv-cache-fill:131072",
  },
  candidates:alternatives, balancedFrontier:alternatives, winner:null,
};
const cfg = { hardware:{ gpu_name:"Test GPU", vram_total_mib:8192, system_ram_total_mib:24576 } };

let script = scriptMatch[1]
  .replace(/%%DATA%%/, JSON.stringify(rows))
  .replace(/%%WINNERS%%/, "[]")
  .replace(/%%CFG%%/, JSON.stringify(cfg))
  .replace(/%%POLICY%%/, JSON.stringify(policy))
  .replace(/%%NOW%%/, "2026-07-14 14:00");

const elements = new Map();
const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, { innerHTML:"", textContent:"" });
    return elements.get(id);
  },
};
new Function("document", script)(document);

const decisionHtml = elements.get("decision-content").innerHTML;
const coverageHtml = elements.get("coverage-content").innerHTML;
const comparisonHtml = elements.get("comparison-content").innerHTML;
assert.match(decisionHtml, /Faster generation \+ Lower RAM/i);
assert.match(decisionHtml, /Lower VRAM \+ Faster KV cache fill/i);
assert.match(decisionHtml, /Shared system total: before server 50 MiB; model ready 140 MiB; whole-run peak 180 MiB; request peak 170 MiB/i);
assert.doesNotMatch(decisionHtml, /<h3[^>]*>\s*(?:internal-a|internal-b)/i);
assert.match(coverageHtml, /Measured/);
assert.match(comparisonHtml, /generation -0\.3 tokens\/s/i);
assert.match(comparisonHtml, /VRAM -400 MiB/i);
assert.match(comparisonHtml, /id="compare-option-first"/i);
assert.match(comparisonHtml, /id="compare-option-second"/i);
assert.match(comparisonHtml, /class="compare-card/i);
assert.match(comparisonHtml, /class="radar-shape-a"/i);
assert.match(comparisonHtml, /12\.4 tokens\/s/i);
assert.match(comparisonHtml, /7,100 MiB/i);
assert.match(comparisonHtml, /higher is better/i);
assert.match(comparisonHtml, /lower is better/i);
assert.match(comparisonHtml, /never used by the winner policy/i);
const measuredHtml = elements.get("measured-content").innerHTML;
assert.match(measuredHtml, /id="measured-filter"/i);
assert.match(measuredHtml, /data-sort-key="evalTps"/i);
assert.match(measuredHtml, /data-column-toggle/i);
assert.match(measuredHtml, /Visible columns/i);
const hardwareHtml = elements.get("hardware-content").innerHTML;
const reportStatusHtml = elements.get("report-status").innerHTML;
assert.match(hardwareHtml, /Test GPU/i);
assert.match(hardwareHtml, /8 GiB/i);
assert.match(hardwareHtml, /24 GiB/i);
assert.match(hardwareHtml, /class="hardware-list"/i);
assert.match(reportStatusHtml, /Review alternatives/i);
function renderV2(policyInput, dataInput, winnersInput = []) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { innerHTML:"", textContent:"" });
      return elements.get(id);
    },
  };
  const source = scriptMatch[1]
    .replace(/%%DATA%%/, JSON.stringify(dataInput))
    .replace(/%%WINNERS%%/, JSON.stringify(winnersInput))
    .replace(/%%CFG%%/, JSON.stringify(cfg))
    .replace(/%%POLICY%%/, JSON.stringify(policyInput))
    .replace(/%%NOW%%/, "2026-07-14 14:00");
  new Function("document", source)(document);
  return elements;
}

const targetRow = (baselineRow, id, overrides = {}) => ({
  ...baselineRow,
  id,
  workload_id:"kv-cache-fill:131072",
  workload_kind:"kv-cache-fill",
  workload_target_tokens:131072,
  prompt_n:131072,
  prompt_ms:4321,
  eval_tps:31.25,
  vram_process_peak_mib:null,
  vram_total_peak_mib:6123,
  ram_used_peak_mib:2345,
  shared_peak_mib:88,
  ok:true,
  ...overrides,
});
const targetCandidate = (baselineRow, target, status = "observed", eligible = true) => ({
  candidate:{
    runConfigId:baselineRow.id,
    model:baselineRow.model,
    baseline:baselineRow,
    workloads:target ? { "kv-cache-fill:131072":target } : {},
    inventoryStatusByWorkload:{ "kv-cache-fill:131072":status },
  },
  eligible,
  baselineStatus:"observed",
  rankingEvalTps:target?.eval_tps ?? null,
  workloads:[{
    definition:{ id:"kv-cache-fill:131072", kind:"kv-cache-fill", targetTokens:131072 },
    status,
    result:target,
  }],
  balancedAxes:null,
  tradeoffs:[],
  dominatedByRunConfigIds:[],
});

const fastBaselineA = {
  ...rows[0],
  requested_gpu_layers:91,
  requested_n_cpu_moe:17,
  extra_args:"--ctx-size 131072 --cache-type-k q8_0 --cache-type-v q8_0",
};
const fastBaselineB = {
  ...rows[1],
  requested_gpu_layers:null,
  requested_n_cpu_moe:null,
  extra_args:"--ctx-size 131072 --gpu-layers 88 --n-cpu-moe 9 --cache-type-k q8_0 --cache-type-v q8_0",
};
const fastTargetA = targetRow(fastBaselineA, "fast-target-a");
const fastTargetB = targetRow(fastBaselineB, "fast-target-b", {
  prompt_ms:5432,
  eval_tps:30.5,
  vram_total_peak_mib:6234,
  ram_used_peak_mib:2456,
  shared_peak_mib:null,
});
const fastA = targetCandidate(fastBaselineA, fastTargetA);
const fastB = targetCandidate(fastBaselineB, fastTargetB);
const fastestPolicy = {
  status:"winner",
  reason:"winner_selected",
  category:"fastest-usable-eval",
  session,
  constraints:policy.constraints,
  candidates:[fastA, fastB],
  balancedFrontier:[],
  winner:fastA,
};
const fastestReport = renderV2(
  fastestPolicy,
  [fastBaselineA, fastBaselineB, fastTargetA, fastTargetB],
);
const fastestComparison = fastestReport.get("comparison-content").innerHTML;
assert.match(fastestComparison, /31\.25 tokens\/s/i);
assert.match(fastestComparison, /4\.32 s/i);
assert.match(fastestComparison, /6,123 MiB/i);
assert.match(fastestComparison, /2,345 MiB/i);
assert.doesNotMatch(fastestComparison, /7,900 MiB/i);
assert.match(fastestComparison, /GPU offload 91 layers/i);
assert.match(fastestComparison, /CPU expert offload 17 layers/i);
assert.match(fastestComparison, /GPU offload 88 layers/i);
assert.match(fastestComparison, /CPU expert offload 9 layers/i);
assert.match(fastestComparison, /radar-axis unavailable/i);
assert.match(fastestComparison, /\(unavailable\)/i);
assert.match(fastestComparison, /Dashed axes are unavailable/i);
assert.match(fastestComparison, /not comparable/i);

const dominatedRow = {
  ...rows[1],
  id:"dominated-first-in-input",
  requested_gpu_layers:24,
  extra_args:"--ctx-size 131072 --cache-type-k q8_0 --cache-type-v q8_0",
};
const dominatedCandidate = {
  ...alternatives[1],
  candidate:{
    ...alternatives[1].candidate,
    runConfigId:dominatedRow.id,
    baseline:dominatedRow,
    workloads:{ "kv-cache-fill:131072":dominatedRow },
  },
  eligible:false,
  ineligibilityReasons:["test"],
  workloads:alternatives[1].workloads.map(workload => ({ ...workload, result:dominatedRow })),
  dominatedByRunConfigIds:[rows[0].id],
};
const frontierPolicy = {
  ...policy,
  candidates:[dominatedCandidate, ...alternatives],
  balancedFrontier:alternatives,
};
const frontierReport = renderV2(frontierPolicy, [...rows, dominatedRow]);
const frontierComparison = frontierReport.get("comparison-content").innerHTML;
const firstSelectStart = frontierComparison.indexOf('<select id="compare-option-first"');
const firstSelectEnd = frontierComparison.indexOf("</select>", firstSelectStart);
const frontierFirstSelect = frontierComparison.slice(firstSelectStart, firstSelectEnd);
assert.ok(frontierFirstSelect.indexOf("GPU offload 25 layers") >= 0);
assert.ok(frontierFirstSelect.indexOf("GPU offload 24 layers") >= 0);
assert.ok(
  frontierFirstSelect.indexOf("GPU offload 25 layers")
    < frontierFirstSelect.indexOf("GPU offload 24 layers"),
  "balanced frontier must be ordered before dominated options",
);
assert.match(frontierFirstSelect, /<option[^>]*selected[^>]*>[^<]*GPU offload 25 layers/i);

const provenanceMismatch = renderV2(
  {
    ...fastestPolicy,
    session:{ bench_session_id:"different-session", bench_session_started_at:"2026-07-14T13:00:00.000Z" },
  },
  [fastBaselineA, fastBaselineB, fastTargetA, fastTargetB],
);
const provenanceComparison = provenanceMismatch.get("comparison-content").innerHTML;
assert.match(provenanceComparison, /Comparison unavailable/i);
assert.doesNotMatch(provenanceComparison, /compare-option-first|radar-shape-a/i);

const failedTarget = targetRow(fastBaselineA, "failed-target", { ok:false });
const failedCandidate = targetCandidate(fastBaselineA, failedTarget, "failed", false);
const missingCandidate = targetCandidate(fastBaselineB, null, "missing", false);
const failedEvidenceReport = renderV2(
  {
    ...fastestPolicy,
    status:"no-winner",
    reason:"no_eligible_candidate",
    candidates:[failedCandidate, missingCandidate],
    winner:null,
  },
  [fastBaselineA, fastBaselineB, failedTarget],
);
const failedEvidenceComparison = failedEvidenceReport.get("comparison-content").innerHTML;
assert.match(failedEvidenceComparison, /Required evidence failed/i);
assert.match(failedEvidenceComparison, /Required target evidence missing/i);

const unconfirmedCandidate = targetCandidate(fastBaselineA, fastTargetA, "unconfirmed", false);
const measuredIneligible = targetCandidate(fastBaselineB, fastTargetB, "observed", false);
const unconfirmedReport = renderV2(
  {
    ...fastestPolicy,
    status:"no-winner",
    reason:"no_eligible_candidate",
    candidates:[unconfirmedCandidate, measuredIneligible],
    winner:null,
  },
  [fastBaselineA, fastBaselineB, fastTargetA, fastTargetB],
);
const unconfirmedComparison = unconfirmedReport.get("comparison-content").innerHTML;
assert.match(unconfirmedComparison, /Required target evidence not confirmed/i);
assert.match(unconfirmedComparison, /Measured, not eligible for the selected policy/i);

const qwenRow = {
  ...rows[0], id:"qwen-fast", model:"Qwen Medium", variant:"Q4_K_M",
  model_path:"C:\\models\\qwen-medium-q4.gguf",
  bench_session_id:"deep-qwen-q4", bench_session_started_at:"2026-07-14T09:00:00.000Z",
};
const qwenLeanRow = {
  ...rows[1], id:"qwen-lean", model:"Qwen Medium", variant:"Q8_0",
  model_path:"C:\\models\\qwen-medium-q8.gguf", eval_tps:11.9,
  bench_session_id:"deep-qwen-q8", bench_session_started_at:"2026-07-14T10:00:00.000Z",
};
const gemmaRow = {
  ...rows[1], id:"gemma-lean", model:"Gemma Large", variant:"Q8_0",
  model_path:"C:\\models\\gemma-large-q8.gguf",
  bench_session_id:"deep-gemma", bench_session_started_at:"2026-07-13T18:00:00.000Z",
};
const remapAlternative = (source, row, againstId) => ({
  ...source,
  candidate:{ ...source.candidate, runConfigId:row.id, model:row.model, baseline:row, workloads:{ "kv-cache-fill:131072":row } },
  workloads:source.workloads.map(workload => ({ ...workload, result:row })),
  tradeoffs:source.tradeoffs.map(tradeoff => ({ ...tradeoff, againstRunConfigId:againstId })),
});
const qwenFast = remapAlternative(alternatives[0], qwenRow, qwenLeanRow.id);
const qwenLean = remapAlternative(alternatives[1], qwenLeanRow, qwenRow.id);
const gemmaLean = remapAlternative(alternatives[1], gemmaRow, qwenRow.id);
const localDecision = (modelAlternatives, reason = "winner_selected") => ({
  status:modelAlternatives.length === 1 ? "winner" : "no-winner",
  reason:modelAlternatives.length === 1 ? reason : "ambiguous_balanced_tradeoff",
  category:"best-balanced-config", constraints:policy.constraints, constraintErrors:[],
  winner:modelAlternatives.length === 1 ? modelAlternatives[0] : null,
  candidates:modelAlternatives, balancedFrontier:modelAlternatives,
});
const modelFrontier = (row, capabilityClass, capabilityTotalParams, alternative) => ({
  exactModelId:row.model_path + " :: " + row.variant,
  model:row.model,
  variant:row.variant,
  modelPath:row.model_path,
  capabilityClass,
  capabilityTotalParams,
  capabilitySource:"gguf-tensor-shapes",
  evidenceIssues:[],
  candidateCount:1,
  localDecision:localDecision([alternative]),
  primaryKvIdentities:["q8_0/q8_0"],
  targetKvIdentities:["q8_0/q8_0"],
  frontier:[alternative],
});
const qwenQ4Frontier = modelFrontier(qwenRow, "medium", 12_000_000_000, qwenFast);
const qwenQ8Frontier = modelFrontier(qwenLeanRow, "medium", 12_000_000_000, qwenLean);
const gemmaFrontier = modelFrontier(gemmaRow, "large", 26_000_000_000, gemmaLean);
const layer2Policy = {
  category:"best-balanced-model", grouping:"capability-class", status:"evaluated",
  reason:"capability_groups_evaluated", constraints:policy.constraints, constraintErrors:[],
  groups:[
    {
      capabilityClass:"medium", status:"no-winner", reason:"ambiguous_model_tradeoff",
      candidateCount:2, modelCount:2,
      winnerModel:null, winnerVariant:null, winnerModelPath:null, winnerExactModelId:null,
      modelFrontiers:[qwenQ4Frontier, qwenQ8Frontier],
      frontier:[qwenFast, qwenLean],
    },
    {
      capabilityClass:"large", status:"winner", reason:"winner_model_selected",
      candidateCount:1, modelCount:1,
      winnerModel:gemmaRow.model,
      winnerVariant:gemmaRow.variant,
      winnerModelPath:gemmaRow.model_path,
      winnerExactModelId:gemmaFrontier.exactModelId,
      modelFrontiers:[gemmaFrontier],
      frontier:[gemmaLean],
    },
  ],
};
const layer2 = renderV2(layer2Policy, [qwenRow, qwenLeanRow, gemmaRow], [
  { model:qwenRow.model, winner_id:qwenRow.id, bat:"qwen-q4.bat" },
  { model:qwenLeanRow.model, winner_id:qwenLeanRow.id, bat:"qwen-q8.bat" },
  { model:gemmaRow.model, winner_id:gemmaRow.id, bat:"gemma.bat" },
]);
const layer2Decision = layer2.get("decision-content").innerHTML;
const layer2Coverage = layer2.get("coverage-content").innerHTML;
const layer2Summary = layer2.get("summary-content").innerHTML;
const layer2Measured = layer2.get("measured-content").innerHTML;
const layer2Details = layer2.get("details-content").innerHTML;
assert.match(layer2Decision, /Capability class: Medium/i);
assert.match(layer2Decision, /2 balanced model options/i);
assert.ok(layer2Decision.includes("Qwen Medium | Q4_K_M | qwen-medium-q4.gguf"));
assert.ok(layer2Decision.includes("Qwen Medium | Q8_0 | qwen-medium-q8.gguf"));
assert.ok(layer2Decision.includes("Recommended model: Gemma Large | Q8_0 | gemma-large-q8.gguf"));
assert.match(layer2Decision, /Model identity:/i);
assert.match(layer2Decision, /Model path:/i);
assert.doesNotMatch(layer2Decision, /Open recommended launcher/i);
assert.ok(layer2Coverage.includes("Qwen Medium | Q4_K_M | qwen-medium-q4.gguf"));
assert.ok(layer2Coverage.includes("Qwen Medium | Q8_0 | qwen-medium-q8.gguf"));
assert.match(layer2Coverage, /Measured/);
assert.match(layer2Summary, /model-comparison campaign/i);
assert.ok(layer2Summary.includes("<b>3</b><span>exact models in campaign</span>"));
assert.ok(layer2Summary.includes("<b>3</b><span>measured rows</span>"));
assert.match(layer2Measured, /qwen-medium-q4.gguf/i);
assert.match(layer2Measured, /qwen-medium-q8.gguf/i);
assert.match(layer2Measured, /gemma-large-q8.gguf/i);
assert.match(layer2.get("comparison-content").innerHTML, /Qwen Medium \| Q4_K_M \| qwen-medium-q4.gguf/i);
assert.match(layer2.get("comparison-content").innerHTML, /Gemma Large \| Q8_0 \| gemma-large-q8.gguf/i);
assert.match(layer2Details, /Linked session 1/i);
assert.match(layer2Details, /deep-qwen-q4/i);
assert.match(layer2Details, /deep-qwen-q8/i);
assert.match(layer2Details, /deep-gemma/i);
assert.equal(layer2.get("summary-heading").textContent, "Campaign summary");
assert.equal(layer2.get("details-heading").textContent, "Campaign details");
assert.match(layer2.get("measured-lede").textContent, /campaign sessions/i);
assert.match(layer2.get("report-subtitle").textContent, /across 3 linked sessions/i);
assert.ok(template.includes(".option details code { display:block; min-width:0; max-width:100%; margin-top:4px; overflow-wrap:anywhere; word-break:break-word; white-space:pre-wrap; }"));
const evidenceFrontier = {
  ...qwenQ4Frontier,
  exactModelId:"unverified :: qwen-fast",
  modelPath:null,
  evidenceIssues:[
    "exact_model_identity_missing",
    "exact_model_identity_mismatch",
    "capability_metadata_inconsistent",
  ],
};
const evidencePolicy = {
  ...layer2Policy,
  groups:[{
    capabilityClass:"medium",
    status:"no-winner",
    reason:"incomplete_balanced_evidence",
    candidateCount:1,
    modelCount:1,
    winnerModel:null,
    winnerVariant:null,
    winnerModelPath:null,
    winnerExactModelId:null,
    modelFrontiers:[evidenceFrontier],
    frontier:[],
  }],
};
const evidenceReport = renderV2(evidencePolicy, [qwenRow]);
const evidenceDecision = evidenceReport.get("decision-content").innerHTML;
assert.match(evidenceDecision, /Model evidence incomplete/i);
assert.match(evidenceDecision, /Why these models cannot be compared/i);
assert.match(evidenceDecision, /Exact model identity missing/i);
assert.match(evidenceDecision, /Exact model identity inconsistent/i);
assert.match(evidenceDecision, /Capability metadata inconsistent/i);
assert.match(evidenceDecision, /A model path is absent/i);
assert.match(evidenceDecision, /Rows assigned to this candidate disagree/i);
assert.match(evidenceDecision, /total-parameter metadata disagrees/i);
assert.match(evidenceDecision, /Technical evidence codes/i);
assert.match(evidenceDecision, /exact_model_identity_missing/i);
assert.match(evidenceDecision, /exact_model_identity_mismatch/i);
assert.match(evidenceDecision, /capability_metadata_inconsistent/i);

const mismatchPolicy = {
  ...layer2Policy,
  groups:[{
    capabilityClass:"medium",
    status:"no-winner",
    reason:"target_identity_mismatch",
    candidateCount:2,
    modelCount:2,
    winnerModel:null,
    winnerVariant:null,
    winnerModelPath:null,
    winnerExactModelId:null,
    primaryKvIdentities:["f16/f16", "q8_0/q8_0"],
    targetKvIdentities:["q8_0/q8_0"],
    modelFrontiers:[qwenQ4Frontier, qwenQ8Frontier],
    frontier:[],
  }],
};
const mismatchReport = renderV2(mismatchPolicy, [qwenRow, qwenLeanRow]);
const mismatchDecision = mismatchReport.get("decision-content").innerHTML;
assert.match(mismatchDecision, /Target identity mismatch/i);
assert.match(mismatchDecision, /do not share one verified primary and target KV-cache identity/i);
assert.match(mismatchDecision, /not comparable for this target/i);
assert.doesNotMatch(mismatchDecision, /No configuration met the target/i);

const diagnosticPolicy = {
  status:"not-evaluated",
  reason:"recommendation_not_requested",
  category:null,
  constraintErrors:[],
  winner:null,
  candidates:[],
  balancedFrontier:[],
};
const diagnosticReport = renderV2(diagnosticPolicy, [qwenRow]);
assert.match(diagnosticReport.get("decision-content").innerHTML, /Recommendation not evaluated/i);
assert.match(diagnosticReport.get("decision-content").innerHTML, /No recommendation policy was requested or evaluated/i);
assert.match(diagnosticReport.get("summary-content").innerHTML, /diagnostic benchmark measurements/i);
assert.match(diagnosticReport.get("report-subtitle").textContent, /Diagnostic benchmark/i);
assert.doesNotMatch(diagnosticReport.get("decision-content").innerHTML, /No configuration met the target/i);

const canonicalFillRow = {
  ...rows[0],
  id:"canonical-fill",
  workload_id:"kv-cache-fill:65536",
  workload_kind:"kv-cache-fill",
  workload_target_tokens:65536,
  prompt_n:65536,
  prompt_ms:3200,
  prompt_tps:20480,
  eval_n:128,
  eval_ms:640,
  eval_tps:200,
  resident_context_response:{
    ok:true,
    output_tokens:8,
    reused_tokens:65020,
    recomputed_prefix_tokens:516,
    suffix_tokens:13,
    prompt_tokens:529,
    prompt_ms:26,
    prompt_tps:20346.2,
    response_latency_ms:175,
    total_request_ms:202,
    error:null,
  },
};
const legacyPrefillRow = {
  ...rows[0],
  id:"legacy-prefill",
  workload_id:"prefill:65536",
  workload_kind:"prefill",
  prefill_target_tokens:65536,
  prompt_ms:3400,
  prompt_tps:19275,
};
const legacyKvFillRow = {
  ...rows[0],
  id:"legacy-kv-fill",
  workload_id:"kv-fill:65536",
  workload_kind:"kv-fill",
  kv_fill_target_tokens:65536,
  kv_fill_ms:3600,
  eval_tps:190,
};
const workloadSemanticsReport = renderV2(
  diagnosticPolicy,
  [canonicalFillRow, legacyPrefillRow, legacyKvFillRow],
);
const workloadMeasured = workloadSemanticsReport.get("measured-content").innerHTML;
const workloadLeaderboard = workloadSemanticsReport.get("leaderboard-content").innerHTML;
assert.match(workloadMeasured, /KV cache fill \(ms\)/i);
assert.match(workloadMeasured, /KV cache fill \(tokens\/s\)/i);
assert.match(workloadMeasured, /Generation \(ms\)/i);
assert.match(workloadMeasured, /Generation \(tokens\/s\)/i);
assert.match(workloadMeasured, /Resident-context response latency/i);
assert.match(workloadMeasured, /175 ms/i);
assert.match(workloadMeasured, /8-token probe; advisory; outside ranking/i);
assert.match(workloadMeasured, /Legacy prefill/i);
assert.match(workloadMeasured, /Legacy KV-fill/i);
assert.match(workloadLeaderboard, /KV cache fill 65\.5K/i);
assert.match(workloadLeaderboard, /Legacy prefill 65\.5K/i);
assert.match(workloadLeaderboard, /Legacy KV-fill 65\.5K/i);
assert.doesNotMatch(workloadLeaderboard, /Resident-context response latency/i);

console.log("OK: report V2 renders diagnostic, single-model, Layer 2, and evidence-specific no-winner decisions");
