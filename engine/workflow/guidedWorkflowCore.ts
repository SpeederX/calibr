import type { GuidedWorkflowOptions } from "./guidedWorkflowArgs.js";

export interface WorkflowSession {
  bench_session_id: string;
  bench_session_started_at: string;
  llama_server_version: string;
}

export interface WorkflowRuntime {
  cfg: Record<string, unknown>;
  llamaServer: string;
  backend: string;
}

export interface WorkflowCatalog {
  rows: readonly unknown[];
}

export interface WorkflowCatalogEntry {
  id: string;
  [key: string]: unknown;
}

export interface PreparedCatalogEntry {
  entry: WorkflowCatalogEntry;
  catalog: WorkflowCatalog;
  /** Opaque state returned to the catalog/retention owner after execution. */
  retentionState?: unknown;
}

export interface WorkflowPlanRow {
  id: string;
  label: string;
  [key: string]: unknown;
}

export interface WorkflowExecution {
  ok: boolean;
  aborted: boolean;
  resultCount: number;
  /** True only when every row supplied to this execution completed successfully. */
  requiredRowsSucceeded?: boolean;
  /** Stage-specific evidence used by the diagnostic selector. */
  evidence?: unknown;
  error?: string;
}

export interface WorkflowPublication {
  reportV2Path?: string | null;
  recommendationPath?: string | null;
  guidedDecisionPath?: string | null;
}

export type GuidedWorkflowEvent =
  | { kind: "message"; message: string }
  | { kind: "phase"; phase: string }
  | { kind: "sample-start"; current: number; total: number; sampleId: string }
  | { kind: "sample-done"; current: number; total: number; sampleId: string; elapsedMs: number }
  | { kind: "report"; path: string };

export interface GuidedWorkflowDeps {
  ensureReady(options: GuidedWorkflowOptions, signal?: AbortSignal): Promise<WorkflowRuntime>;
  createSession(runtime: WorkflowRuntime, options: GuidedWorkflowOptions): Promise<WorkflowSession>;
  loadRerunRow(id: string): Promise<WorkflowPlanRow>;
  discoverLocal(runtime: WorkflowRuntime, options: GuidedWorkflowOptions, signal?: AbortSignal): Promise<WorkflowCatalog>;
  resolveCatalogEntries(runtime: WorkflowRuntime, options: GuidedWorkflowOptions): Promise<readonly WorkflowCatalogEntry[]>;
  prepareCatalogEntry(
    entry: WorkflowCatalogEntry,
    runtime: WorkflowRuntime,
    options: GuidedWorkflowOptions,
    signal?: AbortSignal,
  ): Promise<PreparedCatalogEntry | null>;
  plan(
    catalog: WorkflowCatalog,
    runtime: WorkflowRuntime,
    options: GuidedWorkflowOptions,
    signal?: AbortSignal,
  ): Promise<readonly WorkflowPlanRow[]>;
  execute(
    plan: readonly WorkflowPlanRow[],
    runtime: WorkflowRuntime,
    session: WorkflowSession,
    options: GuidedWorkflowOptions,
    signal?: AbortSignal,
  ): Promise<WorkflowExecution>;
  /**
   * Select the second diagnostic pass. Its active implementation remains the
   * legacy highest-eval anchor until the separate methodology decision is
   * approved; the workflow core does not reinterpret shared-allocation
   * evidence.
   */
  selectDiagnostics(
    plan: readonly WorkflowPlanRow[],
    execution: WorkflowExecution,
    runtime: WorkflowRuntime,
    options: GuidedWorkflowOptions,
  ): Promise<readonly WorkflowPlanRow[]>;
  completeCatalogEntry(
    prepared: PreparedCatalogEntry,
    execution: WorkflowExecution | null,
    runtime: WorkflowRuntime,
    options: GuidedWorkflowOptions,
  ): Promise<void>;
  hasSessionResults(session: WorkflowSession): Promise<boolean>;
  publish(
    runtime: WorkflowRuntime,
    session: WorkflowSession,
    options: GuidedWorkflowOptions,
    signal?: AbortSignal,
  ): Promise<WorkflowPublication>;
  publishExisting(options: GuidedWorkflowOptions, signal?: AbortSignal): Promise<WorkflowPublication>;
  emit?(event: GuidedWorkflowEvent): void;
  nowMs?(): number;
}

