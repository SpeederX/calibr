import { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import {
  classifyResult,
  guidedRerunArgs,
  getSharedThreshold,
  groupByModel,
  openReport,
  readRecommendationDecision,
  readResults,
  type RecommendationCandidateDecision,
  type ModelGroup,
  type RecommendationDecision,
  type Result,
  type ResultStatus,
} from "../api.js";
import { normalizeExactModelPath } from "../../engine/results/winnerPolicy.js";

interface Props {
  onExit: () => void;
  onRun?: (args: string[], label: string) => void;
}

export function resultRerunRequest(result: Pick<Result, "id">): {
  args: string[];
  label: string;
} {
  return {
    args: guidedRerunArgs(result.id),
    label: `rerun ${result.id}`,
  };
}

function fmtTps(n?: number): string {
  if (n === undefined || n === null) return "—";
  return n.toFixed(1).padStart(6);
}

function fmtMetric(n: number | null | undefined, digits = 1): string {
  return typeof n === "number" && Number.isFinite(n) ? n.toFixed(digits) : "—";
}

export function mainMeasurementSummary(result: Result): {
  fill: string;
  generation: string;
} {
  const promptLabel = result.workload_kind === "kv-cache-fill"
    ? "KV cache fill"
    : "prompt processing";
  return {
    fill: `${promptLabel}: ${fmtMetric(result.prompt_n, 0)} tokens | ${fmtMetric(result.prompt_ms)} ms | ${fmtMetric(result.prompt_tps)} tokens/s`,
    generation: `generation: ${fmtMetric(result.eval_n, 0)} tokens | ${fmtMetric(result.eval_ms)} ms | ${fmtMetric(result.eval_tps)} tokens/s`,
  };
}

export function residentContextResponseSummary(result: Result): {
  headline: string;
  detail: string;
  ok: boolean;
} | null {
  const response = result.resident_context_response;
  if (!response || typeof response !== "object") return null;
  const advisory = `${fmtMetric(response.output_tokens, 0)} output tokens | advisory, outside ranking`;
  if (response.ok !== true) {
    return {
      headline: `Resident-context response latency: unavailable | ${advisory}`,
      detail: response.error ? `probe error: ${response.error}` : "probe did not produce a valid visible output event",
      ok: false,
    };
  }
  return {
    headline: `Resident-context response latency: ${fmtMetric(response.response_latency_ms)} ms | ${advisory}`,
    detail: `reused ${fmtMetric(response.reused_tokens, 0)} tokens | recomputed prefix ${fmtMetric(response.recomputed_prefix_tokens, 0)} | suffix ${fmtMetric(response.suffix_tokens, 0)} | incremental prompt ${fmtMetric(response.prompt_tokens, 0)} tokens / ${fmtMetric(response.prompt_ms)} ms / ${fmtMetric(response.prompt_tps)} tokens/s | total ${fmtMetric(response.total_request_ms)} ms`,
    ok: true,
  };
}

function evidenceTag(r: Result, threshold: number): { text: string; color: string; dim?: boolean } {
  const s = classifyResult(r, threshold);
  switch (s) {
    case "clear":      return { text: "clear ", color: "green" };
    case "shared":     return { text: "alloc ", color: "cyan" };
    case "correlated": return { text: "corr  ", color: "yellow" };
    case "pressure":   return { text: "press ", color: "yellow" };
    case "fail":   return { text: "fail  ", color: "red" };
    case "noload": return { text: "no-load", color: "yellow", dim: true };
    case "na":     return { text: "n/a   ", color: "gray", dim: true };
  }
}

// In the per-model drill view we want successful configs at the top
// (by tps), then no-loads, then real fails, then n/a at the bottom.
const STATUS_ORDER: Record<ResultStatus, number> = {
  clear: 0, shared: 0, correlated: 0, pressure: 0, fail: 1, noload: 2, na: 3,
};

function rowRoleFromResult(result: Result): "candidate" | "raw_control" | "fair_control" | "diagnostic" {
  const fairTarget = typeof result.fair_control_target_id === "string" ? result.fair_control_target_id.trim() : "";
  const explicit = result.row_role;
  if (explicit === "fair_control") return fairTarget ? "fair_control" : "diagnostic";
  if (explicit === "candidate" || explicit === "raw_control" || explicit === "diagnostic") {
    return explicit;
  }
  if (result.control_kind === "vanilla") return "raw_control";
  if (result.control_kind === "vanilla-matched") return fairTarget ? "fair_control" : "diagnostic";
  if (result.control_kind === "vanilla-adjacent" || result.control_kind) return "diagnostic";
  if (result.workload_kind && result.workload_kind !== "baseline") return "diagnostic";
  return "candidate";
}

function roleLabel(result: Result): string {
  switch (rowRoleFromResult(result)) {
    case "candidate": return "cand";
    case "raw_control": return "raw";
    case "fair_control": return "fair";
    case "diagnostic": return "diag";
  }
}

const ROLE_ORDER: Record<ReturnType<typeof rowRoleFromResult>, number> = {
  candidate: 0, raw_control: 1, fair_control: 2, diagnostic: 3,
};

function sortDrillConfigs(configs: Result[], threshold: number): Result[] {
  return [...configs].sort((a, b) => {
    const sa = STATUS_ORDER[classifyResult(a, threshold)];
    const sb = STATUS_ORDER[classifyResult(b, threshold)];
    if (sa !== sb) return sa - sb;
    const ra = ROLE_ORDER[rowRoleFromResult(a)];
    const rb = ROLE_ORDER[rowRoleFromResult(b)];
    if (ra !== rb) return ra - rb;
    return (b.eval_tps ?? -1) - (a.eval_tps ?? -1);
  });
}

function ctxFromArgs(args?: string): string {
  const m = args?.match(/--ctx-size\s+(\d+)/);
  return m ? m[1] : "—";
}

function kvFromArgs(args?: string): string {
  const k = args?.match(/--cache-type-k\s+(\S+)/)?.[1];
  const v = args?.match(/--cache-type-v\s+(\S+)/)?.[1];
  if (k && v && k !== v) return `${k}/${v}`;
  const m = args?.match(/--cache-type-k\s+(\S+)/);
  return m ? m[1] : "—";
}

function valueOrDefault(value: unknown): string {
  return value === undefined || value === null || value === "" ? "default" : String(value);
}

function launchProfileFromResult(result: Result): string {
  const cacheK = valueOrDefault(result.requested_cache_type_k);
  const cacheV = valueOrDefault(result.requested_cache_type_v);
  const cache = cacheK === cacheV ? cacheK : `${cacheK}/${cacheV}`;
  const layers = result.layers_offloaded ?? (result.requested_gpu_layers != null ? `req ${result.requested_gpu_layers}` : "default");
  const slots = result.effective_parallel_slots != null ? ` | slots ${result.effective_parallel_slots}` : "";
  return `requested ctx ${valueOrDefault(result.requested_context_size)} -> effective ctx ${valueOrDefault(result.effective_context_size)} | cache ${cache} | ${layers}${slots}`;
}

export function workloadFromResult(result: Result): string {
  if (rowRoleFromResult(result) === "raw_control") return "raw llama.cpp control";
  if (rowRoleFromResult(result) === "fair_control") return "fair comparison control";
  if (result.control_kind === "vanilla-adjacent") return "matched diagnostic";
  if (result.workload_kind === "kv-cache-fill") {
    if (result.workload_mode === "capacity-control") {
      return `configured capacity control ${result.configured_context_tokens ?? "?"} tok`;
    }
    if (result.workload_mode === "resident-context") {
      return `resident-context checkpoint ${result.workload_target_tokens ?? "?"} tok`;
    }
    return `KV cache fill ${result.workload_target_tokens ?? result.prompt_n ?? "?"} tok`;
  }
  if (result.workload_kind === "prefill" || result.workload_kind === "kv-fill") return "unsupported historical workload";
  return "baseline";
}

function calibrationFromResult(result: Result): string | null {
  if (result.planning_mode === "adaptive-moe") {
    const verified = result.verified_n_cpu_moe ?? "?";
    const source = result.calibration_cache_hit
      ? `cached${result.calibration_cache_age_hours != null ? ` ${result.calibration_cache_age_hours}h` : ""}`
      : `${result.probe_count ?? "?"} probes`;
    const offset = result.fit_offset == null
      ? ""
      : ` · candidate ${result.fit_offset >= 0 ? "+" : ""}${result.fit_offset}`;
    return `adaptive MoE · load-fit anchor n-cpu-moe ${verified} · ${source}${offset}`;
  }
  if (result.planning_mode !== "adaptive-offload") return null;
  const verified = result.verified_fit_layers ?? "?";
  const source = result.calibration_cache_hit
    ? `cached${result.calibration_cache_age_hours != null ? ` ${result.calibration_cache_age_hours}h` : ""}`
    : `${result.probe_count ?? "?"} probes`;
  const offset = result.fit_offset == null
    ? ""
    : ` · candidate ${result.fit_offset >= 0 ? "+" : ""}${result.fit_offset}`;
  return `adaptive offload · verified ${verified} layers · ${source}${offset}`;
}

export function policySummary(decision: RecommendationDecision): string {
  if (decision.status === "not-evaluated" || decision.reason === "recommendation_not_requested") {
    return "not evaluated | recommendation not requested for this diagnostic benchmark";
  }
  const category = decision.category ?? "not selected";
  const constraints = decision.constraints ?? {};
  const floorOperator = constraints.evalFloorProfile === "crawl" ? ">" : ">=";
  const floor = constraints.evalFloorTps != null
    ? (constraints.evalFloorProfile ?? "custom") + " " + floorOperator + " " + constraints.evalFloorTps + " tok/s"
    : "generation floor missing";
  const alternatives = balancedAlternatives(decision);
  const status = alternatives.length > 1
    ? "balanced alternatives (" + alternatives.length + ")"
    : decision.status ?? "no-winner";
  const reason = decision.reason ? " | " + decision.reason : "";
  return category + " | " + floor + " | " + status + reason;
}

type BalancedAlternative = NonNullable<RecommendationDecision["balancedFrontier"]>[number];

function balancedAlternatives(decision: RecommendationDecision): BalancedAlternative[] {
  if (decision.category !== "best-balanced-config" || !Array.isArray(decision.balancedFrontier)) return [];
  if (decision.reason === "recommendation_session_mismatch"
      || decision.reason === "recommendation_session_provenance_missing"
      || decision.reason === "latest_session_provenance_missing") return [];
  return decision.balancedFrontier.length > 1 ? decision.balancedFrontier : [];
}

function balancedAxisSummary(alternative: BalancedAlternative): string {
  const axes = alternative.balancedAxes;
  if (!axes) return "absolute axes unavailable";
  const prepSource = axes.targetPreparationSource === "prompt_ms"
    ? "KV cache fill"
    : "historical preparation";
  return [
    "generation " + axes.targetEvalTps.toFixed(2) + " tok/s",
    prepSource + " " + Math.round(axes.targetPreparationMs) + " ms",
    "VRAM " + Math.round(axes.attributableVramMib) + " MiB",
    "RAM " + Math.round(axes.ramUsedPeakMib) + " MiB",
    "shared " + Math.round(axes.sharedPeakMib) + " MiB (" + axes.sharedClass + ")",
  ].join(" | ");
}

function balancedTradeoffSummary(alternative: BalancedAlternative): string {
  const axisLabel = (axis: string): string => ({
    targetEvalTps: "generation",
    targetPreparationMs: "KV cache fill",
    attributableVramMib: "VRAM",
    ramUsedPeakMib: "RAM",
    sharedClass: "shared class",
  }[axis] ?? axis);
  const list = (values: string[] | undefined): string => (values ?? []).map(axisLabel).join(", ");
  const tradeoffs = alternative.tradeoffs ?? [];
  if (tradeoffs.length === 0) return "tradeoff comparison unavailable";
  return tradeoffs.map((tradeoff) => {
    const parts = [
      list(tradeoff.betterOn) ? "better: " + list(tradeoff.betterOn) : "",
      list(tradeoff.worseOn) ? "worse: " + list(tradeoff.worseOn) : "",
      list(tradeoff.equalOn) ? "equal: " + list(tradeoff.equalOn) : "",
    ].filter(Boolean);
    return "vs " + tradeoff.againstRunConfigId + " (" + parts.join("; ") + ")";
  }).join(" | ");
}

type Layer2CapabilityGroup = NonNullable<RecommendationDecision["groups"]>[number];
type Layer2ModelFrontier = NonNullable<Layer2CapabilityGroup["modelFrontiers"]>[number];

interface Layer2ModelIdentity {
  key: string;
  model: string;
  variant: string;
}

function layer2Reason(reason?: string): string {
  const labels: Record<string, string> = {
    winner_model_selected: "one model owns the measured frontier",
    ambiguous_model_tradeoff: "measured trade-off; no single model dominates",
    invalid_constraints: "the selected target constraints are invalid",
    incomplete_candidate_coverage: "one or more models have incomplete workload coverage",
    incomplete_balanced_evidence: "the balanced comparison evidence is incomplete",
    target_identity_mismatch: "the measured targets are not directly comparable",
    capability_unavailable: "exact capability metadata is unavailable",
    no_eligible_candidate: "no measured model satisfies the target constraints",
    no_candidates: "no model was measured in this capability class",
  };
  return labels[reason ?? ""] ?? reason?.replaceAll("_", " ") ?? "reason unavailable";
}

function layer2IdentityFromFrontier(frontier: Layer2ModelFrontier): Layer2ModelIdentity {
  const model = frontier.model?.trim() || "unknown model";
  const variant = frontier.variant?.trim() || "unknown";
  const fallbackKey = [normalizeExactModelPath(frontier.modelPath), model.toLowerCase(), variant.toLowerCase()]
    .filter(Boolean)
    .join("|");
  return {
    key: frontier.exactModelId?.trim() || fallbackKey,
    model,
    variant,
  };
}

function layer2CandidateRunConfigId(entry: RecommendationCandidateDecision): string | null {
  return entry.candidate?.runConfigId?.trim()
    || entry.candidate?.baseline?.run_config_id?.trim()
    || null;
}

function layer2AlternativeIdentities(group: Layer2CapabilityGroup): Layer2ModelIdentity[] {
  const frontierConfigIds = new Set((group.frontier ?? [])
    .map(layer2CandidateRunConfigId)
    .filter((id): id is string => Boolean(id)));
  const identities = new Map<string, Layer2ModelIdentity>();

  for (const modelFrontier of group.modelFrontiers ?? []) {
    const ownsAlternative = (modelFrontier.frontier ?? []).some((entry) => {
      const id = layer2CandidateRunConfigId(entry);
      return id !== null && frontierConfigIds.has(id);
    });
    if (!ownsAlternative) continue;
    const identity = layer2IdentityFromFrontier(modelFrontier);
    identities.set(identity.key, identity);
  }

  // Older persisted decisions may not carry modelFrontiers. Keep their
  // alternatives distinct by measured path/variant, then by run config.
  if (identities.size === 0) {
    for (const entry of group.frontier ?? []) {
      const candidate = entry.candidate;
      const baseline = candidate?.baseline;
      const model = candidate?.model?.trim() || baseline?.model?.trim() || "unknown model";
      const variant = baseline?.variant?.trim() || "unknown";
      const runConfigId = layer2CandidateRunConfigId(entry) ?? "unknown-config";
      const modelPath = normalizeExactModelPath(baseline?.model_path);
      const key = modelPath
        ? `${modelPath}|${variant.toLowerCase()}`
        : `${model.toLowerCase()}|${variant.toLowerCase()}|${runConfigId}`;
      identities.set(key, { key, model, variant });
    }
  }

  return [...identities.values()];
}

function layer2WinnerIdentity(group: Layer2CapabilityGroup): Layer2ModelIdentity {
  const exactMatch = (group.modelFrontiers ?? []).find((frontier) =>
    group.winnerExactModelId && frontier.exactModelId === group.winnerExactModelId);
  const fieldMatch = exactMatch ?? (group.modelFrontiers ?? []).find((frontier) =>
    frontier.model === group.winnerModel
    && (group.winnerVariant == null || frontier.variant === group.winnerVariant)
    && (group.winnerModelPath == null || frontier.modelPath === group.winnerModelPath));
  if (fieldMatch) return layer2IdentityFromFrontier(fieldMatch);
  return {
    key: group.winnerExactModelId?.trim() || [group.winnerModel, group.winnerVariant, group.winnerModelPath].join("|"),
    model: group.winnerModel?.trim() || "unknown model",
    variant: group.winnerVariant?.trim() || "unknown",
  };
}

export function Layer2PolicySummary({ decision }: { decision: RecommendationDecision }) {
  const groups = decision.groups ?? [];
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">best-balanced models by capability class</Text>
      {groups.length === 0 && (
        <Text color="yellow">no capability-class decision | {layer2Reason(decision.reason)}</Text>
      )}
      {groups.map((group, index) => {
        const capabilityClass = group.capabilityClass?.trim() || "unknown";
        if (group.status === "winner") {
          const winner = layer2WinnerIdentity(group);
          return (
            <Text key={`${capabilityClass}-${index}`} color="green">
              <Text bold>{capabilityClass}</Text> | winner: {winner.model} | variant {winner.variant}
            </Text>
          );
        }

        const alternatives = group.reason === "ambiguous_model_tradeoff"
          ? layer2AlternativeIdentities(group)
          : [];
        return (
          <Box key={`${capabilityClass}-${index}`} flexDirection="column">
            <Text color="yellow">
              <Text bold>{capabilityClass}</Text> | {alternatives.length > 0
                ? `alternatives (${alternatives.length})`
                : "no winner"} | {layer2Reason(group.reason)}
            </Text>
            {alternatives.map((alternative) => (
              <Text key={alternative.key} dimColor>
                {"  "}{alternative.model} | variant {alternative.variant}
              </Text>
            ))}
          </Box>
        );
      })}
      {decision.constraintErrors && decision.constraintErrors.length > 0 && (
        <Text dimColor>missing target evidence: {decision.constraintErrors.join(", ")}</Text>
      )}
      <Text dimColor>Each capability class is decided independently; there is no cross-class winner.</Text>
    </Box>
  );
}

