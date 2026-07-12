export type WinnerProfile = "speed" | "efficiency" | "safety" | "overall";

export interface WinnerPolicyResult {
  id?: string;
  model?: string;
  ok?: boolean;
  eval_tps?: number | null;
  gpu_power_peak_w?: number | null;
  shared_peak_mib?: number | null;
  sweep?: string | null;
  fit_status?: string | null;
  fit_status_source?: string | null;
  vram_peak_mib?: number | null;
  ctx_size?: number | null;
  extra_args?: string | null;
  workload_kind?: string | null;
  control_kind?: string | null;
  row_role?: string | null;
  fair_control_target_id?: string | null;
  measurement_confidence?: string | null;
  decode_usability?: string | null;
  kv_pressure?: string | null;
  kv_effective_residence?: string | null;
  [key: string]: unknown;
}

export interface WinnerPolicyAnchors {
  evalMax: number;
  effMax: number;
}

export interface WinnerPolicyOptions {
  confirmMib?: number;
  anchors?: WinnerPolicyAnchors;
  tieBandPct?: number;
}

export type WinnerWithMeta<T extends WinnerPolicyResult> = T & {
  _score: number;
  _fallback?: boolean;
};

const DEFAULT_CONFIRM_MIB = 500;
const DEFAULT_TIE_BAND_PCT = 0.05;

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function ctxValue(result: WinnerPolicyResult): number {
  if (result.ctx_size !== null && result.ctx_size !== undefined) return finiteNumber(result.ctx_size);
  const match = String(result.extra_args ?? "").match(/--ctx-size\s+(\d+)/);
  return match ? Number(match[1]) : 0;
}

export function kvQualityValue(result: WinnerPolicyResult): number {
  const args = String(result.extra_args ?? "");
  const quality = (kv: string): number => {
    const normalized = kv.toLowerCase();
    const numMatch = normalized.match(/^q(\d+)(?:_(\d+))?/);
    if (numMatch) return Number(numMatch[1]) * 10 + Number(numMatch[2] ?? 0);
    if (normalized === "f16" || normalized === "bf16") return 160;
    if (normalized === "f32") return 320;
    return 0;
  };
  const k = quality(args.match(/--cache-type-k\s+(\S+)/)?.[1] ?? "");
  const v = quality(args.match(/--cache-type-v\s+(\S+)/)?.[1] ?? "");
  if (k > 0 && v > 0) return 0.6 * k + 0.4 * v;
  return Math.max(k, v);
}

export function isSafe(result: WinnerPolicyResult, confirmMib = DEFAULT_CONFIRM_MIB): boolean {
  const kvPressure = String(result.kv_pressure ?? "").trim().toLowerCase();
  if (kvPressure === "allocation-failed" || kvPressure === "expected-oom" || kvPressure === "paging-correlated") {
    return false;
  }
  if (result.sweep === "moe-cpu" && result.fit_status_source !== "llama.cpp") return true;
  if (result.fit_status === "failed_but_running") return false;
  return finiteNumber(result.shared_peak_mib) <= confirmMib;
}

export function kvStabilityRank(result: WinnerPolicyResult): number {
  const pressure = String(result.kv_pressure ?? "").trim().toLowerCase();
  switch (pressure) {
    case "":
    case "low":
      return 4;
    case "not-measured":
      return 3;
    case "ram-pressure":
      return 2;
    case "paging-correlated":
    case "expected-oom":
      return 1;
    case "allocation-failed":
      return 0;
    default:
      return 3;
  }
}

