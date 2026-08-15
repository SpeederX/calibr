import {
  CONTEXT_CAPACITY_CONTROL_EVAL_TOKENS,
  selectContextCapacityEdge,
  type ContextCapacityRelation,
  type ContextCapacitySelectionKind,
} from "./contextCapacityPolicy.js";
import {
  capacityControlTargetTokens,
  residentContextProfilesForContext,
  type PlanConfig,
  type PlanItem,
  type PlanOptions,
} from "../planning/planCore.js";

export interface ContextCapacityResultRow {
  id: string;
  ok?: boolean | null;
  workload_mode?: string | null;
  configured_context_tokens?: number | null;
  workload_target_tokens?: number | null;
  workload_reused_tokens?: number | null;
  prompt_n?: number | null;
  eval_n?: number | null;
  cuda_buffer_headroom_mib?: number | null;
}

export interface ContextCapacityAnnotation {
  id: string;
  capacity_relation: ContextCapacityRelation;
  capacity_selection_kind: ContextCapacitySelectionKind;
  capacity_selected_source_id: string | null;
}

export interface ContextDiagnosticOutput {
  appended: PlanItem[];
  annotations: ContextCapacityAnnotation[];
  unresolved: Array<{ capacity_sweep_id: string; reason: string }>;
}

export interface ContextDiagnosticInput {
  plan: readonly PlanItem[];
  results: readonly ContextCapacityResultRow[];
  config: PlanConfig;
  workloadSweep?: PlanOptions["workloadSweep"] | null;
  benchmarkScope?: PlanOptions["benchmarkScope"] | string | null;
  deepContextValidation?: boolean;
}

/**
 * Expands the result-aware second pass for dense/context sweeps.
 *
 * Each capacity lane is selected independently (model, placement and KV
 * profile are already encoded in capacity_sweep_id). The selector uses only
 * exact gate validity and signed declared CUDA-buffer headroom. Shared memory
 * and relative throughput never participate.
 */
export function appendContextResidentDiagnostics(
  input: ContextDiagnosticInput,
): ContextDiagnosticOutput {
  if (
    input.workloadSweep !== "kv-cache-fill"
    || (
      input.benchmarkScope !== "load-curves"
      && input.benchmarkScope !== "exhaustive"
    )
  ) {
    return { appended: [], annotations: [], unresolved: [] };
  }

  const resultById = new Map(input.results.map((row) => [row.id, row]));
  const groups = new Map<string, PlanItem[]>();
  for (const item of input.plan) {
    if (
      item.sweep !== "context"
      || item.workload_mode !== "capacity-control"
      || !item.capacity_sweep_id
      || Boolean(item.mmproj_path)
    ) {
      continue;
    }
    const group = groups.get(item.capacity_sweep_id) ?? [];
    group.push(item);
    groups.set(item.capacity_sweep_id, group);
  }

  const appended: PlanItem[] = [];
  const annotations: ContextCapacityAnnotation[] = [];
  const unresolved: ContextDiagnosticOutput["unresolved"] = [];
  const gateTokens = capacityControlTargetTokens();
  const evalTokens = CONTEXT_CAPACITY_CONTROL_EVAL_TOKENS;

  for (const [capacitySweepId, items] of groups) {
    const observed = items.flatMap((item) => {
      const result = resultById.get(item.id);
      return result
        ? [{
            id: item.id,
            ok: result.ok ?? null,
            workload_mode: item.workload_mode,
            configured_context_tokens: item.configured_context_tokens,
            workload_target_tokens: item.workload_target_tokens,
            workload_reused_tokens:
              result.workload_reused_tokens ?? null,
            prompt_n: result.prompt_n ?? null,
            eval_n: result.eval_n ?? null,
            cuda_buffer_headroom_mib:
              result.cuda_buffer_headroom_mib ?? null,
          }]
        : [];
    });
    const selection = selectContextCapacityEdge(observed, {
      expectedPromptTokens: gateTokens,
      expectedEvalTokens: evalTokens,
    });
    const selectedId = selection.selected_edge?.id ?? null;
    const selectionById = new Map(
      selection.controls.map((control) => [control.id, control]),
    );

    for (const item of items) {
      const control = selectionById.get(item.id);
      annotations.push({
        id: item.id,
        capacity_relation: control?.capacity_relation ?? "unknown",
        capacity_selection_kind:
          control?.selection_kind ?? "not-selected",
        capacity_selected_source_id: selectedId,
      });
    }

    if (!selectedId) {
      unresolved.push({
        capacity_sweep_id: capacitySweepId,
        reason: selection.unresolved_reason ?? "edge-unresolved",
      });
      continue;
    }
    const source = items.find((item) => item.id === selectedId);
    if (!source) {
      unresolved.push({
        capacity_sweep_id: capacitySweepId,
        reason: "selected-source-missing-from-plan",
      });
      continue;
    }
    if (!input.deepContextValidation) continue;

    const configuredContext = source.configured_context_tokens ?? 0;
    let previousTarget = 0;
    for (const profile of residentContextProfilesForContext(
      configuredContext,
      input.config,
    )) {
      const target = Math.max(0, Math.trunc(profile.targetTokens ?? 0));
      if (target <= 0) continue;
      const suffix = `resident_context_${target}`;
      const row: PlanItem = {
        ...source,
        id: `${source.id}__${suffix}`,
        workload_id: `kv-cache-fill:resident-context:${target}`,
        label: `${source.label} [resident-context=${target}]`,
        workload_kind: "kv-cache-fill",
        workload_mode: "resident-context",
        workload_target_tokens: target,
        workload_eval_target_tokens: evalTokens,
        workload_start_tokens: previousTarget,
        row_role: "diagnostic",
        diagnostic_source_id: source.id,
        conditional_kind: null,
        conditional_source_id: null,
        capacity_sweep_id: capacitySweepId,
        capacity_selected_source_id: source.id,
        capacity_relation: "within-observed-budget",
        capacity_selection_kind: "selected-edge",
        dynamic_plan_reason: "selected_confident_context_edge",
      };
      delete row.prefill_target_tokens;
      delete row.kv_fill_target_tokens;
      appended.push(row);
      previousTarget = target;
    }
  }

  return { appended, annotations, unresolved };
}
