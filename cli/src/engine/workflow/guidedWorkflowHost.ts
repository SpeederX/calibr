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
import { appendLegacyMoeWorkloadDiagnostics } from "../bench/moeDiagnostics.js";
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
import { publishReport, type ReportPublication } from "../results/reportPublisher.js";
import { readModelCatalog, readPresetCatalog } from "../../engineHost/catalogData.js";
import { loadConfig, readConfigJson, readJsonSafe } from "../../engineHost/engineConfig.js";
import {
  CALIBR_CATALOG, CALIBR_DATA_DIR, CALIBR_DEFAULT_CFG, CALIBR_LOGS_DIR, CALIBR_PLAN,
  CALIBR_LOCAL_CFG, CALIBR_RESULTS_DIR,
} from "../../engineHost/paths.js";
import {
  getOptimizeModelGuidedWinnerPolicyInput,
  initializeOptimizeModelInventory,
  setOptimizeModelInventoryStatus,
} from "./optimizeInventory.js";
import type { GuidedWorkflowOptions } from "./guidedWorkflowArgs.js";
import {
  runGuidedWorkflow, type GuidedWorkflowDeps, type GuidedWorkflowEvent,
  type GuidedWorkflowOutput, type WorkflowCatalog, type WorkflowCatalogEntry,
  type WorkflowExecution, type WorkflowPlanRow, type WorkflowRuntime, type WorkflowSession,
} from "./guidedWorkflowCore.js";

