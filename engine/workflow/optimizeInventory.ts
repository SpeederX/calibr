import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import {
  optimizeModelTargetFingerprint,
  type BenchItem,
} from "../results/resultCore.js";
import { resolveContextFloor } from "../results/contextFloor.js";
import {
  EVAL_FLOOR_PROFILES,
  isEvalFloorProfile,
  type EvalFloorProfile,
  type GuidedWinnerCandidate,
  type GuidedWinnerConstraints,
  type GuidedWinnerPolicyInput,
  type WinnerPolicyResult,
} from "../results/winnerPolicy.js";

export type OptimizeInventoryStatus = "planned" | "observed" | "failed" | "skipped" | "not-applicable";

export interface OptimizeInventoryEntry {
  id: string;
  run_config_id: string;
  workload_id: string;
  model: string;
  variant: string;
  model_path: string;
  sweep: string;
  placement_kv_profile: string;
  extra_args: string;
  conditional_kind: string | null;
  conditional_source_id: string | null;
  status: OptimizeInventoryStatus;
  status_reason: string | null;
  result_path: string;
}

export interface OptimizeModelInventory {
  /** v2 is historical split-workload coverage; v3 is canonical KV cache fill. */
  schema_version: 2 | 3;
  benchmark_scope: "optimize-model";
  bench_session_id: string;
  bench_session_started_at: string;
  llama_server_version: string;
  target_fingerprint: string;
  invariants: {
    single_model_path: true;
    same_target_per_placement: true;
    fresh_execution: true;
    full_placement_curve: true;
    q4_rescue_conditional: true;
  };
  policy_contract: {
    category: string;
    constraints: GuidedWinnerConstraints;
  };
  entries: OptimizeInventoryEntry[];
  summary: OptimizeInventorySummary | null;
}

export interface OptimizeInventorySummary {
  total: number;
  planned: number;
  observed: number;
  failed: number;
  skipped: number;
  not_applicable: number;
}

export interface InitializeOptimizeInventoryOptions {
  items: BenchItem[];
  inventoryPath: string;
  config: unknown;
  benchSessionId: string;
  benchSessionStartedAt: string;
  llamaServerVersion: string;
  recommendationCategory: string;
  evalFloorProfile: EvalFloorProfile;
  contextFloorPreset?: string | null;
  contextFloorTokens?: number | null;
}

export class OptimizeInventoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OptimizeInventoryError";
  }
}

function text(value: unknown): string { return String(value ?? ""); }
function integer(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0; }
function nonEmpty(value: unknown): string | null { return typeof value === "string" && value.trim() ? value.trim() : null; }

function targetWorkloadId(item: BenchItem): string {
  return `kv-cache-fill:${integer(item.target_tokens)}`;
}