export interface GuidedWorkflowOutput {
  status: "completed" | "no-work" | "aborted" | "failed";
  session: WorkflowSession | null;
  publication: WorkflowPublication | null;
  plannedRows: number;
  executedRows: number;
  error?: string;
}

function aborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function abortMessage(signal?: AbortSignal): string {
  const reason = signal?.reason;
  return reason instanceof Error ? reason.message
    : typeof reason === "string" && reason.trim() ? reason
      : "guided workflow aborted";
}

function emit(deps: GuidedWorkflowDeps, event: GuidedWorkflowEvent): void {
  deps.emit?.(event);
}

function output(
  status: GuidedWorkflowOutput["status"],
  session: WorkflowSession | null,
  plannedRows: number,
  executedRows: number,
  publication: WorkflowPublication | null = null,
  error?: string,
): GuidedWorkflowOutput {
  return { status, session, publication, plannedRows, executedRows, ...(error ? { error } : {}) };
}

type DiagnosticPolicy = "off" | "fastest" | "fastest-with-slower-retry" | "all";

function stringField(row: WorkflowPlanRow, key: string): string {
  return typeof row[key] === "string" ? row[key] : "";
}

function targetSelectionSourceId(row: WorkflowPlanRow): string {
  return stringField(row, "target_selection_source_id") || stringField(row, "diagnostic_source_id") || row.id;
}