export interface GuidedWorkflowHostPaths {
  dataDir: string;
  catalogPath: string;
  planPath: string;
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
  const dataDir = input.dataDir ?? CALIBR_DATA_DIR;
  return {
    dataDir,
    catalogPath: input.catalogPath ?? CALIBR_CATALOG,
    planPath: input.planPath ?? CALIBR_PLAN,
    resultsDir: input.resultsDir ?? CALIBR_RESULTS_DIR,
    logsDir: input.logsDir ?? CALIBR_LOGS_DIR,
    inventoryPath: input.inventoryPath ?? join(dataDir, "optimize-model-inventory.json"),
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
  // Actual pre-workload-kind results are baseline rows. Three early KV rows
  // used the underscore spelling before the public taxonomy stabilized.
  const workloadKind = storedWorkloadKind === "kv_fill"
    ? "kv-fill"
    : storedWorkloadKind || "baseline";
  if (!["baseline", "prefill", "kv-fill"].includes(workloadKind)) {
    throw new GuidedWorkflowHostError(
      `Stored result '${id}' cannot be rerun: unsupported workload_kind '${workloadKind}'.`,
    );
  }
  const prefillTarget = Number(stored.prefill_target_tokens ?? 0);
  const kvFillTarget = Number(stored.kv_fill_target_tokens ?? 0);
  if (workloadKind === "prefill" && (!Number.isFinite(prefillTarget) || prefillTarget <= 0)) {
    throw new GuidedWorkflowHostError(
      `Stored result '${id}' cannot be rerun: prefill target is missing.`,
    );
  }
  if (workloadKind === "kv-fill" && (!Number.isFinite(kvFillTarget) || kvFillTarget <= 0)) {
    throw new GuidedWorkflowHostError(
      `Stored result '${id}' cannot be rerun: KV-fill target is missing.`,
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
    prefill_target_tokens: Math.max(0, Math.trunc(prefillTarget)),
    kv_fill_target_tokens: Math.max(0, Math.trunc(kvFillTarget)),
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
    workloadKind: options.target.workloadKind ?? "prefill",
    targetTokens: options.target.tokens,
    targetTokensProvenance: options.target.tokensProvenance,
    minimumObservedTokens: options.target.minimumObservedTokens,
    minimumObservedTokensProvenance: options.target.minimumObservedTokensProvenance,
    primaryKvProfile: options.target.primaryKvProfile ?? "q8_0",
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

async function hasSessionResults(resultsDir: string, value: WorkflowSession): Promise<boolean> {
  let names: string[];
  try { names = await readdir(resultsDir); } catch { return false; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const row = asRecord(JSON.parse((await readFile(join(resultsDir, name), "utf8")).replace(/^\uFEFF/, "")));
      if (row.bench_session_id === value.bench_session_id && row.bench_session_started_at === value.bench_session_started_at) return true;
    } catch { /* report publisher will give the useful malformed-row error */ }
  }
  return false;
}

async function latestUnambiguousSession(resultsDir: string): Promise<WorkflowSession> {
  let names: string[];
  try { names = await readdir(resultsDir); } catch { throw new GuidedWorkflowHostError("No benchmark results exist for Node report publication."); }
  const rows: Record<string, unknown>[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try { rows.push(asRecord(JSON.parse((await readFile(join(resultsDir, name), "utf8")).replace(/^\uFEFF/, "")))); } catch { /* publisher will diagnose a malformed selected row */ }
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
    evidence: campaign,
    error: campaign.error,
  };
}

/** Build the real Node dependencies for the CUDA Guided Run path. */
export function createGuidedWorkflowHost(options: GuidedWorkflowHostOptions = {}): GuidedWorkflowDeps {
  const hostPaths = paths(options.paths);
  const effects = options.effects ?? {};
  const modelsCatalog = (): CatalogEntry[] => effects.modelsCatalog?.() ?? readModelCatalog() as CatalogEntry[];
  const presets = (): Record<string, Preset> => effects.presets?.() ?? readPresetCatalog() as Record<string, Preset>;
  const catalog = effects.catalog ?? createNodeCatalogGuidedRunAdapter({
    dataDir: hostPaths.dataDir,
    catalogPath: hostPaths.catalogPath,
    emitMarker: ({ line }) => effects.emitRawLine?.(line),
  });

  return {
    async ensureReady(workflowOptions): Promise<WorkflowRuntime> {
      if (effects.ensureReady) return effects.ensureReady(workflowOptions);
      const cfg = configFor(workflowOptions, effects);
      const llamaCpp = asRecord(cfg.llama_cpp);
      const setup = await setupLlamaServer({
        dataDir: hostPaths.dataDir, hardware: asRecord(cfg.hardware), llamaServer: workflowOptions.llamaServer,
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
    async createSession(runtime) {
      const capabilities = inspectLlamaServer(runtime.llamaServer);
      return session(normalizedLlamaVersion(capabilities.version ?? "unknown"), effects.now?.() ?? new Date());
    },
    async loadRerunRow(id) {
      if (effects.loadRerunRow) return effects.loadRerunRow(id);
      const stored = await new CampaignResultStore(hostPaths.resultsDir).read(id);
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
            calibrationDir: join(hostPaths.dataDir, "calibrations"),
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
      const eventFile = eventFileFor(benchSession, hostPaths.logsDir);
      const tail = startEventTail(eventFile, effects.emitRawLine);
      try {
        const capabilities = inspectLlamaServer(runtime.llamaServer);
        const campaign = effects.executeCampaign
          ? await effects.executeCampaign(items, runtime, benchSession, workflowOptions, signal)
          : await runBenchCampaign({
          plan: items as unknown as import("../bench/campaignCore.js").CampaignItem[], cfg: runtime.cfg as unknown as import("../results/resultCore.js").BenchConfig, runs: configuredRuns(runtime.cfg, workflowOptions.runs),
          session: benchSession, resultsDir: hostPaths.resultsDir, logsDir: hostPaths.logsDir, eventFile,
          force: workflowOptions.force, minimalPolling: workflowOptions.minimalPolling,
          fullSpeedCurve: workflowOptions.fullSpeedCurve,
          supportsQ40Kv: capabilities.cacheTypesK.includes("q4_0") && capabilities.cacheTypesV.includes("q4_0"),
          exactRerun: workflowOptions.command === "rerun",
          targetFingerprint,
        }, { abortSignal: signal });
        if (workflowOptions.benchmarkScope === "optimize-model") {
          for (const outcome of campaign.outcomes) {
            const status = outcome.status === "skip" && outcome.item.conditional_kind === "kv_rescue"
                && outcome.reason === "same-context KV rescue not needed" ? "not-applicable"
              : outcome.status === "run" || outcome.status === "cached"
              ? outcome.result?.ok === true ? "observed" : "failed"
              : "skipped";
            await setOptimizeModelInventoryStatus(hostPaths.inventoryPath, outcome.item.id, status,
              outcome.reason ?? String(outcome.result?.error ?? ""));
          }
        }
        return outputFromCampaign(campaign);
      } finally {
        await tail.flush();
        tail.stop();
      }
    },
    async selectDiagnostics(plan, execution, runtime, workflowOptions) {
      const campaign = execution.evidence as BenchCampaignOutput | undefined;
      const results = campaign?.outcomes.flatMap((outcome) => outcome.result ? [outcome.result as { id: string; ok?: boolean; eval_tps?: number; prompt_tps?: number }] : []) ?? [];
      return appendLegacyMoeWorkloadDiagnostics({ plan: plan as unknown as PlanItem[], results, config: runtime.cfg as PlanConfig,
        workloadSweep: workflowOptions.workloadSweep, benchmarkScope: workflowOptions.benchmarkScope }).appended as unknown as WorkflowPlanRow[];
    },
    hasSessionResults: (benchSession) => effects.hasSessionResults?.(benchSession) ?? hasSessionResults(hostPaths.resultsDir, benchSession),
    async publish(runtime, benchSession, workflowOptions) {
      if (effects.publish) return effects.publish(runtime, benchSession, workflowOptions);
      const guidedWinnerPolicyInput = workflowOptions.benchmarkScope === "optimize-model"
        ? await getOptimizeModelGuidedWinnerPolicyInput(hostPaths.inventoryPath, hostPaths.dataDir, benchSession.bench_session_id) : null;
      const publication = await publishReport({
        dataDir: hostPaths.dataDir, resultsDir: hostPaths.resultsDir, cfg: runtime.cfg, session: benchSession,
        recommendationCategory: workflowOptions.recommendationCategory, evalFloorProfile: workflowOptions.evalFloorProfile,
        guidedWinnerPolicyInput, guidedLayer2PolicyInputPath: workflowOptions.guidedLayer2PolicyInputPath,
        guidedDecisionOutputPath: workflowOptions.guidedDecisionOutputPath,
      });
      return publication as ReportPublication;
    },
    async publishExisting(workflowOptions) {
      const cfg = configFor(workflowOptions, effects);
      // A Layer 2 input carries references to every deep session in the
      // comparison. Its publisher resolves that inventory directly; choosing
      // the latest session here would incorrectly make the final model the
      // campaign's provenance owner.
      const reportSession = workflowOptions.guidedLayer2PolicyInputPath
        ? { bench_session_id: "", bench_session_started_at: "", llama_server_version: "unknown" }
        : await latestUnambiguousSession(hostPaths.resultsDir);
      const publication = await publishReport({
        dataDir: hostPaths.dataDir, resultsDir: hostPaths.resultsDir, cfg, session: reportSession,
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
