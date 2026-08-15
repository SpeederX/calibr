// Production composition for the Node Guided Run workflow.  The core owns
// control flow; this host owns filesystem/network/process boundaries and makes
// every still-unported dependency explicit rather than falling back to PS.
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { discoverLocalCatalog, writeCatalogAtomically } from "../discover/localDiscovery.js";
import { planAndWriteArtifact, planAndWriteLiveAdaptiveArtifact } from "../planning/planArtifact.js";
import type { LiveAdaptivePlannerRuntime } from "../planning/liveAdaptivePlanner.js";
import { createLiveAdaptivePlannerRuntime } from "../planning/liveAdaptivePlannerRuntime.js";
import type { CatalogEntry, PlanConfig, PlanItem, PlanMeta, PlanOptions, Preset } from "../planning/planCore.js";
import { runBenchCampaign, type BenchCampaignOutput } from "../bench/benchCampaign.js";
import { CampaignResultStore, type StoredBenchResult } from "../bench/campaignStore.js";
import { inspectLlamaServer } from "../bench/llamaCompatibility.js";
import { stopActiveBenchServers } from "../bench/benchCoordinator.js";
import { appendMoeWorkloadDiagnostics } from "../bench/moeDiagnostics.js";
import { appendContextResidentDiagnostics } from "../bench/contextDiagnostics.js";
import { selectLimitedPlacementTargets } from "../bench/limitedPlacementTargets.js";
import { stopActiveLoadProbeServers } from "../planning/offloadProbe.js";
import { setupLlamaServer } from "../setup/llamaSetup.js";
import { hydrateHardwareConfig } from "../setup/hardwareDetection.js";
import { inferRowRole } from "../rowRole.js";
import {
  availableLlamaBackends,
  detectLlamaBackends,
  llamaBackendWarnings,
  selectedLlamaBackend,
} from "../setup/llamaBackends.js";
import { createNodeCatalogGuidedRunAdapter } from "../catalog/guidedRunAdapter.js";
import {
  publishReport,
  refreshPublishedReportV2,
  type ReportPublication,
} from "../results/reportPublisher.js";
import { readModelCatalog, readPresetCatalog } from "../catalog/catalogData.js";
import { loadConfig, readConfigJson } from "../bootstrap/config.js";
import {
  CALIBR_CACHE_DIR, CALIBR_STATE_DIR, CALIBR_DEFAULT_CFG, CALIBR_LOGS_DIR,
  CALIBR_LOCAL_CFG, runtimePaths,
} from "../bootstrap/paths.js";
import {
  getOptimizeModelGuidedWinnerPolicyInput,
  initializeOptimizeModelInventory,
  setOptimizeModelInventoryStatus,
} from "./optimizeInventory.js";
import type { GuidedWorkflowOptions } from "./guidedWorkflowArgs.js";
import {
  runGuidedWorkflow, type GuidedWorkflowDeps, type GuidedWorkflowEvent,
  type GuidedWorkflowOutput, type WorkflowCatalog,
  type WorkflowExecution, type WorkflowPlanRow, type WorkflowRuntime, type WorkflowSession,
} from "./guidedWorkflowCore.js";

export interface GuidedWorkflowHostPaths {
  stateDir: string;
  cacheDir: string;
  catalogPath: string;
  planPath: string;
  /** Results root containing runs/, current/, and decisions/. */
  resultsDir: string;
  logsDir: string;
  inventoryPath: string;
}

export interface GuidedWorkflowHostEffects {
  loadConfig?(): Record<string, unknown>;
  modelsCatalog?(): CatalogEntry[];
  presets?(): Record<string, Preset>;
  /** Test/embedding seams; production uses Node discovery and planner modules. */
  discoverLocal?(runtime: WorkflowRuntime, options: GuidedWorkflowOptions): Promise<WorkflowCatalog>;
  plan?(catalog: WorkflowCatalog, runtime: WorkflowRuntime, options: GuidedWorkflowOptions): Promise<readonly WorkflowPlanRow[]>;
  loadRerunRow?(id: string): Promise<WorkflowPlanRow>;
  ensureReady?(options: GuidedWorkflowOptions, signal?: AbortSignal): Promise<WorkflowRuntime>;
  hasSessionResults?(session: WorkflowSession): Promise<boolean>;
  publish?(runtime: WorkflowRuntime, session: WorkflowSession, options: GuidedWorkflowOptions): Promise<ReportPublication>;
  /** Required only when the existing adaptive calibration path is enabled. */
  liveAdaptiveRuntime?(runtime: WorkflowRuntime, cfg: PlanConfig): LiveAdaptivePlannerRuntime | null;
  /** Catalog download/intake/rotation owner. It must not call PowerShell. */
  catalog?: Pick<GuidedWorkflowDeps, "resolveCatalogEntries" | "prepareCatalogEntry" | "completeCatalogEntry">;
  /** Test/embedding seam; production falls through to runBenchCampaign. */
  executeCampaign?(
    plan: readonly PlanItem[], runtime: WorkflowRuntime, session: WorkflowSession,
    options: GuidedWorkflowOptions, signal?: AbortSignal,
  ): Promise<BenchCampaignOutput>;
  emitRawLine?(line: string): void;
  now?(): Date;
}

export interface GuidedWorkflowHostOptions {
  paths?: Partial<GuidedWorkflowHostPaths>;
  effects?: GuidedWorkflowHostEffects;
}

export class GuidedWorkflowHostError extends Error {
  constructor(message: string) { super(message); this.name = "GuidedWorkflowHostError"; }
}

