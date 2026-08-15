export const CONTEXT_CAPACITY_CONTROL_PROMPT_TOKENS = 2_048;
export const CONTEXT_CAPACITY_CONTROL_EVAL_TOKENS = 128;

export type ContextCapacityRelation =
  | "within-observed-budget"
  | "beyond-observed-budget"
  | "unknown"
  | "failed";

export type ContextCapacitySelectionKind =
  | "lower-control"
  | "selected-edge"
  | "first-beyond-budget"
  | "not-selected";

export type ContextCapacityUnresolvedReason =
  | "no-control-rows"
  | "no-valid-capacity-controls"
  | "no-within-observed-budget-control";

export interface ContextCapacityControlRow {
  id: string;
  workload_mode: string | null | undefined;
  configured_context_tokens: number | null | undefined;
  ok: boolean | null | undefined;
  workload_target_tokens: number | null | undefined;
  workload_reused_tokens: number | null | undefined;
  prompt_n: number | null | undefined;
  eval_n: number | null | undefined;
  cuda_buffer_headroom_mib: number | null | undefined;
}

export type ClassifiedContextCapacityControl<
  T extends ContextCapacityControlRow = ContextCapacityControlRow,
> = T & {
  capacity_relation: ContextCapacityRelation;
  selection_kind: ContextCapacitySelectionKind;
};

export interface ContextCapacitySelection<
  T extends ContextCapacityControlRow = ContextCapacityControlRow,
> {
  controls: Array<ClassifiedContextCapacityControl<T>>;
  selected_edge: ClassifiedContextCapacityControl<T> | null;
  first_beyond_budget: ClassifiedContextCapacityControl<T> | null;
  unresolved_reason: ContextCapacityUnresolvedReason | null;
}

function finitePositive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validControlGate(
  row: ContextCapacityControlRow,
  expectedPromptTokens: number,
  expectedEvalTokens: number,
): boolean {
  return (
    row.workload_mode === "capacity-control"
    && row.workload_target_tokens === expectedPromptTokens
    && row.workload_reused_tokens === 0
    && row.prompt_n === expectedPromptTokens
    && row.eval_n === expectedEvalTokens
    && finitePositive(row.configured_context_tokens)
    && typeof row.cuda_buffer_headroom_mib === "number"
    && Number.isFinite(row.cuda_buffer_headroom_mib)
  );
}

export function classifyContextCapacityControl(
  row: ContextCapacityControlRow,
  options: {
    expectedPromptTokens?: number;
    expectedEvalTokens?: number;
  } = {},
): ContextCapacityRelation {
  if (row.ok !== true) return "failed";

  const expectedPromptTokens =
    options.expectedPromptTokens ?? CONTEXT_CAPACITY_CONTROL_PROMPT_TOKENS;
  const expectedEvalTokens =
    options.expectedEvalTokens ?? CONTEXT_CAPACITY_CONTROL_EVAL_TOKENS;
  if (!validControlGate(row, expectedPromptTokens, expectedEvalTokens)) {
    return "unknown";
  }

  return row.cuda_buffer_headroom_mib! >= 0
    ? "within-observed-budget"
    : "beyond-observed-budget";
}

/**
 * Select the largest configured context whose exact control gate completed
 * without exceeding the server-reported CUDA buffer budget. This policy uses
 * only absolute token counts and buffer headroom; shared-memory observations
 * and relative performance thresholds intentionally do not participate.
 */
export function selectContextCapacityEdge<
  T extends ContextCapacityControlRow,
>(
  rows: readonly T[],
  options: {
    expectedPromptTokens?: number;
    expectedEvalTokens?: number;
  } = {},
): ContextCapacitySelection<T> {
  const classified = rows.map((row, inputOrder) => ({
    row,
    inputOrder,
    capacity_relation: classifyContextCapacityControl(row, options),
  }));

  const within = classified
    .filter(({ capacity_relation }) => (
      capacity_relation === "within-observed-budget"
    ))
    .sort((left, right) => (
      right.row.configured_context_tokens!
      - left.row.configured_context_tokens!
      || left.inputOrder - right.inputOrder
    ));
  const selected = within[0] ?? null;

  const allBeyond = classified
    .filter(({ capacity_relation }) => (
      capacity_relation === "beyond-observed-budget"
    ))
    .sort((left, right) => (
      left.row.configured_context_tokens!
      - right.row.configured_context_tokens!
      || left.inputOrder - right.inputOrder
    ));

  const beyondAfterEdge = classified
    .filter(({ row, capacity_relation }) => (
      capacity_relation === "beyond-observed-budget"
      && (
        selected === null
        || row.configured_context_tokens! > selected.row.configured_context_tokens!
      )
    ))
    .sort((left, right) => (
      left.row.configured_context_tokens!
      - right.row.configured_context_tokens!
      || left.inputOrder - right.inputOrder
    ));
  const firstBeyond = beyondAfterEdge[0] ?? allBeyond[0] ?? null;

  const controls = classified.map(({ row, capacity_relation, inputOrder }) => {
    let selectionKind: ContextCapacitySelectionKind = "not-selected";
    if (inputOrder === selected?.inputOrder) {
      selectionKind = "selected-edge";
    } else if (capacity_relation === "within-observed-budget") {
      selectionKind = "lower-control";
    } else if (inputOrder === firstBeyond?.inputOrder) {
      selectionKind = "first-beyond-budget";
    }
    return {
      ...row,
      capacity_relation,
      selection_kind: selectionKind,
    };
  });

  const selectedEdge = selected === null
    ? null
    : controls[selected.inputOrder] ?? null;
  const firstBeyondBudget = firstBeyond === null
    ? null
    : controls[firstBeyond.inputOrder] ?? null;

  let unresolvedReason: ContextCapacityUnresolvedReason | null = null;
  if (selectedEdge === null) {
    if (rows.length === 0) {
      unresolvedReason = "no-control-rows";
    } else if (
      classified.some(({ capacity_relation }) => (
        capacity_relation === "beyond-observed-budget"
      ))
    ) {
      unresolvedReason = "no-within-observed-budget-control";
    } else {
      unresolvedReason = "no-valid-capacity-controls";
    }
  }

  return {
    controls,
    selected_edge: selectedEdge,
    first_beyond_budget: firstBeyondBudget,
    unresolved_reason: unresolvedReason,
  };
}
