import {
  escapeHtml as esc,
  finite,
  formatMib as fmtMib,
  formatMilliseconds as fmtMs,
  formatNumber as fmt,
  formatTokensPerSecond as fmtTps,
  helpHtml,
  humanClass,
} from './format.js';
import {
  injectedConfig as CFG,
  injectedData as DATA,
  injectedGeneratedAt as GENERATED_AT,
  injectedPolicyDecision as POLICY_DECISION,
  injectedWinners as WINNERS,
} from './payload.js';
const reportDocument: any = document;
function latestRows(rows) {
  const starts = rows.map(row => String(row?.bench_session_started_at || "")).filter(Boolean).sort();
  if (!starts.length) return rows.slice();
  const latest = starts[starts.length - 1];
  return rows.filter(row => String(row?.bench_session_started_at || "") === latest);
}

function isLayer2Policy(policy) {
  return policy?.category === "best-balanced-model"
    && policy?.grouping === "capability-class"
    && Array.isArray(policy?.groups);
}

function rowReference(row) {
  const id = typeof row?.id === "string" ? row.id.trim() : "";
  if (!id) return null;
  const sessionId = String(row?.bench_session_id || "").trim();
  const startedAt = String(row?.bench_session_started_at || "").trim();
  return {
    id,
    sessionId,
    startedAt,
    key:[id, sessionId, startedAt].join("\u001f"),
    complete:Boolean(sessionId && startedAt),
  };
}

function linkedLayer2RowReferences(policy) {
  if (!isLayer2Policy(policy)) return null;
  const references = new Map();
  let complete = true;
  let candidateCount = 0;
  const addRow = row => {
    if (!row) return;
    const reference = rowReference(row);
    if (!reference) {
      complete = false;
      return;
    }
    if (!reference.complete) complete = false;
    references.set(reference.key, reference);
  };
  for (const group of policy.groups) {
    for (const model of group?.modelFrontiers || []) {
      for (const candidate of model?.localDecision?.candidates || []) {
        candidateCount += 1;
        addRow(candidate?.candidate?.baseline);
        for (const workload of candidate?.workloads || []) addRow(workload?.result);
        for (const workload of Object.values(candidate?.candidate?.workloads || {})) addRow(workload);
      }
    }
  }
  return {
    references,
    complete:complete && candidateCount > 0 && references.size > 0,
  };
}

function selectReportRows(rows, policy) {
  const layer2 = linkedLayer2RowReferences(policy);
  if (layer2) {
    const exact = rows.filter(row => {
      const reference = rowReference(row);
      return reference && layer2.references.has(reference.key);
    });
    const observedReferences = new Set(exact
      .map(row => rowReference(row)?.key)
      .filter(Boolean));
    return {
      rows:exact,
      matched:layer2.complete && observedReferences.size === layer2.references.size,
    };
  }
  const session = policy?.session || {};
  const id = String(session.bench_session_id || "");
  const started = String(session.bench_session_started_at || "");
  if (!id && !started) return { rows:latestRows(rows), matched:true };
  const exact = rows.filter(row => (!id || String(row?.bench_session_id || "") === id)
    && (!started || String(row?.bench_session_started_at || "") === started));
  return { rows:exact, matched:exact.length > 0 };
}

const ROW_SELECTION = selectReportRows(Array.isArray(DATA) ? DATA : [], POLICY_DECISION || {});
const VIEW = ROW_SELECTION.rows.filter(row => {
  const kind = String(row?.workload_kind || "").trim().toLowerCase();
  return kind !== "prefill" && kind !== "kv-fill";
});
const PROVENANCE_MATCHED = ROW_SELECTION.matched;
const IS_LAYER2 = isLayer2Policy(POLICY_DECISION);
const LINKED_SESSIONS = linkedSessionsFromRows(VIEW);
const LAYER2_MODEL_IDENTITIES = layer2ModelIdentities(POLICY_DECISION);

function normalizeDecisionGroups(policy) {
  if (policy?.category === "best-balanced-model"
      && policy?.grouping === "capability-class"
      && Array.isArray(policy?.groups)) {
    return policy.groups.map(group => ({
      label:group?.capabilityClass || "unknown",
      decision:{
        ...group,
        category:policy.category,
        constraints:policy.constraints,
        constraintErrors:policy.constraintErrors,
        _layer2:true,
      },
    }));
  }
  return [{ label:null, decision:policy || {} }];
}

const GROUPS = normalizeDecisionGroups(POLICY_DECISION || {});

function categoryLabel(category) {
  return ({
    "fastest-usable-eval":"Fastest usable configuration",
    "right-sized":"Right-sized configuration",
    "best-balanced-config":"Balanced configuration",
    "best-balanced-model":"Best-balanced model",
  })[category] || humanClass(category || "Recommendation");
}

function decisionCopy(decision) {
  const alternatives = decisionAlternatives(decision);
  if (decision?.status === "not-evaluated" || decision?.reason === "recommendation_not_requested") {
    return { title:"Recommendation not evaluated", body:"This diagnostic benchmark recorded measurements only. No recommendation policy was requested or evaluated.", tone:"info" };
  }
  if (decision?._layer2 && decision?.status === "winner" && decision?.winnerModel) {
    const identity = winnerIdentityOfDecision(decision);
    return { title:"Recommended model: " + modelIdentityLabel(identity), body:"This exact model variant owns the measured cross-model frontier for the capability class. Its non-dominated configurations remain visible below.", tone:"good" };
  }
  if (decision?._layer2 && decision?.reason === "ambiguous_model_tradeoff") {
    const identities = new Set(alternatives
      .map(alternative => exactIdentityOfAlternative(decision, alternative).exactModelId));
    return { title:identities.size + " balanced model options", body:"No exact model variant dominates every measured axis inside this capability class. Choose the model and configuration trade-off that matches the workload.", tone:"warn" };
  }
  if (decision?._layer2 && decision?.reason === "target_identity_mismatch") {
    return {
      title:"Target identity mismatch",
      body:"The compared candidates do not share one verified primary and target KV-cache identity. Their measurements are not comparable for this target, so no model winner is selected.",
      tone:"warn",
    };
  }
  if (decision?._layer2 && decision?.reason === "capability_unavailable") {
    return { title:"Capability class unavailable", body:"Verified total-parameter metadata is missing, so these models cannot enter a class recommendation.", tone:"warn" };
  }
  if (decision?.status === "winner" && decision?.winner) {
    return { title:"Recommended configuration", body:"One measured configuration satisfied the target and the selected recommendation policy.", tone:"good" };
  }
  if (decision?.reason === "ambiguous_balanced_tradeoff" && alternatives.length > 1) {
    return { title:`${alternatives.length} balanced options`, body:"No single setup dominates every measured axis. Choose the trade-off that matches the workload.", tone:"warn" };
  }
  if (decision?.reason === "ambiguous_top_candidates") {
    return { title:"Multiple equivalent options", body:"The precomputed policy did not invent a tie-break between the leading candidates.", tone:"warn" };
  }
  if (decision?.reason === "incomplete_candidate_coverage") {
    return { title:"Target coverage incomplete", body:"At least one required run configuration or target workload is missing, so no recommendation is shown.", tone:"warn" };
  }
  if (decision?.reason === "incomplete_balanced_evidence") {
    const evidenceIssues = modelEvidenceIssueEntries(decision);
    return evidenceIssues.length
      ? { title:"Model evidence incomplete", body:"Exact model identity or capability metadata is missing or inconsistent. The affected candidates cannot enter a reliable capability-class comparison.", tone:"warn" }
      : { title:"Balanced evidence incomplete", body:"At least one candidate lacks the complete measured axes required for a conservative balanced comparison.", tone:"warn" };
  }
  if (decision?.reason === "invalid_constraints") {
    return { title:"Target definition incomplete", body:"The recommendation constraints were incomplete or invalid.", tone:"bad" };
  }
  return { title:"No configuration met the target", body:"The measured candidates did not satisfy the selected constraints and required target evidence.", tone:"bad" };
}

function decisionAlternatives(decision) {
  if (decision?._layer2) {
    return (decision?.status === "winner" || decision?.reason === "ambiguous_model_tradeoff")
      && Array.isArray(decision?.frontier) ? decision.frontier : [];
  }
  if (decision?.status === "winner" && decision?.winner) return [decision.winner];
  if (Array.isArray(decision?.balancedFrontier) && decision.balancedFrontier.length > 1) return decision.balancedFrontier;
  if (decision?.reason === "ambiguous_top_candidates" && Array.isArray(decision?.candidates)) {
    return decision.candidates.filter(candidate => candidate?.eligible);
  }
  return [];
}

const MODEL_EVIDENCE_ISSUE_COPY = Object.freeze({
  exact_model_identity_missing:{
    label:"Exact model identity missing",
    description:"A model path is absent, so benchmark rows cannot be tied to one exact model variant.",
  },
  exact_model_identity_mismatch:{
    label:"Exact model identity inconsistent",
    description:"Rows assigned to this candidate disagree on model path, variant, or model label.",
  },
  capability_metadata_inconsistent:{
    label:"Capability metadata inconsistent",
    description:"Verified total-parameter metadata disagrees across configurations of this exact model, so capability grouping cannot be trusted.",
  },
});

function modelEvidenceIssueEntries(decision) {
  const entries: any[] = [];
  for (const modelFrontier of decision?.modelFrontiers || []) {
    const identity = {
      exactModelId:modelFrontier?.exactModelId || "",
      model:modelFrontier?.model || "Unknown model",
      variant:modelFrontier?.variant || null,
      modelPath:modelFrontier?.modelPath || null,
    };
    for (const issue of modelFrontier?.evidenceIssues || []) {
      const copy = MODEL_EVIDENCE_ISSUE_COPY[issue] || {
        label:humanClass(issue),
        description:"The recorded model evidence is not sufficient for a reliable comparison.",
      };
      entries.push({ issue, identity, copy });
    }
  }
  return entries;
}

function modelEvidenceIssuesHtml(decision) {
  const entries = modelEvidenceIssueEntries(decision);
  if (!entries.length) return "";
  const readable = entries.map(entry =>
    "<li><b>" + esc(entry.copy.label) + "</b> for " + esc(modelIdentityLabel(entry.identity))
    + ". " + esc(entry.copy.description) + "</li>").join("");
  const technical = (decision?.modelFrontiers || [])
    .filter(modelFrontier => Array.isArray(modelFrontier?.evidenceIssues) && modelFrontier.evidenceIssues.length)
    .map(modelFrontier => {
      const identity = modelFrontier?.exactModelId || modelFrontier?.modelPath || modelFrontier?.model || "unverified model";
      return "<code>" + esc(identity) + ": " + esc(modelFrontier.evidenceIssues.join(", ")) + "</code>";
    }).join("");
  return '<div class="notice warn evidence-issues" role="note" aria-label="Model evidence issues">'
    + "<b>Why these models cannot be compared</b><ul>" + readable + "</ul>"
    + "<details><summary>Technical evidence codes</summary>" + technical + "</details></div>";
}

const AXIS_LABELS = {
  targetEvalTps:"Faster generation",
  targetPreparationMs:"Faster KV cache fill",
  attributableVramMib:"Lower VRAM",
  ramUsedPeakMib:"Lower system RAM pressure",
  sharedClass:"Lower shared-memory pressure",
};

function alternativeName(alternative, index, winner) {
  if (winner) return "Recommended configuration";
  const gainAxes = new Set();
  for (const tradeoff of alternative?.tradeoffs || []) {
    for (const axis of tradeoff?.betterOn || []) if (AXIS_LABELS[axis]) gainAxes.add(axis);
  }
  const gains = ["targetEvalTps", "attributableVramMib", "targetPreparationMs", "ramUsedPeakMib", "sharedClass"]
    .filter(axis => gainAxes.has(axis))
    .map(axis => AXIS_LABELS[axis]);
  return gains.length ? gains.slice(0, 2).join(" + ") : `Balanced option ${index + 1}`;
}

function modelOf(alternative) {
  return alternative?.candidate?.model || alternative?.candidate?.baseline?.model || "Unknown model";
}

function rowOf(alternative) {
  return alternative?.candidate?.baseline || alternative?.workloads?.find?.(item => item?.result)?.result || {};
}

function normalizedIdentityText(value) {
  return String(value || "").trim().toLowerCase();
}

function candidateIdentityKey(alternative) {
  const row = rowOf(alternative);
  return [
    alternative?.candidate?.runConfigId || "",
    row?.id || "",
    row?.bench_session_id || "",
    row?.bench_session_started_at || "",
    normalizedIdentityText(row?.model_path),
    normalizedIdentityText(row?.variant),
  ].join("\u001f");
}

function modelFrontierCandidates(modelFrontier) {
  const local = modelFrontier?.localDecision?.candidates;
  return Array.isArray(local) && local.length ? local : (modelFrontier?.frontier || []);
}

function layer2OwnerOfAlternative(decision, alternative) {
  if (!decision?._layer2) return null;
  const key = candidateIdentityKey(alternative);
  for (const modelFrontier of decision?.modelFrontiers || []) {
    if (modelFrontierCandidates(modelFrontier)
      .some(candidate => candidateIdentityKey(candidate) === key)) return modelFrontier;
  }
  const row = rowOf(alternative);
  const path = normalizedIdentityText(row?.model_path);
  const variant = normalizedIdentityText(row?.variant);
  const exactMatches = (decision?.modelFrontiers || []).filter(modelFrontier =>
    normalizedIdentityText(modelFrontier?.modelPath) === path
    && normalizedIdentityText(modelFrontier?.variant) === variant);
  return exactMatches.length === 1 ? exactMatches[0] : null;
}

function exactIdentityOfAlternative(decision, alternative) {
  const owner = layer2OwnerOfAlternative(decision, alternative);
  const row = rowOf(alternative);
  const model = owner?.model || modelOf(alternative);
  const variant = owner?.variant || row?.variant || null;
  const modelPath = owner?.modelPath || row?.model_path || null;
  const exactModelId = owner?.exactModelId
    || (modelPath ? modelPath + (variant ? " :: " + variant : "") : "unverified :: " + (alternative?.candidate?.runConfigId || row?.id || model));
  return { exactModelId, model, variant, modelPath };
}