function paths(input: Partial<GuidedWorkflowHostPaths> = {}): GuidedWorkflowHostPaths {
  const stateDir = input.stateDir ?? CALIBR_STATE_DIR;
  return {
    stateDir,
    cacheDir: input.cacheDir ?? CALIBR_CACHE_DIR,
    catalogPath: input.catalogPath ?? join(stateDir, "catalog.json"),
    planPath: input.planPath ?? join(stateDir, "plan.json"),
    resultsDir: input.resultsDir ?? runtimePaths.results,
    logsDir: input.logsDir ?? CALIBR_LOGS_DIR,
    inventoryPath: input.inventoryPath ?? join(stateDir, "optimize-model-inventory.json"),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function rerunText(
  row: StoredBenchResult,
  key: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = row[key];
  if (typeof value !== "string" || (!options.allowEmpty && !value.trim())) {
    throw new GuidedWorkflowHostError(
      `Stored result '${String(row.id ?? "")}' cannot be rerun: ${key} is missing.`,
    );
  }
  return value;
}

function rerunRow(id: string, stored: StoredBenchResult): WorkflowPlanRow {
  if (stored.id !== id) {
    throw new GuidedWorkflowHostError(
      `Stored result identity mismatch: requested '${id}', found '${String(stored.id ?? "")}'.`,
    );
  }
  const storedWorkloadKind = typeof stored.workload_kind === "string"
    ? stored.workload_kind.trim()
    : "";
  // Results that predate workload_kind are baseline rows. Historical
  // prefill/kv-fill rows stay readable in reports but cannot be rerun as the
  // schema-v15 workload because their request/cache semantics differ.
  const workloadKind = storedWorkloadKind || "baseline";
  if (workloadKind === "prefill" || workloadKind === "kv-fill" || workloadKind === "kv_fill") {
    throw new GuidedWorkflowHostError(
      `Stored result '${id}' cannot be rerun: legacy workload '${workloadKind}' is read-only.`,
    );
  }
  if (workloadKind !== "baseline" && workloadKind !== "kv-cache-fill") {
    throw new GuidedWorkflowHostError(
      `Stored result '${id}' cannot be rerun: unsupported workload_kind '${workloadKind}'.`,
    );
  }
  const workloadTarget = Number(stored.workload_target_tokens ?? 0);
  if (
    workloadKind === "kv-cache-fill"
    && (!Number.isFinite(workloadTarget) || workloadTarget <= 0)
  ) {
    throw new GuidedWorkflowHostError(
      `Stored result '${id}' cannot be rerun: KV cache fill target is missing.`,
    );
  }

  const model = rerunText(stored, "model");
  return {
    ...stored,
    id,
    run_config_id: typeof stored.run_config_id === "string" && stored.run_config_id.trim()
      ? stored.run_config_id
      : id,
    workload_id: typeof stored.workload_id === "string" && stored.workload_id.trim()
      ? stored.workload_id
      : workloadKind,
    label: rerunText(stored, "label"),
    model,
    variant: rerunText(stored, "variant"),
    series: typeof stored.series === "string" && stored.series.trim() ? stored.series : model,
    sweep: typeof stored.sweep === "string" && stored.sweep.trim() ? stored.sweep : "context",
    level: typeof stored.level === "string" ? stored.level : null,
    workload_kind: workloadKind,
    row_role: inferRowRole({ ...stored, workload_kind: workloadKind }),
    model_path: rerunText(stored, "model_path"),
    mmproj_path: typeof stored.mmproj_path === "string" && stored.mmproj_path.trim()
      ? stored.mmproj_path
      : null,
    extra_args: rerunText(stored, "extra_args", { allowEmpty: true }),
    workload_target_tokens: Math.max(0, Math.trunc(workloadTarget)),
  };
}

function selectedScanPaths(cfg: Record<string, unknown>, options: GuidedWorkflowOptions): string[] {
  return options.scanPaths.length ? options.scanPaths : Array.isArray(cfg.scan_paths)
    ? cfg.scan_paths.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}

function plannerOptions(options: GuidedWorkflowOptions): PlanOptions {
  const target = {
    contextTokens: options.target.contextTokens,
    contextProvenance: options.target.contextProvenance,
    parallelism: options.target.parallelism,
    parallelismProvenance: options.target.parallelismProvenance,
    workloadKind: options.target.workloadKind ?? "kv-cache-fill",
    targetTokens: options.target.tokens,
    targetTokensProvenance: options.target.tokensProvenance,
    minimumObservedTokens: options.target.minimumObservedTokens,
    minimumObservedTokensProvenance: options.target.minimumObservedTokensProvenance,
    primaryKvProfile: options.target.primaryKvProfile ?? "f16",
    primaryKvProfileProvenance: options.target.primaryKvProfileProvenance,
  };
  return {
    model: options.model ?? undefined,
    modelPath: options.modelPath ?? undefined,
    modelPaths: options.modelPaths,
    contextSizes: options.contextSizes,
    benchmarkScope: options.benchmarkScope,
    workloadSweep: options.workloadSweep,
    preset: options.preset ?? undefined,
    optimizeTarget: options.benchmarkScope === "optimize-model" ? target : undefined,
    compareTarget: options.benchmarkScope === "compare-models" ? target : undefined,
    limitedPlacementTargetPolicy: options.limitedPlacementTargets,
  } as PlanOptions;
}

function sessionConfig(
  base: Record<string, unknown>,
  options: GuidedWorkflowOptions,
): Record<string, unknown> {
  const result = { ...base };
  if (options.scanPaths.length) result.scan_paths = [...options.scanPaths];
  if (options.excludePatterns.length) {
    const configured = Array.isArray(base.exclude_patterns)
      ? base.exclude_patterns.filter((value): value is string => typeof value === "string")
      : [];
    result.exclude_patterns = [...configured, ...options.excludePatterns];
  }
  if (options.vramUsageWarningPct >= 0) {
    result.preferences = {
      ...asRecord(base.preferences),
      vram_usage_warning_pct: Math.max(0, Math.min(100, Math.trunc(options.vramUsageWarningPct))),
    };
  }
  return result;
}

function session(version: string, now: Date): WorkflowSession {
  return {
    bench_session_id: Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join(""),
    bench_session_started_at: now.toISOString(),
    llama_server_version: version,
  };
}

function merge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [key, value] of Object.entries(over)) {
    out[key] = value && typeof value === "object" && !Array.isArray(value) && asRecord(base[key])
      ? merge(asRecord(base[key]), asRecord(value)) : value;
  }
  return out;
}

