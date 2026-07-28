// Shared pure portion of adaptive-calibration plan construction. Probe
// execution/cache ownership remains outside this module; callers pass the
// exact calibrated result obtained from the TypeScript calibrators.
import type { PlanItem } from "./planCore.js";

export interface AdaptiveCalibration {
  mode?: "context" | "offload" | "moe-cpu" | "fallback" | string | null;
  calibrated?: boolean;
  planning_mode?: "adaptive-offload" | "adaptive-moe" | string | null;
  predicted_fit_layers?: number | null;
  verified_fit_layers?: number | null;
  first_spill_layers?: number | null;
  structural_n_cpu_moe?: number | null;
  verified_n_cpu_moe?: number | null;
  first_spill_n_cpu_moe?: number | null;
  probe_count?: number | null;
  cache_hit?: boolean | null;
  cache_age_hours?: number | null;
  benchmark_layers?: number[] | null;
  benchmark_n_cpu_moe?: number[] | null;
}

export interface AdaptivePlanProvenance {
  calibration: AdaptiveCalibration | null | undefined;
  calibrationId?: string | null;
}

function finiteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function requestedValue(args: string, flags: string[]): number | null {
  for (const flag of flags) {
    const match = new RegExp(`${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+(\\d+)`).exec(args);
    if (match) return Number(match[1]);
  }
  return null;
}

/** Stable fallback arrays used when no calibrated placement values exist. */
export function adaptivePlacementValues(
  sweep: PlanItem["sweep"],
  calibration: AdaptiveCalibration | null | undefined,
): number[] {
  if (sweep === "offload") {
    const calibrated = calibration?.calibrated === true;
    const values = calibrated ? calibration?.benchmark_layers : null;
    return values?.length ? values.map((value) => Math.trunc(value)) : [20, 24, 28, 32, 36];
  }
  if (sweep === "moe-cpu") {
    const values = calibration?.benchmark_n_cpu_moe;
    const observedUnsafeBoundary = finiteInt(calibration?.first_spill_n_cpu_moe);
    const candidates = values?.length
      ? values.map((value) => Math.trunc(value))
      : [28, 30, 32, 34, 36];
    return [...new Set(candidates)]
      .filter((value) => observedUnsafeBoundary === null || value > observedUnsafeBoundary)
      .sort((left, right) => right - left);
  }
  return [];
}

/**
 * Stamps the calibration fields consumed by plan artifacts and results.
 * It is intentionally a metadata operation: changing a placement topology
 * requires calibrated planning before invokePlan and is not inferred here.
 */
export function applyAdaptiveCalibrationProvenance(
  item: PlanItem,
  provenance: AdaptivePlanProvenance,
): PlanItem {
  const calibration = provenance.calibration;
  if (!calibration || (!calibration.calibrated && !calibration.planning_mode)) return item;
  const mode = calibration.planning_mode
    ?? (item.sweep === "moe-cpu" ? "adaptive-moe" : "adaptive-offload");
  const copy = item as PlanItem & Record<string, unknown>;
  copy.planning_mode = mode;
  copy.calibration_id = provenance.calibrationId ?? "";
  if (mode === "adaptive-moe") {
    copy.predicted_n_cpu_moe = finiteInt(calibration.structural_n_cpu_moe);
    copy.verified_n_cpu_moe = finiteInt(calibration.verified_n_cpu_moe);
    copy.structural_n_cpu_moe = finiteInt(calibration.structural_n_cpu_moe);
    copy.first_spill_n_cpu_moe = finiteInt(calibration.first_spill_n_cpu_moe);
    const requested = requestedValue(item.extra_args, ["--n-cpu-moe", "-ncmoe"]);
    const anchor = finiteInt(calibration.verified_n_cpu_moe) ?? finiteInt(calibration.structural_n_cpu_moe);
    copy.fit_offset = requested !== null && anchor !== null ? requested - anchor : null;
  } else {
    copy.predicted_fit_layers = finiteInt(calibration.predicted_fit_layers);
    copy.verified_fit_layers = finiteInt(calibration.verified_fit_layers);
    copy.first_spill_layers = finiteInt(calibration.first_spill_layers);
    const requested = requestedValue(item.extra_args, ["--gpu-layers", "-ngl"]);
    const anchor = finiteInt(calibration.verified_fit_layers);
    copy.fit_offset = requested !== null && anchor !== null ? requested - anchor : null;
  }
  copy.probe_count = finiteInt(calibration.probe_count);
  copy.calibration_cache_hit = Boolean(calibration.cache_hit);
  copy.calibration_cache_age_hours = calibration.cache_age_hours ?? null;
  return item;
}