function pathLeaf(path) {
  const parts = String(path || "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function modelIdentityLabel(identity) {
  const parts = [identity?.model || "Unknown model"];
  if (identity?.variant) parts.push(identity.variant);
  const leaf = pathLeaf(identity?.modelPath);
  if (leaf) parts.push(leaf);
  return parts.join(" | ");
}

function reportHeadingIdentityLabel(identity) {
  return [identity?.model || "Unknown model", identity?.variant || null]
    .filter(Boolean)
    .join(" · ");
}

function winnerIdentityOfDecision(decision) {
  const exactModelId = decision?.winnerExactModelId || null;
  const owner = exactModelId
    ? (decision?.modelFrontiers || []).find(model => model?.exactModelId === exactModelId)
    : null;
  return {
    exactModelId:owner?.exactModelId || exactModelId,
    model:owner?.model || decision?.winnerModel || "Unknown model",
    variant:owner?.variant || decision?.winnerVariant || null,
    modelPath:owner?.modelPath || decision?.winnerModelPath || null,
  };
}

function layer2ModelIdentities(policy) {
  if (!isLayer2Policy(policy)) return [];
  const byExactId = new Map();
  for (const group of policy.groups) {
    for (const modelFrontier of group?.modelFrontiers || []) {
      const identity = {
        exactModelId:modelFrontier?.exactModelId || "",
        model:modelFrontier?.model || "Unknown model",
        variant:modelFrontier?.variant || null,
        modelPath:modelFrontier?.modelPath || null,
      };
      const key = identity.exactModelId
        || [normalizedIdentityText(identity.modelPath), normalizedIdentityText(identity.variant)].join("\u001f");
      if (key) byExactId.set(key, identity);
    }
  }
  return [...byExactId.values()];
}

function linkedSessionsFromRows(rows) {
  const sessions = new Map();
  for (const row of rows) {
    const id = String(row?.bench_session_id || "").trim();
    const startedAt = String(row?.bench_session_started_at || "").trim();
    if (!id && !startedAt) continue;
    const key = [id, startedAt].join("\u001f");
    sessions.set(key, { id, startedAt });
  }
  return [...sessions.values()].sort((left, right) =>
    left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
}

function parseArg(args, name) {
  const match = new RegExp(`(?:^|\\s)${name}\\s+("[^"]+"|'[^']+'|\\S+)`, "i").exec(String(args || ""));
  return match ? match[1].replace(/^["']|["']$/g, "") : null;
}

function configDescriptor(row) {
  const context = finite(row?.requested_context_size) || finite(row?.effective_context_size) || finite(row?.ctx_size) || finite(parseArg(row?.extra_args, "--ctx-size"));
  const k = row?.requested_cache_type_k || parseArg(row?.extra_args, "--cache-type-k");
  const v = row?.requested_cache_type_v || parseArg(row?.extra_args, "--cache-type-v");
  const parallel = finite(row?.requested_parallel) || finite(row?.effective_n_parallel) || finite(parseArg(row?.extra_args, "--parallel"));
  const gpuLayers = finite(row?.requested_gpu_layers)
    ?? finite(parseArg(row?.extra_args, "--gpu-layers"))
    ?? finite(parseArg(row?.extra_args, "-ngl"));
  const cpuMoeLayers = finite(row?.requested_n_cpu_moe)
    ?? finite(parseArg(row?.extra_args, "--n-cpu-moe"))
    ?? finite(parseArg(row?.extra_args, "-ncmoe"));
  const parts: string[] = [];
  if (context) parts.push((context >= 1024 ? fmt(context / 1024, context % 1024 ? 1 : 0) + "k" : fmt(context, 0)) + " context");
  if (k || v) parts.push("KV " + esc(k && v && k !== v ? `${k}/${v}` : (k || v)));
  if (parallel) parts.push("parallel " + fmt(parallel, 0));
  if (gpuLayers !== null) parts.push("GPU offload " + fmt(gpuLayers, 0) + " layers");
  if (cpuMoeLayers !== null) parts.push("CPU expert offload " + fmt(cpuMoeLayers, 0) + " layers");
  return parts.length ? parts.join(" | ") : "Measured configuration";
}

function axesOf(alternative) {
  return alternative?.balancedAxes || null;
}

function optionRows(decision) {
  const alternatives = decisionAlternatives(decision);
  const identities = alternatives.map(alternative => decision?._layer2
    ? exactIdentityOfAlternative(decision, alternative)
    : { exactModelId:modelOf(alternative), model:modelOf(alternative), variant:null, modelPath:null });
  const crossModel = decision?._layer2
    && new Set(identities.map(identity => identity.exactModelId)).size > 1;
  return alternatives.map((alternative, index) => {
    const identity = identities[index];
    const identityLabel = modelIdentityLabel(identity);
    const uniqueWinner = decision?.status === "winner" && (!decision?._layer2 || alternatives.length === 1);
    const strength = alternativeName(alternative, index, uniqueWinner);
    return {
      alternative,
      identity,
      name:crossModel ? identityLabel : strength,
      model:identityLabel,
      subtitle:crossModel ? strength : identityLabel,
      row:rowOf(alternative),
      axes:axesOf(alternative),
    };
  });
}

function launcherFor(option, decision) {
  if (decision?._layer2 || IS_LAYER2) return "";
  const id = option?.alternative?.candidate?.runConfigId || option?.row?.id;
  const winner = (Array.isArray(WINNERS) ? WINNERS : []).find(item => item?.winner_id === id);
  return winner?.bat
    ? '<a class="launcher" href="bats/' + esc(winner.bat) + '">Open recommended launcher</a>'
    : "";
}
function renderSummary() {
  const models = IS_LAYER2
    ? new Set(LAYER2_MODEL_IDENTITIES.map(identity => identity.exactModelId))
    : new Set(VIEW.map(row => row?.model).filter(Boolean));
  const recommendationEvaluated = POLICY_DECISION?.status !== "not-evaluated"
    && POLICY_DECISION?.reason !== "recommendation_not_requested";
  const summaryLead = IS_LAYER2
    ? "The report combines the exact model variants and linked benchmark sessions from the model-comparison campaign."
    : recommendationEvaluated
      ? "The report uses the selected benchmark session and the policy decision produced by the benchmark engine."
      : "The report summarizes measurements from the selected diagnostic benchmark session.";
  const modelMetricLabel = IS_LAYER2 ? "exact models in campaign" : "models in session";
  const provenanceNotice = IS_LAYER2
    ? '<div class="notice bad"><b>Campaign provenance mismatch.</b> The model-comparison decision does not match every linked result row and benchmark session in this report.</div>'
    : '<div class="notice bad"><b>Session mismatch.</b> The precomputed recommendation does not match the result rows in this report.</div>';
  const ok = VIEW.filter(row => row?.ok === true).length;
  const constraints = POLICY_DECISION?.constraints || GROUPS[0]?.decision?.constraints || {};
  const required = Array.isArray(constraints.requiredWorkloads) ? constraints.requiredWorkloads : [];
  const target = [
    finite(constraints.contextTokens) !== null ? `<span class="tag"><b>${helpHtml("Context", "Maximum context window configured for the run. It is not proof that the full window was filled.")}</b>${fmt(constraints.contextTokens, 0)} tokens</span>` : "",
    finite(constraints.parallelism) !== null ? `<span class="tag"><b>${helpHtml("Parallel", "Number of requests the server was configured to process concurrently.")}</b>${fmt(constraints.parallelism, 0)}</span>` : "",
    finite(constraints.evalFloorTps) !== null ? `<span class="tag"><b>${helpHtml("Generation floor", "Minimum measured generation speed required for recommendation eligibility.")}</b>${constraints.evalFloorProfile === "crawl" ? "> " : ">= "}${fmtTps(constraints.evalFloorTps)}</span>` : "",
    constraints.evalFloorProfile ? `<span class="tag"><b>Profile</b>${esc(humanClass(constraints.evalFloorProfile))}</span>` : "",
    ...required.map(workload => `<span class="tag"><b>${helpHtml(
      workloadDefinitionLabel(workload),
      workloadDefinitionHelp(workload),
    )}</b>${finite(workload.targetTokens) === null ? "required" : fmt(workload.targetTokens, 0) + " tokens"}</span>`),
  ].filter(Boolean).join("");
  reportDocument.getElementById("summary-content").innerHTML = `
    <p class="lede">${esc(summaryLead)}</p>
    <div class="summary-band">
      <div class="summary-metric"><b>${models.size}</b><span>${esc(modelMetricLabel)}</span></div>
      <div class="summary-metric"><b>${VIEW.length}</b><span>measured rows</span></div>
      <div class="summary-metric"><b>${ok}</b><span>successful rows</span></div>
      <div class="summary-metric"><b>${esc(recommendationEvaluated ? categoryLabel(POLICY_DECISION?.category || GROUPS[0]?.decision?.category) : "Not evaluated")}</b><span>${recommendationEvaluated ? "recommendation policy" : "recommendation status"}</span></div>
    </div>
    <div class="target-row">${target || '<span class="muted">No explicit target constraints were recorded.</span>'}</div>
    ${PROVENANCE_MATCHED ? "" : provenanceNotice}`;
}

function optionHtml(option, decision) {
  const axes = option.axes;
  const targetRow = rankingTargetRowOf(option.alternative, decision) || option.row;
  const prepLabel = targetPreparationLabel(axes?.targetPreparationSource, targetRow);
  const id = option.alternative?.candidate?.runConfigId || option.row?.id || "unavailable";
  const args = option.row?.extra_args || "";
  const capability = finite(option.alternative?.capabilityTotalParams ?? option.alternative?.candidate?.capabilityTotalParams);
  const exactIdentityDetails = decision?._layer2
    ? '<code>Model identity: ' + esc(option.identity?.exactModelId || "unavailable") + '</code>'
      + (option.identity?.variant ? '<code>Variant: ' + esc(option.identity.variant) + '</code>' : "")
      + (option.identity?.modelPath ? '<code>Model path: ' + esc(option.identity.modelPath) + '</code>' : "")
    : "";
  const configDetails = '<code>Run config: ' + esc(id) + '</code>'
    + (args ? '<code>Arguments: ' + esc(args) + '</code>' : "");
  const sharedTotals = [
    option.row?.shared_baseline_mib,
    option.row?.shared_model_ready_mib,
    option.row?.shared_total_peak_mib,
    option.row?.shared_request_peak_mib,
  ].some((value) => finite(value) !== null)
    ? '<code>Shared system total: before server ' + fmtMib(option.row?.shared_baseline_mib)
      + '; model ready ' + fmtMib(option.row?.shared_model_ready_mib)
      + '; whole-run peak ' + fmtMib(option.row?.shared_total_peak_mib)
      + '; request peak ' + fmtMib(option.row?.shared_request_peak_mib) + '</code>'
    : "";
  return `<article class="option">
    <h3 class="option-name">${esc(option.name)}</h3>
    <p class="option-model"><b>${esc(option.subtitle)}</b><br>${configDescriptor(option.row)}${capability ? `<br>${fmt(capability / 1e9, 2)}B measured parameters` : ""}</p>
    <div class="axis-grid">
      <div class="axis"><b>${fmtMs(axes?.targetPreparationMs ?? measuredPreparation(targetRow))}</b><span>${helpHtml(prepLabel + " time", "Elapsed prompt processing time for the required workload. Lower is better when target depth and hardware are comparable.")}</span></div>
      <div class="axis"><b>${fmtTps(targetRow?.prompt_tps)}</b><span>${helpHtml("KV cache fill speed", "Prompt tokens processed per second in the main measured workload.")}</span></div>
      <div class="axis"><b>${fmtMs(targetRow?.eval_ms)}</b><span>${helpHtml("generation time", "Server-reported time spent generating the main measured output.")}</span></div>
      <div class="axis"><b>${fmtTps(axes?.targetEvalTps ?? option.alternative?.rankingEvalTps ?? targetRow?.eval_tps)}</b><span>${helpHtml("generation speed", "Measured token-generation throughput in the main workload. Higher is better.")}</span></div>
      <div class="axis"><b>${fmtMib(axes?.attributableVramMib)}</b><span>${helpHtml("attributable VRAM", "Peak VRAM attributed to the benchmark above the measured system baseline. Lower is better when throughput is acceptable.")}</span></div>
      <div class="axis"><b>${fmtMib(targetRow?.process_working_set_peak_mib ?? option.row?.process_working_set_peak_mib)}</b><span>${helpHtml("Process resident RAM peak", "Median of the per-run peak physical working set observed for the llama-server process. It includes resident file-backed pages when mmap is active.")}</span></div>
      <div class="axis"><b>${fmtMib(axes?.ramUsedPeakMib ?? targetRow?.ram_used_peak_mib ?? option.row?.ram_used_peak_mib)}</b><span>${helpHtml("System RAM pressure Δ", "Peak reduction in available system RAM relative to the pre-run baseline. This is whole-system pressure, not process attribution.")}</span></div>
      <div class="axis"><b>${fmtMib(axes?.sharedPeakMib ?? option.row?.shared_peak_mib)}</b><span>${helpHtml("shared growth", "Peak WDDM shared-memory growth above the pre-run baseline. It is evidence of memory pressure, not an autonomous failure verdict.")}</span></div>
      <div class="axis"><b>${esc(humanClass(axes?.sharedClass || "not classified"))}</b><span>${helpHtml("shared-memory evidence", "Baseline-adjusted shared-memory growth interpreted in the policy evidence class recorded by the engine.")}</span></div>
    </div>
    ${residentContextAdvisoryHtml(targetRow)}
    ${launcherFor(option, decision)}
    <details><summary>Configuration details</summary><div>${exactIdentityDetails}${configDetails}${sharedTotals}</div></details>
  </article>`;
}

function renderDecision() {
  const root = reportDocument.getElementById("decision-content");
  if (!PROVENANCE_MATCHED) {
    root.innerHTML = IS_LAYER2
      ? '<div class="notice bad"><b>No decision shown.</b> Campaign provenance does not match every linked result row and benchmark session.</div>'
      : '<div class="notice bad"><b>No decision shown.</b> Session provenance does not match the measured rows.</div>';
    return;
  }
  root.innerHTML = GROUPS.map(group => {
    const decision = group.decision || {};
    const copy = decisionCopy(decision);
    const options = optionRows(decision);
    return `<div class="decision-group">
      ${group.label ? `<div class="group-label">Capability class: ${esc(humanClass(group.label))}</div>` : ""}
      <h3 class="decision-title">${esc(copy.title)}</h3>
      ${options.length ? `<p class="lede">${esc(copy.body)}</p>` : ""}
      ${modelEvidenceIssuesHtml(decision)}
      ${options.length ? `<div class="option-grid">${options.map(option => optionHtml(option, decision)).join("")}</div>` : `<div class="notice ${copy.tone}">${esc(copy.body)}</div>`}
    </div>`;
  }).join("");
}

function coverageCandidates(decision) {
  if (decision?._layer2) {
    return (decision.modelFrontiers || []).flatMap(model => coverageCandidates(model?.localDecision || {}));
  }
  const candidates = Array.isArray(decision?.candidates) && decision.candidates.length
    ? decision.candidates
    : decisionAlternatives(decision);
  return candidates.filter(Boolean);
}

function statusLabel(status) {
  const normalized = String(status || "missing").toLowerCase();
  const labels = { observed:"Measured", failed:"Failed", invalid:"Invalid", unconfirmed:"Not confirmed", planned:"Planned", skipped:"Skipped", missing:"Missing" };
  const tone = normalized === "observed" ? "ok" : (normalized === "failed" || normalized === "invalid" ? "bad" : "warn");
  return `<span class="status ${tone}">${esc(labels[normalized] || humanClass(normalized))}</span>`;
}

function candidateStatus(candidate, workloadId) {
  if (workloadId === "baseline") {
    if (candidate?.baselineStatus) return candidate.baselineStatus;
    const row = candidate?.candidate?.baseline;
    return row?.ok === true ? "observed" : (row?.ok === false ? "failed" : "missing");
  }
  const observed = (candidate?.workloads || []).find(item => item?.definition?.id === workloadId);
  if (observed?.status) return observed.status;
  return candidate?.candidate?.inventoryStatusByWorkload?.[workloadId] || "missing";
}

function renderCoverage() {
  const blocks: string[] = [];
  for (const group of GROUPS) {
    const decision = group.decision || {};
    const candidates = coverageCandidates(decision);
    const required = Array.isArray(decision?.constraints?.requiredWorkloads) ? decision.constraints.requiredWorkloads : [];
    if (!candidates.length) continue;
    const headers = [{ id:"baseline", label:"Baseline" }, ...required.map(item => ({
      id:item.id,
      label:workloadDefinitionLabel(item) + (finite(item.targetTokens) === null ? "" : ` ${fmt(item.targetTokens, 0)}`),
    }))];
    const rows = candidates.map(candidate => {
      const row = candidate?.candidate?.baseline || {};
      const identity = decision?._layer2
        ? exactIdentityOfAlternative(decision, candidate)
        : { model:candidate?.candidate?.model || row.model || "Unknown model", variant:null, modelPath:null };
      const identityLabel = modelIdentityLabel(identity);
      return `<tr><td><div class="config-title">${esc(identityLabel)}</div><div class="config-subtitle">${configDescriptor(row)}</div></td>${headers.map(header => `<td>${statusLabel(candidateStatus(candidate, header.id))}</td>`).join("")}</tr>`;
    }).join("");
    blocks.push(`${group.label ? `<h3>${esc(humanClass(group.label))}</h3>` : ""}<div class="table-wrap"><table><thead><tr><th>Configuration</th>${headers.map(header => `<th>${esc(header.label)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  reportDocument.getElementById("coverage-content").innerHTML = blocks.length ? blocks.join("") : '<div class="empty">No target-coverage details are available for this report.</div>';
}

function signedDelta(value, unit, digits = 1) {
  const number = finite(value);
  if (number === null) return "-";
  return `${number > 0 ? "+" : ""}${fmt(number, digits)} ${unit}`;
}

function measuredDelta(value, reference) {
  const measured = finite(value);
  const baseline = finite(reference);
  return measured === null || baseline === null ? null : measured - baseline;
}

const COMPARISON_METRICS = Object.freeze([
  {
    key:"generation",
    label:"Generation",
    shortLabel:"Generation",
    direction:"higher",
    explanation:"Measured token-generation throughput after the target workload. Higher is better.",
    format:fmtTps,
    delta:(value => "generation " + signedDelta(value, "tokens/s", 2)),
  },
  {
    key:"promptThroughput",
    label:"Prompt read speed",
    shortLabel:"Prompt speed",
    direction:"higher",
    explanation:"Measured prompt-processing throughput. On a KV cache fill row this is the cold cache-construction rate at the recorded depth. Higher is better only for matching workloads.",
    format:fmtTps,
    delta:(value => "prompt " + signedDelta(value, "tokens/s", 2)),
  },
  {
    key:"preparation",
    label:"KV cache fill time",
    shortLabel:"KV cache fill",
    direction:"lower",
    explanation:"Elapsed prompt-processing time for the required KV cache fill workload. Lower is better only when target depth and request policy match.",
    format:fmtMs,
    delta:(value => "fill " + signedDelta(value, "ms", 0)),
  },
  {
    key:"vram",
    label:"VRAM",
    shortLabel:"VRAM",
    direction:"lower",
    explanation:"VRAM attributed to the benchmark when policy evidence is available; otherwise the measured process or system peak. Lower is better when throughput remains acceptable.",
    format:fmtMib,
    delta:(value => "VRAM " + signedDelta(value, "MiB", 0)),
  },
  {
    key:"residentRam",
    label:"Process resident RAM peak",
    shortLabel:"Resident RAM",
    direction:"lower",
    explanation:"Median of the per-run peak physical working set observed for the llama-server process. It includes resident file-backed pages when mmap is active. Lower is better when the target remains satisfied.",
    format:fmtMib,
    delta:(value => "resident RAM " + signedDelta(value, "MiB", 0)),
  },
  {
    key:"shared",
    label:"Shared growth",
    shortLabel:"Shared",
    direction:"lower",
    explanation:"Peak WDDM shared-memory growth above the pre-run baseline. Lower indicates less observed pressure, but this value alone does not decide safety or the winner.",
    format:fmtMib,
    delta:(value => "shared " + signedDelta(value, "MiB", 0)),
  },
]);

function rankingWorkloadIdOf(decision) {
  const explicit = String(decision?.constraints?.rankingWorkloadId || "").trim();
  if (explicit) return explicit;
  const required = Array.isArray(decision?.constraints?.requiredWorkloads)
    ? decision.constraints.requiredWorkloads
    : [];
  return required.length === 1 ? String(required[0]?.id || "").trim() : "";
}

function rankingWorkloadDecisionOf(alternative, decision) {
  const rankingWorkloadId = rankingWorkloadIdOf(decision);
  if (!rankingWorkloadId) return null;
  return (alternative?.workloads || []).find(workload =>
    String(workload?.definition?.id || "") === rankingWorkloadId) || null;
}

function rankingTargetRowOf(alternative, decision) {
  if (!alternative) return null;
  const rankingWorkloadId = rankingWorkloadIdOf(decision);
  if (!rankingWorkloadId) return null;
  const decisionRow = rankingWorkloadDecisionOf(alternative, decision)?.result;
  if (decisionRow) return decisionRow;
  return alternative?.candidate?.workloads?.[rankingWorkloadId] || null;
}

function comparisonEvidenceState(alternative, decision, row) {
  if (!alternative) {
    if (row?.ok === false) return { key:"failed", label:"Measurement failed", tone:"bad" };
    if (row?.ok === true) return { key:"observed", label:"Measured configuration", tone:"muted" };
    return { key:"unconfirmed", label:"Measurement not confirmed", tone:"warn" };
  }
  const rankingWorkloadId = rankingWorkloadIdOf(decision);
  const workloadDecision = rankingWorkloadDecisionOf(alternative, decision);
  const targetRow = rankingTargetRowOf(alternative, decision);
  const inventoryStatus = rankingWorkloadId
    ? alternative?.candidate?.inventoryStatusByWorkload?.[rankingWorkloadId]
    : null;
  const statuses = [alternative?.baselineStatus, workloadDecision?.status, inventoryStatus]
    .map(status => String(status || "").trim().toLowerCase())
    .filter(Boolean);
  if (statuses.includes("invalid")) return { key:"invalid", label:"Required evidence invalid", tone:"bad" };
  if (statuses.includes("failed") || alternative?.candidate?.baseline?.ok === false || targetRow?.ok === false) {
    return { key:"failed", label:"Required evidence failed", tone:"bad" };
  }
  if (statuses.includes("missing") || (rankingWorkloadId && !targetRow)) {
    return { key:"missing", label:"Required target evidence missing", tone:"warn" };
  }
  if (statuses.some(status => ["unconfirmed", "planned", "skipped"].includes(status))
      || (rankingWorkloadId && targetRow?.ok !== true)) {
    return { key:"unconfirmed", label:"Required target evidence not confirmed", tone:"warn" };
  }
  return { key:"observed", label:"Measured configuration", tone:"muted" };
}

function comparisonCandidates(decision) {
  const preferred = decisionAlternatives(decision);
  const all = decision?._layer2
    ? (decision?.modelFrontiers || []).flatMap(modelFrontier => {
        const local = modelFrontier?.localDecision || {};
        return Array.isArray(local?.candidates) && local.candidates.length
          ? local.candidates
          : (modelFrontier?.frontier || []);
      })
    : (Array.isArray(decision?.candidates) ? decision.candidates : []);
  const ordered: any[] = [];
  const seen = new Set();
  for (const candidate of [...preferred, ...all]) {
    const key = candidateIdentityKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

function comparisonMetrics(alternative, row, decision) {
  const axes = axesOf(alternative) || {};
  const targetRow = alternative ? rankingTargetRowOf(alternative, decision) : row;
  return {
    generation:finite(axes?.targetEvalTps ?? alternative?.rankingEvalTps ?? targetRow?.eval_tps),
    promptThroughput:finite(targetRow?.prompt_tps),
    preparation:finite(axes?.targetPreparationMs ?? measuredPreparation(targetRow)),
    vram:finite(axes?.attributableVramMib
      ?? targetRow?.vram_process_peak_mib ?? targetRow?.vram_total_peak_mib ?? targetRow?.vram_peak_mib),
    residentRam:finite(targetRow?.process_working_set_peak_mib),
    shared:finite(axes?.sharedPeakMib ?? targetRow?.shared_peak_mib),
  };
}

function comparisonOptionPool() {
  const options: any[] = [];
  const seen = new Set();
  for (const group of GROUPS) {
    const decision = group.decision || {};
    for (const alternative of comparisonCandidates(decision)) {
      const row = rowOf(alternative);
      if (!row || !Object.keys(row).length) continue;
      const identity = decision?._layer2
        ? exactIdentityOfAlternative(decision, alternative)
        : {
            exactModelId:row?.model_path || modelOf(alternative),
            model:modelOf(alternative),
            variant:row?.variant || null,
            modelPath:row?.model_path || null,
          };
      const evidenceKey = candidateIdentityKey(alternative);
      if (seen.has(evidenceKey)) continue;
      seen.add(evidenceKey);
      options.push({
        key:"candidate-" + options.length,
        alternative,
        row,
        identity,
        groupLabel:group.label || null,
        metrics:comparisonMetrics(alternative, row, decision),
        evidenceState:comparisonEvidenceState(alternative, decision, row),
        eligible:alternative?.eligible,
        recommended:decision?._layer2
          ? Boolean(decision?.status === "winner" && decision?.winnerExactModelId
            && identity.exactModelId === decision.winnerExactModelId)
          : Boolean(decision?.status === "winner" && decision?.winner
            && candidateIdentityKey(decision.winner) === evidenceKey),
      });
    }
  }
  if (options.length) return options;
  for (const row of VIEW) {
    const reference = rowReference(row);
    const evidenceKey = reference?.key || [row?.id, row?.model, row?.extra_args].join("\u001f");
    if (seen.has(evidenceKey)) continue;
    seen.add(evidenceKey);
    options.push({
      key:"row-" + options.length,
      alternative:null,
      row,
      identity:{
        exactModelId:row?.model_path || evidenceKey,
        model:row?.model || "Unknown model",
        variant:row?.variant || null,
        modelPath:row?.model_path || null,
      },
      groupLabel:null,
      metrics:comparisonMetrics(null, row, null),
      evidenceState:comparisonEvidenceState(null, null, row),
      eligible:null,
      recommended:false,
    });
  }
  return options;
}

function comparisonOptionText(option) {
  const parts = [modelIdentityLabel(option.identity), configDescriptor(option.row)];
  if (!option.alternative) parts.push(workloadLabel(option.row));
  if (option.groupLabel) parts.push(humanClass(option.groupLabel) + " capability");
  if (option.eligible === false) parts.push("not eligible");
  return parts.join(" - ");
}

function comparisonOptionIsObserved(option) {
  return option?.evidenceState?.key === "observed" && option?.row?.ok === true;
}

function defaultComparisonPair(options) {
  const observed = options.filter(comparisonOptionIsObserved);
  const first = observed.find(option => option.recommended)
    || observed[0]
    || options.find(option => option.recommended)
    || options[0];
  const remainingObserved = observed.filter(option => option.key !== first?.key);
  const remaining = options.filter(option => option.key !== first?.key);
  const peerPool = remainingObserved.length ? remainingObserved : remaining;
  const second = peerPool.find(option =>
    option.groupLabel === first?.groupLabel
    && option.identity?.exactModelId !== first?.identity?.exactModelId)
    || peerPool.find(option => option.row?.control_kind === "vanilla")
    || peerPool[0]
    || first;
  return { first, second };
}

function comparisonSelectOptions(options, selectedKey) {
  const optionHtml = option =>
    '<option value="' + esc(option.key) + '"' + (option.key === selectedKey ? " selected" : "") + '>'
      + esc(comparisonOptionText(option)) + '</option>';
  const observed = options.filter(comparisonOptionIsObserved);
  const unavailable = options.filter(option => !comparisonOptionIsObserved(option));
  return [
    observed.length
      ? '<optgroup label="Measured configurations">' + observed.map(optionHtml).join("") + '</optgroup>'
      : "",
    unavailable.length
      ? '<optgroup label="Failed or incomplete measurements">' + unavailable.map(optionHtml).join("") + '</optgroup>'
      : "",
  ].join("");
}

function comparisonCardHtml(option, index) {
  const evidenceState = option.evidenceState || { key:"unconfirmed", label:"Measurement not confirmed", tone:"warn" };
  const status = evidenceState.key !== "observed"
    ? '<span class="status ' + esc(evidenceState.tone) + '">' + esc(evidenceState.label) + '</span>'
    : option.recommended
      ? '<span class="status ok">' + esc(IS_LAYER2 ? "Belongs to the recommended model in this capability class" : "Recommended configuration") + '</span>'
      : option.eligible === true
        ? '<span class="status ok">Eligible for the selected policy</span>'
      : option.eligible === false
        ? '<span class="status warn">Measured, not eligible for the selected policy</span>'
        : '<span class="status muted">Measured configuration</span>';
  const metrics = COMPARISON_METRICS.map(metric =>
    '<div class="compare-metric"><b>' + metric.format(option.metrics[metric.key])
    + '</b><span>' + helpHtml(metric.label + " - " + metric.direction + " is better", metric.explanation)
    + '</span></div>').join("");
  return '<article class="compare-card ' + (index === 1 ? "second" : "") + '">'
    + '<h3>' + esc(modelIdentityLabel(option.identity)) + '</h3>'
    + '<div class="config-subtitle">' + configDescriptor(option.row)
    + (!option.alternative ? '<br>' + esc(workloadLabel(option.row)) : "")
    + (option.groupLabel ? '<br>' + esc(humanClass(option.groupLabel)) + ' capability class' : "")
    + '</div>' + status
    + '<div class="compare-metrics">' + metrics + '</div>'
    + '</article>';
}

function radarPoint(index, ratio, radius = 104) {
  const angle = -Math.PI / 2 + (Math.PI * 2 * index / COMPARISON_METRICS.length);
  return {
    x:210 + Math.cos(angle) * radius * ratio,
    y:150 + Math.sin(angle) * radius * ratio,
  };
}

function radarPoints(ratioOf) {
  return COMPARISON_METRICS.map((metric, index) => {
    const point = radarPoint(index, ratioOf(metric, index));
    return fmt(point.x, 2) + "," + fmt(point.y, 2);
  }).join(" ");
}

function radarRatio(metric, value, peerValue) {
  const measured = finite(value);
  const peer = finite(peerValue);
  if (measured === null || peer === null) return null;
  let relative = 1;
  if (metric.direction === "higher") {
    const best = Math.max(measured, peer);
    relative = best > 0 ? measured / best : 1;
  } else {
    const best = Math.min(measured, peer);
    if (best === 0) relative = measured === 0 ? 1 : 0;
    else relative = measured > 0 ? best / measured : 0;
  }
  const bounded = Math.max(0, Math.min(1, relative));
  return 0.1 + 0.8 * bounded;
}

function radarHtml(first, second) {
  const metricStates = COMPARISON_METRICS.map(metric => {
    const firstValue = first.metrics[metric.key];
    const secondValue = second.metrics[metric.key];
    const available = finite(firstValue) !== null && finite(secondValue) !== null;
    return {
      metric,
      available,
      firstValue,
      secondValue,
      firstRatio:available ? radarRatio(metric, firstValue, secondValue) : 0.5,
      secondRatio:available ? radarRatio(metric, secondValue, firstValue) : 0.5,
    };
  });
  const unavailableLabels = metricStates
    .filter(state => !state.available)
    .map(state => state.metric.label);
  const rings = [0.2, 0.4, 0.6, 0.8, 1]
    .map(ratio => '<polygon class="radar-grid" points="' + radarPoints(() => ratio) + '"></polygon>')
    .join("");
  const axes = metricStates.map((state, index) => {
    const metric = state.metric;
    const end = radarPoint(index, 1);
    const label = radarPoint(index, 1.27);
    const anchor = label.x < 190 ? "end" : (label.x > 230 ? "start" : "middle");
    return '<line class="radar-axis' + (state.available ? "" : " unavailable") + '" x1="210" y1="150" x2="' + fmt(end.x, 2) + '" y2="' + fmt(end.y, 2) + '"></line>'
      + '<text class="radar-label' + (state.available ? "" : " unavailable") + '" x="' + fmt(label.x, 2) + '" y="' + fmt(label.y, 2) + '" text-anchor="' + anchor + '">'
      + '<tspan x="' + fmt(label.x, 2) + '">' + esc(metric.shortLabel) + '</tspan>'
      + '<tspan x="' + fmt(label.x, 2) + '" dy="13">(' + esc(state.available ? metric.direction : "unavailable") + ')</tspan></text>';
  }).join("");
  const firstPoints = radarPoints((metric, index) => metricStates[index].firstRatio);
  const secondPoints = radarPoints((metric, index) => metricStates[index].secondRatio);
  const dots = (suffix, ratioKey, valueKey, optionLabel) => metricStates.map((state, index) => {
    if (!state.available) return "";
    const point = radarPoint(index, state[ratioKey]);
    const absolute = state.metric.format(state[valueKey]);
    const normalized = fmt(state[ratioKey], 2);
    const accessible = optionLabel + " " + state.metric.label + ": " + absolute + "; normalized " + normalized;
    return '<circle class="radar-dot-' + suffix + '" cx="' + fmt(point.x, 2) + '" cy="' + fmt(point.y, 2)
      + '" r="4" tabindex="0" role="img" data-radar-value="' + esc(accessible)
      + '" aria-label="' + esc(accessible) + '"><title>'
      + esc(accessible) + '</title></circle>';
  }).join("");
  const unavailableMarkers = metricStates.map((state, index) => {
    if (state.available) return "";
    const point = radarPoint(index, 0.5);
    return '<circle class="radar-unavailable" cx="' + fmt(point.x, 2) + '" cy="' + fmt(point.y, 2) + '" r="5"></circle>';
  }).join("");
  return '<div class="radar-panel">'
    + '<svg viewBox="0 0 420 300" role="img" aria-labelledby="radar-title radar-description">'
    + '<title id="radar-title">Relative shape of the two selected measured configurations</title>'
    + '<desc id="radar-description">Each available axis is normalized only between the two selected options into the visible range 0.1 to 0.9. Generation and prompt speed extend outward when higher; KV cache fill time and memory extend outward when lower.'
    + (unavailableLabels.length ? ' Unavailable axes: ' + esc(unavailableLabels.join(", ")) + '.' : '') + '</desc>'
    + rings + axes
    + '<polygon class="radar-shape-a" points="' + firstPoints + '"></polygon>'
    + '<polygon class="radar-shape-b" points="' + secondPoints + '"></polygon>'
    + dots("a", "firstRatio", "firstValue", "Option 1")
    + dots("b", "secondRatio", "secondValue", "Option 2") + unavailableMarkers
    + '</svg>'
    + '<div class="radar-legend"><span class="legend-key"><span class="legend-line"></span>Option 1</span>'
    + '<span class="legend-key"><span class="legend-line second"></span>Option 2</span></div>'
    + '<p class="radar-readout" role="status" aria-live="polite">Focus or hover a point to inspect its absolute value.</p>'
    + '<p class="display-note">Pairwise ratios are mapped into 0.1 to 0.9. Dashed axes lack comparable data. The radar is not a score and is never used by the winner policy.</p>'
    + '</div>';
}

function comparisonDeltaTable(first, second) {
  const rows = COMPARISON_METRICS.map(metric => {
    const difference = measuredDelta(second.metrics[metric.key], first.metrics[metric.key]);
    let relation = "not comparable";
    let tone = "direction-equal";
    if (difference !== null) {
      if (difference === 0) relation = "equal";
      else {
        const better = metric.direction === "higher" ? difference > 0 : difference < 0;
        relation = better ? "better for option 2" : "worse for option 2";
        tone = better ? "direction-better" : "direction-worse";
      }
    }
    return '<tr><td>' + helpHtml(metric.label, metric.explanation) + '</td>'
      + '<td class="num">' + metric.format(first.metrics[metric.key]) + '</td>'
      + '<td class="num">' + metric.format(second.metrics[metric.key]) + '</td>'
      + '<td class="' + tone + '">' + metric.delta(difference) + ' (' + relation + ')</td></tr>';
  }).join("");
  return '<div class="table-wrap comparison-deltas"><table><caption class="visually-hidden">Absolute comparison and option 2 differences</caption>'
    + '<thead><tr><th>Metric</th><th class="num">Option 1</th><th class="num">Option 2</th><th>Option 2 vs option 1</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>';
}

let comparisonState = { first:null, second:null };

function bindComparisonControls(root) {
  if (!root || typeof root.addEventListener !== "function" || root.__calibrComparisonBound) return;
  root.__calibrComparisonBound = true;
  root.addEventListener("change", event => {
    const select = event.target?.closest?.("select[data-compare-side]");
    if (!select) return;
    const side = select.dataset.compareSide;
    comparisonState[side] = select.value;
    renderComparison();
    root.querySelector?.(`select[data-compare-side="${side}"]`)?.focus?.();
  });
  const showRadarValue = event => {
    const point = event.target?.closest?.("[data-radar-value]");
    if (!point) return;
    const readout = root.querySelector?.(".radar-readout");
    if (readout) readout.textContent = point.dataset.radarValue;
  };
  root.addEventListener("focusin", showRadarValue);
  root.addEventListener("mouseover", showRadarValue);
}

function renderComparison() {
  const root = reportDocument.getElementById("comparison-content");
  if (!PROVENANCE_MATCHED) {
    root.innerHTML = '<div class="notice bad"><b>Comparison unavailable.</b> The recommendation provenance does not match the measured result rows, so no policy-derived options are shown.</div>';
    return;
  }
  const options = comparisonOptionPool();
  if (options.length < 2) {
    root.innerHTML = '<div class="empty">At least two measured configurations are required for a direct comparison.</div>';
    return;
  }
  const defaults = defaultComparisonPair(options);
  if (!options.some(option => option.key === comparisonState.first)) {
    comparisonState.first = defaults.first.key;
  }
  if (!options.some(option => option.key === comparisonState.second)
      || comparisonState.second === comparisonState.first) {
    const firstOption = options.find(option => option.key === comparisonState.first);
    const observedPeers = options.filter(option =>
      option.key !== comparisonState.first && comparisonOptionIsObserved(option));
    const peerPool = observedPeers.length
      ? observedPeers
      : options.filter(option => option.key !== comparisonState.first);
    comparisonState.second = (peerPool.find(option =>
      option.key !== comparisonState.first
      && option.groupLabel === firstOption?.groupLabel
      && option.identity?.exactModelId !== firstOption?.identity?.exactModelId)
      || peerPool.find(option => option.row?.control_kind === "vanilla")
      || peerPool[0]
      || defaults.second)?.key
      || defaults.first.key;
  }
  const first = options.find(option => option.key === comparisonState.first);
  const second = options.find(option => option.key === comparisonState.second);
  root.innerHTML = '<div class="compare-toolbar">'
    + '<div class="compare-field"><label for="compare-option-first">Option 1</label>'
    + '<select id="compare-option-first" data-compare-side="first">' + comparisonSelectOptions(options, first.key) + '</select></div>'
    + '<div class="compare-field"><label for="compare-option-second">Option 2</label>'
    + '<select id="compare-option-second" data-compare-side="second">' + comparisonSelectOptions(options, second.key) + '</select></div>'
    + '</div>'
    + '<div class="compare-layout"><div class="compare-cards">'
    + comparisonCardHtml(first, 0) + comparisonCardHtml(second, 1)
    + '</div>' + radarHtml(first, second) + '</div>'
    + comparisonDeltaTable(first, second)
    + '<p class="display-note">This selector is an explanatory view over recorded measurements. Changing it does not recalculate eligibility, dominance, or the recommendation.</p>';
  bindComparisonControls(root);
}

function workloadLabel(row) {
  if (row?.control_kind === "vanilla") return "Raw llama.cpp control";
  if (row?.control_kind === "vanilla-matched") return "Matched control";
  if (row?.workload_mode === "capacity-control") return "Configured capacity control";
  if (row?.workload_mode === "resident-context") return "Resident-context checkpoint";
  if (row?.workload_kind === "kv-cache-fill") return "KV cache fill";
  return "Baseline";
}

function workloadDefinitionLabel(workload) {
  const kind = String(workload?.kind || "").trim().toLowerCase();
  if (kind === "kv-cache-fill") return "KV cache fill";
  return humanClass(kind || "workload");
}

function workloadDefinitionHelp(workload) {
  const kind = String(workload?.kind || "").trim().toLowerCase();
  if (kind === "kv-cache-fill") {
    return "Processes the full target prompt from an empty slot, then measures generation in the same main request.";
  }
  return "Recorded benchmark workload.";
}

function targetPreparationLabel(source, row) {
  if (source === "prompt_ms" || row?.workload_kind === "kv-cache-fill") return "KV cache fill";
  return "Prompt processing";
}

function measuredPreparation(row) {
  return finite(row?.prompt_ms);
}

function residentContextResponseOf(row) {
  const response = row?.resident_context_response;
  return response && typeof response === "object" ? response : null;
}

function residentContextLatency(row) {
  const response = residentContextResponseOf(row);
  return response?.ok === true ? finite(response?.response_latency_ms) : null;
}

function residentContextAdvisoryHtml(row) {
  const response = residentContextResponseOf(row);
  if (!response) return "";
  const output = finite(response?.output_tokens);
  const suffix = output === null ? "recorded probe" : `${fmt(output, 0)}-token probe`;
  if (response?.ok !== true) {
    return '<div class="notice warn"><b>Resident-context response latency unavailable.</b> '
      + esc(response?.error || "The short follow-up probe did not produce a valid visible output event.")
      + " This advisory probe is outside ranking.</div>";
  }
  return '<div class="notice"><b>Resident-context response latency: ' + fmtMs(response?.response_latency_ms)
    + ".</b> " + esc(suffix) + "; advisory, outside ranking."
    + "<br><span class=\"muted\">Reused " + fmt(response?.reused_tokens, 0)
    + " tokens; recomputed prefix " + fmt(response?.recomputed_prefix_tokens, 0)
    + "; suffix " + fmt(response?.suffix_tokens, 0)
    + "; incremental prompt " + fmt(response?.prompt_tokens, 0) + " tokens / " + fmtMs(response?.prompt_ms)
    + " / " + fmtTps(response?.prompt_tps) + "; total request " + fmtMs(response?.total_request_ms)
    + ".</span></div>";
}

function measuredVram(row) {
  return finite(row?.vram_process_peak_mib ?? row?.vram_total_peak_mib ?? row?.vram_peak_mib);
}

function measuredStatusText(row) {
  return row?.ok === true ? "Measured" : (row?.ok === false ? "Failed" : "Unknown");
}

function linkedCapabilityClasses(policy) {
  const index = new Map();
  if (!isLayer2Policy(policy)) return index;
  const add = (row, capabilityClass) => {
    const key = rowReference(row)?.key;
    if (key) index.set(key, capabilityClass);
  };
  for (const group of policy.groups) {
    const capabilityClass = String(group?.capabilityClass || "unknown").trim().toLowerCase() || "unknown";
    for (const model of group?.modelFrontiers || []) {
      for (const candidate of model?.localDecision?.candidates || []) {
        add(candidate?.candidate?.baseline, capabilityClass);
        for (const workload of candidate?.workloads || []) add(workload?.result, capabilityClass);
        for (const workload of Object.values(candidate?.candidate?.workloads || {})) add(workload, capabilityClass);
      }
    }
  }
  return index;
}

const LINKED_CAPABILITY_CLASSES = linkedCapabilityClasses(POLICY_DECISION || {});
const CAPABILITY_CLASS_ORDER = Object.freeze(["micro", "small", "medium", "large", "xlarge", "frontier", "unknown"]);

function leaderboardCapabilityClass(row) {
  const measured = String(row?.capability_class || "").trim().toLowerCase();
  const linked = LINKED_CAPABILITY_CLASSES.get(rowReference(row)?.key);
  return measured || linked || "unknown";
}

function leaderboardHardwareFit(row) {
  const fit = String(row?.resource_fit || "").trim().toLowerCase();
  return fit || "unclassified";
}

const LEADERBOARD_COLUMNS = Object.freeze([
  { key:"config", label:"Configuration", numeric:false, defaultDirection:"asc", explanation:"The placement settings that distinguish this measured run inside the current model and workload slice." },
  { key:"promptTps", label:"Prompt speed", numeric:true, defaultDirection:"desc", explanation:"Main-request prompt throughput. The elapsed prompt or KV-cache-fill time is shown below the throughput in the same cell." },
  { key:"evalTps", label:"Generation speed", numeric:true, defaultDirection:"desc", explanation:"Main-request generation throughput. The elapsed generation time is shown below the throughput in the same cell." },
  { key:"vram", label:"VRAM", numeric:true, defaultDirection:"asc", explanation:"Absolute peak process VRAM in MiB. Lower values sort first by default." },
  { key:"residentRam", label:"Resident RAM", numeric:true, defaultDirection:"asc", explanation:"Median of the per-run peak physical working set observed for the llama-server process, in MiB. It includes resident file-backed pages when mmap is active." },
  { key:"systemRamPressure", label:"System RAM Δ", numeric:true, defaultDirection:"asc", explanation:"Peak reduction in available system RAM relative to the pre-run baseline, in MiB. This is whole-system pressure, not process attribution." },
  { key:"shared", label:"Shared Δ", numeric:true, defaultDirection:"asc", explanation:"Peak WDDM shared-memory growth above the pre-run baseline, in MiB. Lower values sort first by default." },
]);

const leaderboardState = {
  grouping:"by-capability",
  capability:"all",
  model:"all",
  workload:"all",
  sortKey:"evalTps",
  sortDirection:"desc",
};

function leaderboardModelKey(row) {
  return JSON.stringify([
    row?.model || "Unknown model",
    row?.variant || "",
    row?.model_path || "",
  ]);
}

function leaderboardModelHeadingLabel(row) {
  return reportHeadingIdentityLabel({
    model:row?.model || "Unknown model",
    variant:row?.variant || null,
  });
}

function leaderboardRunConfig(row) {
  const gpuLayers = finite(row?.requested_gpu_layers)
    ?? finite(parseArg(row?.extra_args, "--gpu-layers"))
    ?? finite(parseArg(row?.extra_args, "-ngl"));
  const cpuMoeLayers = finite(row?.requested_n_cpu_moe)
    ?? finite(parseArg(row?.extra_args, "--n-cpu-moe"))
    ?? finite(parseArg(row?.extra_args, "-ncmoe"));
  if (cpuMoeLayers !== null) {
    return {
      title:`CPU expert offload ${fmt(cpuMoeLayers, 0)} layers`,
      detail:gpuLayers === null ? "" : `GPU offload ${fmt(gpuLayers, 0)} layers`,
    };
  }
  if (gpuLayers !== null) {
    return { title:`GPU offload ${fmt(gpuLayers, 0)} layers`, detail:"" };
  }
  return { title:"Measured configuration", detail:"" };
}

function leaderboardSortValue(row, key) {
  if (key === "config") {
    const config = leaderboardRunConfig(row);
    return `${config.title} ${config.detail} ${rowReference(row)?.key || ""}`;
  }
  if (key === "promptTps") return finite(row?.prompt_tps);
  if (key === "evalTps") return finite(row?.eval_tps);
  if (key === "vram") return measuredVram(row);
  if (key === "residentRam") return finite(row?.process_working_set_peak_mib);
  if (key === "systemRamPressure") return finite(row?.ram_used_peak_mib);
  if (key === "shared") return finite(row?.shared_peak_mib);
  return null;
}

function sortLeaderboardRows(rows) {
  return rows.slice().sort((left, right) => {
    const leftValue = leaderboardSortValue(left, leaderboardState.sortKey);
    const rightValue = leaderboardSortValue(right, leaderboardState.sortKey);
    const leftMissing = leftValue === null || leftValue === undefined || leftValue === "";
    const rightMissing = rightValue === null || rightValue === undefined || rightValue === "";
    if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
    let compared = 0;
    if (!leftMissing) {
      compared = typeof leftValue === "number" && typeof rightValue === "number"
        ? leftValue - rightValue
        : String(leftValue).localeCompare(String(rightValue), undefined, { numeric:true, sensitivity:"base" });
    }
    if (compared) return leaderboardState.sortDirection === "asc" ? compared : -compared;
    return String(rowReference(left)?.key || "").localeCompare(String(rowReference(right)?.key || ""));
  });
}

function leaderboardFilteredRows() {
  return VIEW.filter(row => {
    if (leaderboardState.capability !== "all" && leaderboardCapabilityClass(row) !== leaderboardState.capability) return false;
    if (leaderboardState.model !== "all" && leaderboardModelKey(row) !== leaderboardState.model) return false;
    if (leaderboardState.workload !== "all" && workloadLabel(row) !== leaderboardState.workload) return false;
    return true;
  });
}

function leaderboardFilterOptions(rows, select) {
  return [...new Set(rows.map(select).filter(Boolean))]
    .sort((left, right) => String(left).localeCompare(String(right), undefined, { numeric:true, sensitivity:"base" }));
}

function leaderboardSelectHtml(id, label, allLabel, options, selected, formatLabel = value => value) {
  const optionHtml = options.map(value => '<option value="' + esc(value) + '"'
    + (value === selected ? " selected" : "") + '>' + esc(formatLabel(value)) + '</option>').join("");
  return '<div class="leaderboard-filter"><label for="' + esc(id) + '">' + esc(label) + '</label>'
    + '<select id="' + esc(id) + '" name="' + esc(id) + '" autocomplete="off" data-leaderboard-filter="' + esc(id.replace("leaderboard-", "")) + '">'
    + '<option value="all">' + esc(allLabel) + '</option>' + optionHtml + '</select></div>';
}

function sortMarkerText(active, direction) {
  if (!active) return "↕";
  return direction === "asc" ? "↑" : "↓";
}

function sortButtonLabel(label, active, direction) {
  if (!active) return `${label}. Not sorted. Activate to sort.`;
  return `${label}. Sorted ${direction === "asc" ? "ascending" : "descending"}. Activate to reverse.`;
}

function leaderboardColumnLabel(column, sliceDescriptor) {
  if (column.key !== "promptTps") return column.label;
  if (sliceDescriptor?.workloadMode === "capacity-control") return "Control prompt";
  if (sliceDescriptor?.workloadMode === "resident-context") return "Incremental prompt";
  return sliceDescriptor?.workloadKind === "kv-cache-fill" ? "KV cache fill" : "Prompt read";
}

function leaderboardHeaderHtml(column, sliceDescriptor) {
  const label = leaderboardColumnLabel(column, sliceDescriptor);
  const active = leaderboardState.sortKey === column.key;
  const ariaSort = active ? (leaderboardState.sortDirection === "asc" ? "ascending" : "descending") : "none";
  return '<th scope="col" class="' + (column.numeric ? "num" : "") + '" aria-sort="' + ariaSort + '">'
    + '<span title="' + esc(column.explanation) + '">' + esc(label) + '</span></th>';
}

function leaderboardPairedMetricCell(label, throughput, elapsed) {
  return '<td class="num leaderboard-paired-metric" data-label="' + esc(label) + '"><b>'
    + fmtTps(throughput) + '</b>'
    + (finite(elapsed) === null ? "" : '<span>' + fmtMs(elapsed) + ' elapsed</span>') + '</td>';
}

function leaderboardMemoryCell(label, value) {
  return '<td class="num leaderboard-memory-metric" data-label="' + esc(label) + '"><b>'
    + fmtMib(value) + '</b></td>';
}

function leaderboardRowHtml(row, sliceDescriptor) {
  const config = leaderboardRunConfig(row);
  const promptLabel = leaderboardColumnLabel(LEADERBOARD_COLUMNS[1], sliceDescriptor);
  return '<tr data-scoreboard-role="candidate">'
    + '<td class="leaderboard-config" data-label="Configuration"><div class="config-title">' + esc(config.title) + '</div>'
    + (config.detail ? '<div class="config-subtitle">' + esc(config.detail) + '</div>' : "") + '</td>'
    + leaderboardPairedMetricCell(promptLabel, row?.prompt_tps, row?.prompt_ms)
    + leaderboardPairedMetricCell("Generation", row?.eval_tps, row?.eval_ms)
    + leaderboardMemoryCell("VRAM", measuredVram(row))
    + leaderboardMemoryCell("Resident RAM", row?.process_working_set_peak_mib)
    + leaderboardMemoryCell("System RAM Δ", row?.ram_used_peak_mib)
    + leaderboardMemoryCell("Shared Δ", row?.shared_peak_mib)
    + '</tr>';
}

function capabilityClassSort(left, right) {
  const leftIndex = CAPABILITY_CLASS_ORDER.indexOf(left);
  const rightIndex = CAPABILITY_CLASS_ORDER.indexOf(right);
  const normalizedLeft = leftIndex < 0 ? CAPABILITY_CLASS_ORDER.length - 1 : leftIndex;
  const normalizedRight = rightIndex < 0 ? CAPABILITY_CLASS_ORDER.length - 1 : rightIndex;
  return normalizedLeft - normalizedRight || left.localeCompare(right);
}

const HARDWARE_FIT_ORDER = Object.freeze(["light-fit", "comfortable", "loaded", "max-usage", "stretch", "unknown", "unclassified"]);

function hardwareFitSort(left, right) {
  const leftIndex = HARDWARE_FIT_ORDER.indexOf(left);
  const rightIndex = HARDWARE_FIT_ORDER.indexOf(right);
  const normalizedLeft = leftIndex < 0 ? HARDWARE_FIT_ORDER.length : leftIndex;
  const normalizedRight = rightIndex < 0 ? HARDWARE_FIT_ORDER.length : rightIndex;
  return normalizedLeft - normalizedRight || left.localeCompare(right);
}

function positiveRecordedNumber(value) {
  const number = finite(value);
  return number !== null && number > 0 ? number : null;
}

function leaderboardSliceTarget(row, workloadKind) {
  if (workloadKind === "kv-cache-fill") {
    return positiveRecordedNumber(row?.workload_target_tokens) ?? positiveRecordedNumber(row?.target_tokens);
  }
  return null;
}

function compactTargetTokens(value) {
  const tokens = positiveRecordedNumber(value);
  if (tokens === null) return "target not recorded";
  return tokens >= 1000 ? fmt(tokens / 1000, tokens % 1000 ? 1 : 0) + "K" : fmt(tokens, 0);
}

function leaderboardWorkloadSlice(row) {
  const workloadKind = String(row?.workload_kind || "").trim().toLowerCase() || "unknown";
  const workloadMode = String(row?.workload_mode || "").trim().toLowerCase();
  const workloadId = String(row?.workload_id || "").trim();
  const targetTokens = leaderboardSliceTarget(row, workloadKind);
  const contextTokens = positiveRecordedNumber(row?.requested_context_size)
    ?? positiveRecordedNumber(row?.effective_context_size);
  const parallelism = positiveRecordedNumber(row?.requested_parallel)
    ?? positiveRecordedNumber(row?.effective_n_parallel);
  const cacheTypeK = String(row?.requested_cache_type_k || "").trim().toLowerCase();
  const cacheTypeV = String(row?.requested_cache_type_v || "").trim().toLowerCase();
  const targetRequired = workloadKind === "kv-cache-fill";
  const comparable = workloadKind !== "unknown"
    && Boolean(workloadId)
    && (!targetRequired || targetTokens !== null)
    && contextTokens !== null
    && parallelism !== null
    && Boolean(cacheTypeK && cacheTypeV);
  const fingerprint = [
    workloadKind,
    workloadMode || "unclassified-mode",
    workloadId || "unknown-id",
    targetRequired ? targetTokens ?? "unknown-depth" : "not-applicable",
    contextTokens ?? "unknown-context",
    parallelism ?? "unknown-parallel",
    cacheTypeK || "unknown-kv-k",
    cacheTypeV || "unknown-kv-v",
  ];
  if (!comparable) {
    fingerprint.push(rowReference(row)?.key || `unlinked-row-${VIEW.indexOf(row)}`);
  }
  const workloadTitle = workloadMode === "capacity-control"
    ? "Configured capacity control"
    : workloadMode === "resident-context"
      ? "Resident-context checkpoint"
      : workloadKind === "kv-cache-fill"
        ? "KV cache fill"
    : workloadKind === "baseline"
        ? (row?.control_kind ? workloadLabel(row) : "Baseline")
        : humanClass(workloadKind);
  const title = targetRequired ? `${workloadTitle} ${compactTargetTokens(targetTokens)}` : workloadTitle;
  const kvProfile = cacheTypeK && cacheTypeV
    ? (cacheTypeK === cacheTypeV ? cacheTypeK : `${cacheTypeK}/${cacheTypeV}`)
    : "not recorded";
  const recordedDetails = [
    contextTokens === null ? "Context not recorded" : `${fmt(contextTokens, 0)} context`,
    parallelism === null ? "Parallelism not recorded" : `parallel ${fmt(parallelism, 0)}`,
    `KV ${kvProfile}`,
  ].filter(Boolean);
  const details = [
    ...recordedDetails,
    comparable ? "comparable dimensions recorded" : "comparability incomplete",
  ].join(" | ");
  return {
    key:fingerprint.join("\u001f"),
    title,
    details,
    displayDetails:recordedDetails.join(" · "),
    workloadKind,
    workloadMode,
    targetTokens,
    comparable,
  };
}

function leaderboardSliceSort(left, right) {
  const kindOrder = { baseline:0, "kv-cache-fill":1, unknown:2 };
  const leftKind = kindOrder[left.workloadKind] ?? 4;
  const rightKind = kindOrder[right.workloadKind] ?? 4;
  return leftKind - rightKind
    || (left.targetTokens ?? Number.MAX_SAFE_INTEGER) - (right.targetTokens ?? Number.MAX_SAFE_INTEGER)
    || left.title.localeCompare(right.title, undefined, { numeric:true, sensitivity:"base" })
    || left.details.localeCompare(right.details, undefined, { numeric:true, sensitivity:"base" });
}

function leaderboardIsControl(row) {
  const rowRole = String(row?.row_role || "").trim().toLowerCase();
  return Boolean(row?.control_kind) || rowRole === "raw_control" || rowRole === "fair_control";
}

function leaderboardRowCategory(row) {
  if (row?.ok === false) return "failed";
  if (row?.ok !== true) return "incomplete";
  if (String(row?.row_role || "").trim().toLowerCase() === "diagnostic") return "diagnostic";
  if (leaderboardIsControl(row)) return "control";
  return leaderboardWorkloadSlice(row).comparable ? "candidate" : "incomplete";
}

function leaderboardClassifiedRows(rows) {
  const classified:Record<string, any[]> = {
    candidate:[],
    control:[],
    diagnostic:[],
    failed:[],
    incomplete:[],
  };
  for (const row of rows) classified[leaderboardRowCategory(row)].push(row);
  return classified;
}

function leaderboardHeadingHtml(level, className, text) {
  const safeLevel = Math.max(3, Math.min(6, Number(level) || 3));
  return `<h${safeLevel} class="${esc(className)}">${esc(text)}</h${safeLevel}>`;
}

function leaderboardSlicesHtml(rows, modelLabel, headingLevel) {
  const slices = new Map();
  for (const row of rows) {
    const descriptor = leaderboardWorkloadSlice(row);
    const slice = slices.get(descriptor.key) || { descriptor, rows:[] };
    slice.rows.push(row);
    slices.set(descriptor.key, slice);
  }
  return [...slices.values()].sort((left, right) => leaderboardSliceSort(left.descriptor, right.descriptor))
    .map(slice => {
      const sliceRows = sortLeaderboardRows(slice.rows);
      const body = sliceRows.map(row => leaderboardRowHtml(row, slice.descriptor)).join("");
      const candidateCount = sliceRows.length + ' comparable candidate' + (sliceRows.length === 1 ? "" : "s");
      const detail = [slice.descriptor.displayDetails, candidateCount].filter(Boolean).join(" · ");
      return '<div class="leaderboard-slice"><div class="leaderboard-slice-heading">'
        + leaderboardHeadingHtml(headingLevel, "leaderboard-slice-title", slice.descriptor.title)
        + '<span>' + esc(detail) + '</span></div>'
        + '<div class="table-wrap"><table class="leaderboard-table"><caption class="visually-hidden">'
        + esc(modelLabel) + ', ' + esc(slice.descriptor.title) + ', sorted by '
        + esc(leaderboardState.sortKey) + ' ' + esc(leaderboardState.sortDirection) + '</caption>'
        + '<thead><tr>' + LEADERBOARD_COLUMNS.map(column => leaderboardHeaderHtml(column, slice.descriptor)).join("")
        + '</tr></thead><tbody>' + body + '</tbody></table></div></div>';
    }).join("");
}

function leaderboardModelsHtml(rows, headingLevel) {
  const models = new Map();
  for (const row of rows) {
    const key = leaderboardModelKey(row);
    const model = models.get(key) || { key, label:leaderboardModelHeadingLabel(row), rows:[] };
    model.rows.push(row);
    models.set(key, model);
  }
  return [...models.values()]
    .sort((left, right) => left.label.localeCompare(right.label, undefined, { numeric:true, sensitivity:"base" }))
    .map(model => '<div class="leaderboard-model"><div class="leaderboard-model-heading">'
      + leaderboardHeadingHtml(headingLevel, "leaderboard-model-title", model.label)
      + '<span>' + model.rows.length + ' comparable candidate' + (model.rows.length === 1 ? "" : "s") + '</span></div>'
      + leaderboardSlicesHtml(model.rows, model.label, headingLevel + 1) + '</div>')
    .join("");
}

function leaderboardGroupLabel(key, grouping) {
  if (grouping === "by-capability") {
    return key === "unknown" ? "Capability not recorded" : `${humanClass(key)} capability`;
  }
  return ["unknown", "unclassified"].includes(key) ? "Hardware fit not recorded" : `${humanClass(key)} hardware fit`;
}

function leaderboardGroupingHtml(rows, grouping) {
  if (!rows.length) {
    return '<div class="empty">No comparable measured candidate matches these scoreboard filters.</div>';
  }
  if (grouping === "overall") return leaderboardModelsHtml(rows, 3);
  const groupKey = grouping === "by-capability" ? leaderboardCapabilityClass : leaderboardHardwareFit;
  const groups = new Map();
  for (const row of rows) {
    const key = groupKey(row);
    const group = groups.get(key) || [];
    group.push(row);
    groups.set(key, group);
  }
  const sortedKeys = grouping === "by-capability"
    ? [...groups.keys()].sort(capabilityClassSort)
    : [...groups.keys()].sort(hardwareFitSort);
  return sortedKeys.map(key => {
    const groupRows = groups.get(key);
    const groupLabel = leaderboardGroupLabel(key, grouping);
    return '<div class="leaderboard-group"><div class="leaderboard-group-heading">'
      + leaderboardHeadingHtml(3, "leaderboard-group-title", groupLabel)
      + '<span>' + groupRows.length + ' comparable candidate' + (groupRows.length === 1 ? "" : "s") + '</span></div>'
      + leaderboardModelsHtml(groupRows, 4) + '</div>';
  }).join("");
}

function leaderboardAvailableGroupings(rows) {
  const capabilities = new Set<string>(rows.map(leaderboardCapabilityClass));
  const hardwareFits = new Set<string>(rows.map(leaderboardHardwareFit));
  const available = ["overall"];
  if (capabilities.size > 1 && [...capabilities].some(value => value !== "unknown")) {
    available.push("by-capability");
  }
  if (hardwareFits.size > 1 && [...hardwareFits].some(value => !["unknown", "unclassified"].includes(value))) {
    available.push("by-hardware-fit");
  }
  return available;
}

function leaderboardEffectiveGrouping(rows) {
  const available = leaderboardAvailableGroupings(rows);
  if (!available.includes(leaderboardState.grouping)) {
    leaderboardState.grouping = available.includes("by-capability")
      ? "by-capability"
      : available.includes("by-hardware-fit") ? "by-hardware-fit" : "overall";
  }
  return { available, selected:leaderboardState.grouping };
}

function leaderboardGroupingControlHtml(available, selected) {
  if (available.length < 2) return "";
  const labels = {
    overall:"By model",
    "by-capability":"Capability then model",
    "by-hardware-fit":"Hardware fit then model",
  };
  const options = available.map(value => '<option value="' + esc(value) + '"'
    + (value === selected ? " selected" : "") + '>' + esc(labels[value]) + '</option>').join("");
  return '<div class="leaderboard-filter"><label for="leaderboard-grouping">Grouping</label>'
    + '<select id="leaderboard-grouping" name="leaderboard-grouping" autocomplete="off" data-leaderboard-filter="grouping">'
    + options + '</select></div>';
}

function leaderboardSortControlHtml() {
  const options = LEADERBOARD_COLUMNS.map(column => '<option value="' + esc(column.key) + '"'
    + (column.key === leaderboardState.sortKey ? " selected" : "") + '>' + esc(column.label) + '</option>').join("");
  const column = LEADERBOARD_COLUMNS.find(item => item.key === leaderboardState.sortKey);
  const direction = leaderboardSortDirectionText(column);
  return '<div class="leaderboard-sort-control"><label for="leaderboard-sort-key">Sort candidates</label>'
    + '<div><select id="leaderboard-sort-key" name="leaderboard-sort-key" autocomplete="off" data-leaderboard-filter="sortKey">'
    + options + '</select><button type="button" data-leaderboard-direction aria-label="Reverse candidate sort direction">'
    + esc(direction) + '</button></div></div>';
}

function leaderboardCountLabel(count, singular, plural = singular + "s") {
  return `${count} ${count === 1 ? singular : plural}`;
}

function leaderboardSummaryHtml(classified) {
  const items = [
    [classified.candidate.length, "comparable candidate"],
    [classified.control.length, "reference control"],
    [classified.diagnostic.length, "diagnostic measurement"],
    [classified.failed.length, "failed attempt"],
    [classified.incomplete.length, "incomplete measurement"],
  ].filter(([count], index) => index === 0 || count > 0);
  return '<div class="leaderboard-summary" role="list" aria-label="Scoreboard row classification">'
    + items.map(([count, label]) => '<span role="listitem"><b>' + count + '</b> '
      + esc(count === 1 ? label : label + "s") + '</span>').join("")
    + '</div>';
}

function leaderboardClassificationNoteHtml(rows) {
  if (!rows.length) return "";
  const notes:string[] = [];
  if (rows.every(row => leaderboardCapabilityClass(row) === "unknown")) notes.push("Capability class not recorded");
  if (rows.every(row => ["unknown", "unclassified"].includes(leaderboardHardwareFit(row)))) notes.push("Hardware fit not recorded");
  if (!notes.length) return "";
  return '<div class="leaderboard-classification-note" role="note">'
    + notes.map(note => '<span>' + esc(note) + '</span>').join("")
    + '<p>Candidate rows fall back to exact model and comparable workload grouping.</p></div>';
}

function leaderboardEvidenceMetricHtml(label, value, secondary = "") {
  return '<div class="leaderboard-evidence-metric"><span>' + esc(label) + '</span><b>' + value + '</b>'
    + (secondary ? '<small>' + secondary + '</small>' : "") + '</div>';
}

function leaderboardReferenceControlsHtml(rows) {
  if (!rows.length) return "";
  return '<div class="leaderboard-evidence-block" data-scoreboard-section="control">'
    + '<div class="leaderboard-evidence-heading"><h3>Reference controls</h3><span>'
    + leaderboardCountLabel(rows.length, "control") + '</span></div>'
    + '<div class="leaderboard-reference-list">' + rows.map(row => {
      const descriptor = leaderboardWorkloadSlice(row);
      const config = leaderboardRunConfig(row);
      const promptLabel = descriptor.workloadKind === "kv-cache-fill" ? "KV cache fill" : "Prompt read";
      const comparability = descriptor.comparable
        ? "Recorded control dimensions are complete; the control remains outside candidate ordering."
        : "Not ordered with candidates because context, parallelism, or KV profile was not fully recorded.";
      return '<article class="leaderboard-reference" data-scoreboard-role="control"><div class="leaderboard-reference-copy">'
        + '<div><span class="eyebrow">' + esc(workloadLabel(row)) + '</span><h4>' + esc(leaderboardModelHeadingLabel(row)) + '</h4></div>'
        + (config.title === "Measured configuration" ? "" : '<p>' + esc([config.title, config.detail].filter(Boolean).join(" · ")) + '</p>')
        + '<p class="muted">' + esc(comparability) + '</p></div>'
        + '<div class="leaderboard-evidence-metrics">'
        + leaderboardEvidenceMetricHtml(promptLabel, fmtTps(row?.prompt_tps), finite(row?.prompt_ms) === null ? "" : fmtMs(row?.prompt_ms) + " elapsed")
        + leaderboardEvidenceMetricHtml("Generation", fmtTps(row?.eval_tps), finite(row?.eval_ms) === null ? "" : fmtMs(row?.eval_ms) + " elapsed")
        + leaderboardEvidenceMetricHtml("VRAM", fmtMib(measuredVram(row)))
        + leaderboardEvidenceMetricHtml("Resident RAM", fmtMib(row?.process_working_set_peak_mib))
        + leaderboardEvidenceMetricHtml("System RAM Δ", fmtMib(row?.ram_used_peak_mib))
        + leaderboardEvidenceMetricHtml("Shared Δ", fmtMib(row?.shared_peak_mib))
        + '</div></article>';
    }).join("") + '</div></div>';
}

function leaderboardFailedHtml(rows) {
  if (!rows.length) return "";
  const groups = new Map();
  for (const row of rows) {
    const reason = failureReason(row);
    const group = groups.get(reason) || [];
    group.push(row);
    groups.set(reason, group);
  }
  const entries = [...groups.entries()]
    .sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]));
  const reasonSummary = entries.map(([reason, failedRows]) =>
    `${failureReasonLabel(reason)} ${failedRows.length}`).join(" · ");
  return '<details class="leaderboard-attempts" data-scoreboard-section="failed"><summary><h3><span>Failed attempts</span>'
    + '<span>' + rows.length + ' · ' + esc(reasonSummary) + '</span></h3></summary><div class="leaderboard-attempt-groups">'
    + entries.map(([reason, failedRows]) => '<div><h4>' + esc(failureReasonLabel(reason)) + '</h4><ul>'
      + failedRows.map(row => {
        const config = leaderboardRunConfig(row);
        return '<li data-scoreboard-role="failed"><b>' + esc(config.title) + '</b><span>'
          + esc(leaderboardModelHeadingLabel(row)) + (config.detail ? ' · ' + esc(config.detail) : "") + '</span></li>';
      }).join("") + '</ul></div>').join("")
    + '</div></details>';
}

function leaderboardIncompleteHtml(rows) {
  if (!rows.length) return "";
  return '<details class="leaderboard-attempts" data-scoreboard-section="incomplete"><summary><h3>'
    + '<span>Measurements outside comparable slices</span><span>' + rows.length + '</span></h3></summary><ul>'
    + rows.map(row => {
      const config = leaderboardRunConfig(row);
      return '<li data-scoreboard-role="incomplete"><b>' + esc(config.title) + '</b><span>'
        + esc(leaderboardModelHeadingLabel(row)) + ' · comparability dimensions incomplete</span></li>';
    }).join("") + '</ul></details>';
}

function leaderboardDisclaimerText() {
  return '<div class="notice info leaderboard-disclaimer" role="note"><b>Observational view only.</b> '
    + 'No score is calculated. Every candidate table contains one exact model and one matching workload, target depth, context, parallelism, and KV profile. '
    + 'Reference controls and failed or incomplete attempts stay outside candidate ordering. Successful diagnostic measurements remain in Context curves and All measurements, outside the scoreboard tables; '
    + 'filters and sorting do not recalculate eligibility, dominance, or the recommendation.</div>';
}

function leaderboardSortDirectionText(column) {
  if (!column) return leaderboardState.sortDirection;
  if (column.key === "config") return leaderboardState.sortDirection === "asc" ? "ascending" : "descending";
  return leaderboardState.sortDirection === column.defaultDirection
    ? (column.defaultDirection === "desc" ? "higher first" : "lower first")
    : (column.defaultDirection === "desc" ? "lower first" : "higher first");
}

function renderLeaderboardContent(root) {
  const candidatePool = VIEW.filter(row => leaderboardRowCategory(row) === "candidate");
  const grouping = leaderboardEffectiveGrouping(candidatePool);
  const capabilityOptions = leaderboardFilterOptions(candidatePool, leaderboardCapabilityClass).sort(capabilityClassSort);
  const modelOptions = leaderboardFilterOptions(candidatePool, leaderboardModelKey);
  const modelLabels = new Map(candidatePool.map(row => [leaderboardModelKey(row), leaderboardModelHeadingLabel(row)]));
  const workloadOptions = leaderboardFilterOptions(candidatePool, workloadLabel);
  const tools = [
    leaderboardGroupingControlHtml(grouping.available, grouping.selected),
    candidatePool.length > 1 ? leaderboardSortControlHtml() : "",
    capabilityOptions.length > 1
      ? leaderboardSelectHtml("leaderboard-capability", "Capability class", "All capability classes", capabilityOptions, leaderboardState.capability,
        value => value === "unknown" ? "Not recorded" : humanClass(value))
      : "",
    modelOptions.length > 1
      ? leaderboardSelectHtml("leaderboard-model", "Model", "All models", modelOptions, leaderboardState.model,
        value => modelLabels.get(value) || value)
      : "",
    workloadOptions.length > 1
      ? leaderboardSelectHtml("leaderboard-workload", "Workload", "All workloads", workloadOptions, leaderboardState.workload)
      : "",
  ].filter(Boolean);
  const rows = leaderboardFilteredRows();
  const classified = leaderboardClassifiedRows(rows);
  const sortColumn = LEADERBOARD_COLUMNS.find(column => column.key === leaderboardState.sortKey);
  root.innerHTML = (tools.length ? '<div class="leaderboard-tools">' + tools.join("") + '</div>' : "")
    + leaderboardSummaryHtml(classified)
    + '<div class="leaderboard-context"><p id="leaderboard-count" role="status" aria-live="polite">'
    + rows.length + ' of ' + VIEW.length + ' recorded rows shown. Candidate tables sorted by '
    + esc(sortColumn?.label || leaderboardState.sortKey) + ', ' + esc(leaderboardSortDirectionText(sortColumn))
    + ', within each exact model and comparable workload slice.</p></div>'
    + leaderboardClassificationNoteHtml(classified.candidate)
    + leaderboardDisclaimerText()
    + '<div data-scoreboard-section="candidates">' + leaderboardGroupingHtml(classified.candidate, grouping.selected) + '</div>'
    + leaderboardReferenceControlsHtml(classified.control)
    + leaderboardIncompleteHtml(classified.incomplete)
    + leaderboardFailedHtml(classified.failed);
}

function bindLeaderboardControls(root) {
  if (!root || typeof root.addEventListener !== "function" || root.__calibrLeaderboardBound) return;
  root.__calibrLeaderboardBound = true;
  root.addEventListener("change", event => {
    const select = event.target?.closest?.("select[data-leaderboard-filter]");
    if (!select) return;
    const filter = select.dataset.leaderboardFilter;
    if (filter === "sortKey") {
      const column = LEADERBOARD_COLUMNS.find(item => item.key === select.value);
      leaderboardState.sortKey = select.value;
      leaderboardState.sortDirection = column?.defaultDirection || "asc";
    } else {
      leaderboardState[filter] = select.value;
    }
    renderLeaderboardContent(root);
    root.querySelector?.(`select[data-leaderboard-filter="${filter}"]`)?.focus?.();
  });
  root.addEventListener("click", event => {
    const button = event.target?.closest?.("button[data-leaderboard-direction]");
    if (!button) return;
    leaderboardState.sortDirection = leaderboardState.sortDirection === "asc" ? "desc" : "asc";
    renderLeaderboardContent(root);
    root.querySelector?.("button[data-leaderboard-direction]")?.focus?.();
  });
}

function renderLeaderboard() {
  const root = reportDocument.getElementById("leaderboard-content");
  if (!VIEW.length) {
    root.innerHTML = '<div class="empty">No rows match the recommendation provenance.</div>';
    return;
  }
  renderLeaderboardContent(root);
  bindLeaderboardControls(root);
}

const MEASURED_COLUMNS = Object.freeze([
  { key:"model", label:"Model and configuration", numeric:false, explanation:"Exact model identity and the user-facing run configuration." },
  { key:"workload", label:"Workload", numeric:false, explanation:"The measured KV cache fill, baseline, or control." },
  { key:"status", label:"Status", numeric:false, explanation:"Whether this result row completed with valid measurements." },
  { key:"promptMs", label:"KV cache fill (ms)", numeric:true, explanation:"Main-request prompt_ms. For the new workload this is the KV cache fill time." },
  { key:"promptTps", label:"KV cache fill (tokens/s)", numeric:true, explanation:"Main-request prompt_tps. For the new workload this is the KV cache fill speed." },
  { key:"evalMs", label:"Generation (ms)", numeric:true, explanation:"Main-request eval_ms for the recorded output length." },
  { key:"evalTps", label:"Generation (tokens/s)", numeric:true, explanation:"Main-request eval_tps. Higher is better for matching workloads." },
  { key:"resident", label:"Resident-context response latency", numeric:true, explanation:"Client request start to first visible output for the nested 8-token follow-up probe. Advisory and outside ranking." },
  { key:"vram", label:"VRAM peak", numeric:true, explanation:"Peak VRAM reported for this result row." },
  { key:"residentRam", label:"Process resident RAM peak", numeric:true, explanation:"Median of the per-run peak physical working set observed for the llama-server process. It includes resident file-backed pages when mmap is active." },
  { key:"systemRamPressure", label:"System RAM pressure Δ", numeric:true, explanation:"Peak reduction in available system RAM relative to the pre-run baseline. This is whole-system pressure, not process attribution." },
  { key:"shared", label:"Shared", numeric:true, explanation:"Peak WDDM shared-memory growth above the pre-run baseline." },
  { key:"technical", label:"Technical", numeric:false, explanation:"Internal run identifier and exact llama.cpp arguments retained for audit." },
]);

const measuredState = {
  filter:"",
  sortKey:"model",
  sortDirection:"asc",
  visible:new Set(MEASURED_COLUMNS.map(column => column.key)),
};

function measuredSortValue(row, key) {
  if (key === "model") return modelIdentityLabel({ model:row?.model, variant:row?.variant, modelPath:row?.model_path }) + " " + configDescriptor(row);
  if (key === "workload") return workloadLabel(row);
  if (key === "status") return measuredStatusText(row);
  if (key === "promptMs") return finite(row?.prompt_ms);
  if (key === "promptTps") return finite(row?.prompt_tps);
  if (key === "evalMs") return finite(row?.eval_ms);
  if (key === "evalTps") return finite(row?.eval_tps);
  if (key === "resident") return residentContextLatency(row);
  if (key === "vram") return measuredVram(row);
  if (key === "residentRam") return finite(row?.process_working_set_peak_mib);
  if (key === "systemRamPressure") return finite(row?.ram_used_peak_mib);
  if (key === "shared") return finite(row?.shared_peak_mib);
  return [row?.id, row?.extra_args].filter(Boolean).join(" ");
}

function measuredSearchText(row) {
  return [
    modelIdentityLabel({ model:row?.model, variant:row?.variant, modelPath:row?.model_path }),
    configDescriptor(row),
    workloadLabel(row),
    measuredStatusText(row),
    row?.id,
    row?.extra_args,
  ].filter(Boolean).join(" ").toLowerCase();
}

function filteredMeasuredRows() {
  const query = measuredState.filter.trim().toLowerCase();
  return VIEW.filter(row => !query || measuredSearchText(row).includes(query))
    .sort((left, right) => {
      const leftValue = measuredSortValue(left, measuredState.sortKey);
      const rightValue = measuredSortValue(right, measuredState.sortKey);
      const leftMissing = leftValue === null || leftValue === undefined || leftValue === "";
      const rightMissing = rightValue === null || rightValue === undefined || rightValue === "";
      if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
      let compared = 0;
      if (!leftMissing) {
        compared = typeof leftValue === "number" && typeof rightValue === "number"
          ? leftValue - rightValue
          : String(leftValue).localeCompare(String(rightValue), undefined, { numeric:true, sensitivity:"base" });
      }
      if (compared) return measuredState.sortDirection === "asc" ? compared : -compared;
      return String(rowReference(left)?.key || "").localeCompare(String(rowReference(right)?.key || ""));
    });
}

function measuredCellHtml(row, key) {
  const vram = row?.vram_process_peak_mib ?? row?.vram_total_peak_mib ?? row?.vram_peak_mib;
  const status = row?.ok === true ? '<span class="status ok">Measured</span>' : (row?.ok === false ? '<span class="status bad">Failed</span>' : '<span class="status warn">Unknown</span>');
  const identityLabel = modelIdentityLabel({
    model:row?.model || "Unknown model",
    variant:row?.variant || null,
    modelPath:row?.model_path || null,
  });
  if (key === "model") return '<div class="config-title">' + esc(identityLabel) + '</div><div class="config-subtitle">' + configDescriptor(row) + '</div>';
  if (key === "workload") return esc(workloadLabel(row));
  if (key === "status") return status;
  if (key === "promptMs") return fmtMs(row?.prompt_ms);
  if (key === "promptTps") return fmtTps(row?.prompt_tps);
  if (key === "evalMs") return fmtMs(row?.eval_ms);
  if (key === "evalTps") return fmtTps(row?.eval_tps);
  if (key === "resident") {
    const response = residentContextResponseOf(row);
    if (!response) return "-";
    if (response?.ok !== true) {
      return '<span class="status warn" title="' + esc(response?.error || "Probe unavailable")
        + '">Unavailable</span><div class="config-subtitle">advisory; outside ranking</div>';
    }
    return fmtMs(response?.response_latency_ms)
      + '<div class="config-subtitle">' + fmt(response?.output_tokens, 0)
      + '-token probe; advisory; outside ranking</div>';
  }
  if (key === "vram") return fmtMib(vram);
  if (key === "residentRam") return fmtMib(row?.process_working_set_peak_mib);
  if (key === "systemRamPressure") return fmtMib(row?.ram_used_peak_mib);
  if (key === "shared") return fmtMib(row?.shared_peak_mib);
  return '<details class="inline-details"><summary>Details</summary><code>' + esc(row?.id || "no id") + '</code>'
    + (row?.extra_args ? '<code>' + esc(row.extra_args) + '</code>' : "") + '</details>';
}

function measuredRowHtml(row) {
  const cells = MEASURED_COLUMNS.map(column =>
    '<td data-column="' + esc(column.key) + '" class="' + (column.numeric ? "num" : "")
    + '"' + (measuredState.visible.has(column.key) ? "" : " hidden") + '>'
    + measuredCellHtml(row, column.key) + '</td>').join("");
  return "<tr>" + cells + "</tr>";
}

function measuredHeaderHtml(column) {
  const active = measuredState.sortKey === column.key;
  const ariaSort = active ? (measuredState.sortDirection === "asc" ? "ascending" : "descending") : "none";
  const marker = sortMarkerText(active, measuredState.sortDirection);
  return '<th data-column="' + esc(column.key) + '" class="' + (column.numeric ? "num" : "")
    + '" aria-sort="' + ariaSort + '"' + (measuredState.visible.has(column.key) ? "" : " hidden") + '>'
    + '<button type="button" class="sort-button" data-sort-key="' + esc(column.key)
    + '" aria-label="' + esc(sortButtonLabel(column.label, active, measuredState.sortDirection))
    + '" title="' + esc(column.explanation) + '">' + esc(column.label)
    + '<span class="sort-marker" aria-hidden="true">' + esc(marker) + '</span></button></th>';
}

function measuredTableBodyHtml(rows) {
  if (rows.length) return rows.map(measuredRowHtml).join("");
  const visibleCount = Math.max(1, measuredState.visible.size);
  return '<tr><td colspan="' + visibleCount + '" class="empty">No measured configuration matches this filter.</td></tr>';
}

function refreshMeasuredTable(root) {
  if (!root || typeof root.querySelector !== "function") return;
  const rows = filteredMeasuredRows();
  const body = root.querySelector("#measured-table-body");
  if (body) body.innerHTML = measuredTableBodyHtml(rows);
  const count = root.querySelector("#measured-table-count");
  if (count) count.textContent = rows.length + " of " + VIEW.length + " measured configurations shown";
  root.querySelectorAll?.("th[data-column]").forEach(header => {
    const key = header.dataset.column;
    header.hidden = !measuredState.visible.has(key);
    const active = measuredState.sortKey === key;
    header.setAttribute("aria-sort", active ? (measuredState.sortDirection === "asc" ? "ascending" : "descending") : "none");
    const marker = header.querySelector(".sort-marker");
    if (marker) marker.textContent = sortMarkerText(active, measuredState.sortDirection);
    const button = header.querySelector(".sort-button");
    const column = MEASURED_COLUMNS.find(item => item.key === key);
    if (button && column) button.setAttribute("aria-label", sortButtonLabel(column.label, active, measuredState.sortDirection));
  });
}

function bindMeasuredControls(root) {
  if (!root || typeof root.addEventListener !== "function" || root.__calibrMeasuredBound) return;
  root.__calibrMeasuredBound = true;
  root.addEventListener("input", event => {
    if (event.target?.id !== "measured-filter") return;
    measuredState.filter = event.target.value;
    refreshMeasuredTable(root);
  });
  root.addEventListener("click", event => {
    const button = event.target?.closest?.("button[data-sort-key]");
    if (!button) return;
    const key = button.dataset.sortKey;
    if (measuredState.sortKey === key) {
      measuredState.sortDirection = measuredState.sortDirection === "asc" ? "desc" : "asc";
    } else {
      measuredState.sortKey = key;
      measuredState.sortDirection = MEASURED_COLUMNS.find(column => column.key === key)?.numeric ? "desc" : "asc";
    }
    refreshMeasuredTable(root);
  });
  root.addEventListener("change", event => {
    const checkbox = event.target?.closest?.("input[data-column-toggle]");
    if (!checkbox) return;
    if (checkbox.checked) measuredState.visible.add(checkbox.value);
    else measuredState.visible.delete(checkbox.value);
    measuredState.visible.add("model");
    refreshMeasuredTable(root);
  });
}

function renderMeasured() {
  const root = reportDocument.getElementById("measured-content");
  if (!VIEW.length) {
    root.innerHTML = '<div class="empty">No rows match the recommendation provenance.</div>';
    return;
  }
  const rows = filteredMeasuredRows();
  const columnOptions = MEASURED_COLUMNS.map(column =>
    '<label><input type="checkbox" data-column-toggle value="' + esc(column.key) + '"'
    + (measuredState.visible.has(column.key) ? " checked" : "")
    + (column.key === "model" ? " disabled" : "") + '> ' + esc(column.label) + '</label>').join("");
  root.innerHTML = '<div class="table-tools">'
    + '<div><label for="measured-filter">Filter measured configurations</label>'
    + '<input id="measured-filter" name="measurement-filter" type="search" autocomplete="off" value="' + esc(measuredState.filter)
    + '" placeholder="e.g. model, workload, status, or arguments…"></div>'
    + '<details class="column-picker"><summary>Visible columns</summary><div class="column-options">' + columnOptions + '</div></details>'
    + '</div>'
    + '<p class="table-count" id="measured-table-count" role="status" aria-live="polite">' + rows.length + ' of ' + VIEW.length + ' measured configurations shown</p>'
    + '<div class="table-wrap"><table id="measured-table"><caption class="visually-hidden">Measured benchmark configurations; filter, sort, and choose visible columns above.</caption>'
    + '<thead><tr>' + MEASURED_COLUMNS.map(measuredHeaderHtml).join("") + '</tr></thead>'
    + '<tbody id="measured-table-body">' + measuredTableBodyHtml(rows) + '</tbody></table></div>';
  bindMeasuredControls(root);
}

function compactChartNumber(value) {
  const number = finite(value);
  if (number === null) return "-";
  if (Math.abs(number) >= 1_000_000) return fmt(number / 1_000_000, 1) + "M";
  if (Math.abs(number) >= 1_000) return fmt(number / 1_000, 1) + "K";
  return fmt(number, Math.abs(number) < 10 ? 2 : 0);
}

function lineChartSvg(points, options) {
  const measured = points
    .map(point => ({ ...point, x:finite(point.x), y:finite(point.y) }))
    .filter(point => point.x !== null && point.y !== null)
    .sort((left, right) => left.x - right.x);
  if (!measured.length) return '<div class="chart-empty">No measured points are available for this axis.</div>';
  const width = 760;
  const height = 286;
  const left = 66;
  const right = 22;
  const top = 18;
  const bottom = 54;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const minX = Math.min(...measured.map(point => point.x));
  const maxX = Math.max(...measured.map(point => point.x));
  const maxYObserved = Math.max(...measured.map(point => point.y));
  const maxY = maxYObserved > 0 ? maxYObserved * 1.08 : 1;
  const xAt = value => left + ((value - minX) / (maxX - minX || 1)) * plotWidth;
  const yAt = value => top + (1 - value / maxY) * plotHeight;
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const grid = yTicks.map(ratio => {
    const y = top + (1 - ratio) * plotHeight;
    return '<line class="chart-gridline" x1="' + left + '" y1="' + fmt(y, 2) + '" x2="' + (width - right)
      + '" y2="' + fmt(y, 2) + '"></line><text class="chart-label" x="' + (left - 9)
      + '" y="' + fmt(y + 4, 2) + '" text-anchor="end">' + esc(options.yTick(maxY * ratio)) + '</text>';
  }).join("");
  const xLabels = measured.map(point => {
    const x = xAt(point.x);
    return '<line class="chart-gridline" x1="' + fmt(x, 2) + '" y1="' + top + '" x2="' + fmt(x, 2)
      + '" y2="' + (height - bottom) + '"></line><text class="chart-label" x="' + fmt(x, 2)
      + '" y="' + (height - bottom + 20) + '" text-anchor="middle">' + esc(options.xTick(point.x)) + '</text>';
  }).join("");
  const polyline = measured.map(point => fmt(xAt(point.x), 2) + "," + fmt(yAt(point.y), 2)).join(" ");
  const dots = measured.map(point => {
    const label = String(point.title || `${options.xLabel} ${point.x}; ${options.yLabel} ${point.y}`);
    return '<circle class="chart-dot" cx="' + fmt(xAt(point.x), 2) + '" cy="' + fmt(yAt(point.y), 2)
      + '" r="4.5" tabindex="0" role="img" aria-label="' + esc(label) + '"><title>' + esc(label) + '</title></circle>';
  }).join("");
  return '<div class="chart-frame"><svg viewBox="0 0 ' + width + " " + height
    + '" role="img" aria-label="' + esc(options.ariaLabel) + '">'
    + grid + xLabels
    + '<line class="chart-axis" x1="' + left + '" y1="' + (height - bottom) + '" x2="' + (width - right)
    + '" y2="' + (height - bottom) + '"></line>'
    + '<polyline class="chart-line" points="' + polyline + '"></polyline>' + dots
    + '<text class="chart-label" x="' + (left + plotWidth / 2) + '" y="' + (height - 9)
    + '" text-anchor="middle">' + esc(options.xLabel) + '</text>'
    + '<text class="chart-label" x="15" y="' + (top + plotHeight / 2)
    + '" text-anchor="middle" transform="rotate(-90 15 ' + (top + plotHeight / 2) + ')">'
    + esc(options.yLabel) + '</text></svg></div>';
}

function requestedKvProfile(row) {
  const k = String(row?.requested_cache_type_k || "").trim().toLowerCase();
  const v = String(row?.requested_cache_type_v || "").trim().toLowerCase();
  if (!k || !v) return "not recorded";
  return k === v ? k : `${k}/${v}`;
}

function multiLineChartSvg(series, options) {
  const normalized = series.map((entry, seriesIndex) => ({
    ...entry,
    seriesIndex,
    points:(entry.points || [])
      .map(point => ({ ...point, x:finite(point.x), y:finite(point.y) }))
      .filter(point => point.x !== null && point.y !== null)
      .sort((left, right) => left.x - right.x),
  })).filter(entry => entry.points.length);
  const measured = normalized.flatMap(entry => entry.points);
  if (!measured.length) return '<div class="chart-empty">No measured points are available for this axis.</div>';

  const width = 760;
  const height = 286;
  const left = 72;
  const right = 22;
  const top = 18;
  const bottom = 54;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const xScale = options.xScale === "log2" && measured.every(point => point.x > 0) ? "log2" : "linear";
  const xDomainValue = value => xScale === "log2" ? Math.log2(value) : value;
  const minX = Math.min(...measured.map(point => xDomainValue(point.x)));
  const maxX = Math.max(...measured.map(point => xDomainValue(point.x)));
  const observedMinY = Math.min(...measured.map(point => point.y));
  const observedMaxY = Math.max(...measured.map(point => point.y));
  let minY = options.includeZero ? Math.min(0, observedMinY) : 0;
  let maxY = Math.max(options.includeZero ? 0 : 1, observedMaxY);
  if (minY === maxY) {
    minY -= 1;
    maxY += 1;
  } else if (options.includeZero) {
    const padding = (maxY - minY) * 0.08;
    if (minY < 0) minY -= padding;
    if (maxY > 0) maxY += padding;
  } else {
    maxY *= 1.08;
  }
  const ySpan = maxY - minY || 1;
  const xAt = value => left + ((xDomainValue(value) - minX) / (maxX - minX || 1)) * plotWidth;
  const yAt = value => top + ((maxY - value) / ySpan) * plotHeight;
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const grid = yTicks.map(ratio => {
    const value = minY + ySpan * ratio;
    const y = yAt(value);
    return '<line class="chart-gridline" x1="' + left + '" y1="' + fmt(y, 2) + '" x2="' + (width - right)
      + '" y2="' + fmt(y, 2) + '"></line><text class="chart-label" x="' + (left - 9)
      + '" y="' + fmt(y + 4, 2) + '" text-anchor="end">' + esc(options.yTick(value)) + '</text>';
  }).join("");
  const xValues:number[] = Array.from(
    new Set<number>(measured.map(point => Number(point.x))),
  ).sort((a, b) => a - b);
  const xLabels = xValues.map(value => {
    const x = xAt(value);
    return '<line class="chart-gridline" x1="' + fmt(x, 2) + '" y1="' + top + '" x2="' + fmt(x, 2)
      + '" y2="' + (height - bottom) + '"></line><text class="chart-label" x="' + fmt(x, 2)
      + '" y="' + (height - bottom + 20) + '" text-anchor="middle">' + esc(options.xTick(value)) + '</text>';
  }).join("");
  const zeroLine = options.includeZero
    ? '<line class="chart-zero-line" x1="' + left + '" y1="' + fmt(yAt(0), 2) + '" x2="' + (width - right)
      + '" y2="' + fmt(yAt(0), 2) + '"></line><text class="chart-zero-label" x="' + (width - right - 4)
      + '" y="' + fmt(yAt(0) - 5, 2) + '" text-anchor="end">0 MiB budget boundary</text>'
    : "";
  const plots = normalized.map(entry => {
    const className = entry.seriesIndex === 0 ? "" : " second";
    const polyline = entry.points.map(point => fmt(xAt(point.x), 2) + "," + fmt(yAt(point.y), 2)).join(" ");
    const dots = entry.points.map(point => {
      const label = point.title
        ? `${entry.label} | ${String(point.title)}`
        : `${entry.label} | ${options.xLabel} ${point.x}; ${options.yLabel} ${point.y}`;
      return '<circle class="chart-dot' + className + '" cx="' + fmt(xAt(point.x), 2)
        + '" cy="' + fmt(yAt(point.y), 2) + '" r="4.5" tabindex="0" role="img" aria-label="'
        + esc(label) + '"><title>' + esc(label) + '</title></circle>';
    }).join("");
    return '<polyline class="chart-line' + className + '" points="' + polyline + '"></polyline>' + dots;
  }).join("");
  const legend = normalized.length > 1
    ? '<div class="curve-legend">' + normalized.map(entry => '<span><i class="legend-line'
      + (entry.seriesIndex === 0 ? "" : " second") + '"></i>' + esc(entry.label) + '</span>').join("") + '</div>'
    : "";
  return '<div class="chart-frame"><svg viewBox="0 0 ' + width + " " + height
    + '" data-x-scale="' + xScale + '" role="img" aria-label="' + esc(options.ariaLabel) + '">'
    + grid + xLabels + zeroLine
    + '<line class="chart-axis" x1="' + left + '" y1="' + (height - bottom) + '" x2="' + (width - right)
    + '" y2="' + (height - bottom) + '"></line>'
    + plots
    + '<text class="chart-label" x="' + (left + plotWidth / 2) + '" y="' + (height - 9)
    + '" text-anchor="middle">' + esc(options.xLabel) + '</text>'
    + '<text class="chart-label" x="15" y="' + (top + plotHeight / 2)
    + '" text-anchor="middle" transform="rotate(-90 15 ' + (top + plotHeight / 2) + ')">'
    + esc(options.yLabel) + '</text></svg></div>' + legend;
}

function curveSeriesLabel(row, suffix) {
  const config = leaderboardRunConfig(row);
  const identity = modelIdentityLabel({
    model:row?.model || "Unknown model",
    variant:row?.variant || null,
    modelPath:row?.model_path || null,
  });
  return [
    identity,
    config.title === "Measured configuration" ? null : config.title,
    config.detail || null,
    `KV ${requestedKvProfile(row)}`,
    suffix,
  ].filter(Boolean).join(" | ");
}

function capacitySeries() {
  const groups = new Map();
  for (const row of VIEW) {
    if (row?.workload_mode !== "capacity-control") continue;
    const configuredContext = positiveRecordedNumber(row?.configured_context_tokens);
    if (configuredContext === null) continue;
    const sweepId = String(row?.capacity_sweep_id || "").trim();
    const key = sweepId || JSON.stringify([
      "unlinked-capacity-control",
      row?.model_path || row?.model || "",
      row?.variant || "",
      row?.requested_n_cpu_moe ?? null,
      row?.requested_gpu_layers ?? null,
      requestedKvProfile(row),
      row?.requested_parallel ?? null,
    ]);
    const group = groups.get(key) || { key, sweepId, row, points:[] };
    group.points.push({ row, x:configuredContext });
    groups.set(key, group);
  }
  return [...groups.values()].map(group => ({
    ...group,
    points:group.points.sort((left, right) => left.x - right.x),
    label:curveSeriesLabel(group.row, group.sweepId ? null : "sweep ID not recorded"),
  })).sort((left, right) =>
    left.label.localeCompare(right.label, undefined, { numeric:true, sensitivity:"base" }));
}

function residentContextSeries() {
  const groups = new Map();
  for (const row of VIEW) {
    if (row?.ok !== true || row?.workload_mode !== "resident-context") continue;
    const residentDepth = positiveRecordedNumber(row?.workload_target_tokens);
    if (residentDepth === null) continue;
    const key = JSON.stringify([
      String(row?.capacity_sweep_id || ""),
      String(row?.run_config_id || ""),
      String(row?.model_path || row?.model || ""),
      String(row?.variant || ""),
      finite(row?.requested_parallel),
      String(row?.requested_cache_type_k || ""),
      String(row?.requested_cache_type_v || ""),
    ]);
    const group = groups.get(key) || { key, row, points:[] };
    group.points.push({ row, x:residentDepth });
    groups.set(key, group);
  }
  return [...groups.values()].map(group => ({
    ...group,
    points:group.points.sort((left, right) => left.x - right.x),
    label:curveSeriesLabel(group.row, "selected resident-context edge"),
  })).sort((left, right) =>
    left.label.localeCompare(right.label, undefined, { numeric:true, sensitivity:"base" }));
}

const contextCurveState = { capacityKey:null, residentKey:null };

function capacityRelationBadge(value) {
  const normalized = String(value || "unknown").trim().toLowerCase() || "unknown";
  const tone = normalized === "within-observed-budget"
    ? "good"
    : normalized === "beyond-observed-budget"
      ? "bad"
      : normalized === "failed"
        ? "bad"
        : "warn";
  return '<span class="curve-badge ' + tone + '" data-capacity-relation="' + esc(normalized)
    + '"><b>Budget</b>' + esc(humanClass(normalized)) + '</span>';
}

function capacitySelectionBadge(value) {
  const normalized = String(value || "not-selected").trim().toLowerCase() || "not-selected";
  const tone = normalized === "selected-edge"
    ? "good"
    : normalized === "first-beyond-budget"
      ? "warn"
      : "neutral";
  return '<span class="curve-badge ' + tone + '" data-capacity-selection-kind="' + esc(normalized)
    + '"><b>Role</b>' + esc(humanClass(normalized)) + '</span>';
}

function capacityPointTitle(point) {
  const row = point.row;
  return [
    `${fmt(point.x, 0)} configured context tokens`,
    `prompt ${fmtTps(row?.prompt_tps)}`,
    `generation ${fmtTps(row?.eval_tps)}`,
    `CUDA buffer headroom ${finite(row?.cuda_buffer_headroom_mib) === null
      ? "not recorded"
      : `${fmt(row.cuda_buffer_headroom_mib, 1)} MiB`}`,
    `budget ${humanClass(row?.capacity_relation || "unknown")}`,
    `role ${humanClass(row?.capacity_selection_kind || "not-selected")}`,
  ].join(" | ");
}

function capacityObservationHtml(point) {
  const row = point.row;
  return '<li><div><b>' + esc(compactChartNumber(point.x)) + ' context</b><span>'
    + fmtTps(row?.prompt_tps) + ' prompt · ' + fmtTps(row?.eval_tps) + ' generation · '
    + (finite(row?.cuda_buffer_headroom_mib) === null
      ? "headroom not recorded"
      : `${fmt(row.cuda_buffer_headroom_mib, 1)} MiB headroom`)
    + '</span></div><div class="curve-badges">'
    + capacityRelationBadge(row?.capacity_relation)
    + capacitySelectionBadge(row?.capacity_selection_kind)
    + '</div></li>';
}

function capacitySectionHtml(series) {
  if (!series.length) {
    return '<section class="curve-subsection" aria-labelledby="capacity-cost-heading"><div class="curve-subsection-head">'
      + '<div><span class="eyebrow">Fresh-load control</span><h3 id="capacity-cost-heading">Configured capacity cost</h3>'
      + '<p>No configured-capacity control rows were recorded in this report.</p></div></div></section>';
  }
  if (!series.some(item => item.key === contextCurveState.capacityKey)) {
    contextCurveState.capacityKey = series[0].key;
  }
  const selected = series.find(item => item.key === contextCurveState.capacityKey) || series[0];
  const options = series.map(item => '<option value="' + esc(item.key) + '"'
    + (item.key === selected.key ? " selected" : "") + '>' + esc(item.label) + '</option>').join("");
  const first = selected.points[0]?.row || {};
  const pointTitle = point => capacityPointTitle(point);
  const promptSeries = [{
    label:"Prompt processing",
    points:selected.points.map(point => ({ x:point.x, y:point.row?.prompt_tps, title:pointTitle(point) })),
  }];
  const evalSeries = [{
    label:"Generation",
    points:selected.points.map(point => ({ x:point.x, y:point.row?.eval_tps, title:pointTitle(point) })),
  }];
  const headroomSeries = [{
    label:"CUDA buffer headroom",
    points:selected.points.map(point => ({
      x:point.x,
      y:point.row?.cuda_buffer_headroom_mib,
      title:pointTitle(point),
    })),
  }];
  const tags = [
    `<span class="tag"><b>Model</b>${esc(first.model || "Unknown")}</span>`,
    `<span class="tag"><b>KV</b>${esc(requestedKvProfile(first))}</span>`,
    `<span class="tag"><b>Parallel</b>${fmt(first.requested_parallel, 0)}</span>`,
    `<span class="tag"><b>Controls</b>${selected.points.length}</span>`,
  ].join("");
  return '<section class="curve-subsection" aria-labelledby="capacity-cost-heading"><div class="curve-subsection-head">'
    + '<div><span class="eyebrow">Fresh-load control</span><h3 id="capacity-cost-heading">Configured capacity cost</h3>'
    + '<p>Each point loads the same configuration at a different context capacity, then runs a fixed 2,048-token prompt '
    + 'and 128-token response. This measures initial prompt and generation speed and locates the observed memory-budget edge; '
    + 'it does not prove performance with a deeply filled resident context.</p></div></div>'
    + '<div class="curve-toolbar"><div><label for="capacity-curve-series">Capacity sweep</label>'
    + '<select id="capacity-curve-series" data-capacity-curve-series>' + options + '</select></div>'
    + '<div><span class="muted">Grouped by capacity_sweep_id; placement, KV precision, and parallelism stay fixed.</span></div></div>'
    + '<div class="curve-meta">' + tags + '</div>'
    + '<div class="curve-chart-grid"><article class="chart-card"><h3>Control prompt throughput</h3>'
    + '<p>Prompt processing for the fixed control gate at each configured capacity.</p>'
    + multiLineChartSvg(promptSeries, {
      xLabel:"configured context (tokens)",
      yLabel:"prompt tokens/s",
      xTick:compactChartNumber,
      yTick:compactChartNumber,
      ariaLabel:"Prompt throughput by configured context capacity",
      xScale:"log2",
    }) + '</article><article class="chart-card"><h3>Control generation throughput</h3>'
    + '<p>128-token generation for the fixed control gate at each configured capacity.</p>'
    + multiLineChartSvg(evalSeries, {
      xLabel:"configured context (tokens)",
      yLabel:"generation tokens/s",
      xTick:compactChartNumber,
      yTick:compactChartNumber,
      ariaLabel:"Generation throughput by configured context capacity",
      xScale:"log2",
    }) + '</article><article class="chart-card"><h3>CUDA buffer headroom</h3>'
    + '<p>Declared free CUDA memory minus declared buffer demand. The zero line is the observed budget boundary.</p>'
    + multiLineChartSvg(headroomSeries, {
      xLabel:"configured context (tokens)",
      yLabel:"headroom (MiB)",
      xTick:compactChartNumber,
      yTick:value => compactChartNumber(value),
      ariaLabel:"CUDA buffer headroom by configured context capacity",
      includeZero:true,
      xScale:"log2",
    }) + '</article></div>'
    + '<ul class="capacity-observations">' + selected.points.map(capacityObservationHtml).join("") + '</ul>'
    + '</section>';
}

function residentPointTitle(point) {
  const row = point.row;
  return [
    `${fmt(point.x, 0)} resident context tokens`,
    `${fmt(row?.workload_start_tokens, 0)} start tokens`,
    `${fmt(row?.workload_reused_tokens, 0)} reused tokens`,
    `${fmt(row?.workload_observed_tokens, 0)} processed tokens`,
    `incremental prompt ${fmtTps(row?.prompt_tps)}`,
    `cumulative prompt ${fmtMs(row?.workload_cumulative_prompt_ms)}`,
    `generation ${fmtTps(row?.eval_tps)}`,
  ].join(" | ");
}

function residentSectionHtml(series) {
  if (!series.length) {
    const residentRows = VIEW.filter(row => row?.workload_mode === "resident-context");
    const failedCount = residentRows.filter(row => row?.ok === false).length;
    const emptyCopy = failedCount
      ? `No successful resident-context checkpoints are available. ${failedCount} failed resident-context checkpoint${failedCount === 1 ? " was" : "s were"} recorded; inspect Failures for the cause.`
      : residentRows.length
        ? "Resident-context checkpoints were recorded, but none has a successful measurement with a valid target depth."
        : capacitySeries().length
          ? "Long-context depth measurements are not available in this report. The configured-capacity controls above use only a prompt of 2,048 tokens and 128 output tokens. When a valid edge is available, the optional depth validation adds progressive checkpoints to this same report; inspect capacity status and Failures if validation was already requested."
          : "No resident-context checkpoints were recorded in this report.";
    return '<section class="curve-subsection" aria-labelledby="resident-context-heading"><div class="curve-subsection-head">'
      + '<div><span class="eyebrow">Selected edge</span><h3 id="resident-context-heading">Resident-context curve</h3>'
      + '<p>' + esc(emptyCopy) + '</p></div></div></section>';
  }
  if (!series.some(item => item.key === contextCurveState.residentKey)) {
    contextCurveState.residentKey = series[0].key;
  }
  const selected = series.find(item => item.key === contextCurveState.residentKey) || series[0];
  const options = series.map(item => '<option value="' + esc(item.key) + '"'
    + (item.key === selected.key ? " selected" : "") + '>' + esc(item.label) + '</option>').join("");
  const first = selected.points[0]?.row || {};
  const promptSeries = [{
    label:"Incremental prompt throughput",
    points:selected.points.map(point => ({
      x:point.x,
      y:point.row?.prompt_tps,
      title:residentPointTitle(point),
    })),
  }];
  const cumulativeSeries = [{
    label:"Cumulative prompt time",
    points:selected.points.map(point => ({
      x:point.x,
      y:point.row?.workload_cumulative_prompt_ms,
      title:residentPointTitle(point),
    })),
  }];
  const evalSeries = [{
    label:"Generation throughput",
    points:selected.points.map(point => ({
      x:point.x,
      y:point.row?.eval_tps,
      title:residentPointTitle(point),
    })),
  }];
  const tags = [
    `<span class="tag"><b>Model</b>${esc(first.model || "Unknown")}</span>`,
    `<span class="tag"><b>KV</b>${esc(requestedKvProfile(first))}</span>`,
    `<span class="tag"><b>Configured edge</b>${fmt(first.configured_context_tokens, 0)} tokens</span>`,
    `<span class="tag"><b>Checkpoints</b>${selected.points.length}</span>`,
  ].join("");
  return '<section class="curve-subsection" aria-labelledby="resident-context-heading"><div class="curve-subsection-head">'
    + '<div><span class="eyebrow">Selected edge</span><h3 id="resident-context-heading">Resident-context curve</h3>'
    + '<p>Progressive checkpoints at the selected capacity edge. Prompt throughput is incremental; cumulative time and generation '
    + 'show how the same resident context changes as it grows.</p></div></div>'
    + '<div class="curve-toolbar"><div><label for="resident-curve-series">Resident-context series</label>'
    + '<select id="resident-curve-series" data-resident-curve-series>' + options + '</select></div>'
    + '<div><span class="muted">The x-axis is the requested resident prefix depth; observed reuse and processed segment counts stay visible in each point.</span></div></div>'
    + '<div class="curve-meta">' + tags + '</div>'
    + '<div class="curve-chart-grid"><article class="chart-card"><h3>Incremental prompt throughput</h3>'
    + '<p>Prompt-processing speed for the new segment added at each checkpoint.</p>'
    + multiLineChartSvg(promptSeries, {
      xLabel:"resident context (tokens)",
      yLabel:"prompt tokens/s",
      xTick:compactChartNumber,
      yTick:compactChartNumber,
      ariaLabel:"Incremental prompt throughput by resident-context depth",
    }) + '</article><article class="chart-card"><h3>Cumulative prompt-processing time</h3>'
    + '<p>Total measured prompt-processing time accumulated through each checkpoint.</p>'
    + multiLineChartSvg(cumulativeSeries, {
      xLabel:"resident context (tokens)",
      yLabel:"cumulative time (ms)",
      xTick:compactChartNumber,
      yTick:compactChartNumber,
      ariaLabel:"Cumulative prompt-processing time by resident-context depth",
    }) + '</article><article class="chart-card"><h3>Generation at resident context</h3>'
    + '<p>Generation throughput from the normal measured output at each checkpoint.</p>'
    + multiLineChartSvg(evalSeries, {
      xLabel:"resident context (tokens)",
      yLabel:"generation tokens/s",
      xTick:compactChartNumber,
      yTick:compactChartNumber,
      ariaLabel:"Generation throughput by resident-context depth",
    }) + '</article></div>'
    + '<p class="display-note">Hover or focus a point for observed, start, and reused token counts plus all three plotted measurements.</p>'
    + '</section>';
}

function historicalKvRowsHtml() {
  const rows = VIEW.filter(row =>
    row?.workload_kind === "kv-cache-fill"
    && !String(row?.workload_mode || "").trim());
  if (!rows.length) return "";
  const body = rows
    .slice()
    .sort((left, right) =>
      (positiveRecordedNumber(left?.workload_target_tokens) ?? Number.MAX_SAFE_INTEGER)
      - (positiveRecordedNumber(right?.workload_target_tokens) ?? Number.MAX_SAFE_INTEGER))
    .map(row => '<tr><td><div class="config-title">'
      + esc(modelIdentityLabel({ model:row?.model, variant:row?.variant, modelPath:row?.model_path }))
      + '</div><div class="config-subtitle">' + configDescriptor(row) + '</div></td><td class="num">'
      + fmt(row?.workload_target_tokens, 0) + '</td><td class="num">' + fmtTps(row?.prompt_tps)
      + '</td><td class="num">' + fmtMs(row?.prompt_ms) + '</td><td class="num">' + fmtTps(row?.eval_tps)
      + '</td></tr>').join("");
  return '<details class="historical-curve"><summary>Earlier unclassified KV cache rows (' + rows.length + ')</summary>'
    + '<p class="display-note">These rows do not record a capacity strategy role. They remain available for audit, but are never mixed '
    + 'with configured-capacity controls or resident-context checkpoints.</p><div class="table-wrap"><table>'
    + '<caption class="visually-hidden">Earlier KV cache rows without a workload mode</caption>'
    + '<thead><tr><th>Configuration</th><th class="num">Target tokens</th><th class="num">Prompt speed</th>'
    + '<th class="num">Prompt time</th><th class="num">Generation</th></tr></thead><tbody>' + body
    + '</tbody></table></div></details>';
}

function renderKvCacheCurve() {
  const root = reportDocument.getElementById("kv-curve-content");
  const capacities = capacitySeries();
  const resident = residentContextSeries();
  const historical = historicalKvRowsHtml();
  root.innerHTML = '<div class="context-curve-stack">'
    + capacitySectionHtml(capacities)
    + residentSectionHtml(resident)
    + historical
    + '</div>';
  if (!root.__curveBound && typeof root.addEventListener === "function") {
    root.__curveBound = true;
    root.addEventListener("change", event => {
      const capacitySelect = event.target?.closest?.("select[data-capacity-curve-series]");
      const residentSelect = event.target?.closest?.("select[data-resident-curve-series]");
      if (!capacitySelect && !residentSelect) return;
      if (capacitySelect) contextCurveState.capacityKey = capacitySelect.value;
      if (residentSelect) contextCurveState.residentKey = residentSelect.value;
      renderKvCacheCurve();
      root.querySelector?.(capacitySelect
        ? "select[data-capacity-curve-series]"
        : "select[data-resident-curve-series]")?.focus?.();
    });
  }
}

function placementValue(row) {
  const moe = finite(row?.requested_n_cpu_moe);
  if (moe !== null) return { value:moe, label:"experts on CPU", flag:"--n-cpu-moe" };
  const layers = finite(row?.requested_gpu_layers);
  if (layers !== null) return { value:layers, label:"layers on GPU", flag:"--gpu-layers" };
  return null;
}

function modelSweepSeries() {
  const groups = new Map();
  for (const row of VIEW) {
    if (row?.ok !== true || row?.workload_kind !== "baseline" || row?.row_role !== "candidate") continue;
    const placement = placementValue(row);
    if (!placement || finite(row?.eval_tps) === null) continue;
    const key = JSON.stringify([
      row?.model_path || row?.model || "",
      row?.variant || "",
      row?.sweep || "",
      row?.requested_context_size ?? null,
      row?.requested_parallel ?? null,
      requestedKvProfile(row),
    ]);
    const group = groups.get(key) || { key, row, placement, points:[] };
    group.points.push({ row, x:placement.value, y:finite(row?.eval_tps) });
    groups.set(key, group);
  }
  return [...groups.values()]
    .map(group => ({ ...group, points:group.points.sort((left, right) => left.x - right.x) }))
    .sort((left, right) => String(left.row?.model || "").localeCompare(String(right.row?.model || "")));
}

function renderModelSweeps() {
  const root = reportDocument.getElementById("models-content");
  const series = modelSweepSeries();
  if (!series.length) {
    root.innerHTML = '<div class="chart-empty">No successful placement ladder with a recorded numeric placement was measured in this report.</div>';
    return;
  }
  root.innerHTML = '<div class="model-sweep-list">' + series.map((group, index) => {
    const best = group.points.reduce((winner, point) => point.y > winner.y ? point : winner, group.points[0]);
    const control = VIEW.find(row => row?.ok === true && row?.workload_kind === "baseline"
      && row?.control_kind === "vanilla" && row?.model_path === group.row?.model_path);
    const modelLabel = modelIdentityLabel({
      model:group.row?.model || "Unknown model",
      variant:group.row?.variant || null,
      modelPath:group.row?.model_path || null,
    });
    const points = group.points.map(point => ({
      x:point.x,
      y:point.y,
      title:`${group.placement.flag} ${fmt(point.x, 0)} | generation ${fmtTps(point.y)} | prompt ${fmtTps(point.row?.prompt_tps)} | resident RAM ${fmtMib(point.row?.process_working_set_peak_mib)}`,
    }));
    return '<details class="model-sweep"' + (index === 0 ? " open" : "") + '><summary><span><b>'
      + esc(modelLabel) + '</b><br><span class="muted">KV ' + esc(requestedKvProfile(group.row))
      + " | context " + fmt(group.row?.requested_context_size, 0) + '</span></span><span class="model-sweep-summary">'
      + "Fastest: " + fmtTps(best.y) + " | " + esc(group.placement.flag) + " " + fmt(best.x, 0) + '</span></summary>'
      + '<div class="model-sweep-body">'
      + lineChartSvg(points, {
        xLabel:`${group.placement.flag} (${group.placement.label})`,
        yLabel:"generation tokens/s",
        xTick:value => fmt(value, 0),
        yTick:value => compactChartNumber(value),
        ariaLabel:`Generation sweep for ${modelLabel}`,
      })
      + '<div class="model-sweep-facts"><div class="model-sweep-fact"><b>' + fmtTps(best.y)
      + '<span>Fastest measured generation</span></b></div><div class="model-sweep-fact"><b>'
      + esc(group.placement.flag) + " " + fmt(best.x, 0) + '<span>Fastest placement</span></b></div>'
      + '<div class="model-sweep-fact"><b>' + fmtTps(control?.eval_tps)
      + '<span>Raw llama.cpp control</span></b></div><div class="model-sweep-fact"><b>'
      + fmtMib(best.row?.process_working_set_peak_mib) + '<span>Process resident RAM at fastest placement</span></b></div></div>'
      + '</div></details>';
  }).join("") + '</div>';
}

const FRONTIER_AXES = Object.freeze([
  { key:"resident", label:"Resident RAM", value:row => finite(row?.process_working_set_peak_mib), format:fmtMib },
  { key:"vram", label:"VRAM peak", value:row => measuredVram(row), format:fmtMib },
  { key:"shared", label:"Shared growth", value:row => finite(row?.shared_peak_mib), format:fmtMib },
  { key:"disk", label:"Disk read peak", value:row => finite(row?.process_disk_read_peak_mb_s), format:value => finite(value) === null ? "-" : fmt(value, 1) + " MB/s" },
]);
const frontierState = { axis:"resident" };

function frontierSvg(rows, axis) {
  const width = 900;
  const height = 340;
  const left = 72;
  const right = 24;
  const top = 20;
  const bottom = 58;
  const points = rows.map(row => ({ row, x:axis.value(row), y:finite(row?.eval_tps) }))
    .filter(point => point.x !== null && point.y !== null && point.y > 0);
  if (!points.length) return '<div class="chart-empty">No successful rows contain both generation throughput and this resource measurement.</div>';
  const maxX = Math.max(...points.map(point => point.x), 1) * 1.04;
  const logValues = points.map(point => Math.log10(point.y));
  const minLog = Math.min(...logValues);
  const maxLog = Math.max(...logValues);
  const logSpan = maxLog - minLog || 1;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const xAt = value => left + value / maxX * plotWidth;
  const yAt = value => top + (1 - (Math.log10(value) - minLog) / logSpan) * plotHeight;
  const xGrid = [0, 0.25, 0.5, 0.75, 1].map(ratio => {
    const x = left + ratio * plotWidth;
    return '<line class="chart-gridline" x1="' + fmt(x, 2) + '" y1="' + top + '" x2="' + fmt(x, 2)
      + '" y2="' + (height - bottom) + '"></line><text class="chart-label" x="' + fmt(x, 2)
      + '" y="' + (height - bottom + 20) + '" text-anchor="middle">' + esc(compactChartNumber(maxX * ratio)) + '</text>';
  }).join("");
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => {
    const y = top + (1 - ratio) * plotHeight;
    const value = 10 ** (minLog + ratio * logSpan);
    return '<line class="chart-gridline" x1="' + left + '" y1="' + fmt(y, 2) + '" x2="' + (width - right)
      + '" y2="' + fmt(y, 2) + '"></line><text class="chart-label" x="' + (left - 9)
      + '" y="' + fmt(y + 4, 2) + '" text-anchor="end">' + esc(compactChartNumber(value)) + '</text>';
  }).join("");
  const dots = points.map(point => {
    const model = modelIdentityLabel({ model:point.row?.model, variant:point.row?.variant, modelPath:point.row?.model_path });
    const title = `${model} | ${configDescriptor(point.row)} | generation ${fmtTps(point.y)} | ${axis.label} ${axis.format(point.x)}`;
    return '<circle class="chart-dot" cx="' + fmt(xAt(point.x), 2) + '" cy="' + fmt(yAt(point.y), 2)
      + '" r="4.5" tabindex="0" role="img" aria-label="' + esc(title) + '"><title>' + esc(title) + '</title></circle>';
  }).join("");
  return '<div class="chart-frame"><svg viewBox="0 0 ' + width + " " + height
    + '" role="img" aria-label="Generation throughput against ' + esc(axis.label) + '">'
    + xGrid + yTicks + dots
    + '<text class="chart-label" x="' + (left + plotWidth / 2) + '" y="' + (height - 10)
    + '" text-anchor="middle">' + esc(axis.label) + '</text>'
    + '<text class="chart-label" x="16" y="' + (top + plotHeight / 2)
    + '" text-anchor="middle" transform="rotate(-90 16 ' + (top + plotHeight / 2)
    + ')">generation tokens/s (log scale)</text></svg></div>';
}

function frontierDataTableHtml(rows, axis) {
  const points = rows.map(row => ({ row, x:axis.value(row), y:finite(row?.eval_tps) }))
    .filter(point => point.x !== null && point.y !== null && point.y > 0);
  if (!points.length) return "";
  const body = points.map(point => {
    const model = modelIdentityLabel({
      model:point.row?.model,
      variant:point.row?.variant,
      modelPath:point.row?.model_path,
    });
    return '<tr><td><div class="config-title">' + esc(model) + '</div><div class="config-subtitle">'
      + configDescriptor(point.row) + '</div></td><td class="num">' + fmtTps(point.y)
      + '</td><td class="num">' + axis.format(point.x) + '</td></tr>';
  }).join("");
  return '<details class="chart-data"><summary>View plotted values (' + points.length + ')</summary>'
    + '<div class="table-wrap"><table><caption class="visually-hidden">Values plotted for generation throughput against '
    + esc(axis.label) + '</caption><thead><tr><th>Model and configuration</th><th class="num">Generation</th><th class="num">'
    + esc(axis.label) + '</th></tr></thead><tbody>' + body + '</tbody></table></div></details>';
}

function renderFrontier() {
  const root = reportDocument.getElementById("frontier-content");
  const rows = VIEW.filter(row => row?.ok === true && finite(row?.eval_tps) !== null);
  const axis = FRONTIER_AXES.find(item => item.key === frontierState.axis) || FRONTIER_AXES[0];
  const buttons = FRONTIER_AXES.map(item => '<button type="button" data-frontier-axis="' + esc(item.key)
    + '" aria-pressed="' + (item.key === axis.key ? "true" : "false") + '">' + esc(item.label) + '</button>').join("");
  root.innerHTML = '<div class="frontier-toolbar" role="group" aria-label="Frontier resource axis">' + buttons + '</div>'
    + '<article class="chart-card">' + frontierSvg(rows, axis) + '</article>'
    + frontierDataTableHtml(rows, axis)
    + '<p class="display-note">Up and left is better within comparable slices: more generation throughput at lower measured cost. Mixed workloads and KV profiles remain observations, not one ranked table.</p>';
  if (!root.__frontierBound && typeof root.addEventListener === "function") {
    root.__frontierBound = true;
    root.addEventListener("click", event => {
      const button = event.target?.closest?.("button[data-frontier-axis]");
      if (!button) return;
      frontierState.axis = button.dataset.frontierAxis;
      renderFrontier();
      root.querySelector?.(`button[data-frontier-axis="${frontierState.axis}"]`)?.focus?.();
    });
  }
}

function failureReason(row) {
  return String(row?.failure_reason || row?.failure?.cause || row?.error || "unclassified_failure").trim();
}

function failureReasonLabel(reason) {
  return humanClass(reason)
    .replace(/\bOom\b/g, "OOM")
    .replace(/\bCuda\b/g, "CUDA")
    .replace(/\bHttp\b/g, "HTTP")
    .replace(/\bKv\b/g, "KV")
    .replace(/\bWddm\b/g, "WDDM");
}

function renderFailures() {
  const root = reportDocument.getElementById("failures-content");
  const failed = VIEW.filter(row => row?.ok === false);
  const navCount = reportDocument.getElementById("nav-failures");
  if (navCount) navCount.textContent = failed.length ? String(failed.length) : "";
  if (!failed.length) {
    root.innerHTML = '<div class="empty">No failed rows are present in this report.</div>';
    return;
  }
  const groups = new Map();
  for (const row of failed) {
    const reason = failureReason(row);
    const rows = groups.get(reason) || [];
    rows.push(row);
    groups.set(reason, rows);
  }
  root.innerHTML = '<div class="failure-grid">' + [...groups.entries()]
    .sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]))
    .map(([reason, rows]) => {
      const models = [...new Set(rows.map(row => row?.model || "Unknown model"))].sort();
      const ids = rows.map(row => row?.id || row?.run_config_id || "unrecorded");
      return '<article class="failure-card"><h3>' + esc(failureReasonLabel(reason)) + '</h3><p><b>'
        + rows.length + '</b> run' + (rows.length === 1 ? "" : "s") + " across " + models.length
        + " model" + (models.length === 1 ? "" : "s") + ".</p><p>" + esc(models.join(", ")) + '</p>'
        + '<details><summary>Recorded reason and affected run IDs</summary><code>' + esc(reason)
        + '</code><code>' + esc(ids.join("\n")) + '</code></details></article>';
    }).join("") + '</div>';
}

function renderDetails() {
  const hardware = CFG?.hardware || {};
  const systemRamTotal = finite(hardware.system_ram_total_mib);
  const reportHostRamTotal = finite(hardware.report_host_ram_total_mib);
  const ramLabel = systemRamTotal === null ? "Report host RAM" : "System RAM";
  const ramTotal = systemRamTotal ?? reportHostRamTotal;
  const session = POLICY_DECISION?.session || {};
  const versions = [...new Set(VIEW.map(row => row?.llama_server_version).filter(Boolean))];
  const decisionRows = GROUPS.map(group => `<div class="audit-row"><span>${esc(group.label ? humanClass(group.label) : "Decision")}</span><code>${esc(group.decision?.category || "-")} / ${esc(group.decision?.reason || "-")}</code></div>`).join("");
  const provenanceRows = IS_LAYER2
    ? (LINKED_SESSIONS.length
      ? LINKED_SESSIONS.map((linkedSession, index) =>
        '<div class="audit-row"><span>Linked session ' + (index + 1) + '</span><div>'
        + '<code>' + esc(linkedSession.id || "ID not recorded") + '</code>'
        + '<span>' + esc(linkedSession.startedAt || "Start not recorded") + '</span>'
        + '</div></div>').join("")
      : '<div class="audit-row"><span>Campaign sessions</span><span>Not recorded</span></div>')
    : '<div class="audit-row"><span>Session ID</span><code>' + esc(session.bench_session_id || "Not recorded") + '</code></div>'
      + '<div class="audit-row"><span>Session started</span><span>' + esc(session.bench_session_started_at || VIEW[0]?.bench_session_started_at || "Not recorded") + '</span></div>';
  reportDocument.getElementById("details-content").innerHTML = `
    <details class="audit"><summary>Hardware, policy and provenance</summary>
      <div class="audit-grid">
        <div>
          <div class="audit-row"><span>Generated</span><span>${esc(GENERATED_AT)}</span></div>
          <div class="audit-row"><span>GPU</span><span>${esc(hardware.gpu_name || "Unknown")}</span></div>
          <div class="audit-row"><span>VRAM</span><span>${fmtMib(hardware.vram_total_mib)}</span></div>
          <div class="audit-row"><span>${esc(ramLabel)}</span><span>${fmtMib(ramTotal)}</span></div>
        </div>
        <div>
          ${provenanceRows}
          <div class="audit-row"><span>llama.cpp build</span><span>${esc(versions.join(", ") || "Not recorded")}</span></div>
          ${decisionRows}
        </div>
      </div>
    </details>`;
}

function formatGib(value) {
  const mib = finite(value);
  if (mib === null) return "Not recorded";
  const gib = mib / 1024;
  return fmt(gib, gib >= 10 ? 0 : 1) + " GiB";
}

function compactGpuName(value) {
  const name = String(value || "").trim();
  if (!name) return "GPU not recorded";
  return name
    .replace(/^NVIDIA(?:\s+GeForce)?\s+/i, "")
    .replace(/^Advanced Micro Devices,?\s*/i, "AMD ")
    .replace(/^AMD\s+Radeon\s+/i, "Radeon ");
}

function hardwareItemHtml(token, label, value, detail) {
  return `<div class="hardware-item">
    <dt><span class="hardware-token">${esc(token)}</span><span>${esc(label)}</span></dt>
    <dd><strong>${esc(value)}</strong><small title="${esc(detail)}">${esc(detail)}</small></dd>
  </div>`;
}

function reportStatusView() {
  if (!PROVENANCE_MATCHED) {
    return { tone:"bad", label:"Provenance mismatch", detail:"Decision hidden until linked evidence matches." };
  }
  if (POLICY_DECISION?.status === "not-evaluated"
      || POLICY_DECISION?.reason === "recommendation_not_requested") {
    return { tone:"info", label:"Measurements ready", detail:"No recommendation policy was evaluated." };
  }
  if (POLICY_DECISION?.status === "no-winner") {
    return { tone:"warn", label:"Review alternatives", detail:"No unique eligible winner was selected." };
  }
  return { tone:"good", label:"Decision ready", detail:"Policy output and linked evidence are available." };
}

function renderReportChrome() {
  const hardwareRoot = reportDocument.getElementById?.("hardware-content");
  const statusRoot = reportDocument.getElementById?.("report-status");
  const hardware = CFG?.hardware || {};
  const vramTotal = finite(hardware.vram_total_mib);
  const vramBudget = finite(hardware.vram_budget_mib);
  const systemRamTotal = finite(hardware.system_ram_total_mib);
  const reportHostRamTotal = finite(hardware.report_host_ram_total_mib);
  const ramTotal = systemRamTotal ?? reportHostRamTotal;
  const physicalCores = finite(hardware.cpu_cores_physical);
  const logicalThreads = finite(hardware.cpu_threads_logical);
  const backend = String(hardware.gpu_backend_hint || "Not recorded").toUpperCase();

  if (hardwareRoot) {
    const vramDetail = vramTotal === null
      ? "Physical VRAM was not recorded."
      : fmtMib(vramTotal) + " physical"
        + (vramBudget === null ? "" : " | " + fmtMib(vramBudget) + " benchmark budget");
    const cpuValue = physicalCores === null
      ? "CPU not recorded"
      : fmt(physicalCores, 0) + " cores"
        + (logicalThreads === null ? "" : " / " + fmt(logicalThreads, 0) + " threads");
    const ramLabel = systemRamTotal === null ? "Report host" : "System memory";
    const ramDetail = systemRamTotal !== null
      ? fmtMib(systemRamTotal) + " recorded with benchmark configuration"
      : reportHostRamTotal !== null
        ? fmtMib(reportHostRamTotal) + " on the report-generation host; benchmark total not recorded"
        : "RAM capacity was not recorded.";
    hardwareRoot.innerHTML = '<dl class="hardware-list">'
      + hardwareItemHtml("GPU", "Graphics", compactGpuName(hardware.gpu_name), String(hardware.gpu_name || "GPU name not recorded."))
      + hardwareItemHtml("VRAM", "Graphics memory", formatGib(vramTotal), vramDetail)
      + hardwareItemHtml("RAM", ramLabel, formatGib(ramTotal), ramDetail)
      + hardwareItemHtml("CPU", "Processor", cpuValue, "Physical cores and logical threads recorded by calibr.")
      + hardwareItemHtml("API", "Backend hint", backend, "Configured llama.cpp GPU backend hint.")
      + '</dl>';
  }

  if (statusRoot) {
    const status = reportStatusView();
    statusRoot.className = "report-status " + status.tone;
    statusRoot.innerHTML = '<span class="status-dot" aria-hidden="true"></span>'
      + '<span class="status-copy"><strong>' + esc(status.label) + '</strong><small>' + esc(status.detail) + '</small></span>';
  }
}

function bindHelpDismissal() {
  if (typeof reportDocument.addEventListener !== "function") return;
  reportDocument.addEventListener("keydown", event => {
    if (event?.key !== "Escape") return;
    const active = reportDocument.activeElement;
    if (active?.matches?.(".help")) active.blur();
  });
}

function bindReportNavigation() {
  if (typeof reportDocument.querySelectorAll !== "function") return;
  const links = [...reportDocument.querySelectorAll("[data-report-nav]")];
  if (!links.length) return;
  const setActive = id => {
    for (const link of links) {
      const active = link.getAttribute("href") === "#" + id;
      if (active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  };
  const sections = links
    .map(link => reportDocument.querySelector?.(link.getAttribute("href")))
    .filter(Boolean);
  const syncActiveFromViewport = () => {
    const viewportHeight = Number(globalThis.innerHeight) || 0;
    const readingLine = Math.min(160, Math.max(16, viewportHeight * 0.18));
    const positions = sections.map(section => ({
      section,
      rect:section.getBoundingClientRect(),
    }));
    const containing = positions
      .filter(position => position.rect.top <= readingLine && position.rect.bottom > readingLine)
      .sort((left, right) => right.rect.top - left.rect.top)[0];
    const upcoming = positions
      .filter(position => position.rect.top > readingLine)
      .sort((left, right) => left.rect.top - right.rect.top)[0];
    const selected = containing || upcoming || positions.at(-1);
    if (selected?.section?.id) setActive(selected.section.id);
  };
  setActive(String(globalThis.location?.hash || "#verdict").slice(1) || "verdict");

  if (typeof globalThis.IntersectionObserver === "function") {
    const observer = new globalThis.IntersectionObserver(syncActiveFromViewport, {
      rootMargin:"0px 0px -80% 0px",
      threshold:[0, 0.01],
    });
    for (const section of sections) observer.observe(section);
  }

  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("hashchange", () => {
      setActive(String(globalThis.location?.hash || "#verdict").slice(1) || "verdict");
    });
    globalThis.addEventListener("scrollend", syncActiveFromViewport);
    globalThis.addEventListener("resize", syncActiveFromViewport);
  }
}

function render() {
  const identities = IS_LAYER2
    ? LAYER2_MODEL_IDENTITIES
    : [...new Map(VIEW.map(row => {
      const identity = { model:row?.model || "Unknown model", variant:row?.variant || null, modelPath:row?.model_path || null };
      return [modelIdentityLabel(identity), identity];
    })).values()];
  const recommendationEvaluated = POLICY_DECISION?.status !== "not-evaluated"
    && POLICY_DECISION?.reason !== "recommendation_not_requested";
  reportDocument.getElementById("report-title").textContent = identities.length === 1
    ? reportHeadingIdentityLabel(identities[0])
    : recommendationEvaluated ? "Measured recommendation" : "Diagnostic benchmark";
  reportDocument.getElementById("report-subtitle").textContent =
    (recommendationEvaluated
      ? categoryLabel(POLICY_DECISION?.category || GROUPS[0]?.decision?.category)
      : "Diagnostic benchmark")
    + " | " + VIEW.length + " measured rows"
    + (IS_LAYER2 && LINKED_SESSIONS.length ? " across " + LINKED_SESSIONS.length + " linked sessions" : "");
  reportDocument.getElementById("details-heading").textContent = IS_LAYER2 ? "Campaign details" : "Run details";
  reportDocument.getElementById("measured-lede").textContent = IS_LAYER2
    ? "A compact view of the exact result rows linked across the model-comparison campaign sessions. Technical identifiers stay in row details."
    : "A compact view of the selected benchmark session. Technical identifiers stay in row details.";
  renderReportChrome();
  renderSummary();
  renderDecision();
  renderCoverage();
  renderLeaderboard();
  renderModelSweeps();
  renderKvCacheCurve();
  renderComparison();
  renderFrontier();
  renderFailures();
  renderMeasured();
  renderDetails();
  bindHelpDismissal();
  bindReportNavigation();
}

render();