function configFor(options: GuidedWorkflowOptions, effects: GuidedWorkflowHostEffects): Record<string, unknown> {
  const base = !options.configPath
    ? effects.loadConfig?.() ?? loadConfig()
    : merge(
      readConfigJson(CALIBR_DEFAULT_CFG),
      readConfigJson(options.configPath, true),
    );
  return hydrateHardwareConfig(sessionConfig(base, options));
}

async function persistPreferredBuild(path: string, tag: string): Promise<void> {
  const current = readConfigJson(path, true);
  const next = {
    ...current,
    llama_cpp: { ...asRecord(current.llama_cpp), preferred_build: tag },
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

function normalizedLlamaVersion(value: string): string {
  return /\bb\d{4,}\b/i.exec(value)?.[0]?.toLowerCase() ?? "unknown";
}

function configuredRuns(cfg: Record<string, unknown>, requested: number): number {
  if (requested > 0) return requested;
  const value = asRecord(cfg.bench).runs_per_config;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 3;
}

async function hasSessionResults(runsDir: string, value: WorkflowSession): Promise<boolean> {
  let names: string[];
  try { names = await readdir(runsDir); } catch { return false; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const row = asRecord(JSON.parse((await readFile(join(runsDir, name), "utf8")).replace(/^\uFEFF/, "")));
      if (row.bench_session_id === value.bench_session_id && row.bench_session_started_at === value.bench_session_started_at) return true;
    } catch { /* report publisher will give the useful malformed-row error */ }
  }
  return false;
}

async function latestUnambiguousSession(runsDir: string): Promise<WorkflowSession> {
  let names: string[];
  try { names = await readdir(runsDir); } catch { throw new GuidedWorkflowHostError("No benchmark results exist for Node report publication."); }
  const rows: Record<string, unknown>[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try { rows.push(asRecord(JSON.parse((await readFile(join(runsDir, name), "utf8")).replace(/^\uFEFF/, "")))); } catch { /* publisher will diagnose a malformed selected row */ }
  }
  const started = rows.map((row) => typeof row.bench_session_started_at === "string" ? row.bench_session_started_at.trim() : "").filter(Boolean).sort().at(-1);
  if (!started) throw new GuidedWorkflowHostError("Node report publication needs result rows with benchmark-session provenance.");
  const latest = rows.filter((row) => row.bench_session_started_at === started);
  const ids = new Set(latest.map((row) => typeof row.bench_session_id === "string" ? row.bench_session_id.trim() : "").filter((id) => id && id !== "unknown"));
  if (ids.size !== 1 || latest.length === 0) throw new GuidedWorkflowHostError("Latest benchmark session is ambiguous; refusing to publish a mixed-session report.");
  const versions = new Set(latest.map((row) => typeof row.llama_server_version === "string" ? row.llama_server_version.trim() : "").filter(Boolean));
  if (versions.size > 1) throw new GuidedWorkflowHostError("Latest benchmark session has multiple llama.cpp versions; refusing to publish it.");
  return { bench_session_id: [...ids][0]!, bench_session_started_at: started, llama_server_version: [...versions][0] ?? "unknown" };
}

function eventFileFor(value: WorkflowSession, logsDir: string): string {
  return join(logsDir, `bench-campaign-${value.bench_session_id}.log`);
}

/**
 * Read new lines from a campaign event file.  The campaign/coordinator both
 * write that shared stream, so tailing it is the only way to surface each UI
 * event exactly once without changing either measurement component.
 */
function startEventTail(path: string, raw: ((line: string) => void) | undefined): { flush(): Promise<void>; stop(): void } {
  let offset = 0;
  let stopped = false;
  const flush = async (): Promise<void> => {
    if (!raw) return;
    let text: string;
    try { text = await readFile(path, "utf8"); } catch { return; }
    const next = text.slice(offset);
    offset = text.length;
    for (const line of next.split(/\r?\n/)) if (line) raw(line);
  };
  const timer = setInterval(() => { void flush(); }, 75);
  return { flush, stop: () => { if (!stopped) { stopped = true; clearInterval(timer); } } };
}

function outputFromCampaign(campaign: BenchCampaignOutput): WorkflowExecution {
  return {
    ok: campaign.ok,
    aborted: campaign.aborted,
    resultCount: campaign.outcomes.filter((outcome) => outcome.status === "run" || outcome.status === "cached").length,
    requiredRowsSucceeded: campaign.outcomes.length > 0 && campaign.outcomes.every((outcome) => (
      (outcome.status === "run" || outcome.status === "cached")
      && targetOutcomeConfirmed(outcome)
    )),
    evidence: campaign,
    error: campaign.error,
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function workloadKind(item: PlanItem): string {
  return typeof item.workload_kind === "string" && item.workload_kind
    ? item.workload_kind : "baseline";
}

function targetOutcomeConfirmed(outcome: BenchCampaignOutput["outcomes"][number]): boolean {
  if (outcome.result?.ok !== true) return false;
  const minimum = finiteNumber(outcome.item.target_minimum_observed_tokens);
  if (minimum === null || minimum <= 0) return true;
  const kind = workloadKind(outcome.item);
  const observed = kind === "kv-cache-fill"
    ? finiteNumber(outcome.result.prompt_n)
    : null;
  return observed !== null && observed >= minimum;
}

/** A valid retry result contains the canonical same-run-config target row. */
function targetBundleSucceeded(campaign: BenchCampaignOutput): boolean {
  const byRunConfig = new Map<string, BenchCampaignOutput["outcomes"]>();
  for (const outcome of campaign.outcomes) {
    if (workloadKind(outcome.item) === "baseline") continue;
    const rows = byRunConfig.get(outcome.item.run_config_id) ?? [];
    rows.push(outcome);
    byRunConfig.set(outcome.item.run_config_id, rows);
  }
  return [...byRunConfig.values()].some((outcomes) =>
    outcomes.some((outcome) =>
      workloadKind(outcome.item) === "kv-cache-fill"
      && targetOutcomeConfirmed(outcome)));
}

async function existingSessionById(runsDir: string, id: string): Promise<WorkflowSession> {
  const rows: Record<string, unknown>[] = [];
  for (const name of await readdir(runsDir).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    try {
      const row = asRecord(JSON.parse((await readFile(join(runsDir, name), "utf8")).replace(/^\uFEFF/, "")));
      if (row.bench_session_id === id) rows.push(row);
    } catch {
      // Ignore unrelated malformed rows; the report publisher owns their
      // user-facing validation when they are in scope.
    }
  }
  if (!rows.length) {
    throw new GuidedWorkflowHostError(`Cannot continue benchmark session '${id}': no result rows were found.`);
  }
  const started = new Set(rows.map((row) =>
    typeof row.bench_session_started_at === "string" ? row.bench_session_started_at.trim() : "").filter(Boolean));
  const versions = new Set(rows.map((row) =>
    typeof row.llama_server_version === "string" ? row.llama_server_version.trim() : "").filter(Boolean));
  if (started.size !== 1 || versions.size > 1) {
    throw new GuidedWorkflowHostError(`Cannot continue benchmark session '${id}': stored provenance is ambiguous.`);
  }
  return {
    bench_session_id: id,
    bench_session_started_at: [...started][0]!,
    llama_server_version: [...versions][0] ?? "unknown",
  };
}

function sharedConfirmMib(cfg: Record<string, unknown>): number {
  const configured = finiteNumber(asRecord(cfg.wddm_detection).shared_delta_confirm_mib);
  return configured !== null && configured >= 0 ? configured : 500;
}

/** A missing shared counter is not affirmative evidence of a safe placement. */
function isLimitedPlacement(item: PlanItem, result: StoredBenchResult, confirmMib: number): boolean {
  const shared = finiteNumber(result.shared_peak_mib);
  return shared === null
    || shared >= confirmMib
    || item.conditional_kind === "kv_rescue"
    || result.conditional_kind === "kv_rescue"
    || result.measurement_confidence === "limited";
}

function mergeCampaigns(campaigns: readonly BenchCampaignOutput[]): BenchCampaignOutput {
  const outcomes = campaigns.flatMap((campaign) => campaign.outcomes);
  const finalItems = campaigns.flatMap((campaign) => campaign.finalItems);
  const failures = campaigns.flatMap((campaign) => campaign.failures);
  return {
    ok: campaigns.every((campaign) => campaign.ok),
    aborted: campaigns.some((campaign) => campaign.aborted),
    error: campaigns.find((campaign) => campaign.error)?.error,
    outcomes,
    finalItems,
    failures,
    counts: outcomes.reduce((counts, outcome) => ({
      total: counts.total + 1,
      ok: counts.ok + ((outcome.status === "run" || outcome.status === "cached") && outcome.result?.ok === true ? 1 : 0),
      fail: counts.fail + ((outcome.status === "run" || outcome.status === "cached" || outcome.status === "missing") && outcome.result?.ok !== true ? 1 : 0),
      skip: counts.skip + (outcome.status === "skip" ? 1 : 0),
    }), { total: 0, ok: 0, fail: 0, skip: 0 }),
  };
}

/** Build the real Node dependencies for the CUDA Guided Run path. */
export function createGuidedWorkflowHost(options: GuidedWorkflowHostOptions = {}): GuidedWorkflowDeps {
  const hostPaths = paths(options.paths);
  const runsDir = join(hostPaths.resultsDir, "runs");
  const effects = options.effects ?? {};
  const campaignPhaseBySession = new Map<string, number>();
  const modelsCatalog = (): CatalogEntry[] => effects.modelsCatalog?.() ?? readModelCatalog() as CatalogEntry[];
  const presets = (): Record<string, Preset> => effects.presets?.() ?? readPresetCatalog() as Record<string, Preset>;
  const catalog = effects.catalog ?? createNodeCatalogGuidedRunAdapter({
    stateDir: hostPaths.stateDir,
    cacheDir: hostPaths.cacheDir,
    catalogPath: hostPaths.catalogPath,
    emitMarker: ({ line }) => effects.emitRawLine?.(line),
  });

  return {
    async ensureReady(workflowOptions): Promise<WorkflowRuntime> {
      if (effects.ensureReady) return effects.ensureReady(workflowOptions);
      const cfg = configFor(workflowOptions, effects);
      const llamaCpp = asRecord(cfg.llama_cpp);
      const setup = await setupLlamaServer({
        cacheDir: hostPaths.cacheDir, hardware: asRecord(cfg.hardware), llamaServer: workflowOptions.llamaServer,
        existingLlamaServer: typeof cfg.llama_server_exe === "string" ? cfg.llama_server_exe : null,
        autoFetch: workflowOptions.autoFetchLlama, build: workflowOptions.llamaCppBuild, force: workflowOptions.force,
        preferredBuild: typeof llamaCpp.preferred_build === "string" ? llamaCpp.preferred_build : null,
        envBuild: process.env.CALIBR_LLAMA_CPP_TAG ?? null,
        persistPreferredBuild: (tag) => persistPreferredBuild(workflowOptions.configPath ?? CALIBR_LOCAL_CFG, tag),
      });
      const llamaServer = setup.llama_server_exe ?? "";
      if (!llamaServer || !existsSync(llamaServer)) throw new GuidedWorkflowHostError("llama_server_exe missing or invalid. Run setup first.");
      const backends = detectLlamaBackends(llamaServer);
      const hardware = asRecord(cfg.hardware);
      const backend = selectedLlamaBackend(
        backends,
        typeof hardware.gpu_backend_hint === "string" ? hardware.gpu_backend_hint : null,
      );
      effects.emitRawLine?.(`llama.cpp backends available: ${availableLlamaBackends(backends).join(", ") || "(none)"}`);
      for (const warning of llamaBackendWarnings(
        typeof hardware.gpu_name === "string" ? hardware.gpu_name : null,
        backends,
      )) effects.emitRawLine?.(`WARNING: ${warning}`);
      return { cfg: { ...cfg, llama_server_exe: llamaServer }, llamaServer, backend };
    },
    async createSession(runtime, workflowOptions) {
      if (workflowOptions.continueSessionId) {
        const continued = await existingSessionById(runsDir, workflowOptions.continueSessionId);
        effects.emitRawLine?.(`[session] id=${continued.bench_session_id} continued=1`);
        return continued;
      }
      const capabilities = inspectLlamaServer(runtime.llamaServer);
      const created = session(normalizedLlamaVersion(capabilities.version ?? "unknown"), effects.now?.() ?? new Date());
      effects.emitRawLine?.(`[session] id=${created.bench_session_id} continued=0`);
      return created;
    },
    async loadRerunRow(id) {
      if (effects.loadRerunRow) return effects.loadRerunRow(id);
      const stored = await new CampaignResultStore(runsDir).read(id);
      if (!stored) {
        throw new GuidedWorkflowHostError(
          `Stored result '${id}' no longer exists; reopen Results and choose an available row.`,
        );
      }
      return rerunRow(id, stored);
    },
    async discoverLocal(runtime, workflowOptions, signal): Promise<WorkflowCatalog> {
      if (signal?.aborted) throw signal.reason ?? new Error("local discovery aborted");
      if (effects.discoverLocal) return effects.discoverLocal(runtime, workflowOptions);
      const result = await discoverLocalCatalog({
        config: { ...runtime.cfg, scan_paths: selectedScanPaths(runtime.cfg, workflowOptions) },
        curatedModels: modelsCatalog().map((entry) => ({ hf_file: entry.hf_file })),
      });
      if (signal?.aborted) throw signal.reason ?? new Error("local discovery aborted");
      await writeCatalogAtomically(hostPaths.catalogPath, result.catalog);
      for (const issue of result.issues) effects.emitRawLine?.(`[discover] ${issue.message}`);
      return { rows: result.catalog };
    },
    async resolveCatalogEntries(runtime, workflowOptions) {
      return catalog.resolveCatalogEntries(runtime, workflowOptions);
    },
    async prepareCatalogEntry(entry, runtime, workflowOptions, signal) {
      return catalog.prepareCatalogEntry(entry, runtime, workflowOptions, signal);
    },
    async completeCatalogEntry(prepared, execution, runtime, workflowOptions) {
      await catalog.completeCatalogEntry(prepared, execution, runtime, workflowOptions);
    },
    async plan(catalog, runtime, workflowOptions, signal): Promise<readonly WorkflowPlanRow[]> {
      if (signal?.aborted) throw signal.reason ?? new Error("planning aborted");
      if (effects.plan) return effects.plan(catalog, runtime, workflowOptions);
      const capabilities = inspectLlamaServer(runtime.llamaServer);
      const options = plannerOptions(workflowOptions);
      options.q4RescueSupported = capabilities.cacheTypesK.includes("q4_0")
        && capabilities.cacheTypesV.includes("q4_0");
      const primaryKv = workflowOptions.target.primaryKvProfile;
      if ((workflowOptions.benchmarkScope === "optimize-model"
          || workflowOptions.benchmarkScope === "compare-models")
        && primaryKv
        && ((capabilities.cacheTypesK.length > 0 && !capabilities.cacheTypesK.includes(primaryKv))
          || (capabilities.cacheTypesV.length > 0 && !capabilities.cacheTypesV.includes(primaryKv)))) {
        throw new GuidedWorkflowHostError(
          `${workflowOptions.benchmarkScope} primary KV profile '${primaryKv}' is not supported by this llama.cpp build`,
        );
      }
      const request = {
        catalog: catalog.rows as PlanMeta[], cfg: runtime.cfg as PlanConfig, modelsCatalog: modelsCatalog(), presets: presets(),
        options, planPath: hostPaths.planPath,
      };
      const adaptive = workflowOptions.dryRun
        ? null
        : effects.liveAdaptiveRuntime
          ? effects.liveAdaptiveRuntime(runtime, runtime.cfg as PlanConfig)
          : await createLiveAdaptivePlannerRuntime({
            executable: runtime.llamaServer,
            cfg: runtime.cfg as PlanConfig,
            calibrationDir: join(hostPaths.stateDir, "calibrations"),
            inspectLlama: () => capabilities,
            signal,
          });
      const output = adaptive
        ? await planAndWriteLiveAdaptiveArtifact(request, adaptive)
        : await planAndWriteArtifact(request);
      if (signal?.aborted) throw signal.reason ?? new Error("planning aborted");
      return output.plan as unknown as WorkflowPlanRow[];
    },
    async execute(plan, runtime, benchSession, workflowOptions, signal): Promise<WorkflowExecution> {
      const items = plan as unknown as PlanItem[];
      const targetSharedConfirm = sharedConfirmMib(runtime.cfg);
      if (workflowOptions.benchmarkScope === "optimize-model") {
        for (const item of items) {
          item.limited_placement_target_policy = workflowOptions.limitedPlacementTargets;
          item.target_shared_threshold_mib = targetSharedConfirm;
        }
      }
      let targetFingerprint: string | null = null;
      if (workflowOptions.benchmarkScope === "optimize-model") {
        if (!workflowOptions.recommendationCategory || !workflowOptions.evalFloorProfile) throw new GuidedWorkflowHostError("optimize-model requires recommendation category and eval floor profile");
        const inventory = await initializeOptimizeModelInventory({
          items: items as unknown as import("../results/resultCore.js").BenchItem[], inventoryPath: hostPaths.inventoryPath, config: runtime.cfg,
          benchSessionId: benchSession.bench_session_id, benchSessionStartedAt: benchSession.bench_session_started_at,
          llamaServerVersion: benchSession.llama_server_version, recommendationCategory: workflowOptions.recommendationCategory,
          evalFloorProfile: workflowOptions.evalFloorProfile, contextFloorPreset: workflowOptions.contextFloor,
          contextFloorTokens: workflowOptions.contextFloorTokens || null,
        });
        targetFingerprint = inventory.target_fingerprint;
      }
      const capabilities = inspectLlamaServer(runtime.llamaServer);
      const executePhase = async (
        phaseItems: PlanItem[],
        force: boolean,
        inherited: {
          baselineRunConfigIds?: readonly string[];
          conditionalSourceIds?: readonly string[];
          primarySourceByRunConfig?: Readonly<Record<string, string>>;
        } = {},
      ): Promise<BenchCampaignOutput> => {
        if (effects.executeCampaign) {
          return effects.executeCampaign(phaseItems, runtime, benchSession, workflowOptions, signal);
        }
        const phase = campaignPhaseBySession.get(benchSession.bench_session_id) ?? 0;
        campaignPhaseBySession.set(benchSession.bench_session_id, phase + 1);
        const eventFile = eventFileFor(benchSession, hostPaths.logsDir).replace(/\.log$/, `-${phase}.log`);
        const tail = startEventTail(eventFile, effects.emitRawLine);
        try {
          return await runBenchCampaign({
            plan: phaseItems as unknown as import("../bench/campaignCore.js").CampaignItem[], cfg: runtime.cfg as unknown as import("../results/resultCore.js").BenchConfig, runs: configuredRuns(runtime.cfg, workflowOptions.runs),
            session: benchSession, runsDir, logsDir: hostPaths.logsDir, eventFile,
            force, minimalPolling: workflowOptions.minimalPolling,
            fullSpeedCurve: workflowOptions.fullSpeedCurve,
            supportsQ40Kv: capabilities.cacheTypesK.includes("q4_0") && capabilities.cacheTypesV.includes("q4_0"),
            exactRerun: workflowOptions.command === "rerun",
            targetFingerprint,
            initialBaselineReadyRunConfigIds: inherited.baselineRunConfigIds,
            initialConditionalSourceIds: inherited.conditionalSourceIds,
            initialPrimarySourceByRunConfig: inherited.primarySourceByRunConfig,
          }, { abortSignal: signal });
        } finally {
          await tail.flush();
          tail.stop();
        }
      };
      const recordInventory = async (campaign: BenchCampaignOutput): Promise<void> => {
        if (workflowOptions.benchmarkScope !== "optimize-model") return;
        for (const outcome of campaign.outcomes) {
          const status = outcome.status === "skip" && outcome.item.conditional_kind === "kv_rescue"
              && outcome.reason === "same-context KV rescue not needed" ? "not-applicable"
            : outcome.status === "run" || outcome.status === "cached"
            ? outcome.result?.ok === true ? "observed" : "failed"
            : "skipped";
          await setOptimizeModelInventoryStatus(hostPaths.inventoryPath, outcome.item.id, status,
            outcome.reason ?? String(outcome.result?.error ?? ""));
        }
      };

      if (workflowOptions.benchmarkScope !== "optimize-model") {
        const campaign = await executePhase(items, workflowOptions.force);
        await recordInventory(campaign);
        return outputFromCampaign(campaign);
      }

      // Inventory deliberately describes the complete static curve before any
      // selection.  Target rows that are not selected below remain visible as
      // skipped coverage rather than disappearing from the artifact.
      const baselineItems = items.filter((item) => workloadKind(item) === "baseline");
      const baselineCampaign = await executePhase(baselineItems, workflowOptions.force);
      await recordInventory(baselineCampaign);
      if (baselineCampaign.aborted || !baselineCampaign.ok) return outputFromCampaign(baselineCampaign);

      const baselineResults = new Map(
        baselineCampaign.outcomes
          .filter((outcome) => outcome.result)
          .map((outcome) => [outcome.item.id, outcome.result!] as const),
      );
      const baselines = baselineItems.map((item, originalOrder) => {
        const result = baselineResults.get(item.id);
        return {
          id: item.id,
          ok: result?.ok === true,
          eval_tps: finiteNumber(result?.eval_tps),
          prompt_tps: finiteNumber(result?.prompt_tps),
          limited: result ? isLimitedPlacement(item, result, targetSharedConfirm) : true,
          originalOrder,
        };
      });
      const bestSafeEval = baselines
        .filter((baseline) => baseline.ok === true && !baseline.limited && (baseline.eval_tps ?? 0) > 0)
        .reduce<number | null>((best, baseline) => Math.max(best ?? 0, baseline.eval_tps ?? 0), null);
      const limited = selectLimitedPlacementTargets({
        placements: baselines,
        policy: workflowOptions.limitedPlacementTargets,
        bestSafeEval,
      });
      const safeIds = new Set(baselines
        .filter((baseline) => baseline.ok === true && !baseline.limited && (baseline.eval_tps ?? 0) > 0)
        .map((baseline) => baseline.id));
      const limitedIds = new Set(limited.selected.map((baseline) => baseline.id));
      const selectedBaselineIds = new Set([...safeIds, ...limitedIds]);
      const exclusionById = new Map(limited.excluded.map((entry) => [entry.id, entry.reason]));
      const baselineByRunConfig = new Map(baselineItems.map((item) => [item.run_config_id, item.id]));
      for (const item of items.filter((row) => workloadKind(row) !== "baseline")) {
        const baselineId = baselineByRunConfig.get(item.run_config_id);
        if (baselineId && selectedBaselineIds.has(baselineId)) continue;
        const reason = baselineId
          ? exclusionById.get(baselineId) ?? "baseline_not_successful"
          : "placement baseline was not available for target execution";
        await setOptimizeModelInventoryStatus(hostPaths.inventoryPath, item.id, "not-applicable", reason);
      }

      const applyTargetSelection = (
        item: PlanItem,
        selectionKind: NonNullable<PlanItem["target_selection_kind"]>,
        selectionRank: number,
        selectionSourceId: string,
      ): void => {
        item.limited_placement_target_policy = workflowOptions.limitedPlacementTargets;
        item.target_selection_kind = selectionKind;
        item.target_selection_rank = selectionRank;
        item.target_selection_source_id = selectionSourceId;
        item.target_shared_threshold_mib = targetSharedConfirm;
      };
      const stampSelectedBaseline = async (
        baselineId: string,
        selectionKind: NonNullable<PlanItem["target_selection_kind"]>,
        selectionRank: number,
      ): Promise<void> => {
        const outcome = baselineCampaign.outcomes.find((candidate) => candidate.item.id === baselineId);
        if (!outcome?.result) return;
        applyTargetSelection(outcome.item, selectionKind, selectionRank, baselineId);
        Object.assign(outcome.result, {
          limited_placement_target_policy: workflowOptions.limitedPlacementTargets,
          target_selection_kind: selectionKind,
          target_selection_rank: selectionRank,
          target_selection_source_id: baselineId,
          target_shared_threshold_mib: targetSharedConfirm,
        });
        // The baseline was already written by phase one. Persist the
        // selection metadata without measuring it again.
        if (!effects.executeCampaign && (outcome.status === "run" || outcome.status === "cached")) {
          await new CampaignResultStore(runsDir).write(baselineId, outcome.result);
        }
      };
      const bundleFor = (
        baselineId: string,
        selectionKind: NonNullable<PlanItem["target_selection_kind"]>,
        selectionRank: number,
      ): {
        rows: PlanItem[];
        runConfigId: string;
        conditionalSourceIds: string[];
        primarySourceByRunConfig: Record<string, string>;
      } => {
        const baseline = baselineItems.find((item) => item.id === baselineId);
        if (!baseline) {
          return {
            rows: [],
            runConfigId: "",
            conditionalSourceIds: [],
            primarySourceByRunConfig: {},
          };
        }
        const primaryTargets = items.filter((item) => (
          item.run_config_id === baseline.run_config_id && workloadKind(item) !== "baseline"
        ));
        // Preserve the existing conditional KV-rescue contract without
        // re-running the selected primary baseline. A capacity failure in a
        // primary target activates the matching Q4 baseline + target bundle.
        const rescueRows = baseline.conditional_kind
          ? []
          : items.filter((item) => item.conditional_source_id === baseline.id);
        const rows = [...primaryTargets, ...rescueRows];
        for (const item of rows) {
          applyTargetSelection(item, selectionKind, selectionRank, baseline.id);
        }
        return {
          rows,
          runConfigId: baseline.run_config_id,
          conditionalSourceIds: baseline.conditional_source_id ? [baseline.conditional_source_id] : [],
          primarySourceByRunConfig: baseline.conditional_kind
            ? {}
            : { [baseline.run_config_id]: baseline.id },
        };
      };
      const campaigns: BenchCampaignOutput[] = [baselineCampaign];
      let safeRank = 0;
      for (const baselineId of safeIds) {
        const selectionRank = ++safeRank;
        await stampSelectedBaseline(baselineId, "safe-placement", selectionRank);
        const bundle = bundleFor(baselineId, "safe-placement", selectionRank);
        const campaign = await executePhase(bundle.rows, false, {
          baselineRunConfigIds: [bundle.runConfigId],
          conditionalSourceIds: bundle.conditionalSourceIds,
          primarySourceByRunConfig: bundle.primarySourceByRunConfig,
        });
        campaigns.push(campaign);
        await recordInventory(campaign);
        if (campaign.aborted || !campaign.ok) return outputFromCampaign(mergeCampaigns(campaigns));
      }
      const limitedSelectionKind: NonNullable<PlanItem["target_selection_kind"]> =
        workflowOptions.limitedPlacementTargets === "fastest"
          ? "limited-fastest"
          : workflowOptions.limitedPlacementTargets === "all"
            ? "limited-all"
            : "limited-retry";
      const attemptedLimitedIds = new Set<string>();
      for (const [index, baseline] of limited.selected.entries()) {
        attemptedLimitedIds.add(baseline.id);
        const selectionKind = limitedSelectionKind;
        await stampSelectedBaseline(baseline.id, selectionKind, index + 1);
        const bundle = bundleFor(baseline.id, selectionKind, index + 1);
        const campaign = await executePhase(bundle.rows, false, {
          baselineRunConfigIds: [bundle.runConfigId],
          conditionalSourceIds: bundle.conditionalSourceIds,
          primarySourceByRunConfig: bundle.primarySourceByRunConfig,
        });
        campaigns.push(campaign);
        await recordInventory(campaign);
        if (campaign.aborted || !campaign.ok) return outputFromCampaign(mergeCampaigns(campaigns));
        const completed = targetBundleSucceeded(campaign);
        if (workflowOptions.limitedPlacementTargets === "fastest-with-slower-retry" && completed) break;
      }
      if (workflowOptions.limitedPlacementTargets === "fastest-with-slower-retry") {
        for (const [index, baseline] of limited.selected.entries()) {
          if (attemptedLimitedIds.has(baseline.id)) continue;
          await stampSelectedBaseline(baseline.id, limitedSelectionKind, index + 1);
          const bundle = bundleFor(baseline.id, limitedSelectionKind, index + 1);
          for (const item of bundle.rows) {
            await setOptimizeModelInventoryStatus(
              hostPaths.inventoryPath,
              item.id,
              "not-applicable",
              "slower limited retry was not needed after a complete faster target bundle",
            );
          }
        }
      }
      return outputFromCampaign(mergeCampaigns(campaigns));
    },
    async selectDiagnostics(plan, execution, runtime, workflowOptions) {
      const campaign = execution.evidence as BenchCampaignOutput | undefined;
      const results = campaign?.outcomes.flatMap((outcome) => outcome.result ? [outcome.result as {
        id: string;
        ok?: boolean;
        eval_tps?: number;
        prompt_tps?: number;
        shared_peak_mib?: number | null;
        measurement_confidence?: string | null;
        workload_mode?: string | null;
        configured_context_tokens?: number | null;
        workload_target_tokens?: number | null;
        workload_reused_tokens?: number | null;
        prompt_n?: number | null;
        eval_n?: number | null;
        cuda_buffer_headroom_mib?: number | null;
      }] : []) ?? [];
      const contextDiagnostics = appendContextResidentDiagnostics({
        plan: plan as unknown as PlanItem[],
        results,
        config: runtime.cfg as PlanConfig,
        workloadSweep: workflowOptions.workloadSweep,
        benchmarkScope: workflowOptions.benchmarkScope,
        deepContextValidation: workflowOptions.deepContextValidation,
      });
      if (campaign) {
        const resultStore = new CampaignResultStore(runsDir);
        for (const annotation of contextDiagnostics.annotations) {
          const outcome = campaign.outcomes.find(
            (candidate) => candidate.item.id === annotation.id,
          );
          if (!outcome?.result) continue;
          Object.assign(outcome.item, {
            capacity_selected_source_id:
              annotation.capacity_selected_source_id,
            capacity_relation:
              annotation.capacity_relation,
            capacity_selection_kind:
              annotation.capacity_selection_kind,
          });
          Object.assign(outcome.result, annotation);
          if (
            !effects.executeCampaign
            && (outcome.status === "run" || outcome.status === "cached")
          ) {
            await resultStore.write(annotation.id, outcome.result);
          }
        }
      }
      for (const unresolved of contextDiagnostics.unresolved) {
        effects.emitRawLine?.(
          `[capacity] ${unresolved.capacity_sweep_id}: ${unresolved.reason}`,
        );
      }
      const availableDepthLanes = new Set(
        contextDiagnostics.annotations
          .filter((annotation) => annotation.capacity_selection_kind === "selected-edge")
          .map((annotation) => annotation.capacity_selected_source_id)
          .filter((id): id is string => Boolean(id)),
      ).size;
      effects.emitRawLine?.(`[deep-validation] available=${availableDepthLanes}`);
      const moe = appendMoeWorkloadDiagnostics({ plan: plan as unknown as PlanItem[], results, config: runtime.cfg as PlanConfig,
        workloadSweep: workflowOptions.workloadSweep, benchmarkScope: workflowOptions.benchmarkScope,
        limitedPlacementTargets: workflowOptions.limitedPlacementTargets });
      return [...contextDiagnostics.appended, ...moe.appended] as unknown as WorkflowPlanRow[];
    },
    hasSessionResults: (benchSession) => effects.hasSessionResults?.(benchSession) ?? hasSessionResults(runsDir, benchSession),
    async publish(runtime, benchSession, workflowOptions) {
      if (effects.publish) return effects.publish(runtime, benchSession, workflowOptions);
      const guidedWinnerPolicyInput = workflowOptions.benchmarkScope === "optimize-model"
        ? await getOptimizeModelGuidedWinnerPolicyInput(hostPaths.inventoryPath, hostPaths.resultsDir, benchSession.bench_session_id) : null;
      const publication = await publishReport({
        resultsDir: hostPaths.resultsDir, cfg: runtime.cfg, session: benchSession,
        recommendationCategory: workflowOptions.recommendationCategory, evalFloorProfile: workflowOptions.evalFloorProfile,
        guidedWinnerPolicyInput, guidedLayer2PolicyInputPath: workflowOptions.guidedLayer2PolicyInputPath,
        guidedDecisionOutputPath: workflowOptions.guidedDecisionOutputPath,
      });
      return publication as ReportPublication;
    },
    async publishExisting(workflowOptions) {
      if (workflowOptions.refreshCurrentReport) {
        return refreshPublishedReportV2({
          resultsDir: hostPaths.resultsDir,
          now: effects.now?.() ?? new Date(),
        });
      }
      const cfg = configFor(workflowOptions, effects);
      // A Layer 2 input carries references to every deep session in the
      // comparison. Its publisher resolves that inventory directly; choosing
      // the latest session here would incorrectly make the final model the
      // campaign's provenance owner.
      const reportSession = workflowOptions.guidedLayer2PolicyInputPath
        ? { bench_session_id: "", bench_session_started_at: "", llama_server_version: "unknown" }
        : await latestUnambiguousSession(runsDir);
      const publication = await publishReport({
        resultsDir: hostPaths.resultsDir, cfg, session: reportSession,
        recommendationCategory: workflowOptions.recommendationCategory, evalFloorProfile: workflowOptions.evalFloorProfile,
        guidedLayer2PolicyInputPath: workflowOptions.guidedLayer2PolicyInputPath,
        guidedDecisionOutputPath: workflowOptions.guidedDecisionOutputPath,
      });
      return publication as ReportPublication;
    },
    emit(event: GuidedWorkflowEvent) { effects.emitRawLine?.(formatEvent(event)); },
  };
}

function formatEvent(event: GuidedWorkflowEvent): string {
  switch (event.kind) {
    case "message": return event.message;
    case "phase": return `[phase] ${event.phase}`;
    case "sample-start": return `[sample ${event.current}/${event.total}] ${event.sampleId}`;
    case "sample-done": return `[sample-done ${event.current}/${event.total}] ${event.sampleId} elapsed_ms=${Math.trunc(event.elapsedMs)}`;
    case "report": return `Report: ${event.path}`;
  }
}

export async function runNodeGuidedWorkflow(
  workflowOptions: GuidedWorkflowOptions,
  options: GuidedWorkflowHostOptions = {},
  signal?: AbortSignal,
): Promise<GuidedWorkflowOutput> {
  return runGuidedWorkflow(workflowOptions, createGuidedWorkflowHost(options), signal);
}

/** CLI shutdown path: abort active benchmark work without invoking PowerShell. */
export function stopNodeGuidedWorkflow(): void {
  stopActiveBenchServers();
  stopActiveLoadProbeServers();
}