export function rowRole(result: WinnerPolicyResult): "candidate" | "raw_control" | "fair_control" | "diagnostic" {
  const fairTarget = typeof result.fair_control_target_id === "string" ? result.fair_control_target_id.trim() : "";
  const explicit = typeof result.row_role === "string" ? result.row_role : "";
  // fair_control requires a declared target candidate; undeclared matched rows
  // (including legacy rows that predate the target field) are diagnostics.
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

export function isWinnerEligible(result: WinnerPolicyResult): boolean {
  return rowRole(result) === "candidate";
}

export function measurementConfidence(result: WinnerPolicyResult): string {
  return typeof result.measurement_confidence === "string"
    ? result.measurement_confidence.trim().toLowerCase()
    : "";
}

export function decodeUsability(result: WinnerPolicyResult): string {
  return typeof result.decode_usability === "string"
    ? result.decode_usability.trim().toLowerCase()
    : "";
}

export function isUsabilityWinnerEligible(result: WinnerPolicyResult): boolean {
  const usability = decodeUsability(result);
  return usability === ""
    || usability === "slow"
    || usability === "chat"
    || usability === "fast-chat"
    || usability === "coding-agent"
    || usability === "ultra-fast";
}

export function isKvWinnerEligible(result: WinnerPolicyResult): boolean {
  const pressure = String(result.kv_pressure ?? "").trim().toLowerCase();
  return pressure !== "allocation-failed"
    && pressure !== "expected-oom"
    && pressure !== "paging-correlated";
}

export function isNormalWinnerEligible(result: WinnerPolicyResult): boolean {
  if (!isWinnerEligible(result)) return false;
  if (!isUsabilityWinnerEligible(result)) return false;
  if (!isKvWinnerEligible(result)) return false;
  const confidence = measurementConfidence(result);
  return confidence === "" || confidence === "reliable" || confidence === "noisy";
}

export function isLimitedWinnerFallbackEligible(result: WinnerPolicyResult): boolean {
  return isWinnerEligible(result)
    && isUsabilityWinnerEligible(result)
    && isKvWinnerEligible(result)
    && measurementConfidence(result) === "limited";
}

export function computeAnchors(results: WinnerPolicyResult[]): WinnerPolicyAnchors {
  const ok = results.filter((r) => r.ok && isNormalWinnerEligible(r));
  const evalMax = Math.max(1, ...ok.map((r) => finiteNumber(r.eval_tps)));
  const effs = ok
    .filter((r) => finiteNumber(r.gpu_power_peak_w) > 0)
    .map((r) => finiteNumber(r.eval_tps) / finiteNumber(r.gpu_power_peak_w));
  const effMax = effs.length > 0 ? Math.max(1, ...effs) : 1;
  return { evalMax, effMax };
}

export function winnerScore(
  result: WinnerPolicyResult,
  profile: WinnerProfile,
  options: WinnerPolicyOptions = {},
): number {
  const evalTps = finiteNumber(result.eval_tps);
  const power = finiteNumber(result.gpu_power_peak_w);
  const anchors = options.anchors ?? { evalMax: 1, effMax: 1 };

  switch (profile) {
    case "speed":
      return evalTps;
    case "efficiency":
      return power > 0 ? evalTps / power : -Infinity;
    case "safety":
      return evalTps;
    case "overall": {
      const speedPart = evalTps / Math.max(1, anchors.evalMax);
      const safetyPart = isSafe(result, options.confirmMib ?? DEFAULT_CONFIRM_MIB) ? 1 : 0;
      const efficiencyPart = power > 0
        ? (evalTps / power) / Math.max(1, anchors.effMax)
        : 0;
      return 0.5 * speedPart + 0.3 * safetyPart + 0.2 * efficiencyPart;
    }
  }
}

function lowerMemoryTieBreak(candidate: WinnerPolicyResult, current: WinnerPolicyResult): boolean {
  const candidateShared = finiteNumber(candidate.shared_peak_mib);
  const currentShared = finiteNumber(current.shared_peak_mib);
  if (candidateShared !== currentShared) return candidateShared < currentShared;

  const candidateVram = finiteNumber(candidate.vram_peak_mib, Number.MAX_SAFE_INTEGER);
  const currentVram = finiteNumber(current.vram_peak_mib, Number.MAX_SAFE_INTEGER);
  if (candidateVram !== currentVram) return candidateVram < currentVram;

  return finiteNumber(candidate.eval_tps, -1) > finiteNumber(current.eval_tps, -1);
}

export function isBetterWinner(
  candidate: WinnerPolicyResult,
  current: WinnerPolicyResult | null | undefined,
  profile: WinnerProfile,
  options: WinnerPolicyOptions = {},
): boolean {
  if (!current) return true;

  if (profile !== "safety") {
    return winnerScore(candidate, profile, options) > winnerScore(current, profile, options);
  }

  const confirmMib = options.confirmMib ?? DEFAULT_CONFIRM_MIB;
  const candidateSafe = isSafe(candidate, confirmMib);
  const currentSafe = isSafe(current, confirmMib);
  if (candidateSafe !== currentSafe) return candidateSafe;

  const candidateEval = finiteNumber(candidate.eval_tps, -1);
  const currentEval = finiteNumber(current.eval_tps, -1);
  const bestEval = Math.max(candidateEval, currentEval);
  const tieBandPct = options.tieBandPct ?? DEFAULT_TIE_BAND_PCT;
  if (bestEval > 0 && Math.abs(candidateEval - currentEval) / bestEval > tieBandPct) {
    return candidateEval > currentEval;
  }

  const candidateKv = kvQualityValue(candidate);
  const currentKv = kvQualityValue(current);
  if (candidateKv !== currentKv) return candidateKv > currentKv;

  const candidateKvStability = kvStabilityRank(candidate);
  const currentKvStability = kvStabilityRank(current);
  if (candidateKvStability !== currentKvStability) return candidateKvStability > currentKvStability;

  const candidateCtx = ctxValue(candidate);
  const currentCtx = ctxValue(current);
  if (candidateCtx !== currentCtx) return candidateCtx > currentCtx;

  return lowerMemoryTieBreak(candidate, current);
}

export function groupWinners<T extends WinnerPolicyResult>(
  results: T[],
  profile: WinnerProfile,
  options: WinnerPolicyOptions = {},
): Record<string, WinnerWithMeta<T>> {
  const byModel: Record<string, WinnerWithMeta<T>> = {};
  const normalFallbacks: Record<string, WinnerWithMeta<T>> = {};
  const limitedByModel: Record<string, WinnerWithMeta<T>> = {};
  const limitedFallbacks: Record<string, WinnerWithMeta<T>> = {};

  for (const result of results) {
    if (!result.ok || !isWinnerEligible(result)) continue;
    const model = String(result.model ?? result.id ?? "");
    if (!model) continue;

    const normalEligible = isNormalWinnerEligible(result);
    const limitedEligible = isLimitedWinnerFallbackEligible(result);
    if (!normalEligible && !limitedEligible) continue;

    const score = winnerScore(result, profile, options);
    if (normalEligible && score > -Infinity && isBetterWinner(result, byModel[model], profile, options)) {
      byModel[model] = { ...result, _score: score };
    } else if (limitedEligible && score > -Infinity && isBetterWinner(result, limitedByModel[model], profile, options)) {
      limitedByModel[model] = { ...result, _score: score };
    }

    const speedScore = winnerScore(result, "speed", options);
    if (normalEligible && isBetterWinner(result, normalFallbacks[model], "speed", options)) {
      normalFallbacks[model] = { ...result, _score: speedScore };
    } else if (limitedEligible && isBetterWinner(result, limitedFallbacks[model], "speed", options)) {
      limitedFallbacks[model] = { ...result, _score: speedScore };
    }
  }

  for (const [model, fallback] of Object.entries(normalFallbacks)) {
    if (!byModel[model]) byModel[model] = { ...fallback, _fallback: true };
  }
  for (const [model, fallback] of Object.entries(limitedByModel)) {
    if (!byModel[model]) byModel[model] = { ...fallback, _fallback: true };
  }
  for (const [model, fallback] of Object.entries(limitedFallbacks)) {
    if (!byModel[model]) byModel[model] = { ...fallback, _fallback: true };
  }
  return byModel;
}

export function createReportWinnerPolicySource(): string {
  const functions = [
    finiteNumber,
    ctxValue,
    kvQualityValue,
    isSafe,
    rowRole,
    isWinnerEligible,
    measurementConfidence,
    decodeUsability,
    isUsabilityWinnerEligible,
    isKvWinnerEligible,
    isNormalWinnerEligible,
    isLimitedWinnerFallbackEligible,
    kvStabilityRank,
    computeAnchors,
    winnerScore,
    lowerMemoryTieBreak,
    isBetterWinner,
    groupWinners,
  ].map((fn) => fn.toString()).join("\n\n");

  return `// BEGIN GENERATED WINNER POLICY - source: cli/src/winnerPolicy.ts
const DEFAULT_CONFIRM_MIB = ${DEFAULT_CONFIRM_MIB};
const DEFAULT_TIE_BAND_PCT = ${DEFAULT_TIE_BAND_PCT};
const CONFIRM_MIB = (CFG.wddm_detection && CFG.wddm_detection.shared_delta_confirm_mib)
  ? +CFG.wddm_detection.shared_delta_confirm_mib : DEFAULT_CONFIRM_MIB;

${functions}

const SCORERS = {
  speed: {
    label: 'Speed',
    desc: 'Raw highest eval tokens/s. Ignores power, WDDM paging, and near-tie context preference.',
    score: d => winnerScore(d, 'speed', { confirmMib: CONFIRM_MIB, anchors: ANCHORS }),
  },
  efficiency: {
    label: 'Efficiency',
    desc: 'Tokens per watt. Best perf/W (requires GPU power data).',
    score: d => winnerScore(d, 'efficiency', { confirmMib: CONFIRM_MIB, anchors: ANCHORS }),
  },
  safety: {
    label: 'Safety-balanced',
    desc: 'Safe configs first; within 5% eval speed, prefer better KV cache quality, then cleaner KV pressure, then larger context, then lower shared/VRAM use.',
    score: d => winnerScore(d, 'safety', { confirmMib: CONFIRM_MIB, anchors: ANCHORS }),
  },
  overall: {
    label: 'Overall',
    desc: 'Weighted: 50% speed + 30% safety (no paging) + 20% efficiency. Normalized against the run\\'s best of each.',
    score: d => winnerScore(d, 'overall', { confirmMib: CONFIRM_MIB, anchors: ANCHORS }),
  },
};

function computeWinners(filter) {
  return groupWinners(VIEW, filter, { confirmMib: CONFIRM_MIB, anchors: ANCHORS });
}
// END GENERATED WINNER POLICY`;
}