function persistSummary(inventory: OptimizeModelInventory): void {
  const counts: Record<OptimizeInventoryStatus, number> = {
    planned: 0, observed: 0, failed: 0, skipped: 0, "not-applicable": 0,
  };
  for (const entry of inventory.entries) counts[entry.status]++;
  inventory.summary = {
    total: inventory.entries.length,
    planned: counts.planned,
    observed: counts.observed,
    failed: counts.failed,
    skipped: counts.skipped,
    not_applicable: counts["not-applicable"],
  };
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Build and persist the exact optimize-model coverage inventory used by guided winner evaluation. */
export async function initializeOptimizeModelInventory(
  options: InitializeOptimizeInventoryOptions,
): Promise<OptimizeModelInventory> {
  const rows = options.items;
  if (!rows.length) throw new OptimizeInventoryError("optimize-model inventory cannot be initialized from an empty plan");
  if (rows.some((row) => row.benchmark_scope !== "optimize-model")) {
    throw new OptimizeInventoryError("optimize-model inventory cannot mix rows from another benchmark scope");
  }
  const targets = new Set(rows.map((row) => row.model_path ? `${row.model_path}\0${text(row.variant)}` : "").filter(Boolean));
  if (targets.size !== 1) {
    throw new OptimizeInventoryError(`optimize-model inventory requires exactly one model_path/variant; resolved ${targets.size}`);
  }
  if (!options.recommendationCategory || !options.evalFloorProfile) {
    throw new OptimizeInventoryError("optimize-model requires an explicit recommendation category and eval floor profile");
  }
  if (!isEvalFloorProfile(options.evalFloorProfile)) {
    throw new OptimizeInventoryError(`Unknown eval floor profile: ${options.evalFloorProfile}`);
  }
  if (options.contextFloorPreset && (options.contextFloorTokens ?? 0) > 0) {
    throw new OptimizeInventoryError("Specify either -ContextFloor or -ContextFloorTokens, not both.");
  }

  const fingerprint = optimizeModelTargetFingerprint(rows[0]!, options.recommendationCategory, options.evalFloorProfile);
  if (rows.some((row) => optimizeModelTargetFingerprint(row, options.recommendationCategory, options.evalFloorProfile) !== fingerprint)) {
    throw new OptimizeInventoryError("optimize-model plan rows do not share one canonical target policy");
  }
  if (rows.some((row) => row.target_workload_kind !== "kv-cache-fill")) {
    throw new OptimizeInventoryError("optimize-model plan rows must use the canonical kv-cache-fill target");
  }
  const rankingTargetId = targetWorkloadId(rows[0]!);
  const byRunConfig = new Map<string, BenchItem[]>();
  for (const row of rows) {
    const key = text(row.run_config_id);
    const group = byRunConfig.get(key) ?? [];
    group.push(row);
    byRunConfig.set(key, group);
  }
  for (const [runConfigId, group] of byRunConfig) {
    const workloadIds = new Set(group.map((row) => text(row.workload_id)));
    if (group.length !== 2 || workloadIds.size !== 2 || !workloadIds.has("baseline")
      || !workloadIds.has(rankingTargetId)) {
      throw new OptimizeInventoryError(`optimize-model placement '${runConfigId}' must contain exactly one baseline and one KV cache fill target workload`);
    }
  }
  const resolvedFloor = resolveContextFloor(options.config, options.contextFloorPreset, options.contextFloorTokens ?? null);
  if (!resolvedFloor && (options.contextFloorPreset || (options.contextFloorTokens ?? 0) > 0)) {
    throw new OptimizeInventoryError("Unable to resolve the requested optimize-model context floor");
  }
  const first = rows[0]!;
  const constraints: GuidedWinnerConstraints = {
    evalFloorTps: EVAL_FLOOR_PROFILES[options.evalFloorProfile].evalFloorTps,
    evalFloorProfile: options.evalFloorProfile,
    evalFloorProvenance: "maintainer-approved-v1-absolute-constraint",
    contextTokens: integer(first.target_context_tokens),
    contextProvenance: text(first.target_context_provenance),
    parallelism: integer(first.target_parallelism),
    parallelismProvenance: text(first.target_parallelism_provenance),
    requiredWorkloads: [{
      id: rankingTargetId,
      kind: "kv-cache-fill",
      targetTokens: integer(first.target_tokens),
      provenance: text(first.target_tokens_provenance),
      minimumObservedTokens: integer(first.target_minimum_observed_tokens),
      minimumObservedTokensProvenance: text(first.target_minimum_observed_tokens_provenance),
    }],
    rankingWorkloadId: rankingTargetId,
    resourceConstraints: [],
    contextFloorTokens: resolvedFloor?.tokens ?? null,
    contextFloorProvenance: resolvedFloor?.provenance ?? null,
  };
  const inventory: OptimizeModelInventory = {
    schema_version: 3,
    benchmark_scope: "optimize-model",
    bench_session_id: options.benchSessionId,
    bench_session_started_at: options.benchSessionStartedAt,
    llama_server_version: options.llamaServerVersion,
    target_fingerprint: fingerprint,
    invariants: {
      single_model_path: true, same_target_per_placement: true, fresh_execution: true,
      full_placement_curve: true, q4_rescue_conditional: true,
    },
    policy_contract: { category: options.recommendationCategory, constraints },
    entries: rows.map((row) => ({
      id: text(row.id), run_config_id: text(row.run_config_id), workload_id: text(row.workload_id),
      model: text(row.model), variant: text(row.variant), model_path: text(row.model_path),
      sweep: text(row.sweep), placement_kv_profile: text(row.placement_kv_profile), extra_args: text(row.extra_args),
      conditional_kind: nonEmpty(row.conditional_kind), conditional_source_id: nonEmpty(row.conditional_source_id),
      status: "planned", status_reason: null, result_path: `runs/${text(row.id)}.json`,
    })),
    summary: null,
  };
  persistSummary(inventory);
  await atomicWrite(options.inventoryPath, inventory);
  return inventory;
}

/** Update one inventory entry and atomically persist its revised coverage accounting. */
export async function setOptimizeModelInventoryStatus(
  inventoryPath: string,
  id: string,
  status: OptimizeInventoryStatus,
  reason = "",
): Promise<OptimizeModelInventory> {
  const inventory = await readOptimizeModelInventory(inventoryPath);
  if (inventory.schema_version !== 3) {
    throw new OptimizeInventoryError(
      "legacy optimize-model inventory is read-only and cannot be resumed",
    );
  }
  const matches = inventory.entries.filter((entry) => entry.id === id);
  if (matches.length !== 1) throw new OptimizeInventoryError(`optimize-model inventory entry '${id}' is missing or duplicated`);
  matches[0]!.status = status;
  matches[0]!.status_reason = reason || null;
  persistSummary(inventory);
  await atomicWrite(inventoryPath, inventory);
  return inventory;
}

export async function readOptimizeModelInventory(inventoryPath: string): Promise<OptimizeModelInventory> {
  let value: unknown;
  try { value = JSON.parse((await readFile(inventoryPath, "utf8")).replace(/^\uFEFF/, "")); }
  catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new OptimizeInventoryError(`optimize-model inventory is missing or malformed: ${message}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OptimizeInventoryError("optimize-model inventory is malformed");
  const migrated = migrateOptimizeModelInventory(value as Record<string, unknown>);
  if (migrated.changed) await atomicWrite(inventoryPath, migrated.inventory);
  return migrated.inventory;
}

/**
 * Preserve historical v2 semantics as-is. The only write-back migration is
 * the established v1 path fix; old inventories are never relabelled as v3.
 */
export function migrateOptimizeModelInventory(value: Record<string, unknown>): { inventory: OptimizeModelInventory; changed: boolean } {
  const version = value.schema_version;
  if (version === 2 || version === 3) {
    return { inventory: value as unknown as OptimizeModelInventory, changed: false };
  }
  if (version !== 1 || !Array.isArray(value.entries)) throw new OptimizeInventoryError("optimize-model inventory has an unsupported schema version");
  const entries = value.entries.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new OptimizeInventoryError("optimize-model inventory entry is malformed");
    const row = entry as Record<string, unknown>;
    const resultPath = typeof row.result_path === "string" ? row.result_path.replaceAll("\\", "/") : "";
    if (!resultPath.startsWith("results/") || resultPath.slice("results/".length).includes("..")) {
      throw new OptimizeInventoryError("optimize-model inventory v1 result path is malformed");
    }
    return { ...row, result_path: `runs/${resultPath.slice("results/".length)}` } as OptimizeInventoryEntry;
  });
  return { inventory: { ...(value as Omit<OptimizeModelInventory, "schema_version" | "entries">), schema_version: 2, entries }, changed: true };
}

function resultPathWithinResultsRoot(resultsRoot: string, relativePath: string): string {
  const absoluteResultsRoot = resolve(resultsRoot);
  const path = resolve(absoluteResultsRoot, relativePath.replaceAll("/", sep));
  if (path !== absoluteResultsRoot && !path.startsWith(`${absoluteResultsRoot}${sep}`)) {
    throw new OptimizeInventoryError("optimize-model inventory result path escapes the results root");
  }
  return path;
}

function statusMapValue(status: OptimizeInventoryStatus): "observed" | "failed" | "planned" | "skipped" {
  return status === "not-applicable" ? "skipped" : status;
}

/**
 * Construct a guided-winner input strictly from a single inventory session.
 * Stale, substituted, or missing result files cannot become candidate evidence.
 */
export async function getOptimizeModelGuidedWinnerPolicyInput(
  inventoryPath: string,
  resultsRoot: string,
  expectedBenchSessionId: string,
): Promise<GuidedWinnerPolicyInput> {
  const inventory = await readOptimizeModelInventory(inventoryPath);
  if (inventory.schema_version !== 3) {
    throw new OptimizeInventoryError(
      "legacy optimize-model inventory is read-only and cannot authorize a current winner",
    );
  }
  if (!expectedBenchSessionId || inventory.bench_session_id !== expectedBenchSessionId) {
    throw new OptimizeInventoryError("optimize-model inventory does not match the active benchmark session");
  }
  const candidates: GuidedWinnerCandidate[] = [];
  const groups = new Map<string, OptimizeInventoryEntry[]>();
  for (const entry of inventory.entries) {
    const group = groups.get(entry.run_config_id) ?? [];
    group.push(entry);
    groups.set(entry.run_config_id, group);
  }
  for (const [runConfigId, entries] of groups) {
    const targetEntries = entries.filter((entry) => entry.workload_id !== "baseline");
    // The complete baseline curve remains in the inventory, but placements
    // deliberately not promoted by the limited-placement policy are not
    // winner candidates. Their target rows are explicitly not applicable.
    if (targetEntries.length > 0
      && targetEntries.every((entry) => entry.status === "not-applicable")) {
      continue;
    }
    const active = entries.filter((entry) => entry.status !== "not-applicable");
    if (!active.length) continue;
    const resultByWorkload = new Map<string, WinnerPolicyResult>();
    const inventoryStatusByWorkload: Record<string, "observed" | "failed" | "planned" | "skipped" | "missing"> = {};
    for (const entry of active) {
      const workloadId = entry.workload_id;
      inventoryStatusByWorkload[workloadId] = statusMapValue(entry.status);
      if (entry.status !== "observed" && entry.status !== "failed") continue;
      let raw: unknown;
      try { raw = JSON.parse((await readFile(resultPathWithinResultsRoot(resultsRoot, entry.result_path), "utf8")).replace(/^\uFEFF/, "")); }
      catch (error: unknown) {
        if (typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          inventoryStatusByWorkload[workloadId] = "missing";
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new OptimizeInventoryError(`optimize-model result '${entry.id}' is malformed or unreadable: ${message}`);
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OptimizeInventoryError(`optimize-model result '${entry.id}' must contain a JSON object`);
      const result = raw as WinnerPolicyResult;
      if (text(result.bench_session_id) !== expectedBenchSessionId || text(result.bench_session_started_at) !== inventory.bench_session_started_at) {
        throw new OptimizeInventoryError(`optimize-model result '${entry.id}' does not belong to the inventory session`);
      }
      for (const field of ["id", "run_config_id", "workload_id", "model", "variant", "model_path"] as const) {
        if (!text(result[field]) || text(result[field]) !== entry[field]) {
          throw new OptimizeInventoryError(`optimize-model result '${entry.id}' has mismatched ${field}`);
        }
      }
      const calculatedFingerprint = optimizeModelTargetFingerprint(result as BenchItem, inventory.policy_contract.category, text(inventory.policy_contract.constraints.evalFloorProfile));
      if (!result.target_fingerprint || result.target_fingerprint !== inventory.target_fingerprint || calculatedFingerprint !== inventory.target_fingerprint) {
        throw new OptimizeInventoryError(`optimize-model result '${entry.id}' does not match the inventory target fingerprint`);
      }
      if (inventory.llama_server_version && text(result.llama_server_version) !== inventory.llama_server_version) {
        throw new OptimizeInventoryError(`optimize-model result '${entry.id}' does not match the inventory llama.cpp build`);
      }
      resultByWorkload.set(workloadId, result);
    }
    for (const workloadId of ["baseline", ...inventory.policy_contract.constraints.requiredWorkloads.map((workload) => workload.id)]) {
      if (!(workloadId in inventoryStatusByWorkload)) inventoryStatusByWorkload[workloadId] = "missing";
    }
    const baseline = resultByWorkload.get("baseline") ?? null;
    const metadata = baseline ?? resultByWorkload.values().next().value as WinnerPolicyResult | undefined;
    const workloads: Record<string, WinnerPolicyResult | null> = {};
    for (const entry of active) if (entry.workload_id !== "baseline") workloads[entry.workload_id] = resultByWorkload.get(entry.workload_id) ?? null;
    candidates.push({
      runConfigId,
      model: metadata ? text(metadata.model) : active[0]!.model,
      capabilityTotalParams: metadata && typeof metadata.gguf_total_parameter_count === "number" ? metadata.gguf_total_parameter_count : null,
      capabilitySource: metadata ? text(metadata.gguf_total_parameter_count_source) || null : null,
      baseline,
      workloads,
      inventoryStatusByWorkload,
    });
  }
  return { category: inventory.policy_contract.category as GuidedWinnerPolicyInput["category"], constraints: inventory.policy_contract.constraints, candidates };
}
