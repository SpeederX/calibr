// result.* ops <- absorbed from the former resultCoreCli.ts wrapper (its
// internal ResultCoreAction dispatcher was the pattern this whole bridge
// generalizes - see the plan). This module owns the action-dispatch logic;
// it is not the wrapped module itself (resultCore.ts / winnerPolicy.ts stay
// untouched) but the thin-wrapper logic that used to live only in the CLI
// entrypoint. Every op here is a mechanical action = "<name>" shim over
// handleResultCorePayload, which is unchanged from the former CLI wrapper.
import { totalmem } from "node:os";
import {
  aggregateBenchResult,
  buildReportRows,
  deriveResultFields,
  finalizeBenchRun,
  getFailureReason,
  runStats,
  validateGuidedLayer2PolicyInputAgainstRows,
} from "../results/resultCore.js";
import { resolveContextFloor } from "../results/contextFloor.js";
import {
  EVAL_FLOOR_PROFILES,
  evaluateGuidedLayer2Policy,
  evaluateGuidedWinnerPolicy,
  isEvalFloorProfile,
  isGuidedWinnerCategory,
  type GuidedLayer2PolicyInput,
  type GuidedWinnerCandidate,
  type GuidedWinnerCategory,
  type GuidedWinnerPolicyInput,
  type WinnerPolicyResult,
} from "../results/winnerPolicy.js";
import { BridgePayloadError, type OpHandler } from "./contract.js";

export type ResultCoreAction = "aggregate" | "finalize-run" | "derive" | "failure" | "run-stats"
  | "report-fields" | "report-payload" | "guided-winner-policy" | "guided-layer2-policy" | "context-floor";

export interface ResultCorePayload {
  action: ResultCoreAction;
  item?: unknown;
  cfg?: unknown;
  runs?: unknown;
  run?: unknown;
  stderr?: string;
  result?: Record<string, unknown>;
  results?: Array<Record<string, unknown>>;
  vramTotalMib?: number;
  vramBudgetMib?: number;
  vramDriverUsableMib?: number;
  vramBudgetSource?: string;
  sharedConfirmMib?: number;
  session?: unknown;
  recommendationCategory?: string;
  evalFloorProfile?: string;
  guidedWinnerPolicyInput?: GuidedWinnerPolicyInput | null;
  guidedLayer2PolicyInput?: GuidedLayer2PolicyInput | null;
  recommendationSession?: unknown;
  contextFloorPreset?: string | null;
  contextFloorTokens?: number | null;
}

