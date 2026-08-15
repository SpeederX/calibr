import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyContextCapacityControl,
  selectContextCapacityEdge,
} from "../../dist/engine/bench/contextCapacityPolicy.js";

const control = (
  id,
  configured_context_tokens,
  cuda_buffer_headroom_mib,
  overrides = {},
) => ({
  id,
  workload_mode: "capacity-control",
  configured_context_tokens,
  ok: true,
  workload_target_tokens: 2_048,
  workload_reused_tokens: 0,
  prompt_n: 2_048,
  eval_n: 128,
  cuda_buffer_headroom_mib,
  ...overrides,
});

test("selects the Qwen 65K control and retains 70K as the first observed over-budget point", () => {
  const output = selectContextCapacityEdge([
    control("2k", 2_048, 2_063.7),
    control("32k", 32_768, 1_073.7),
    control("65k", 65_536, 17.7),
    control("70k", 70_000, -180.3),
    control("80k", 80_000, -510.3),
  ]);

  assert.equal(output.selected_edge?.id, "65k");
  assert.equal(output.first_beyond_budget?.id, "70k");
  assert.equal(output.unresolved_reason, null);
  assert.deepEqual(
    output.controls.map((row) => [
      row.id,
      row.capacity_relation,
      row.selection_kind,
    ]),
    [
      ["2k", "within-observed-budget", "lower-control"],
      ["32k", "within-observed-budget", "lower-control"],
      ["65k", "within-observed-budget", "selected-edge"],
      ["70k", "beyond-observed-budget", "first-beyond-budget"],
      ["80k", "beyond-observed-budget", "not-selected"],
    ],
  );
});

test("requires an exact cold 2048-token prompt and 128-token decode gate", () => {
  assert.equal(
    classifyContextCapacityControl(control("failed", 65_536, 10, { ok: false })),
    "failed",
  );
  for (const row of [
    control("mode", 65_536, 10, { workload_mode: "resident-curve" }),
    control("target", 65_536, 10, { workload_target_tokens: 2_047 }),
    control("reuse", 65_536, 10, { workload_reused_tokens: 1 }),
    control("prompt", 65_536, 10, { prompt_n: 2_047 }),
    control("eval", 65_536, 10, { eval_n: 127 }),
    control("headroom", 65_536, Number.NaN),
  ]) {
    assert.equal(classifyContextCapacityControl(row), "unknown", row.id);
  }
});

test("shared-memory-like fields cannot change capacity classification or selection", () => {
  const baseRows = [
    control("65k", 65_536, 17.7),
    control("70k", 70_000, -180.3),
  ];
  const withSharedNoise = baseRows.map((row, index) => ({
    ...row,
    shared_peak_mib: index === 0 ? 32_000 : 0,
    shared_allocation_mib: index === 0 ? 64_000 : 1,
  }));

  const project = (output) => ({
    selected: output.selected_edge?.id,
    firstBeyond: output.first_beyond_budget?.id,
    rows: output.controls.map((row) => ({
      id: row.id,
      relation: row.capacity_relation,
      selection: row.selection_kind,
    })),
  });

  assert.deepEqual(
    project(selectContextCapacityEdge(withSharedNoise)),
    project(selectContextCapacityEdge(baseRows)),
  );
});

test("returns an explicit unresolved reason when no observed-budget edge exists", () => {
  const beyondOnly = selectContextCapacityEdge([
    control("70k", 70_000, -180.3),
  ]);
  assert.equal(beyondOnly.selected_edge, null);
  assert.equal(
    beyondOnly.unresolved_reason,
    "no-within-observed-budget-control",
  );
  assert.equal(
    beyondOnly.controls[0]?.selection_kind,
    "first-beyond-budget",
  );

  const unknownOnly = selectContextCapacityEdge([
    control("invalid", 65_536, 17.7, { prompt_n: 1_024 }),
  ]);
  assert.equal(unknownOnly.selected_edge, null);
  assert.equal(unknownOnly.unresolved_reason, "no-valid-capacity-controls");

  const empty = selectContextCapacityEdge([]);
  assert.equal(empty.unresolved_reason, "no-control-rows");
});
