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
  | "mixed-pressure"
  | "memory-failed";

export type ResourceFit = "light-fit" | "comfortable" | "loaded" | "max-usage" | "stretch" | "unknown";
export type UsabilityBand = "usable" | "slow" | "crawl" | "unusable";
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
  residency: ResidencyState;
  residency_reason: string;
  vram_available_for_run_mib: number | null;
  vram_pressure_ratio: number | null;
  resource_fit: ResourceFit;
  usability: UsabilityBand;
  degradation: DegradationBand;
  measurement_confidence: MeasurementConfidence;
  recommendation: RecommendationLabel;
  recommendation_reason: string;
}

export interface MemoryPolicyOptions {
  sharedThresholdMib?: number;
  degradationThreshold?: number;
  vramSafetyBudgetMib?: number | null;
  vramPressureThreshold?: number;
}

const n = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const ctx = (row: Record<string, unknown>): number | null => {
  const match = String(row.extra_args ?? "").match(/--ctx-size\s+(\d+)/);
  return match ? Number.parseInt(match[1], 10) : null;
};
const key = (row: Record<string, unknown>) => `${String(row.model ?? "")}|${String(row.variant ?? "")}`;

function isMixedExpected(row: Record<string, unknown>): boolean {
  const sweep = String(row.sweep ?? "");
  const planning = String(row.planning_mode ?? "");
  const args = String(row.extra_args ?? "");
  return sweep === "moe-cpu"
    || sweep === "offload"
    || planning === "adaptive-moe"
    || planning === "adaptive-offload"
    || /(?:^|\s)--n-cpu-moe(?:\s|$)/.test(args)
    || /(?:^|\s)(?:--gpu-layers|-ngl)\s+\d+/.test(args) && !/(?:^|\s)(?:--gpu-layers|-ngl)\s+99(?:\s|$)/.test(args);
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

function roundRatio(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function sharedClass(shared: number, threshold: number): "none" | "minor" | "pressure" | "high" {
  if (shared < threshold) return "none";
  if (shared < 1024) return "minor";
  if (shared < 2048) return "pressure";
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

function resourceFitFromPressure(
  ratio: number | null,
  residency: ResidencyState,
  shared: number,
  threshold: number,
): ResourceFit {
  if (residency === "memory-failed") return "unknown";
  let fit: ResourceFit = "unknown";
  if (ratio !== null) {
    if (ratio < 0.25) fit = "light-fit";
    else if (ratio < 0.40) fit = "comfortable";
    else if (ratio < 0.80) fit = "loaded";
    else if (ratio < 0.95) fit = "max-usage";
    else fit = "stretch";
  }
  const s = sharedClass(shared, threshold);
  if (s === "minor") fit = maxFit(fit, "loaded");
  else if (s === "pressure") fit = maxFit(fit, "max-usage");
  else if (s === "high") fit = maxFit(fit, "stretch");
  if (residency === "spill-confirmed" || residency === "spill-risk") fit = maxFit(fit, "stretch");
  if (residency === "mixed-pressure") fit = maxFit(fit, "max-usage");
  return fit;
}

function usabilityFromEval(row: Record<string, unknown>): UsabilityBand {
  if (row.ok !== true) return "unusable";
  const evalTps = n(row.eval_tps) ?? 0;
  if (evalTps >= 7) return "usable";
  if (evalTps >= 3) return "slow";
  if (evalTps > 0) return "crawl";
  return "unusable";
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
    || /(?:^|\s)--cache-type-[kv]\s+q4_0(?:\s|$)/.test(args);
}

function confidenceForRow(row: Record<string, unknown>, residency: ResidencyState): MeasurementConfidence {
  if (row.ok !== true) return isMemoryFailure(row) ? "failed" : "partial";
  if (evalSpreadPct(row) > 15) return "noisy";
  if (isLimitedRow(row, residency)) return "limited";
  return "reliable";
}

function recommendationFor(
  row: Record<string, unknown>,
  resourceFit: ResourceFit,
  usability: UsabilityBand,
  degradation: DegradationBand,
): { recommendation: RecommendationLabel; reason: string } {
  if (row.ok !== true) return { recommendation: "failed", reason: "The benchmark did not produce a successful measured result." };
  if (usability === "unusable") return { recommendation: "unusable", reason: "The measured decode speed is not practical for the configured use." };
  if (usability === "crawl") return { recommendation: "experimental", reason: "The model responds, but throughput is in the crawl band." };
  if (degradation === "critical") return { recommendation: "stretch-compromise", reason: "Throughput degraded critically relative to the local plateau." };
  if (degradation === "severe" && (resourceFit === "max-usage" || resourceFit === "stretch")) {
    return { recommendation: "stretch-compromise", reason: "The run is near the hardware edge and shows severe degradation." };
  }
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
  const degradationThreshold = options.degradationThreshold ?? 0.20;
  const vramSafetyBudgetMib = options.vramSafetyBudgetMib ?? null;
  const vramPressureThreshold = options.vramPressureThreshold ?? 0.90;
  const out = new Map<string, MemoryPolicyFields>();
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);

  for (const group of groups.values()) {
    const isMoe = group.some((row) => row.sweep === "moe-cpu");
    const cleanLoads = group
      .filter((row) => row.ok === true && (row.workload_kind ?? "baseline") === "baseline"
        && row.sweep === "context" && (n(row.shared_peak_mib) ?? 0) <= sharedThresholdMib)
      .map((row) => ({ tokens: ctx(row), memory: n(row.vram_peak_mib) }))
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
        tokens: n(row.kv_fill_cached_tokens) ?? n(row.kv_fill_target_tokens),
        eval: n(row.eval_tps),
        shared: n(row.shared_peak_mib) ?? 0,
      }))
      .filter((p): p is { tokens: number; eval: number; shared: number } => p.tokens !== null && p.eval !== null)
      .sort((a, b) => a.tokens - b.tokens);

    let degradation: number | null = null;
    let correlated = false;
    if (estimatedCliff !== null) {
      const before = fills.filter((point) => point.tokens < estimatedCliff);
      const after = fills.find((point) => point.tokens >= estimatedCliff);
      if (before.length >= 2 && after) {
        const a = before.at(-2)!;
        const b = before.at(-1)!;
        const cleanSlope = (b.eval - a.eval) / Math.max(1, b.tokens - a.tokens);
        const expected = Math.max(0.001, b.eval + cleanSlope * (after.tokens - b.tokens));
        degradation = Math.max(0, (expected - after.eval) / expected);
        correlated = after.shared > sharedThresholdMib && degradation > degradationThreshold;
      }
    }

    for (const row of group) {
      const shared = n(row.shared_peak_mib) ?? 0;
      const baseline = n(row.vram_baseline_mib) ?? 0;
      const availableBudget = (vramSafetyBudgetMib ?? vramTotalMib) > 0
        ? Math.max(0, (vramSafetyBudgetMib ?? vramTotalMib) - baseline)
        : null;
      const runPeak = runVramMib(row);
      const pressureRatio = availableBudget && availableBudget > 0 && runPeak !== null
        ? runPeak / availableBudget
        : null;
      const saturation = vramTotalMib > 0 ? (n(row.vram_peak_mib) ?? 0) / vramTotalMib : 0;
      let state: MemoryState = saturation >= 0.92 ? "saturated" : "dedicated";
      let reason = state === "saturated"
        ? "Dedicated VRAM is near capacity; no significant shared allocation was observed."
        : "The measured allocation remained in dedicated VRAM.";
      if (shared > 0 && shared <= sharedThresholdMib) {
        state = "shared_allocated";
        reason = "Shared allocation increased, but stayed below the configured significance threshold.";
      } else if (shared > sharedThresholdMib && isMoe) {
        state = "moe_shared_ambiguous";
        reason = "MoE CPU expert mapping and GPU spill cannot yet be separated reliably.";
      } else if (shared > sharedThresholdMib && correlated) {
        state = "spill_correlated_degradation";
        reason = "KV-fill crossed the estimated memory boundary and throughput degraded beyond the clean trend.";
      } else if (shared > sharedThresholdMib) {
        state = "spill_risk";
        reason = fills.length
          ? "Shared allocation increased, but KV-fill did not confirm correlated degradation."
          : "Might spill with high context usage; KV-fill validation was not collected.";
      }
      let residency: ResidencyState;
      let residencyReason: string;
      if (isMemoryFailure(row)) {
        residency = "memory-failed";
        residencyReason = "The configuration failed during load or execution with a memory-related error.";
      } else if (isMixedExpected(row)) {
        residency = pressureRatio !== null && pressureRatio >= vramPressureThreshold ? "mixed-pressure" : "mixed-expected";
        residencyReason = residency === "mixed-pressure"
          ? "The run intentionally mixes GPU and host/offloaded memory and dedicated VRAM is close to the configured run budget."
          : "The run intentionally mixes GPU and host/offloaded memory; shared/RAM use is expected for this strategy.";
      } else if (shared <= 0 && pressureRatio !== null && pressureRatio >= vramPressureThreshold) {
        residency = "vram-pressure";
        residencyReason = "The run stayed in dedicated VRAM, but used at least 90% of the available VRAM run budget.";
      } else if (shared <= 0) {
        residency = "vram-only";
        residencyReason = "The run stayed within dedicated VRAM with no significant shared allocation.";
      } else if (shared <= sharedThresholdMib) {
        residency = pressureRatio !== null && pressureRatio >= vramPressureThreshold ? "vram-pressure" : "vram-only";
        residencyReason = "Shared allocation stayed below the configured significance threshold.";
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
      const cliffDegradationPct = degradation === null ? null : Math.round(degradation * 1000) / 10;
      const resourceFit = resourceFitFromPressure(pressureRatio, residency, shared, sharedThresholdMib);
      const usability = usabilityFromEval(row);
      const degradationLabel = degradationBand(cliffDegradationPct);
      const confidence = confidenceForRow(row, residency);
      const recommendation = recommendationFor(row, resourceFit, usability, degradationLabel);
      out.set(String(row.id ?? ""), {
        memory_state: state,
        memory_state_reason: reason,
        estimated_cliff_tokens: estimatedCliff,
        cliff_degradation_pct: cliffDegradationPct,
        residency,
        residency_reason: residencyReason,
        vram_available_for_run_mib: availableBudget,
        vram_pressure_ratio: roundRatio(pressureRatio),
        resource_fit: resourceFit,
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
