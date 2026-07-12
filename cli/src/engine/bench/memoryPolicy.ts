export type MemoryState =
  | "dedicated" | "saturated" | "shared_allocated" | "spill_risk"
  | "spill_correlated_degradation" | "moe_shared_ambiguous";

export type ResidencyState =
  | "vram-only"
  | "vram-pressure"
  | "shared-allocated"
  | "spill-risk"
  | "spill-confirmed"
  | "mixed-expected"
  // Legacy result value. New runs keep mixed/offload strategies as
  // mixed-expected until paging/storage or MoE-surface degradation evidence
  // proves a separate pressure state.
  | "mixed-pressure"
  | "memory-failed";

export type ResourceFit = "light-fit" | "comfortable" | "loaded" | "max-usage" | "stretch" | "unknown";
export type DecodeUsabilityBand = "ultra-fast" | "coding-agent" | "fast-chat" | "chat" | "slow" | "crawl" | "unusable";
export type ResponseUsabilityBand = "instant" | "responsive" | "waiting" | "background" | "blocked" | "unknown";
export type DegradationBand = "none" | "mild" | "severe" | "critical" | "unknown";
export type MeasurementConfidence = "reliable" | "noisy" | "limited" | "partial" | "failed";
export type RecommendationLabel =
  | "failed"
  | "unusable"
  | "experimental"
  | "stretch-compromise"
  | "edge-candidate"
  | "max-usage-candidate"
  | "right-sized-candidate"
  | "balanced-efficient-candidate"
  | "efficient-candidate";

export interface MemoryPolicyFields {
  memory_state: MemoryState;
  memory_state_reason: string;
  estimated_cliff_tokens: number | null;
  cliff_degradation_pct: number | null;
  context_growth_mib_per_1k: number | null;
  context_growth_confidence: "measured" | "unavailable";
  context_growth_source: string | null;
  next_context_step_headroom_mib: number | null;
  next_context_step_cost_mib: number | null;
  next_context_step_risk: "ok" | "imminent" | "unknown" | "not-applicable";
  next_context_step_reason: string | null;
  residency: ResidencyState;
  residency_reason: string;
  vram_available_for_run_mib: number | null;
  vram_driver_usable_mib: number | null;
  vram_budget_source: string | null;
  vram_run_headroom_mib: number | null;
  vram_pressure_ratio: number | null;
  resource_fit: ResourceFit;
  decode_usability: DecodeUsabilityBand;
  response_usability: ResponseUsabilityBand;
  response_usability_ms: number | null;
  usability: DecodeUsabilityBand;
  degradation: DegradationBand;
  measurement_confidence: MeasurementConfidence;
  recommendation: RecommendationLabel;
  recommendation_reason: string;
}

export interface MemoryPolicyOptions {
  sharedThresholdMib?: number;
  sharedMinorUpperMib?: number;
  sharedPressureUpperMib?: number;
  degradationThreshold?: number;
  vramBudgetMib?: number | null;
  vramDriverUsableMib?: number | null;
  vramBudgetSource?: string | null;
}

const n = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const ctx = (row: Record<string, unknown>): number | null => {
  const match = String(row.extra_args ?? "").match(/--ctx-size\s+(\d+)/);
  return match ? Number.parseInt(match[1], 10) : null;
};
const key = (row: Record<string, unknown>) => `${String(row.model ?? "")}|${String(row.variant ?? "")}`;

function observedPartialOffload(row: Record<string, unknown>): boolean {
  const layers = String(row.layers_offloaded ?? "");
  const match = layers.match(/^(\d+)\/(\d+)$/);
  if (!match) return false;
  const offloaded = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  return Number.isFinite(offloaded) && Number.isFinite(total) && total > 0 && offloaded < total;
}