function targetSelectionRank(row: WorkflowPlanRow): number {
  const value = row.target_selection_rank ?? row.diagnostic_selection_rank;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function targetSelectionPolicy(row: WorkflowPlanRow): string {
  return stringField(row, "limited_placement_target_policy")
    || stringField(row, "diagnostic_selection_policy");
}

function isLimitedDiagnostic(row: WorkflowPlanRow): boolean {
  return stringField(row, "target_selection_kind").startsWith("limited-");
}

function diagnosticPolicy(rows: readonly WorkflowPlanRow[]): DiagnosticPolicy {
  const value = rows.map(targetSelectionPolicy)
    .find((policy): policy is DiagnosticPolicy => (
      policy === "off" || policy === "fastest" || policy === "fastest-with-slower-retry" || policy === "all"
    ));
  return value ?? "off";
}

function diagnosticSourceGroups(rows: readonly WorkflowPlanRow[]): WorkflowPlanRow[][] {
  const ordered = rows.map((row, order) => ({ row, order, rank: targetSelectionRank(row) }))
    .sort((left, right) => left.rank - right.rank || left.order - right.order);
  const grouped = new Map<string, WorkflowPlanRow[]>();
  for (const { row } of ordered) {
    const key = targetSelectionSourceId(row);
    const group = grouped.get(key) ?? [];
    group.push(row);
    grouped.set(key, group);
  }
  return [...grouped.values()];
}

interface DiagnosticExecutionResult {
  executedRows: number;
  aborted: boolean;
  failed: boolean;
  error?: string;
}

/**
 * Execute diagnostic rows without ever combining workload targets from two
 * limited placements. Retry is based on complete source bundles only.
 */
async function executeDiagnostics(
  deps: GuidedWorkflowDeps,
  diagnostics: readonly WorkflowPlanRow[],
  runtime: WorkflowRuntime,
  session: WorkflowSession,
  options: GuidedWorkflowOptions,
  signal?: AbortSignal,
): Promise<DiagnosticExecutionResult> {
  let executedRows = 0;
  const run = async (rows: WorkflowPlanRow[]): Promise<WorkflowExecution | null> => {
    if (!rows.length) return null;
    const execution = await deps.execute(
      rows,
      runtime,
      session,
      options.deepContextValidation ? { ...options, force: true } : options,
      signal,
    );
    executedRows += rows.length;
    return execution;
  };
  const validate = (execution: WorkflowExecution | null): DiagnosticExecutionResult | null => {
    if (!execution) return null;
    if (execution.aborted || aborted(signal)) return {
      executedRows, aborted: true, failed: false, error: execution.error ?? abortMessage(signal),
    };
    if (!execution.ok) return { executedRows, aborted: false, failed: true, error: execution.error };
    return null;
  };

  const safeRows = diagnostics.filter((row) => !isLimitedDiagnostic(row));
  const safeExecution = await run(safeRows);
  const safeResult = validate(safeExecution);
  if (safeResult) return safeResult;

  const limitedRows = diagnostics.filter(isLimitedDiagnostic);
  if (!limitedRows.length) return { executedRows, aborted: false, failed: false };
  const policy = diagnosticPolicy(limitedRows);
  if (policy === "off") return { executedRows, aborted: false, failed: false };

  if (policy !== "fastest-with-slower-retry") {
    const execution = await run(limitedRows);
    return validate(execution) ?? { executedRows, aborted: false, failed: false };
  }

  const byModel = new Map<string, WorkflowPlanRow[]>();
  for (const row of limitedRows) {
    const model = stringField(row, "model_path") || "__missing-model-path__";
    const group = byModel.get(model) ?? [];
    group.push(row);
    byModel.set(model, group);
  }
  for (const modelRows of byModel.values()) {
    for (const bundle of diagnosticSourceGroups(modelRows)) {
      const execution = await run(bundle);
      const result = validate(execution);
      if (result) return result;
      // An omitted/false value is intentionally not considered complete: the
      // host must make row-level success explicit before retries can stop.
      if (execution?.requiredRowsSucceeded === true) break;
    }
  }
  return { executedRows, aborted: false, failed: false };
}

async function publishWhenEligible(
  deps: GuidedWorkflowDeps,
  runtime: WorkflowRuntime,
  session: WorkflowSession,
  options: GuidedWorkflowOptions,
  plannedRows: number,
  executedRows: number,
  signal?: AbortSignal,
): Promise<GuidedWorkflowOutput> {
  if (!await deps.hasSessionResults(session)) {
    emit(deps, { kind: "message", message: "No benchmark results were produced in this run. Final report skipped." });
    return output("no-work", session, plannedRows, executedRows);
  }
  if (options.benchmarkScope === "compare-models") {
    emit(deps, {
      kind: "message",
      message: "[all] compare-models initial check complete; Guided Run will publish the final report after every shortlisted model is validated.",
    });
    return output("completed", session, plannedRows, executedRows);
  }
  const publication = await deps.publish(runtime, session, options, signal);
  const path = publication.reportV2Path ?? publication.guidedDecisionPath;
  if (path) emit(deps, { kind: "report", path });
  return output("completed", session, plannedRows, executedRows, publication);
}

async function executeCatalog(
  deps: GuidedWorkflowDeps,
  runtime: WorkflowRuntime,
  options: GuidedWorkflowOptions,
  entries: readonly WorkflowCatalogEntry[],
  signal?: AbortSignal,
): Promise<GuidedWorkflowOutput> {
  let session: WorkflowSession | null = null;
  let plannedRows = 0;
  let executedRows = 0;
  for (let index = 0; index < entries.length; index++) {
    if (aborted(signal)) return output("aborted", session, plannedRows, executedRows, null, abortMessage(signal));
    const entry = entries[index]!;
    const started = (deps.nowMs ?? Date.now)();
    emit(deps, { kind: "sample-start", current: index + 1, total: entries.length, sampleId: entry.id });
    let prepared: PreparedCatalogEntry | null = null;
    let execution: WorkflowExecution | null = null;
    let stageError: unknown = null;
    try {
      prepared = await deps.prepareCatalogEntry(entry, runtime, options, signal);
      if (aborted(signal)) return output("aborted", session, plannedRows, executedRows, null, abortMessage(signal));
      if (!prepared) continue;
      const plan = await deps.plan(prepared.catalog, runtime, options, signal);
      plannedRows += plan.length;
      if (aborted(signal)) return output("aborted", session, plannedRows, executedRows, null, abortMessage(signal));
      if (plan.length === 0) {
        emit(deps, { kind: "message", message: `Planning produced no runnable configs for ${entry.id}.` });
        continue;
      }
      if (options.dryRun) {
        emit(deps, { kind: "message", message: `Dry run: planned ${plan.length} config(s) for ${entry.id}; benchmark and report publication skipped.` });
        continue;
      }
      session ??= await deps.createSession(runtime, options);
      execution = await deps.execute(plan, runtime, session, options, signal);
      executedRows += plan.length;
      if (execution.aborted || aborted(signal)) {
        return output("aborted", session, plannedRows, executedRows, null, execution.error ?? abortMessage(signal));
      }
      if (!execution.ok) {
        return output("failed", session, plannedRows, executedRows, null, execution.error ?? `benchmark failed for ${entry.id}`);
      }
      if (options.benchmarkScope !== "optimize-model" && options.workloadSweep !== "baseline") {
        const diagnostics = await deps.selectDiagnostics(plan, execution, runtime, options);
        if (diagnostics.length > 0) {
          plannedRows += diagnostics.length;
          const diagnostic = await executeDiagnostics(deps, diagnostics, runtime, session, options, signal);
          executedRows += diagnostic.executedRows;
          if (diagnostic.aborted) return output("aborted", session, plannedRows, executedRows, null, diagnostic.error ?? abortMessage(signal));
          if (diagnostic.failed) return output("failed", session, plannedRows, executedRows, null, diagnostic.error ?? `diagnostic benchmark failed for ${entry.id}`);
        }
      }
    } catch (error) {
      stageError = error;
      throw error;
    } finally {
      if (prepared && !options.dryRun) {
        try {
          await deps.completeCatalogEntry(prepared, execution, runtime, options);
        } catch (error) {
          // A rotation failure must not replace the benchmark's already-known
          // failed/aborted outcome. Successful runs still surface it for repair.
          if (stageError !== null || execution?.aborted || execution?.ok === false || aborted(signal)) {
            const detail = error instanceof Error ? error.message : String(error);
            emit(deps, { kind: "message", message: `Catalog retention cleanup failed after ${entry.id}: ${detail}` });
          } else {
            throw error;
          }
        }
      }
      emit(deps, {
        kind: "sample-done",
        current: index + 1,
        total: entries.length,
        sampleId: entry.id,
        elapsedMs: Math.max(0, (deps.nowMs ?? Date.now)() - started),
      });
    }
  }
  if (options.dryRun) {
    emit(deps, { kind: "message", message: `Dry run complete: ${plannedRows} config(s) planned; no benchmark, result, or report writes were performed.` });
    return output("completed", null, plannedRows, 0);
  }
  if (!session) return output("no-work", null, plannedRows, executedRows);
  return publishWhenEligible(deps, runtime, session, options, plannedRows, executedRows, signal);
}

export async function runGuidedWorkflow(
  options: GuidedWorkflowOptions,
  deps: GuidedWorkflowDeps,
  signal?: AbortSignal,
): Promise<GuidedWorkflowOutput> {
  if (options.command === "report") {
    if (aborted(signal)) return output("aborted", null, 0, 0, null, abortMessage(signal));
    if (options.dryRun) {
      emit(deps, { kind: "message", message: "Dry run: report publication skipped." });
      return output("completed", null, 0, 0);
    }
    const publication = await deps.publishExisting(options, signal);
    const path = publication.reportV2Path ?? publication.guidedDecisionPath;
    if (path) emit(deps, { kind: "report", path });
    return output("completed", null, 0, 0, publication);
  }

  if (aborted(signal)) return output("aborted", null, 0, 0, null, abortMessage(signal));
  const runtime = await deps.ensureReady(options, signal);
  if (aborted(signal)) return output("aborted", null, 0, 0, null, abortMessage(signal));
  if (runtime.backend !== "cuda") {
    return output(
      "failed",
      null,
      0,
      0,
      null,
      `Platform/backend not supported by Guided Run: detected '${runtime.backend || "unknown"}'. Guided Run currently supports NVIDIA CUDA llama.cpp builds.`,
    );
  }

  if (options.command === "rerun") {
    const id = options.rerunId?.trim() ?? "";
    if (!id) return output("failed", null, 0, 0, null, "Node rerun requires one exact result ID.");
    const row = await deps.loadRerunRow(id);
    if (aborted(signal)) return output("aborted", null, 1, 0, null, abortMessage(signal));
    emit(deps, { kind: "message", message: `[rerun] ${row.id} | ${row.label}` });
    if (options.dryRun) {
      emit(deps, { kind: "message", message: "Dry run complete: selected config resolved; benchmark write skipped." });
      return output("completed", null, 1, 0);
    }
    const session = await deps.createSession(runtime, options);
    if (aborted(signal)) return output("aborted", session, 1, 0, null, abortMessage(signal));
    const execution = await deps.execute([row], runtime, session, options, signal);
    if (execution.aborted || aborted(signal)) {
      return output("aborted", session, 1, 1, null, execution.error ?? abortMessage(signal));
    }
    if (!execution.ok) {
      return output("failed", session, 1, 1, null, execution.error ?? `rerun failed for ${id}`);
    }
    return output("completed", session, 1, 1);
  }

  if (options.fetchCatalog) {
    const entries = await deps.resolveCatalogEntries(runtime, options);
    if (aborted(signal)) return output("aborted", null, 0, 0, null, abortMessage(signal));
    if (entries.length === 0) {
      emit(deps, { kind: "message", message: "No catalog entries match the current scope. Nothing to do." });
      return output("no-work", null, 0, 0);
    }
    return executeCatalog(deps, runtime, options, entries, signal);
  }

  const catalog = await deps.discoverLocal(runtime, options, signal);
  if (aborted(signal)) return output("aborted", null, 0, 0, null, abortMessage(signal));
  if (catalog.rows.length === 0) {
    emit(deps, { kind: "message", message: "No local GGUF models found in scan_paths. Nothing to benchmark." });
    return output("no-work", null, 0, 0);
  }
  const plan = await deps.plan(catalog, runtime, options, signal);
  if (aborted(signal)) return output("aborted", null, plan.length, 0, null, abortMessage(signal));
  if (plan.length === 0) {
    emit(deps, { kind: "message", message: "Planning produced no runnable configs. Nothing to benchmark." });
    return output("no-work", null, 0, 0);
  }
  if (options.dryRun) {
    emit(deps, { kind: "message", message: `Dry run complete: ${plan.length} config(s) planned; benchmark and report publication skipped.` });
    return output("completed", null, plan.length, 0);
  }
  const session = await deps.createSession(runtime, options);
  const execution = await deps.execute(plan, runtime, session, options, signal);
  let plannedRows = plan.length;
  let executedRows = plan.length;
  if (execution.aborted || aborted(signal)) {
    return output("aborted", session, plannedRows, executedRows, null, execution.error ?? abortMessage(signal));
  }
  if (!execution.ok) {
    return output("failed", session, plannedRows, executedRows, null, execution.error ?? "benchmark failed");
  }
  if (options.benchmarkScope !== "optimize-model" && options.workloadSweep !== "baseline") {
    const diagnostics = await deps.selectDiagnostics(plan, execution, runtime, options);
    if (diagnostics.length > 0) {
      plannedRows += diagnostics.length;
      const diagnostic = await executeDiagnostics(deps, diagnostics, runtime, session, options, signal);
      executedRows += diagnostic.executedRows;
      if (diagnostic.aborted) return output("aborted", session, plannedRows, executedRows, null, diagnostic.error ?? abortMessage(signal));
      if (diagnostic.failed) return output("failed", session, plannedRows, executedRows, null, diagnostic.error ?? "diagnostic benchmark failed");
    }
  }
  return publishWhenEligible(deps, runtime, session, options, plannedRows, executedRows, signal);
}

/** Existing Ink views can consume these lines without a UI rewrite. */
export function formatGuidedWorkflowEvent(event: GuidedWorkflowEvent): string {
  switch (event.kind) {
    case "message": return event.message;
    case "phase": return `[phase] ${event.phase}`;
    case "sample-start": return `[sample ${event.current}/${event.total}] ${event.sampleId}`;
    case "sample-done": return `[sample-done ${event.current}/${event.total}] ${event.sampleId} elapsed_ms=${Math.trunc(event.elapsedMs)}`;
    case "report": return `Report: ${event.path}`;
  }
}
