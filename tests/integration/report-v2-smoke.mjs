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
const baseline = (id, evalTps, vram, systemRamPressure, residentRam) => ({
  id, run_config_id:id, workload_id:"baseline", workload_kind:"baseline",
  model:"Gemma 4 26B A4B", model_path:"C:\\models\\gemma-4.gguf", ok:true,
  prompt_ms:120, prompt_tps:evalTps * 100, eval_tps:evalTps,
  requested_context_size:131072, requested_parallel:1,
  requested_cache_type_k:"q8_0", requested_cache_type_v:"q8_0",
  vram_total_peak_mib:vram, vram_baseline_mib:800,
  ram_used_peak_mib:systemRamPressure,
  process_working_set_peak_mib:residentRam,
  shared_peak_mib:120,
  shared_baseline_mib:50, shared_model_ready_mib:140,
  shared_total_peak_mib:180, shared_request_peak_mib:170,
  extra_args:`--ctx-size 131072 --gpu-layers ${id === "internal-a" ? 25 : 26} --cache-type-k q8_0 --cache-type-v q8_0`,
  ...session,
});
const rows = [
  baseline("internal-a", 12.4, 7900, 5300, 20034),
  baseline("internal-b", 12.1, 7500, 5800, 20336),
];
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
assert.match(decisionHtml, /Faster generation \+ Lower system RAM pressure/i);
assert.match(decisionHtml, /Lower VRAM \+ Faster KV cache fill/i);
assert.match(decisionHtml, /Process resident RAM peak/i);
assert.match(decisionHtml, /System RAM pressure Δ/i);
assert.match(decisionHtml, /20,034 MiB/i);
assert.match(decisionHtml, /5,300 MiB/i);
assert.match(decisionHtml, /Shared system total: before server 50 MiB; model ready 140 MiB; whole-run peak 180 MiB; request peak 170 MiB/i);
assert.doesNotMatch(decisionHtml, /<h3[^>]*>\s*(?:internal-a|internal-b)/i);
assert.match(coverageHtml, /Measured/);
assert.match(comparisonHtml, /generation -0\.3 tokens\/s/i);
assert.match(comparisonHtml, /Prompt read speed/i);
assert.match(comparisonHtml, /normalized 0\.9/i);
assert.match(comparisonHtml, /VRAM -400 MiB/i);
assert.match(comparisonHtml, /id="compare-option-first"/i);
assert.match(comparisonHtml, /id="compare-option-second"/i);
assert.match(comparisonHtml, /class="compare-card/i);
assert.match(comparisonHtml, /class="radar-shape-a"/i);
assert.match(comparisonHtml, /12\.4 tokens\/s/i);
assert.match(comparisonHtml, /7,100 MiB/i);
assert.match(comparisonHtml, /Process resident RAM peak/i);
assert.match(comparisonHtml, /Median of the per-run peak physical working set observed for the llama-server process/i);
assert.match(comparisonHtml, /resident RAM \+302 MiB/i);
assert.match(comparisonHtml, /20,034 MiB/i);
assert.match(comparisonHtml, /20,336 MiB/i);
assert.doesNotMatch(comparisonHtml, /5,300 MiB|5,800 MiB/i);
assert.match(comparisonHtml, /higher is better/i);
assert.match(comparisonHtml, /lower is better/i);
assert.match(comparisonHtml, /never used by the winner policy/i);
const measuredHtml = elements.get("measured-content").innerHTML;
const leaderboardHtml = elements.get("leaderboard-content").innerHTML;
assert.match(measuredHtml, /id="measured-filter"/i);
assert.match(measuredHtml, /data-sort-key="evalTps"/i);
assert.match(measuredHtml, /data-column-toggle/i);
assert.match(measuredHtml, /Visible columns/i);
assert.match(measuredHtml, /aria-live="polite"/i);
assert.doesNotMatch(measuredHtml + leaderboardHtml, />sort<\/span>/i);
assert.match(measuredHtml, /class="sort-marker"[^>]*>[↑↓↕]</i);
assert.doesNotMatch(leaderboardHtml, /class="sort-marker"/i);
assert.match(leaderboardHtml, /Sort candidates/i);
assert.match(measuredHtml, /Process resident RAM peak/i);
assert.match(measuredHtml, /System RAM pressure Δ/i);
assert.match(leaderboardHtml, /Resident RAM/i);
assert.match(leaderboardHtml, /System RAM Δ/i);
for (const tableHtml of [measuredHtml, leaderboardHtml]) {
  assert.match(tableHtml, /20,034 MiB/i);
  assert.match(tableHtml, /5,300 MiB/i);
}
const frontierHtml = elements.get("frontier-content").innerHTML;
assert.match(frontierHtml, /View plotted values \(2\)/i);
assert.match(frontierHtml, /Values plotted for generation throughput against Resident RAM/i);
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
assert.match(fastestComparison, /20,034 MiB/i);
assert.doesNotMatch(fastestComparison, /2,345 MiB|2,456 MiB/i);
assert.doesNotMatch(fastestComparison, /7,900 MiB/i);
assert.match(fastestComparison, /GPU offload 91 layers/i);
assert.match(fastestComparison, /CPU expert offload 17 layers/i);
assert.match(fastestComparison, /GPU offload 88 layers/i);
assert.match(fastestComparison, /CPU expert offload 9 layers/i);
assert.match(fastestComparison, /radar-axis unavailable/i);
assert.match(fastestComparison, /\(unavailable\)/i);
assert.match(fastestComparison, /Dashed axes lack comparable data/i);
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
const diagnosticDecisionHtml = diagnosticReport.get("decision-content").innerHTML;
assert.match(diagnosticDecisionHtml, /Recommendation not evaluated/i);
assert.match(diagnosticDecisionHtml, /No recommendation policy was requested or evaluated/i);
assert.equal(
  (diagnosticDecisionHtml.match(/No recommendation policy was requested or evaluated/gi) || []).length,
  1,
);
assert.match(diagnosticReport.get("summary-content").innerHTML, /selected diagnostic benchmark session/i);
assert.match(diagnosticReport.get("report-subtitle").textContent, /Diagnostic benchmark/i);
assert.doesNotMatch(diagnosticDecisionHtml, /No configuration met the target/i);
assert.doesNotMatch(diagnosticReport.get("report-title").textContent, /\.gguf/i);

const diagnosticSession = {
  bench_session_id:"diagnostic-comparison",
  bench_session_started_at:"2026-07-14T15:00:00.000Z",
};
const diagnosticFailed = {
  ...qwenRow,
  ...diagnosticSession,
  id:"diagnostic-failed-first",
  ok:false,
  eval_tps:null,
  prompt_tps:null,
  requested_n_cpu_moe:23,
};
const diagnosticMeasured = {
  ...qwenRow,
  ...diagnosticSession,
  id:"diagnostic-measured",
  requested_n_cpu_moe:29,
};
const diagnosticControl = {
  ...qwenRow,
  ...diagnosticSession,
  id:"diagnostic-control",
  control_kind:"vanilla",
  requested_n_cpu_moe:null,
  requested_gpu_layers:null,
  extra_args:"",
};
const diagnosticComparisonReport = renderV2(
  diagnosticPolicy,
  [diagnosticFailed, diagnosticMeasured, diagnosticControl],
);
const diagnosticComparisonHtml = diagnosticComparisonReport.get("comparison-content").innerHTML;
const selectedComparisonOptions = [...diagnosticComparisonHtml.matchAll(/<option[^>]* selected>([^<]+)<\/option>/g)]
  .map(match => match[1]);
assert.equal(selectedComparisonOptions.length, 2);
assert.ok(selectedComparisonOptions.every(label => !/23 layers/i.test(label)));
assert.match(diagnosticComparisonHtml, /<optgroup label="Measured configurations">/i);
assert.match(diagnosticComparisonHtml, /<optgroup label="Failed or incomplete measurements">/i);
assert.match(diagnosticComparisonHtml, /data-radar-value=/i);
const diagnosticScoreboardHtml = diagnosticComparisonReport.get("leaderboard-content").innerHTML;
assert.equal((diagnosticScoreboardHtml.match(/data-scoreboard-role="candidate"/g) || []).length, 1);
assert.equal((diagnosticScoreboardHtml.match(/data-scoreboard-role="control"/g) || []).length, 1);
assert.equal((diagnosticScoreboardHtml.match(/data-scoreboard-role="failed"/g) || []).length, 1);
assert.match(diagnosticScoreboardHtml, /data-scoreboard-section="candidates"/i);
assert.match(diagnosticScoreboardHtml, /data-scoreboard-section="control"/i);
assert.match(diagnosticScoreboardHtml, /data-scoreboard-section="failed"/i);
assert.match(diagnosticScoreboardHtml, /data-scoreboard-section="failed"><summary><h3>/i);
assert.doesNotMatch(diagnosticScoreboardHtml, /id="leaderboard-capability"/i);
assert.doesNotMatch(diagnosticScoreboardHtml, /id="leaderboard-model"/i);
assert.doesNotMatch(diagnosticScoreboardHtml, /id="leaderboard-workload"/i);
assert.doesNotMatch(diagnosticScoreboardHtml, /leaderboard-position|>\s*Order\s*</i);

const scoreboardCpuExperts = [26, 27, 28, 29, 31, 33, 34, 35, 36];
const scoreboardCandidates = scoreboardCpuExperts.map(cpuExperts => ({
  ...diagnosticMeasured,
  id:`scoreboard-candidate-${cpuExperts}`,
  run_config_id:`scoreboard-candidate-${cpuExperts}`,
  requested_n_cpu_moe:cpuExperts,
  prompt_ms:61010,
  prompt_tps:1.49,
  eval_ms:81210,
  eval_tps:1.58,
}));
const scoreboardFailures = [23, 25].map(cpuExperts => ({
  ...diagnosticFailed,
  id:`scoreboard-failed-${cpuExperts}`,
  run_config_id:`scoreboard-failed-${cpuExperts}`,
  requested_n_cpu_moe:cpuExperts,
  failure_reason:"load_oom",
}));
const scoreboardControl = {
  ...diagnosticControl,
  id:"scoreboard-control",
  run_config_id:"scoreboard-control",
};
const scoreboardReport = renderV2(
  diagnosticPolicy,
  [...scoreboardCandidates, scoreboardControl, ...scoreboardFailures],
);
const scoreboardHtml = scoreboardReport.get("leaderboard-content").innerHTML;
assert.equal((scoreboardHtml.match(/data-scoreboard-role="candidate"/g) || []).length, 9);
assert.equal((scoreboardHtml.match(/data-scoreboard-role="control"/g) || []).length, 1);
assert.equal((scoreboardHtml.match(/data-scoreboard-role="failed"/g) || []).length, 2);
assert.match(scoreboardHtml, /<b>9<\/b>\s*comparable candidates/i);
assert.match(scoreboardHtml, /<b>1<\/b>\s*reference control/i);
assert.match(scoreboardHtml, /<b>2<\/b>\s*failed attempts/i);
assert.match(scoreboardHtml, /Load OOM 2/i);
assert.match(scoreboardHtml, /data-label="Prompt read"><b>1\.49 tokens\/s<\/b><span>61\.01 s elapsed<\/span>/i);
assert.match(scoreboardHtml, /data-label="Generation"><b>1\.58 tokens\/s<\/b><span>81\.21 s elapsed<\/span>/i);

const canonicalFillRow = {
  ...rows[0],
  id:"canonical-fill",
  run_config_id:"canonical-curve-config",
  workload_id:"kv-cache-fill:65536",
  workload_kind:"kv-cache-fill",
  workload_target_tokens:65536,
  workload_prompt_tokens:65536,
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
const canonicalFillRowShort = {
  ...canonicalFillRow,
  id:"canonical-fill-short",
  workload_id:"kv-cache-fill:32768",
  workload_target_tokens:32768,
  workload_prompt_tokens:32768,
  prompt_n:32768,
  prompt_ms:1400,
  prompt_tps:23405.7,
  eval_tps:206,
};
const capacityControl = (id, configuredContext, headroom, relation, selectionKind, overrides = {}) => ({
  ...canonicalFillRow,
  id,
  run_config_id:id,
  workload_id:"kv-cache-fill:capacity-control:2048",
  workload_mode:"capacity-control",
  row_role:"candidate",
  capacity_sweep_id:"capacity-gemma-q8",
  configured_context_tokens:configuredContext,
  requested_context_size:configuredContext,
  workload_target_tokens:2048,
  workload_prompt_tokens:2048,
  workload_reused_tokens:0,
  prompt_n:2048,
  prompt_ms:1800,
  prompt_tps:1137.8,
  eval_n:128,
  eval_ms:2460,
  eval_tps:52.03,
  cuda_buffer_headroom_mib:headroom,
  capacity_relation:relation,
  capacity_selection_kind:selectionKind,
  resident_context_response:null,
  ...overrides,
});
const capacityControl32 = capacityControl(
  "capacity-control-32k",
  32768,
  1073.7,
  "within-observed-budget",
  "lower-control",
);
const capacityControl65 = capacityControl(
  "capacity-control-65k",
  65536,
  17.7,
  "within-observed-budget",
  "selected-edge",
  { prompt_tps:1189.72, eval_tps:51.47 },
);
const capacityControl70 = capacityControl(
  "capacity-control-70k",
  70000,
  -180.3,
  "beyond-observed-budget",
  "first-beyond-budget",
  { prompt_tps:844.13, eval_tps:34.31 },
);
const residentCheckpoint = (id, target, start, observed, cumulativeMs, promptTps, evalTps) => ({
  ...canonicalFillRow,
  id,
  run_config_id:"capacity-control-65k",
  workload_id:`kv-cache-fill:resident-context:${target}`,
  workload_mode:"resident-context",
  row_role:"diagnostic",
  capacity_sweep_id:"capacity-gemma-q8",
  configured_context_tokens:65536,
  requested_context_size:65536,
  capacity_selection_kind:"selected-edge",
  workload_start_tokens:start,
  workload_target_tokens:target,
  workload_observed_tokens:observed,
  workload_reused_tokens:start,
  workload_cumulative_prompt_ms:cumulativeMs,
  prompt_n:observed,
  prompt_tps:promptTps,
  eval_n:128,
  eval_tps:evalTps,
  resident_context_response:null,
});
const residentCheckpoint32 = residentCheckpoint(
  "resident-checkpoint-32k",
  32768,
  2048,
  30720,
  30718,
  1048.36,
  46.31,
);
const residentCheckpoint65 = residentCheckpoint(
  "resident-checkpoint-65k",
  65536,
  32768,
  32768,
  72350,
  787.75,
  40.56,
);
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
  [
    canonicalFillRowShort,
    canonicalFillRow,
    capacityControl32,
    capacityControl65,
    capacityControl70,
    residentCheckpoint32,
    residentCheckpoint65,
    legacyPrefillRow,
    legacyKvFillRow,
  ],
);
const workloadMeasured = workloadSemanticsReport.get("measured-content").innerHTML;
const workloadLeaderboard = workloadSemanticsReport.get("leaderboard-content").innerHTML;
const workloadCurve = workloadSemanticsReport.get("kv-curve-content").innerHTML;
assert.match(workloadMeasured, /KV cache fill \(ms\)/i);
assert.match(workloadMeasured, /KV cache fill \(tokens\/s\)/i);
assert.match(workloadMeasured, /Generation \(ms\)/i);
assert.match(workloadMeasured, /Generation \(tokens\/s\)/i);
assert.match(workloadMeasured, /Resident-context response latency/i);
assert.match(workloadMeasured, /175 ms/i);
assert.match(workloadMeasured, /8-token probe; advisory; outside ranking/i);
assert.match(workloadLeaderboard, /KV cache fill 65\.5K/i);
assert.match(workloadLeaderboard, /Configured capacity control 2K/i);
assert.match(workloadLeaderboard, /Control prompt/i);
assert.equal((workloadLeaderboard.match(/data-scoreboard-role="candidate"/g) || []).length, 5);
assert.match(workloadLeaderboard, /<b>2<\/b>\s*diagnostic measurements/i);
assert.doesNotMatch(workloadLeaderboard, /Resident-context checkpoint/i);
assert.doesNotMatch(workloadMeasured, /Legacy|legacy-prefill|legacy-kv-fill/i);
assert.doesNotMatch(workloadLeaderboard, /Legacy|legacy-prefill|legacy-kv-fill/i);
assert.match(workloadCurve, /Configured capacity cost/i);
assert.match(workloadCurve, /Control prompt throughput/i);
assert.match(workloadCurve, /Control generation throughput/i);
assert.match(workloadCurve, /CUDA buffer headroom/i);
assert.match(workloadCurve, /0 MiB budget boundary/i);
assert.equal((workloadCurve.match(/data-x-scale="log2"/g) || []).length, 3);
assert.match(workloadCurve, /aria-label="Prompt processing \|/i);
assert.match(workloadCurve, /aria-label="Generation \|/i);
assert.match(workloadCurve, /aria-label="CUDA buffer headroom \|/i);
assert.match(workloadCurve, /data-capacity-relation="within-observed-budget"/i);
assert.match(workloadCurve, /data-capacity-relation="beyond-observed-budget"/i);
assert.match(workloadCurve, /data-capacity-selection-kind="selected-edge"/i);
assert.match(workloadCurve, /data-capacity-selection-kind="first-beyond-budget"/i);
assert.match(workloadCurve, /Resident-context curve/i);
assert.match(workloadCurve, /Incremental prompt throughput/i);
assert.match(workloadCurve, /Cumulative prompt-processing time/i);
assert.match(workloadCurve, /Generation at resident context/i);
assert.match(workloadCurve, /30,720 processed tokens/i);
assert.match(workloadCurve, /Earlier unclassified KV cache rows/i);
assert.match(workloadCurve, /23,405\.7 tokens\/s/i);
assert.doesNotMatch(workloadCurve, /8-token probe|response latency/i);
assert.doesNotMatch(workloadLeaderboard, /Resident-context response latency/i);

const positiveCapacityReport = renderV2(
  diagnosticPolicy,
  [capacityControl32, capacityControl65],
);
assert.match(
  positiveCapacityReport.get("kv-curve-content").innerHTML,
  /0 MiB budget boundary/i,
);

const failedResidentCheckpoint = {
  ...residentCheckpoint32,
  id:"resident-checkpoint-failed",
  ok:false,
  prompt_tps:null,
  eval_tps:null,
  failure_reason:"request_timeout",
};
const failedResidentReport = renderV2(diagnosticPolicy, [failedResidentCheckpoint]);
const failedResidentCurve = failedResidentReport.get("kv-curve-content").innerHTML;
assert.match(failedResidentCurve, /No successful resident-context checkpoints are available/i);
assert.match(failedResidentCurve, /1 failed resident-context checkpoint was recorded/i);

console.log("OK: report V2 renders diagnostic, single-model, Layer 2, and evidence-specific no-winner decisions");