function isMixedExpected(row: Record<string, unknown>): boolean {
  const sweep = String(row.sweep ?? "");
  const planning = String(row.planning_mode ?? "");
  const args = String(row.extra_args ?? "");
  return sweep === "moe-cpu"
    || planning === "adaptive-moe"
    || /(?:^|\s)--n-cpu-moe(?:\s|$)/.test(args)
    || observedPartialOffload(row);
}

function isMemoryFailure(row: Record<string, unknown>): boolean {
  const reason = String(row.failure_reason ?? row.error ?? "").toLowerCase();
  if (row.ok === true) return false;
  return reason.includes("oom")
    || reason.includes("out of memory")
    || reason.includes("vram_overflow")
    || reason.includes("memory");
}

function runVramMib(row: Record<string, unknown>): number | null {
  const processPeak = n(row.vram_process_peak_mib);
  if (processPeak !== null) return processPeak;
  const totalPeak = n(row.vram_total_peak_mib);
  const baseline = n(row.vram_baseline_mib) ?? 0;
  if (totalPeak !== null) return Math.max(0, totalPeak - baseline);
  return n(row.vram_peak_mib);
}

function totalVramPeakMib(row: Record<string, unknown>, baselineMib: number): number | null {
  const totalPeak = n(row.vram_total_peak_mib) ?? n(row.vram_peak_mib);
  if (totalPeak !== null) return totalPeak;
  const processPeak = n(row.vram_process_peak_mib);
  return processPeak !== null ? processPeak + baselineMib : null;
}

function contextTokens(row: Record<string, unknown>): number | null {
  return n(row.ctx_size) ?? n(row.requested_context_size) ?? ctx(row);
}

function memoryPressureMib(row: Record<string, unknown>): number | null {
  const run = runVramMib(row);
  if (run === null) return null;
  return run + (n(row.shared_peak_mib) ?? 0);
}