export function ResultView({ onExit, onRun }: Props) {
  const threshold = useMemo(() => getSharedThreshold(), []);
  const results = useMemo<Result[]>(
    () => readResults().filter((result) =>
      result.workload_kind !== "prefill" && result.workload_kind !== "kv-fill"),
    [],
  );
  const recommendation = useMemo<RecommendationDecision>(() => readRecommendationDecision(results), [results]);
  const groups = useMemo<ModelGroup[]>(() => groupByModel(results, recommendation), [results, recommendation]);
  const balanced = useMemo(() => balancedAlternatives(recommendation), [recommendation]);
  const isLayer2 = recommendation.category === "best-balanced-model";
  const [cursor, setCursor] = useState(0);
  const [drill, setDrill] = useState<ModelGroup | null>(null);
  const [detailCursor, setDetailCursor] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const tryOpenReport = () => {
    const ok = openReport();
    setNotice(ok ? "opened report in your default browser" : "no report yet — complete a Guided Run first");
  };

  useInput((input, key) => {
    if (input === "o") {
      tryOpenReport();
      return;
    }
    if (drill) {
      const ordered = sortDrillConfigs(drill.configs, threshold);
      const selected = ordered[detailCursor];
      if ((input === "r" || input === "R") && selected && onRun) {
        const request = resultRerunRequest(selected);
        onRun(request.args, request.label);
        return;
      }
      if (key.upArrow || input === "k") setDetailCursor(c => Math.max(0, c - 1));
      else if (key.downArrow || input === "j") setDetailCursor(c => Math.min(drill.configs.length - 1, c + 1));
      else if (key.leftArrow || key.escape || input === "h" || input === "q") {
        setDrill(null);
        setDetailCursor(0);
        setNotice(null);
      }
      return;
    }
    if (groups.length === 0) {
      if (key.escape || input === "q" || key.return) onExit();
      return;
    }
    if (key.upArrow || input === "k") setCursor(c => Math.max(0, c - 1));
    else if (key.downArrow || input === "j") setCursor(c => Math.min(groups.length - 1, c + 1));
    else if (key.return || key.rightArrow || input === "l") {
      setDrill(groups[cursor]);
      setNotice(null);
    } else if (key.escape || input === "q" || key.leftArrow || input === "h") onExit();
  });

  if (groups.length === 0 && !isLayer2) {
    return (
      <Box flexDirection="column">
        <Text color="yellow">no successful results yet. run `bench` first.</Text>
        <Box marginTop={1}><Text dimColor>press any key to go back</Text></Box>
      </Box>
    );
  }

  if (drill) {
    return <DetailView group={drill} cursor={detailCursor} threshold={threshold} notice={notice} canRun={Boolean(onRun)} isLayer2={isLayer2} />;
  }

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">measured models ({groups.length})</Text>
      {isLayer2 ? (
        <Layer2PolicySummary decision={recommendation} />
      ) : (
        <>
      <Text color={recommendation.status === "winner" ? "green" : balanced.length > 1 || recommendation.status === "not-evaluated" ? "cyan" : "yellow"}>
        recommendation: {policySummary(recommendation)}
      </Text>
      {recommendation.constraintErrors && recommendation.constraintErrors.length > 0 && (
        <Text dimColor>missing target evidence: {recommendation.constraintErrors.join(", ")}</Text>
      )}
      {balanced.length > 1 && (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="cyan">Balanced alternatives ({balanced.length})</Text>
          {balanced.map((alternative) => {
            const candidate = alternative.candidate ?? {};
            const baseline = candidate.baseline;
            const model = candidate.model ?? baseline?.model ?? "unknown model";
            const runConfigId = candidate.runConfigId ?? baseline?.id ?? "unknown config";
            return (
              <Box key={runConfigId} flexDirection="column" marginBottom={1}>
                <Text><Text bold>{model}</Text> | {runConfigId}</Text>
                <Text>{balancedAxisSummary(alternative)}</Text>
                <Text dimColor>{balancedTradeoffSummary(alternative)}</Text>
              </Box>
            );
          })}
          <Text dimColor>No unique recommendation or launcher is emitted for this measured tradeoff frontier.</Text>
        </Box>
      )}
        </>
      )}
      <Box marginTop={1}>
        <Text dimColor>
          {"  "}{"model".padEnd(28)} {"variant".padEnd(10)} {"level".padEnd(7)} {"rec".padEnd(4)} {"evid".padEnd(6)} {" gen t/s"} {" prompt t/s"} {" ctx".padStart(7)} {" kv"}
        </Text>
      </Box>
      {groups.map((g, i) => {
        const w = g.winner ?? g.reference;
        const tag = evidenceTag(w, threshold);
        const selected = i === cursor;
        return (
          <Box key={g.identityKey}>
            <Text color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "▶ " : "  "}
              {g.model.padEnd(28)} {(w.variant ?? "—").padEnd(10)} {(w.level ?? "custom").padEnd(7)}{" "}
            </Text>
            <Text color={g.winner ? "green" : "gray"}>{g.winner ? "yes " : "    "}</Text>
            <Text color={tag.color}>{tag.text}</Text>
            <Text color={selected ? "cyan" : undefined} inverse={selected}>
              {" "}{fmtTps(w.eval_tps)}    {fmtTps(w.prompt_tps)}    {ctxFromArgs(w.extra_args).padStart(6)}  {kvFromArgs(w.extra_args)}
            </Text>
          </Box>
        );
      })}
      {notice && <Box marginTop={1}><Text color="cyan">{notice}</Text></Box>}
      <Box marginTop={1}>
        <Text dimColor>↑/↓ move · enter to drill · o open report · q/esc back</Text>
      </Box>
    </Box>
  );
}