function failure(error: string): Record<string, unknown> {
  return { ok: false, error };
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function recommendationSession(payload: ResultCorePayload): Record<string, string | null> {
  const value = payload.recommendationSession && typeof payload.recommendationSession === "object"
    ? payload.recommendationSession as Record<string, unknown>
    : {};
  const benchSessionId = typeof value.bench_session_id === "string" && value.bench_session_id.trim()
    ? value.bench_session_id.trim()
    : null;
  const benchSessionStartedAt = typeof value.bench_session_started_at === "string" && value.bench_session_started_at.trim()
    ? value.bench_session_started_at.trim()
    : null;
  const session = {
    bench_session_id: benchSessionId,
    bench_session_started_at: benchSessionStartedAt,
  };
  return value.selection_mode === "guided-inventory"
    ? { ...session, selection_mode: "guided-inventory" }
    : session;
}

export function buildGuidedWinnerCandidatesFromRows(
  rows: ReadonlyArray<WinnerPolicyResult>,
): Array<GuidedWinnerCandidate<WinnerPolicyResult>> {
  const grouped = new Map<string, WinnerPolicyResult[]>();
  for (const row of rows) {
    const runConfigId = typeof row.run_config_id === "string" ? row.run_config_id.trim() : "";
    const workloadId = typeof row.workload_id === "string" ? row.workload_id.trim() : "";
    if (!runConfigId || !workloadId) continue;
    grouped.set(runConfigId, [...(grouped.get(runConfigId) ?? []), row]);
  }
  return [...grouped.entries()].map(([runConfigId, linkedRows]) => {
    const rowsByWorkload = new Map<string, WinnerPolicyResult[]>();
    for (const row of linkedRows) {
      const workloadId = String(row.workload_id).trim();
      rowsByWorkload.set(workloadId, [...(rowsByWorkload.get(workloadId) ?? []), row]);
    }
    const baselineRows = rowsByWorkload.get("baseline") ?? [];
    const baseline = baselineRows.length === 1 ? baselineRows[0] : null;
    const metadataRow = baseline ?? linkedRows[0] ?? null;
    const workloads: Record<string, WinnerPolicyResult | null> = {};
    for (const [workloadId, workloadRows] of rowsByWorkload) {
      if (workloadId === "baseline") continue;
      workloads[workloadId] = workloadRows.length === 1 ? workloadRows[0] : null;
    }
    const totalParams = metadataRow?.gguf_total_parameter_count;
    return {
      runConfigId,
      model: typeof metadataRow?.model === "string" ? metadataRow.model : "",
      capabilityTotalParams: typeof totalParams === "number" && Number.isFinite(totalParams) ? totalParams : null,
      capabilitySource: typeof metadataRow?.gguf_total_parameter_count_source === "string"
        ? metadataRow.gguf_total_parameter_count_source
        : null,
      baseline,
      workloads,
    };
  });
}

function latestSessionCandidates(payload: ResultCorePayload): Array<GuidedWinnerCandidate<WinnerPolicyResult>> {
  const session = recommendationSession(payload);
  if (!session.bench_session_id || !session.bench_session_started_at || !Array.isArray(payload.results)) return [];
  const rows = payload.results.filter((value): value is WinnerPolicyResult => {
    if (!value || typeof value !== "object") return false;
    const row = value as Record<string, unknown>;
    return row.bench_session_id === session.bench_session_id
      && row.bench_session_started_at === session.bench_session_started_at;
  });
  return buildGuidedWinnerCandidatesFromRows(rows);
}

function incompleteGuidedPolicyInput(payload: ResultCorePayload): GuidedWinnerPolicyInput | null {
  if (!isGuidedWinnerCategory(payload.recommendationCategory)) return null;
  const profile = isEvalFloorProfile(payload.evalFloorProfile) ? payload.evalFloorProfile : null;
  const floor = profile ? EVAL_FLOOR_PROFILES[profile] : null;
  return {
    category: payload.recommendationCategory,
    constraints: {
      evalFloorTps: floor?.evalFloorTps ?? null,
      evalFloorProfile: profile,
      evalFloorProvenance: floor?.provenance ?? null,
      contextTokens: null,
      contextProvenance: null,
      parallelism: null,
      parallelismProvenance: null,
      requiredWorkloads: [],
      rankingWorkloadId: null,
    },
    candidates: latestSessionCandidates(payload),
  };
}

function reportPolicyDecision(payload: ResultCorePayload): Record<string, unknown> {
  let decision: Record<string, unknown>;
  if (payload.guidedLayer2PolicyInput && typeof payload.guidedLayer2PolicyInput === "object") {
    decision = evaluateGuidedLayer2Policy(payload.guidedLayer2PolicyInput) as unknown as Record<string, unknown>;
  } else if (payload.guidedWinnerPolicyInput && typeof payload.guidedWinnerPolicyInput === "object") {
    decision = evaluateGuidedWinnerPolicy(payload.guidedWinnerPolicyInput) as unknown as Record<string, unknown>;
  } else {
    const incomplete = incompleteGuidedPolicyInput(payload);
    decision = incomplete
      ? evaluateGuidedWinnerPolicy(incomplete) as unknown as Record<string, unknown>
      : {
          status: "not-evaluated",
          reason: "recommendation_not_requested",
          category: null,
          constraints: {
            evalFloorTps: null,
            evalFloorProfile: null,
            evalFloorProvenance: null,
            contextTokens: null,
            contextProvenance: null,
            parallelism: null,
            parallelismProvenance: null,
            requiredWorkloads: [],
            rankingWorkloadId: null,
          },
          constraintErrors: [],
          winner: null,
          candidates: [],
          balancedFrontier: [],
        };
  }
  return { ...decision, session: recommendationSession(payload) };
}

function reportRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function reportString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function reportRowReferenceKey(row: Record<string, unknown>): string | null {
  const id = reportString(row.id);
  if (!id) return null;
  return [
    id,
    reportString(row.bench_session_id),
    reportString(row.bench_session_started_at),
  ].join("\u001f");
}

function isLayer2ReportDecision(policy: Record<string, unknown>): boolean {
  return policy.category === "best-balanced-model"
    && policy.grouping === "capability-class"
    && Array.isArray(policy.groups);
}

function linkedLayer2ReportRows(policy: Record<string, unknown>): Set<string> | null {
  if (!isLayer2ReportDecision(policy)) return null;
  const references = new Set<string>();
  for (const groupValue of policy.groups as unknown[]) {
    const group = reportRecord(groupValue);
    const modelFrontiers = Array.isArray(group?.modelFrontiers) ? group.modelFrontiers : [];
    for (const modelValue of modelFrontiers) {
      const model = reportRecord(modelValue);
      const localDecision = reportRecord(model?.localDecision);
      const candidates = Array.isArray(localDecision?.candidates) ? localDecision.candidates : [];
      for (const candidateValue of candidates) {
        const candidate = reportRecord(candidateValue);
        const inventory = reportRecord(candidate?.candidate);
        const addRow = (value: unknown): void => {
          const row = reportRecord(value);
          if (!row) return;
          const key = reportRowReferenceKey(row);
          if (key) references.add(key);
        };
        addRow(inventory?.baseline);
        const observedWorkloads = Array.isArray(candidate?.workloads) ? candidate.workloads : [];
        for (const workloadValue of observedWorkloads) {
          addRow(reportRecord(workloadValue)?.result);
        }
        const inventoryWorkloads = reportRecord(inventory?.workloads);
        for (const workload of Object.values(inventoryWorkloads ?? {})) addRow(workload);
      }
    }
  }
  return references;
}

export function selectReportV2Rows(
  rows: ReadonlyArray<Record<string, unknown>>,
  policy: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const layer2References = linkedLayer2ReportRows(policy);
  let selected: Array<Record<string, unknown>>;
  if (layer2References) {
    selected = rows.filter((row) => {
      const key = reportRowReferenceKey(row);
      return key !== null && layer2References.has(key);
    });
  } else {
    const session = reportRecord(policy.session) ?? {};
    const sessionId = reportString(session.bench_session_id);
    const startedAt = reportString(session.bench_session_started_at);
    if (sessionId || startedAt) {
      selected = rows.filter((row) =>
        (!sessionId || reportString(row.bench_session_id) === sessionId)
        && (!startedAt || reportString(row.bench_session_started_at) === startedAt));
    } else {
      const starts = rows
        .map((row) => reportString(row.bench_session_started_at))
        .filter(Boolean)
        .sort();
      const latest = starts.at(-1);
      selected = latest
        ? rows.filter((row) => reportString(row.bench_session_started_at) === latest)
        : [...rows];
    }
  }
  return selected.map((row) => {
    const compact = { ...row };
    delete compact.runs;
    delete compact.telemetry;
    return compact;
  });
}

function compactReportV2Value(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactReportV2Value);
  const record = reportRecord(value);
  if (!record) return value;
  const compact: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(record)) {
    if (key === "runs" || key === "telemetry") continue;
    compact[key] = compactReportV2Value(nested);
  }
  return compact;
}

