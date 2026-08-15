export type MemoryState =
  | "dedicated"
  | "saturated"
  | "shared_allocated"
  | "spill_risk"
  | "spill_correlated_degradation"
  | "moe_shared_ambiguous";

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

export type ResourceFit =
  "light-fit" | "comfortable" | "loaded" | "max-usage" | "stretch" | "unknown";
export type DecodeUsabilityBand =
  | "ultra-fast"
  | "coding-agent"
  | "fast-chat"
  | "chat"
  | "slow"
  | "crawl"
  | "unusable";
export type ResponseUsabilityBand =
  "instant" | "responsive" | "waiting" | "background" | "blocked" | "unknown";
export type DegradationBand =
  "none" | "mild" | "severe" | "critical" | "unknown";
export type MeasurementConfidence =
  "reliable" | "unclassified" | "noisy" | "limited" | "partial" | "failed";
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
  vramBudgetMib?: number | null;
  vramDriverUsableMib?: number | null;
  vramBudgetSource?: string | null;
}

interface ContextPoint {
  tokens: number;
  memory: number;
}

interface FillPoint {
  id: string;
  tokens: number;
  eval: number;
  shared: number;
}

interface ContextGrowth {
  slopeMibPer1k: number | null;
  source: string | null;
}

const DEFAULT_SHARED_THRESHOLD_MIB = 500;
const DENSE_SHARED_RISK_FLOOR_MIB = 1_024;
const TOKENS_PER_CONTEXT_STEP = 1_024;

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringValue(value: unknown): string {
  return String(value ?? "");
}

function argumentValue(args: string, name: string): string | null {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = args.match(
    new RegExp(`(?:^|\\s)${escapedName}(?:=|\\s+)([^\\s]+)`, "i"),
  );
  return match?.[1] ?? null;
}

