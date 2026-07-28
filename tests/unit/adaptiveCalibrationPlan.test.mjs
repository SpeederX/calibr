import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptivePlacementValues, applyAdaptiveCalibrationProvenance } from "../../dist/engine/planning/adaptiveCalibrationPlan.js";

function item(extraArgs, sweep = "offload") { return { id: "i", run_config_id: "i", workload_id: "baseline", model_path: "m", model: "m", variant: "q4", series: "m", sweep, level: null, workload_kind: "baseline", row_role: "candidate", prefill_target_tokens: 0, kv_fill_target_tokens: 0, label: "i", extra_args: extraArgs }; }

test("adaptive dense provenance matches the PowerShell New-PlanItem metadata contract", () => {
  const row = item("--gpu-layers 28");
  applyAdaptiveCalibrationProvenance(row, { calibrationId: "abc123", calibration: { calibrated: true, predicted_fit_layers: 27, verified_fit_layers: 26, first_spill_layers: 27, probe_count: 3, cache_hit: true, cache_age_hours: 2.5 } });
  assert.equal(row.planning_mode, "adaptive-offload");
  assert.equal(row.calibration_id, "abc123");
  assert.equal(row.verified_fit_layers, 26);
  assert.equal(row.fit_offset, 2);
  assert.equal(row.calibration_cache_hit, true);
});

test("adaptive MoE provenance uses the structural/load-fit n-cpu-moe anchor", () => {
  const row = item("--n-cpu-moe 30", "moe-cpu");
  applyAdaptiveCalibrationProvenance(row, { calibrationId: "moe123", calibration: { calibrated: true, planning_mode: "adaptive-moe", structural_n_cpu_moe: 28, verified_n_cpu_moe: 29, first_spill_n_cpu_moe: 30, probe_count: 4 } });
  assert.equal(row.planning_mode, "adaptive-moe");
  assert.equal(row.verified_n_cpu_moe, 29);
  assert.equal(row.fit_offset, 1);
});

test("adaptive candidate arrays preserve the current calibrated-or-fallback selection", () => {
  assert.deepEqual(adaptivePlacementValues("offload", { calibrated: true, benchmark_layers: [23, 25, 27] }), [23, 25, 27]);
  assert.deepEqual(adaptivePlacementValues("offload", { calibrated: false, benchmark_layers: [23] }), [20, 24, 28, 32, 36]);
  assert.deepEqual(adaptivePlacementValues("moe-cpu", { benchmark_n_cpu_moe: [16, 24, 30] }), [30, 24, 16]);
  assert.deepEqual(
    adaptivePlacementValues("moe-cpu", {
      benchmark_n_cpu_moe: [18, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36],
      first_spill_n_cpu_moe: 25,
    }),
    [36, 35, 34, 33, 32, 31, 30, 29, 28, 27, 26],
  );
});