export function compactReportV2Policy(policy: Record<string, unknown>): Record<string, unknown> {
  return compactReportV2Value(policy) as Record<string, unknown>;
}

export function handleResultCorePayload(payload: ResultCorePayload): Record<string, unknown> {
  if (payload.action === "aggregate") {
    if (!payload.item || !payload.cfg || !Array.isArray(payload.runs)) {
      return failure("aggregate requires item, cfg, and runs[]");
    }
    return {
      ok: true,
      result: aggregateBenchResult({
        item: payload.item as never,
        cfg: payload.cfg as never,
        runs: payload.runs as never,
        session: payload.session as never,
      }),
    };
  }
  if (payload.action === "finalize-run") {
    if (!payload.run || !payload.cfg || typeof payload.stderr !== "string") {
      return failure("finalize-run requires run, cfg, and stderr");
    }
    return {
      ok: true,
      result: finalizeBenchRun({
        run: payload.run as never,
        cfg: payload.cfg as never,
        stderr: payload.stderr,
      }),
    };
  }
  if (payload.action === "derive") {
    if (!payload.result) return failure("derive requires result");
    return {
      ok: true,
      result: deriveResultFields(payload.result, payload.vramTotalMib ?? 0, {
        vramBudgetMib: positiveNumber(payload.vramBudgetMib) ?? positiveNumber(payload.vramDriverUsableMib),
      }),
    };
  }
  if (payload.action === "failure") {
    if (!payload.result) return failure("failure requires result");
    return {
      ok: true,
      result: getFailureReason(payload.result, payload.sharedConfirmMib ?? 500),
    };
  }
  if (payload.action === "run-stats") {
    if (!payload.result) return failure("run-stats requires result");
    return {
      ok: true,
      result: runStats(payload.result),
    };
  }
  if (payload.action === "report-fields") {
    if (!Array.isArray(payload.results)) return failure("report-fields requires results[]");
    return {
      ok: true,
      result: buildReportRows(payload.results, payload.vramTotalMib ?? 0, {
        vramBudgetMib: positiveNumber(payload.vramBudgetMib),
        vramDriverUsableMib: positiveNumber(payload.vramDriverUsableMib),
        vramBudgetSource: typeof payload.vramBudgetSource === "string" ? payload.vramBudgetSource : null,
        sharedThresholdMib: positiveNumber(payload.sharedConfirmMib),
      }),
    };
  }
  if (payload.action === "guided-winner-policy") {
    if (!payload.guidedWinnerPolicyInput || typeof payload.guidedWinnerPolicyInput !== "object") {
      return failure("guided-winner-policy requires guidedWinnerPolicyInput");
    }
    return {
      ok: true,
      result: evaluateGuidedWinnerPolicy(payload.guidedWinnerPolicyInput),
    };
  }
  if (payload.action === "guided-layer2-policy") {
    if (!payload.guidedLayer2PolicyInput || typeof payload.guidedLayer2PolicyInput !== "object") {
      return failure("guided-layer2-policy requires guidedLayer2PolicyInput");
    }
    return {
      ok: true,
      result: evaluateGuidedLayer2Policy(payload.guidedLayer2PolicyInput),
    };
  }
  if (payload.action === "context-floor") {
    // Always ok:true - resolveContextFloor never throws and a null
    // resolution (no floor) is a valid, floor-free outcome, not a bridge
    // failure. The caller (PowerShell) decides whether a null result is an
    // error, based on whether it explicitly requested a preset/token count.
    return {
      ok: true,
      result: resolveContextFloor(payload.cfg, payload.contextFloorPreset, payload.contextFloorTokens),
    };
  }
  if (payload.action === "report-payload") {
    if (!Array.isArray(payload.results) || !payload.cfg || typeof payload.cfg !== "object") {
      return failure("report-payload requires results[] and cfg");
    }
    const cfg = structuredClone(payload.cfg as Record<string, unknown>);
    const hardware = cfg.hardware && typeof cfg.hardware === "object"
      ? cfg.hardware as Record<string, unknown>
      : {};
    if (positiveNumber(hardware.system_ram_total_mib) === null) {
      hardware.report_host_ram_total_mib = Math.round(totalmem() / 1024 / 1024);
    }
    cfg.hardware = hardware;
    const rows = buildReportRows(payload.results, payload.vramTotalMib ?? 0, {
      vramBudgetMib: positiveNumber(payload.vramBudgetMib) ?? positiveNumber(hardware.vram_budget_mib),
      vramDriverUsableMib: positiveNumber(payload.vramDriverUsableMib) ?? positiveNumber(hardware.vram_driver_usable_mib),
      vramBudgetSource: typeof payload.vramBudgetSource === "string"
        ? payload.vramBudgetSource
        : typeof hardware.vram_budget_source === "string" ? hardware.vram_budget_source : null,
      sharedThresholdMib: positiveNumber(payload.sharedConfirmMib) ?? positiveNumber((cfg.wddm_detection as Record<string, unknown> | undefined)?.shared_delta_confirm_mib),
    });
    if (payload.guidedLayer2PolicyInput) {
      const validation = validateGuidedLayer2PolicyInputAgainstRows(payload.guidedLayer2PolicyInput, rows);
      if (!validation.ok) {
        return failure(`guided Layer 2 policy input provenance mismatch: ${validation.error}`);
      }
    }
    const policyDecision = reportPolicyDecision(payload);
    return {
      ok: true,
      result: {
        rows,
        cfg,
        policyDecision,
        reportV2Rows: selectReportV2Rows(rows, policyDecision),
        reportV2PolicyDecision: compactReportV2Policy(policyDecision),
      },
    };
  }
  return failure(`unknown action: ${String(payload.action)}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Bridge op registry entries: the "result.<action>" op name carries the
// action that used to be a required field of the CLI payload. The call site
// now sends only the action-specific fields; the action itself comes from
// the op name.
function resultOp(action: ResultCoreAction): OpHandler {
  return (payload: unknown) => {
    if (!isRecord(payload)) {
      throw new BridgePayloadError(`result.${action} requires an object payload`);
    }
    return handleResultCorePayload({ ...payload, action } as ResultCorePayload);
  };
}

export const resultOpsRegistry: Record<string, OpHandler> = {
  "result.aggregate": resultOp("aggregate"),
  "result.finalize-run": resultOp("finalize-run"),
  "result.derive": resultOp("derive"),
  "result.failure": resultOp("failure"),
  "result.run-stats": resultOp("run-stats"),
  "result.report-fields": resultOp("report-fields"),
  "result.report-payload": resultOp("report-payload"),
  "result.guided-winner-policy": resultOp("guided-winner-policy"),
  "result.guided-layer2-policy": resultOp("guided-layer2-policy"),
  "result.context-floor": resultOp("context-floor"),
};