function hasArgument(args: string, name: string): boolean {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escapedName}(?:=|\\s|$)`, "i").test(args);
}

function contextFromArgs(row: Record<string, unknown>): number | null {
  const value = argumentValue(stringValue(row.extra_args), "--ctx-size");
  if (value === null) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function groupKey(row: Record<string, unknown>): string {
  return `${stringValue(row.model)}|${stringValue(row.variant)}`;
}

function observedPartialOffload(row: Record<string, unknown>): boolean {
  const match = stringValue(row.layers_offloaded).match(/^(\d+)\/(\d+)$/);
  if (!match) return false;

  const offloaded = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  return (
    Number.isFinite(offloaded) &&
    Number.isFinite(total) &&
    total > 0 &&
    offloaded < total
  );
}

function isMoeExpected(row: Record<string, unknown>): boolean {
  const args = stringValue(row.extra_args);
  return (
    row.sweep === "moe-cpu" ||
    row.planning_mode === "adaptive-moe" ||
    hasArgument(args, "--n-cpu-moe")
  );
}

function isMixedExpected(row: Record<string, unknown>): boolean {
  return isMoeExpected(row) || observedPartialOffload(row);
}

function isMemoryFailure(row: Record<string, unknown>): boolean {
  if (row.ok === true) return false;
  const reason = stringValue(row.failure_reason ?? row.error).toLowerCase();
  return (
    reason.includes("oom") ||
    reason.includes("out of memory") ||
    reason.includes("vram_overflow") ||
    reason.includes("memory")
  );
}

function runVramMib(row: Record<string, unknown>): number | null {
  const processPeak = numberValue(row.vram_process_peak_mib);
  if (processPeak !== null) return processPeak;

  const totalPeak = numberValue(row.vram_total_peak_mib);
  const baseline = numberValue(row.vram_baseline_mib) ?? 0;
  if (totalPeak !== null) return Math.max(0, totalPeak - baseline);
  return numberValue(row.vram_peak_mib);
}

function totalVramPeakMib(
  row: Record<string, unknown>,
  baselineMib: number,
): number | null {
  const totalPeak =
    numberValue(row.vram_total_peak_mib) ?? numberValue(row.vram_peak_mib);
  if (totalPeak !== null) return totalPeak;

  const processPeak = numberValue(row.vram_process_peak_mib);
  return processPeak === null ? null : processPeak + baselineMib;
}

function contextTokens(row: Record<string, unknown>): number | null {
  return (
    numberValue(row.configured_context_tokens) ??
    numberValue(row.ctx_size) ??
    numberValue(row.requested_context_size) ??
    contextFromArgs(row)
  );
}

function memoryPressureMib(row: Record<string, unknown>): number | null {
  const run = runVramMib(row);
  return run === null ? null : run + (numberValue(row.shared_peak_mib) ?? 0);
}

function roundRatio(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1_000) / 1_000;
}

function roundOne(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

function usabilityFromEval(row: Record<string, unknown>): DecodeUsabilityBand {
  if (row.ok !== true) return "unusable";
  const evalTps = numberValue(row.eval_tps) ?? 0;
  if (evalTps >= 100) return "ultra-fast";
  if (evalTps >= 40) return "coding-agent";
  if (evalTps >= 15) return "fast-chat";
  if (evalTps >= 7) return "chat";
  if (evalTps >= 3) return "slow";
  if (evalTps > 0) return "crawl";
  return "unusable";
}

function responseLatencyMs(row: Record<string, unknown>): number | null {
  return (
    numberValue(row.e2e_ttft_ms) ??
    numberValue(row.client_ttft_ms) ??
    numberValue(row.ttfr_ms) ??
    numberValue(row.server_prefill_ms) ??
    numberValue(row.prompt_ms)
  );
}

function usabilityFromResponseLatency(row: Record<string, unknown>): {
  band: ResponseUsabilityBand;
  ms: number | null;
} {
  if (row.ok !== true) return { band: "blocked", ms: null };

  const latency = responseLatencyMs(row);
  if (latency === null) return { band: "unknown", ms: null };
  if (latency <= 1_000) return { band: "instant", ms: latency };
  if (latency <= 3_000) return { band: "responsive", ms: latency };
  if (latency <= 10_000) return { band: "waiting", ms: latency };
  if (latency <= 30_000) return { band: "background", ms: latency };
  return { band: "blocked", ms: latency };
}

function isLimitedRow(
  row: Record<string, unknown>,
  residency: ResidencyState,
): boolean {
  const label = stringValue(row.label);
  const args = stringValue(row.extra_args);
  const cacheTypeK = argumentValue(args, "--cache-type-k");
  const cacheTypeV = argumentValue(args, "--cache-type-v");
  const usesLimitedCache = [cacheTypeK, cacheTypeV].some(
    (value) => value === "q4_0" || value === "q5_1",
  );

  return (
    residency === "spill-risk" ||
    residency === "shared-allocated" ||
    row.conditional_kind === "kv_rescue" ||
    /rescue/i.test(label) ||
    usesLimitedCache
  );
}

function hasObservedEvalDispersion(row: Record<string, unknown>): boolean {
  const direct = numberValue(row.eval_spread_pct);
  if (direct !== null && direct !== 0) return true;

  const runs = Array.isArray(row.runs)
    ? (row.runs as Array<Record<string, unknown>>)
    : [];
  const samples = runs
    .map((run) => numberValue(run.eval_tps))
    .filter((value): value is number => value !== null);
  return samples.length >= 2 && Math.max(...samples) !== Math.min(...samples);
}

function confidenceForRow(
  row: Record<string, unknown>,
  residency: ResidencyState,
  sharedThresholdMib: number,
): MeasurementConfidence {
  if (row.ok !== true) return isMemoryFailure(row) ? "failed" : "partial";
  const shared = numberValue(row.shared_peak_mib);
  // This is a claim-scope gate, not a residency or failure classifier. In
  // particular, MoE mixed-expected rows retain their topology classification
  // while material shared allocation limits what their baseline can promote.
  if (shared !== null && shared >= sharedThresholdMib) return "limited";
  if (isLimitedRow(row, residency)) return "limited";
  if (hasObservedEvalDispersion(row)) return "unclassified";
  return "reliable";
}

function comparableContextSlopeKey(row: Record<string, unknown>): string {
  return [
    groupKey(row),
    stringValue(row.requested_cache_type_k),
    stringValue(row.requested_cache_type_v),
    stringValue(row.requested_parallel),
    stringValue(row.requested_gpu_layers),
    stringValue(row.requested_n_cpu_moe),
    stringValue(row.sweep),
    stringValue(row.planning_mode),
  ].join("|");
}

function isConfigurationControlRow(row: Record<string, unknown>): boolean {
  return (row.workload_kind ?? "baseline") === "baseline"
    || row.workload_mode === "capacity-control";
}

function measuredContextGrowth(
  group: Array<Record<string, unknown>>,
  sharedThresholdMib: number,
): ContextGrowth {
  const pointsByProfile = new Map<string, ContextPoint[]>();

  for (const row of group) {
    if (row.ok !== true) continue;
    if (!isConfigurationControlRow(row)) continue;
    if (row.sweep !== "context") continue;
    if (
      row.workload_mode !== "capacity-control"
      && (
        (numberValue(row.workload_target_tokens) ?? 0) > 0
        || (numberValue(row.prefill_target_tokens) ?? 0) > 0
        || (numberValue(row.kv_fill_target_tokens) ?? 0) > 0
      )
    ) {
      continue;
    }

    const tokens = contextTokens(row);
    const memory = memoryPressureMib(row);
    if (tokens === null || memory === null) continue;

    const profile = comparableContextSlopeKey(row);
    pointsByProfile.set(profile, [
      ...(pointsByProfile.get(profile) ?? []),
      { tokens, memory },
    ]);
  }

  let best: { slope: number; source: string; points: number } | null = null;
  for (const rawPoints of pointsByProfile.values()) {
    const points = rawPoints
      .sort((left, right) => left.tokens - right.tokens)
      .filter(
        (point, index, all) =>
          index === 0 || point.tokens !== all[index - 1]?.tokens,
      );
    if (points.length < 3) continue;

    const slopes: number[] = [];
    for (let index = 1; index < points.length; index += 1) {
      const previous = points[index - 1];
      const current = points[index];
      const deltaTokens = current.tokens - previous.tokens;
      const deltaMemory = current.memory - previous.memory;
      if (deltaTokens <= 0 || deltaMemory <= 0) continue;
      slopes.push(deltaMemory / (deltaTokens / TOKENS_PER_CONTEXT_STEP));
    }
    if (slopes.length < 2) continue;

    const average =
      slopes.reduce((sum, value) => sum + value, 0) / slopes.length;
    if (!Number.isFinite(average) || average <= 0) continue;

    const spread = (Math.max(...slopes) - Math.min(...slopes)) / average;
    if (!best || points.length > best.points) {
      best = {
        slope: average,
        points: points.length,
        source: `measured context baseline profile (${points.length} points, ${(spread * 100).toFixed(1)}% spread, shared noise floor ${sharedThresholdMib} MiB)`,
      };
    }
  }

  return best
    ? { slopeMibPer1k: best.slope, source: best.source }
    : { slopeMibPer1k: null, source: null };
}

function recommendationFor(
  row: Record<string, unknown>,
  resourceFit: ResourceFit,
  usability: DecodeUsabilityBand,
  confidence: MeasurementConfidence,
): { recommendation: RecommendationLabel; reason: string } {
  if (row.ok !== true) {
    return {
      recommendation: "failed",
      reason: "The benchmark did not produce a successful measured result.",
    };
  }
  if (usability === "unusable") {
    return {
      recommendation: "unusable",
      reason:
        "The measured decode speed is not practical for the configured use.",
    };
  }
  if (usability === "crawl") {
    return {
      recommendation: "experimental",
      reason: "The model responds, but throughput is in the crawl band.",
    };
  }
  if (confidence === "limited") {
    return {
      recommendation: "edge-candidate",
      reason:
        "The run is usable, but the claim is limited by rescue/spill/shared-memory evidence.",
    };
  }
  if (confidence === "unclassified") {
    return {
      recommendation: "experimental",
      reason:
        "Repeated-run dispersion is measured but has no calibrated interpretation.",
    };
  }
  if (resourceFit === "unknown") {
    return {
      recommendation: "experimental",
      reason: "Resource fit has no calibrated absolute headroom bands.",
    };
  }
  if (resourceFit === "stretch") {
    return {
      recommendation: "edge-candidate",
      reason: "The run works, but sits at the practical resource edge.",
    };
  }
  if (resourceFit === "max-usage") {
    return {
      recommendation: "max-usage-candidate",
      reason: "The run uses most of the machine while remaining measurable.",
    };
  }
  if (resourceFit === "loaded") {
    return {
      recommendation: "right-sized-candidate",
      reason:
        "The run meaningfully uses the hardware while keeping a sane margin.",
    };
  }
  if (resourceFit === "comfortable") {
    return {
      recommendation: "balanced-efficient-candidate",
      reason: "The run is usable with healthy headroom.",
    };
  }
  return {
    recommendation: "efficient-candidate",
    reason: "The run is usable and light on resources.",
  };
}

function uniqueContextLoads(
  group: Array<Record<string, unknown>>,
  sharedThresholdMib: number,
): ContextPoint[] {
  const memoryByTokens = new Map<number, number>();

  for (const row of group) {
    if (
      row.ok !== true ||
      !isConfigurationControlRow(row) ||
      row.sweep !== "context" ||
      (numberValue(row.shared_peak_mib) ?? 0) >= sharedThresholdMib
    ) {
      continue;
    }

    const tokens = contextTokens(row);
    const memory = memoryPressureMib(row);
    if (tokens === null || memory === null) continue;
    memoryByTokens.set(
      tokens,
      Math.max(memoryByTokens.get(tokens) ?? Number.NEGATIVE_INFINITY, memory),
    );
  }

  return [...memoryByTokens]
    .map(([tokens, memory]) => ({ tokens, memory }))
    .sort((left, right) => left.tokens - right.tokens);
}

function estimateCliffTokens(
  cleanLoads: ContextPoint[],
  vramTotalMib: number,
): number | null {
  if (cleanLoads.length < 2 || vramTotalMib <= 0) return null;

  const previous = cleanLoads.at(-2);
  const current = cleanLoads.at(-1);
  if (!previous || !current) return null;

  const deltaTokens = current.tokens - previous.tokens;
  const deltaMemory = current.memory - previous.memory;
  if (deltaTokens <= 0 || deltaMemory <= 0) return null;

  const slope = deltaMemory / deltaTokens;
  if (!Number.isFinite(slope) || slope <= 0) return null;
  return Math.round(
    current.tokens + Math.max(0, vramTotalMib - current.memory) / slope,
  );
}

function fillPoints(group: Array<Record<string, unknown>>): FillPoint[] {
  // This is the historical kv-fill/eval degradation diagnostic. Canonical
  // v15 kv-cache-fill rows deliberately do not enter it: reinterpreting
  // prompt_ms under cliff_degradation_pct requires a separately validated
  // metric and schema.
  return group
    .filter((row) => row.ok === true && row.workload_kind === "kv-fill")
    .map((row) => ({
      id: stringValue(row.id),
      tokens:
        numberValue(row.kv_fill_cached_tokens) ??
        numberValue(row.kv_fill_target_tokens),
      eval: numberValue(row.eval_tps),
      shared: numberValue(row.shared_peak_mib) ?? 0,
    }))
    .filter(
      (point): point is FillPoint =>
        point.tokens !== null && point.eval !== null,
    )
    .sort((left, right) => left.tokens - right.tokens);
}

function degradationById(
  fills: FillPoint[],
  estimatedCliff: number | null,
): Map<string, number> {
  const degradation = new Map<string, number>();
  if (estimatedCliff === null) return degradation;

  for (const after of fills.filter((point) => point.tokens >= estimatedCliff)) {
    const before = fills.filter(
      (point) => point.tokens < after.tokens && point.tokens < estimatedCliff,
    );
    if (before.length < 2) continue;

    const previous = before.at(-2);
    const current = before.at(-1);
    if (!previous || !current) continue;

    const cleanSlope =
      (current.eval - previous.eval) /
      Math.max(1, current.tokens - previous.tokens);
    const expected = Math.max(
      0.001,
      current.eval + cleanSlope * (after.tokens - current.tokens),
    );
    degradation.set(after.id, Math.max(0, (expected - after.eval) / expected));
  }

  return degradation;
}

function groupRows(
  rows: Array<Record<string, unknown>>,
): Map<string, Array<Record<string, unknown>>> {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const id = groupKey(row);
    groups.set(id, [...(groups.get(id) ?? []), row]);
  }
  return groups;
}

export function deriveMemoryPolicies(
  rows: Array<Record<string, unknown>>,
  vramTotalMib: number,
  options: MemoryPolicyOptions = {},
): Map<string, MemoryPolicyFields> {
  const sharedThresholdMib =
    options.sharedThresholdMib ?? DEFAULT_SHARED_THRESHOLD_MIB;
  const vramBudgetMib = options.vramBudgetMib ?? null;
  const vramDriverUsableMib = options.vramDriverUsableMib ?? null;
  const vramBudgetSource =
    options.vramBudgetSource ??
    (vramDriverUsableMib !== null
      ? "nvidia_fb_reserved"
      : vramBudgetMib !== null
        ? "configured"
        : null);
  const output = new Map<string, MemoryPolicyFields>();

  for (const group of groupRows(rows).values()) {
    const contextGrowth = measuredContextGrowth(group, sharedThresholdMib);
    const estimatedCliff = estimateCliffTokens(
      uniqueContextLoads(group, sharedThresholdMib),
      vramTotalMib,
    );
    const degradation = degradationById(fillPoints(group), estimatedCliff);

    for (const row of group) {
      const shared = numberValue(row.shared_peak_mib) ?? 0;
      const baseline = numberValue(row.vram_baseline_mib) ?? 0;
      const budgetMib =
        vramBudgetMib ??
        vramDriverUsableMib ??
        (vramTotalMib > 0 ? vramTotalMib : null);
      const availableBudget =
        budgetMib !== null && budgetMib > 0
          ? Math.max(0, budgetMib - baseline)
          : null;
      const runPeak = runVramMib(row);
      const totalPeak = totalVramPeakMib(row, baseline);
      const pressureRatio =
        availableBudget !== null && availableBudget > 0 && runPeak !== null
          ? runPeak / availableBudget
          : null;
      const headroomToRunBudget =
        budgetMib !== null && totalPeak !== null ? budgetMib - totalPeak : null;

      const rowContext = contextTokens(row);
      const modelMaxContext = numberValue(row.gguf_context_length);
      const nextContext =
        rowContext === null
          ? null
          : (group
              .map((candidate) => contextTokens(candidate))
              .filter(
                (tokens): tokens is number =>
                  tokens !== null && tokens > rowContext,
              )
              .sort((left, right) => left - right)[0] ?? null);
      const nextContextCost =
        contextGrowth.slopeMibPer1k !== null &&
        rowContext !== null &&
        nextContext !== null
          ? ((nextContext - rowContext) / TOKENS_PER_CONTEXT_STEP) *
            contextGrowth.slopeMibPer1k
          : null;
      const atModelMaxContext =
        rowContext !== null &&
        modelMaxContext !== null &&
        rowContext >= modelMaxContext;
      const nextContextRisk = atModelMaxContext
        ? "not-applicable"
        : nextContextCost === null || headroomToRunBudget === null
          ? "unknown"
          : nextContextCost - headroomToRunBudget >= sharedThresholdMib
            ? "imminent"
            : "ok";
      const nextContextReason = atModelMaxContext
        ? "The run is already at the model's declared maximum context, so there is no next context step to predict."
        : nextContextRisk === "unknown"
          ? "No comparable measured next context step is available for this profile."
          : nextContextRisk === "imminent"
            ? "The measured context-growth slope predicts significant shared-memory pressure at the next context step."
            : "The measured context-growth slope does not predict significant shared-memory pressure at the next context step.";

      const rowIsMoe = isMoeExpected(row);
      const denseBaselineSharedRisk =
        !rowIsMoe &&
        isConfigurationControlRow(row) &&
        shared >= DENSE_SHARED_RISK_FLOOR_MIB;

      let memoryState: MemoryState = "dedicated";
      let memoryStateReason =
        "The measured shared allocation remained below the material floor.";
      if (shared >= sharedThresholdMib && rowIsMoe) {
        memoryState = "moe_shared_ambiguous";
        memoryStateReason =
          "MoE CPU expert mapping and GPU spill cannot yet be separated reliably.";
      } else if (denseBaselineSharedRisk) {
        memoryState = "spill_risk";
        memoryStateReason =
          "Dense baseline shared allocation reached the absolute 1024 MiB risk floor; target-workload validation is still required.";
      } else if (shared >= sharedThresholdMib) {
        memoryState = "shared_allocated";
        memoryStateReason =
          "Material shared allocation was observed without corroborating pressure evidence.";
      }

      let residency: ResidencyState;
      let residencyReason: string;
      if (isMemoryFailure(row)) {
        residency = "memory-failed";
        residencyReason =
          "The configuration failed during load or execution with a memory-related error.";
      } else if (isMixedExpected(row)) {
        residency = "mixed-expected";
        residencyReason =
          shared >= sharedThresholdMib
            ? "The run intentionally mixes GPU and host/offloaded memory. Shared memory is diagnostic for this strategy, not spill evidence without paging/storage or MoE-curve degradation."
            : "The run intentionally mixes GPU and host/offloaded memory; shared/RAM use is expected for this strategy.";
      } else if (shared < sharedThresholdMib) {
        residency = "vram-only";
        residencyReason =
          "The run stayed within dedicated VRAM with no significant shared allocation.";
      } else if (denseBaselineSharedRisk) {
        residency = "spill-risk";
        residencyReason =
          "Dense baseline shared allocation reached the absolute 1024 MiB risk floor; direct paging or target-workload evidence is not available.";
      } else {
        residency = "shared-allocated";
        residencyReason =
          "Material shared allocation was observed without corroborating pressure evidence.";
      }

      const rowDegradation = degradation.get(stringValue(row.id)) ?? null;
      const cliffDegradationPct =
        rowDegradation === null
          ? null
          : Math.round(rowDegradation * 1_000) / 10;

      // These labels intentionally remain uncalibrated until absolute resource
      // and degradation bands are defined from measured benchmark populations.
      const resourceFit: ResourceFit = "unknown";
      const degradationLabel: DegradationBand = "unknown";
      const decodeUsability = usabilityFromEval(row);
      const responseUsability = usabilityFromResponseLatency(row);
      const confidence = confidenceForRow(row, residency, sharedThresholdMib);
      const recommendation = recommendationFor(
        row,
        resourceFit,
        decodeUsability,
        confidence,
      );

      output.set(stringValue(row.id), {
        memory_state: memoryState,
        memory_state_reason: memoryStateReason,
        estimated_cliff_tokens: estimatedCliff,
        cliff_degradation_pct: cliffDegradationPct,
        context_growth_mib_per_1k: roundOne(contextGrowth.slopeMibPer1k),
        context_growth_confidence:
          contextGrowth.slopeMibPer1k === null ? "unavailable" : "measured",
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
        usability: decodeUsability,
        degradation: degradationLabel,
        measurement_confidence: confidence,
        recommendation: recommendation.recommendation,
        recommendation_reason: recommendation.reason,
      });
    }
  }

  return output;
}