function DetailView({
  group, cursor, threshold, notice, canRun, isLayer2,
}: {
  group: ModelGroup; cursor: number; threshold: number; notice: string | null; canRun: boolean; isLayer2: boolean;
}) {
  const ordered = sortDrillConfigs(group.configs, threshold);
  const sel = ordered[cursor];
  const measurements = sel ? mainMeasurementSummary(sel) : null;
  const residentResponse = sel ? residentContextResponseSummary(sel) : null;
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">{group.model}</Text>
      <Text dimColor>
        {group.successCount}/{group.totalCount} configs ok · {isLayer2
          ? "compare-models decisions are shown by capability class"
          : `global recommendation: ${group.winner?.label ?? "none for this model"}`}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Box>
          <Text dimColor>
            {"  "}{"config".padEnd(50)} {"role".padEnd(5)} {"evid".padEnd(6)} {" gen t/s"} {" prompt t/s"} {" vram".padStart(9)} {" ctx".padStart(7)} {" kv"}
          </Text>
        </Box>
        {ordered.map((c, i) => {
          const tag = evidenceTag(c, threshold);
          const selected = i === cursor;
          return (
            <Box key={c.id}>
              <Text color={selected ? "cyan" : undefined} inverse={selected}>
                {selected ? "▶ " : "  "}
                {c.id.padEnd(50)}{" "}
              </Text>
              <Text color={rowRoleFromResult(c) === "candidate" ? "green" : "gray"}>
                {roleLabel(c).padEnd(5)}{" "}
              </Text>
              <Text color={tag.color}>{tag.text}</Text>
              <Text color={selected ? "cyan" : undefined} inverse={selected}>
                {" "}{fmtTps(c.eval_tps)}    {fmtTps(c.prompt_tps)}    {(c.vram_peak_mib ?? 0).toString().padStart(5)}MiB {ctxFromArgs(c.extra_args).padStart(6)}  {kvFromArgs(c.extra_args)}
              </Text>
            </Box>
          );
        })}
      </Box>
      {sel && (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
          <Text bold>{sel.label}</Text>
          <Text dimColor>row role: {rowRoleFromResult(sel)}</Text>
          <Text dimColor>workload: {workloadFromResult(sel)}</Text>
          {sel.workload_mode === "capacity-control" && (
            <Text dimColor>
              configured capacity: {sel.configured_context_tokens ?? "â€”"} tok
              {" | "}CUDA buffer headroom: {sel.cuda_buffer_headroom_mib ?? "â€”"} MiB
              {" | "}{sel.capacity_relation ?? "unknown"}
              {" | "}{sel.capacity_selection_kind ?? "not-selected"}
            </Text>
          )}
          {sel.workload_mode === "resident-context" && (
            <Text dimColor>
              resident segment: {sel.workload_start_tokens ?? "â€”"} â†’ {sel.workload_target_tokens ?? "â€”"} tok
              {" | "}reused {sel.workload_reused_tokens ?? "â€”"}
              {" | "}processed {sel.workload_observed_tokens ?? "â€”"}
              {" | "}cumulative prompt {sel.workload_cumulative_prompt_ms ?? "â€”"} ms
            </Text>
          )}
          <Text dimColor>launch profile: {launchProfileFromResult(sel)}</Text>
          {measurements && (
            <>
              <Text>{measurements.fill}</Text>
              <Text>{measurements.generation}</Text>
            </>
          )}
          {residentResponse && (
            <Box marginTop={1} flexDirection="column">
              <Text color={residentResponse.ok ? "cyan" : "yellow"}>{residentResponse.headline}</Text>
              <Text dimColor>{residentResponse.detail}</Text>
            </Box>
          )}
          {sel.workload_kind && sel.workload_kind !== "baseline" && (
            <Text dimColor>
              preparation: {sel.workload_prepare_ms ?? "—"} ms · target error: {sel.workload_target_error_tokens ?? "—"} tok
            </Text>
          )}
          {calibrationFromResult(sel) && <Text color="magenta">{calibrationFromResult(sel)}</Text>}
          <Text dimColor>{sel.extra_args ?? ""}</Text>
          {sel.mmap_mode && (
            <Text dimColor>
              mmap: {sel.mmap_mode}
              {sel.mmap_policy_reason ? ` | ${sel.mmap_policy_reason}` : ""}
              {typeof sel.nommap_required_mib === "number" && typeof sel.ram_available_before_load_mib === "number"
                ? ` | no-mmap need ${sel.nommap_required_mib} MiB / preload RAM ${sel.ram_available_before_load_mib} MiB`
                : ""}
              {sel.mmap_rescue_reason ? ` | rescue ${sel.mmap_rescue_reason}` : ""}
            </Text>
          )}
          {(sel.model_storage || sel.paging_state) && (
            <Text dimColor>
              storage: {sel.model_storage ?? "not-measured"}
              {sel.paging_state ? ` | paging ${sel.paging_state}` : ""}
              {sel.process_virtual_headroom_gap_mib != null ? ` ? virtual gap ${sel.process_virtual_headroom_gap_mib} MiB` : ""}
            </Text>
          )}
          {(sel.process_disk_read_peak_mb_s != null || sel.disk_read_peak_mb_s != null || sel.process_disk_read_bytes_delta != null) && (
            <Text dimColor>
              disk read: process peak {sel.process_disk_read_peak_mb_s ?? "—"} MB/s
              {sel.disk_read_peak_mb_s != null ? ` | system peak ${sel.disk_read_peak_mb_s} MB/s` : ""}
              {sel.process_disk_read_bytes_delta != null ? ` | process delta ${(sel.process_disk_read_bytes_delta / 1024 / 1024).toFixed(1)} MiB` : ""}
            </Text>
          )}
          {sel.storage_diagnostic_reason && <Text dimColor>{sel.storage_diagnostic_reason}</Text>}
          {(sel.kv_configured_residence || sel.kv_effective_residence || sel.kv_pressure) && (
            <Text dimColor>
              KV: configured {sel.kv_configured_residence ?? "n/a"}
              {sel.kv_effective_residence ? ` | effective ${sel.kv_effective_residence}` : ""}
              {sel.kv_pressure ? ` | pressure ${sel.kv_pressure}` : ""}
              {sel.kv_eval_drop_pct != null ? ` | drop ${sel.kv_eval_drop_pct}%` : ""}
            </Text>
          )}
          {sel.kv_pressure_reason && <Text dimColor>{sel.kv_pressure_reason}</Text>}
          {sel.error && <Text color="red">error: {sel.error}</Text>}
          {sel.failure && (
            <Text color="yellow">
              {sel.failure.cause} during {sel.failure.phase} — {sel.failure.evidence} (next: {sel.failure.action})
            </Text>
          )}
          {sel.unsupported_architecture && (
            <Text color="gray">
              n/a — llama.cpp build doesn't support architecture: {sel.unsupported_architecture}
            </Text>
          )}
          {!sel.ok && !sel.failure && !sel.unsupported_architecture && sel.ready === false && (
            <Text color="yellow">
              no-load — llama-server did not answer /v1/models; inspect the benchmark log for the load failure.
            </Text>
          )}
          <Text>
            <Text dimColor>vram peak: </Text>{sel.vram_peak_mib ?? "—"} MiB ·{" "}
            <Text dimColor>shared growth peak: </Text>{sel.shared_peak_mib ?? "—"} MiB ·{" "}
            <Text dimColor>saturation: </Text>{((sel.wddm_vram_saturation ?? 0) * 100).toFixed(0)}%
          </Text>
          {(sel.shared_baseline_mib != null || sel.shared_model_ready_mib != null || sel.shared_total_peak_mib != null || sel.shared_request_peak_mib != null) && (
            <>
              <Text dimColor>
                shared total: before server {sel.shared_baseline_mib ?? "—"} MiB · model ready {sel.shared_model_ready_mib ?? "—"} MiB
              </Text>
              <Text dimColor>
                shared total peaks: whole run {sel.shared_total_peak_mib ?? "—"} MiB · request {sel.shared_request_peak_mib ?? "—"} MiB
              </Text>
            </>
          )}
          {sel.residency && (
            <Text>
              <Text dimColor>residency: </Text>{sel.residency}
              {sel.vram_run_headroom_mib != null ? ` · run headroom ${sel.vram_run_headroom_mib} MiB` : ""}
              {sel.vram_pressure_ratio != null ? ` · VRAM budget use ${(sel.vram_pressure_ratio * 100).toFixed(0)}%` : ""}
            </Text>
          )}
          {sel.residency_reason && <Text dimColor>{sel.residency_reason}</Text>}
          {sel.context_growth_confidence === "measured" && (
            <Text>
              <Text dimColor>context growth: </Text>{sel.context_growth_mib_per_1k ?? "-"} MiB/1k
              {sel.next_context_step_cost_mib != null ? ` | next step ${sel.next_context_step_cost_mib} MiB` : ""}
              {sel.next_context_step_headroom_mib != null ? ` | headroom ${sel.next_context_step_headroom_mib} MiB` : ""}
              {sel.next_context_step_risk ? ` | ${sel.next_context_step_risk}` : ""}
            </Text>
          )}
          {sel.next_context_step_reason && <Text dimColor>{sel.next_context_step_reason}</Text>}
          {sel.recommendation && (
            <Text>
              <Text dimColor>row assessment: </Text>{sel.recommendation}
              {sel.decode_usability && sel.response_usability ? ` · decode ${sel.decode_usability} / response ${sel.response_usability}` : ""}
              {sel.resource_fit ? ` · fit ${sel.resource_fit}` : ""}
              {sel.usability ? ` · decode ${sel.usability}` : ""}
              {sel.measurement_confidence ? ` · ${sel.measurement_confidence}` : ""}
            </Text>
          )}
          {sel.recommendation_reason && <Text dimColor>{sel.recommendation_reason}</Text>}
        </Box>
      )}
      {notice && <Box marginTop={1}><Text color="cyan">{notice}</Text></Box>}
      {canRun && <Box marginTop={1}><Text color="cyan">r re-run selected config in Node with fresh measurements</Text></Box>}
      <Box marginTop={1}>
        <Text dimColor>↑/↓ move · o open report · ←/esc/q back to leaderboard</Text>
      </Box>
    </Box>
  );
}