function roundRatio(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function roundOne(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

function sharedClass(
  shared: number,
  threshold: number,
  minorUpperMib: number,
  pressureUpperMib: number,
): "none" | "minor" | "pressure" | "high" {
  if (shared < threshold) return "none";
  if (shared < minorUpperMib) return "minor";
  if (shared < pressureUpperMib) return "pressure";
  return "high";
}

const fitRank: Record<ResourceFit, number> = {
  "unknown": 0,
  "light-fit": 1,
  "comfortable": 2,
  "loaded": 3,
  "max-usage": 4,
  "stretch": 5,
};

function maxFit(a: ResourceFit, b: ResourceFit): ResourceFit {
  return fitRank[b] > fitRank[a] ? b : a;
}

function headroomThresholds(vramBudgetMib: number | null): { light: number; comfortable: number; loaded: number } {
  const budget = Math.max(0, Math.trunc(vramBudgetMib ?? 0));
  if (budget <= 0) return { light: 0, comfortable: 0, loaded: 0 };
  const loaded = Math.max(256, Math.round(budget / 8));
  return {
    light: Math.min(budget, loaded * 4),
    comfortable: Math.min(budget, loaded * 2),
    loaded,
  };
}

function resourceFitFromHeadroom(
  headroomMib: number | null,
  vramBudgetMib: number | null,
  residency: ResidencyState,
  shared: number,
  threshold: number,
  minorUpperMib: number,
  pressureUpperMib: number,
): ResourceFit {
  if (residency === "memory-failed") return "unknown";
  let fit: ResourceFit = "unknown";
  if (headroomMib !== null) {
    const thresholds = headroomThresholds(vramBudgetMib);
    if (headroomMib < 0) fit = "stretch";
    else if (headroomMib < thresholds.loaded) fit = "max-usage";
    else if (headroomMib < thresholds.comfortable) fit = "loaded";
    else if (headroomMib < thresholds.light) fit = "comfortable";
    else fit = "light-fit";
  }
  const s = sharedClass(shared, threshold, minorUpperMib, pressureUpperMib);
  const mixedResidency = residency === "mixed-expected" || residency === "mixed-pressure";
  if (!mixedResidency) {
    if (s === "pressure") fit = maxFit(fit, "stretch");
    else if (s === "high") fit = maxFit(fit, "stretch");
  }
  if (residency === "spill-confirmed" || residency === "spill-risk") fit = maxFit(fit, "stretch");
  return fit;
}

function usabilityFromEval(row: Record<string, unknown>): DecodeUsabilityBand {
  if (row.ok !== true) return "unusable";
  const evalTps = n(row.eval_tps) ?? 0;
  if (evalTps >= 100) return "ultra-fast";
  if (evalTps >= 40) return "coding-agent";
  if (evalTps >= 15) return "fast-chat";
  if (evalTps >= 7) return "chat";
  if (evalTps >= 3) return "slow";
  if (evalTps > 0) return "crawl";
  return "unusable";
}

function responseLatencyMs(row: Record<string, unknown>): number | null {
  return n(row.e2e_ttft_ms)
    ?? n(row.client_ttft_ms)
    ?? n(row.ttfr_ms)
    ?? n(row.server_prefill_ms)
    ?? n(row.prompt_ms);
}

function usabilityFromResponseLatency(row: Record<string, unknown>): { band: ResponseUsabilityBand; ms: number | null } {
  if (row.ok !== true) return { band: "blocked", ms: null };
  const latency = responseLatencyMs(row);
  if (latency === null) return { band: "unknown", ms: null };
  if (latency <= 1000) return { band: "instant", ms: latency };
  if (latency <= 3000) return { band: "responsive", ms: latency };
  if (latency <= 10000) return { band: "waiting", ms: latency };
  if (latency <= 30000) return { band: "background", ms: latency };
  return { band: "blocked", ms: latency };
}

function degradationBand(degradationPct: number | null): DegradationBand {
  if (degradationPct === null) return "unknown";
  if (degradationPct < 15) return "none";
  if (degradationPct < 30) return "mild";
  if (degradationPct < 50) return "severe";
  return "critical";
}

function evalSpreadPct(row: Record<string, unknown>): number {
  const direct = n(row.eval_spread_pct);
  if (direct !== null) return direct;
  const runs = Array.isArray(row.runs) ? row.runs as Array<Record<string, unknown>> : [];
  const samples = runs.map((r) => n(r.eval_tps)).filter((v): v is number => v !== null);
  const median = n(row.eval_tps);
  if (samples.length < 2 || median === null || median <= 0) return 0;
  return ((Math.max(...samples) - Math.min(...samples)) / median) * 100;
}

function isLimitedRow(row: Record<string, unknown>, residency: ResidencyState): boolean {
  const label = String(row.label ?? "");
  const args = String(row.extra_args ?? "");
  return residency === "spill-risk"
    || residency === "shared-allocated"
    || row.conditional_kind === "kv_rescue"
    || /rescue/i.test(label)
    || /(?:^|\s)--cache-type-[kv]\s+q4_0(?:\s|$)/.test(args)
    || /(?:^|\s)--cache-type-[kv]\s+q5_1(?:\s|$)/.test(args);
}

function confidenceForRow(row: Record<string, unknown>, residency: ResidencyState): MeasurementConfidence {
  if (row.ok !== true) return isMemoryFailure(row) ? "failed" : "partial";
  if (isLimitedRow(row, residency)) return "limited";
  if (evalSpreadPct(row) > 15) return "noisy";
  return "reliable";
}

function capConfidenceForAnomalousDegradation(
  confidence: MeasurementConfidence,
  resourceFit: ResourceFit,
  degradation: DegradationBand,
): MeasurementConfidence {
  if ((degradation === "severe" || degradation === "critical")
    && (resourceFit === "comfortable" || resourceFit === "loaded")
    && confidence === "reliable") {
    return "noisy";
  }
  return confidence;
}

function comparableContextSlopeKey(row: Record<string, unknown>): string {
  return [
    key(row),
    String(row.requested_cache_type_k ?? ""),
    String(row.requested_cache_type_v ?? ""),
    String(row.requested_parallel ?? ""),
    String(row.requested_gpu_layers ?? ""),
    String(row.requested_n_cpu_moe ?? ""),
    String(row.sweep ?? ""),
    String(row.planning_mode ?? ""),
  ].join("|");
}

function measuredContextGrowth(group: Array<Record<string, unknown>>, sharedThresholdMib: number): {
  slopeMibPer1k: number | null;
  source: string | null;
} {
  const byProfile = new Map<string, Array<{ tokens: number; memory: number }>>();
  for (const row of group) {
    if (row.ok !== true) continue;
    if ((row.workload_kind ?? "baseline") !== "baseline") continue;
    if (row.sweep !== "context") continue;
    if ((n(row.prefill_target_tokens) ?? 0) > 0 || (n(row.kv_fill_target_tokens) ?? 0) > 0) continue;
    const tokens = contextTokens(row);
    const memory = memoryPressureMib(row);
    if (tokens === null || memory === null) continue;
    const profile = comparableContextSlopeKey(row);
    byProfile.set(profile, [...(byProfile.get(profile) ?? []), { tokens, memory }]);
  }

  let best: { slope: number; source: string; points: number } | null = null;
  for (const [profile, rawPoints] of byProfile) {
    const points = rawPoints
      .sort((a, b) => a.tokens - b.tokens)
      .filter((point, index, arr) => index === 0 || point.tokens !== arr[index - 1]!.tokens);
    if (points.length < 3) continue;
    const slopes: number[] = [];
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const deltaTokens = b.tokens - a.tokens;
      const deltaMemory = b.memory - a.memory;
      if (deltaTokens <= 0 || deltaMemory <= 0) continue;
      slopes.push(deltaMemory / (deltaTokens / 1024));
    }
    if (slopes.length < 2) continue;
    const avg = slopes.reduce((sum, value) => sum + value, 0) / slopes.length;
    if (!Number.isFinite(avg) || avg <= 0) continue;
    const min = Math.min(...slopes);
    const max = Math.max(...slopes);
    const spread = avg > 0 ? (max - min) / avg : 1;
    if (spread > 0.10) continue;
    if (!best || points.length > best.points) {
      best = {
        slope: avg,
        points: points.length,
        source: `measured context baseline profile (${points.length} points, ${(spread * 100).toFixed(1)}% spread, shared noise floor ${sharedThresholdMib} MiB)`,
      };
    }
  }
  return best ? { slopeMibPer1k: best.slope, source: best.source } : { slopeMibPer1k: null, source: null };
}

function recommendationFor(
  row: Record<string, unknown>,
  resourceFit: ResourceFit,
  usability: DecodeUsabilityBand,
  degradation: DegradationBand,
  confidence: MeasurementConfidence,
): { recommendation: RecommendationLabel; reason: string } {
  if (row.ok !== true) return { recommendation: "failed", reason: "The benchmark did not produce a successful measured result." };
  if (usability === "unusable") return { recommendation: "unusable", reason: "The measured decode speed is not practical for the configured use." };
  if (usability === "crawl") return { recommendation: "experimental", reason: "The model responds, but throughput is in the crawl band." };
  if (degradation === "critical") return { recommendation: "stretch-compromise", reason: "Throughput degraded critically relative to the local plateau." };
  if (degradation === "severe") {
    return { recommendation: "stretch-compromise", reason: "The run shows severe throughput degradation relative to the local plateau." };
  }
  if (confidence === "limited") return { recommendation: "edge-candidate", reason: "The run is usable, but the claim is limited by rescue/spill/shared-memory evidence." };
  if (resourceFit === "stretch") return { recommendation: "edge-candidate", reason: "The run works, but sits at the practical resource edge." };
  if (resourceFit === "max-usage") return { recommendation: "max-usage-candidate", reason: "The run uses most of the machine while remaining measurable." };
  if (resourceFit === "loaded") return { recommendation: "right-sized-candidate", reason: "The run meaningfully uses the hardware while keeping a sane margin." };
  if (resourceFit === "comfortable") return { recommendation: "balanced-efficient-candidate", reason: "The run is usable with healthy headroom." };
  return { recommendation: "efficient-candidate", reason: "The run is usable and light on resources." };
}

export function deriveMemoryPolicies(
  rows: Array<Record<string, unknown>>,
  vramTotalMib: number,
  options: MemoryPolicyOptions = {},
): Map<string, MemoryPolicyFields> {
  const sharedThresholdMib = options.sharedThresholdMib ?? 500;
  const sharedMinorUpperMib = options.sharedMinorUpperMib ?? 1024;
  const sharedPressureUpperMib = options.sharedPressureUpperMib ?? 2048;
  const degradationThreshold = options.degradationThreshold ?? 0.20;
  const vramBudgetMib = options.vramBudgetMib ?? null;
  const vramDriverUsableMib = options.vramDriverUsableMib ?? null;
  const vramBudgetSource = options.vramBudgetSource ?? (vramDriverUsableMib !== null ? "nvidia_fb_reserved" : vramBudgetMib !== null ? "configured" : null);
  const out = new Map<string, MemoryPolicyFields>();
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);

  for (const group of groups.values()) {
    const isMoe = group.some((row) => row.sweep === "moe-cpu");
    const contextGrowth = measuredContextGrowth(group, sharedThresholdMib);
    const cleanLoads = group
      .filter((row) => row.ok === true && (row.workload_kind ?? "baseline") === "baseline"
        && row.sweep === "context" && (n(row.shared_peak_mib) ?? 0) <= sharedThresholdMib)
      .map((row) => ({ tokens: contextTokens(row), memory: memoryPressureMib(row) }))
      .filter((p): p is { tokens: number; memory: number } => p.tokens !== null && p.memory !== null)
      .sort((a, b) => a.tokens - b.tokens);

    let estimatedCliff: number | null = null;
    if (cleanLoads.length >= 2 && vramTotalMib > 0) {
      const a = cleanLoads.at(-2)!;
      const b = cleanLoads.at(-1)!;
      const slope = (b.memory - a.memory) / (b.tokens - a.tokens);
      if (slope > 0) estimatedCliff = Math.round(b.tokens + Math.max(0, vramTotalMib - b.memory) / slope);
    }

    const fills = group
      .filter((row) => row.ok === true && row.workload_kind === "kv-fill")
      .map((row) => ({
        id: String(row.id ?? ""),
        tokens: n(row.kv_fill_cached_tokens) ?? n(row.kv_fill_target_tokens),
        eval: n(row.eval_tps),
        shared: n(row.shared_peak_mib) ?? 0,
      }))
      .filter((p): p is { id: string; tokens: number; eval: number; shared: number } => p.tokens !== null && p.eval !== null)
      .sort((a, b) => a.tokens - b.tokens);

    const degradationById = new Map<string, { pct: number; correlated: boolean }>();
    if (estimatedCliff !== null) {
      const afterCliff = fills.filter((point) => point.tokens >= estimatedCliff);
      for (const after of afterCliff) {
        const before = fills.filter((point) => point.tokens < after.tokens && point.tokens < estimatedCliff);
        if (before.length < 2) continue;
        const a = before.at(-2)!;
        const b = before.at(-1)!;
        const cleanSlope = (b.eval - a.eval) / Math.max(1, b.tokens - a.tokens);
        const expected = Math.max(0.001, b.eval + cleanSlope * (after.tokens - b.tokens));
        const degradation = Math.max(0, (expected - after.eval) / expected);
        degradationById.set(after.id, {
          pct: degradation,
          correlated: after.shared > sharedThresholdMib && degradation > degradationThreshold,
        });
      }
    }

    for (const row of group) {
      const shared = n(row.shared_peak_mib) ?? 0;
      const baseline = n(row.vram_baseline_mib) ?? 0;
      const budgetMib = vramBudgetMib ?? vramDriverUsableMib ?? (vramTotalMib > 0 ? vramTotalMib : null);
      const availableBudget = budgetMib !== null && budgetMib > 0
        ? Math.max(0, budgetMib - baseline)
        : null;
      const runPeak = runVramMib(row);
      const totalPeak = totalVramPeakMib(row, baseline);
      const pressureRatio = availableBudget && availableBudget > 0 && runPeak !== null
        ? runPeak / availableBudget
        : null;
      const headroomToRunBudget = budgetMib !== null && totalPeak !== null
        ? budgetMib - totalPeak
        : null;
      const rowContext = contextTokens(row);
      const modelMaxContext = n(row.gguf_context_length);
      const nextContext = rowContext !== null
        ? group
          .map((candidate) => contextTokens(candidate))
          .filter((tokens): tokens is number => tokens !== null && tokens > rowContext)
          .sort((a, b) => a - b)[0] ?? null
        : null;
      const nextContextCost = contextGrowth.slopeMibPer1k !== null && rowContext !== null && nextContext !== null
        ? ((nextContext - rowContext) / 1024) * contextGrowth.slopeMibPer1k
        : null;
      const atModelMaxContext = rowContext !== null && modelMaxContext !== null && rowContext >= modelMaxContext;
      const nextContextRisk = atModelMaxContext
        ? "not-applicable"
        : nextContextCost === null || headroomToRunBudget === null
          ? "unknown"
          : nextContextCost - headroomToRunBudget > sharedThresholdMib ? "imminent" : "ok";
      const nextContextReason = atModelMaxContext
        ? "The run is already at the model's declared maximum context, so there is no next context step to predict."
        : nextContextRisk === "unknown"
          ? "No comparable measured next context step is available for this profile."
          : nextContextRisk === "imminent"
            ? "The measured context-growth slope predicts significant shared-memory pressure at the next context step."
            : "The measured context-growth slope does not predict significant shared-memory pressure at the next context step.";
      const lowVramHeadroom = headroomToRunBudget !== null && headroomToRunBudget < headroomThresholds(budgetMib).loaded;
      let state: MemoryState = lowVramHeadroom
        ? "saturated"
        : "dedicated";
      let reason = state === "saturated"
        ? "Dedicated VRAM is near capacity; no significant shared allocation was observed."
        : "The measured allocation remained in dedicated VRAM.";
      const rowDegradation = degradationById.get(String(row.id ?? "")) ?? null;
      const correlated = rowDegradation?.correlated === true;
      const sharedPressureObserved = shared > sharedThresholdMib && (lowVramHeadroom || correlated);
      if (shared > sharedThresholdMib && isMoe) {
        state = "moe_shared_ambiguous";
        reason = "MoE CPU expert mapping and GPU spill cannot yet be separated reliably.";
      } else if (shared > 0 && !sharedPressureObserved) {
        reason = state === "saturated"
          ? "Dedicated VRAM is near capacity; shared allocation did not have corroborating pressure evidence."
          : "Shared allocation did not have corroborating pressure evidence.";
      } else if (sharedPressureObserved && correlated) {
        state = "spill_correlated_degradation";
        reason = "KV-fill crossed the estimated memory boundary and throughput degraded beyond the clean trend.";
      } else if (sharedPressureObserved) {
        state = "spill_risk";
        reason = fills.length
          ? "Shared allocation and low VRAM headroom indicate spill risk, but KV-fill did not confirm correlated degradation."
          : "Shared allocation and low VRAM headroom indicate spill risk; KV-fill validation was not collected.";
      }
      let residency: ResidencyState;
      let residencyReason: string;
      if (isMemoryFailure(row)) {
        residency = "memory-failed";
        residencyReason = "The configuration failed during load or execution with a memory-related error.";
      } else if (isMixedExpected(row)) {
        residency = "mixed-expected";
        residencyReason = shared > sharedThresholdMib
          ? "The run intentionally mixes GPU and host/offloaded memory. Shared memory is diagnostic for this strategy, not spill evidence without paging/storage or MoE-curve degradation."
          : "The run intentionally mixes GPU and host/offloaded memory; shared/RAM use is expected for this strategy.";
      } else if (shared <= 0 && lowVramHeadroom) {
        residency = "vram-pressure";
        residencyReason = "The run stayed in dedicated VRAM, but has low absolute VRAM headroom.";
      } else if (shared <= 0) {
        residency = "vram-only";
        residencyReason = "The run stayed within dedicated VRAM with no significant shared allocation.";
      } else if (!sharedPressureObserved) {
        residency = lowVramHeadroom ? "vram-pressure" : "vram-only";
        residencyReason = "Shared allocation did not have corroborating pressure evidence.";
      } else if (correlated) {
        residency = "spill-confirmed";
        residencyReason = "KV-fill crossed the estimated memory boundary and throughput degraded beyond the clean trend.";
      } else if (fills.length === 0) {
        residency = "spill-risk";
        residencyReason = "Shared allocation exceeded the significance threshold, but KV-fill validation was not collected.";
      } else {
        residency = "shared-allocated";
        residencyReason = "Shared allocation exceeded the significance threshold, but correlated degradation was not confirmed.";
      }
      const cliffDegradationPct = rowDegradation === null ? null : Math.round(rowDegradation.pct * 1000) / 10;
      const resourceFit = resourceFitFromHeadroom(headroomToRunBudget, budgetMib, residency, shared, sharedThresholdMib, sharedMinorUpperMib, sharedPressureUpperMib);
      const decodeUsability = usabilityFromEval(row);
      const responseUsability = usabilityFromResponseLatency(row);
      const usability = decodeUsability;
      const degradationLabel = degradationBand(cliffDegradationPct);
      const confidence = capConfidenceForAnomalousDegradation(
        confidenceForRow(row, residency),
        resourceFit,
        degradationLabel,
      );
      const recommendation = recommendationFor(row, resourceFit, usability, degradationLabel, confidence);
      out.set(String(row.id ?? ""), {
        memory_state: state,
        memory_state_reason: reason,
        estimated_cliff_tokens: estimatedCliff,
        cliff_degradation_pct: cliffDegradationPct,
        context_growth_mib_per_1k: roundOne(contextGrowth.slopeMibPer1k),
        context_growth_confidence: contextGrowth.slopeMibPer1k === null ? "unavailable" : "measured",
        context_growth_source: contextGrowth.source,
        next_context_step_headroom_mib: roundOne(headroomToRunBudget),
        next_context_step_cost_mib: roundOne(nextContextCost),
        next_context_step_risk: nextContextRisk,
        next_context_step_reason: nextContextReason,
        residency,
        residency_reason: residencyReason,
        vram_available_for_run_mib: availableBudget,
        vram_driver_usable_mib: vramDriverUsableMib,
        vram_budget_source: vramBudgetSource,
        vram_run_headroom_mib: roundOne(headroomToRunBudget),
        vram_pressure_ratio: roundRatio(pressureRatio),
        resource_fit: resourceFit,
        decode_usability: decodeUsability,
        response_usability: responseUsability.band,
        response_usability_ms: roundOne(responseUsability.ms),
        usability,
        degradation: degradationLabel,
        measurement_confidence: confidence,
        recommendation: recommendation.recommendation,
        recommendation_reason: recommendation.reason,
      });
    }
  }
  return out;
}
