// Typed boundary between Ink's Guided Run argument builder and the Node
// workflow host. Keeping this parser independent from process spawning avoids
// silently losing explicit target/provenance inputs.

export type GuidedWorkflowCommand = "all" | "report" | "rerun";
export type WorkloadSweep = "baseline" | "kv-cache-fill";
export type BenchmarkScope =
  | "baseline"
  | "load-curves"
  | "exhaustive"
  | "optimize-model"
  | "compare-models";
export type DownloadRetention = "cleanup" | "keep-all" | "keep-top-3" | "keep-top-1";
export type RecommendationCategory =
  | "fastest-usable-eval"
  | "right-sized"
  | "best-balanced-config"
  | "best-balanced-model"
  | "best-long-context"
  | "lowest-memory-usable-chat"
  | "experimental-frontier";
export type EvalFloorProfile =
  | "crawl"
  | "slow"
  | "chat"
  | "fast-chat"
  | "coding-agent"
  | "ultra-fast";
export type TargetWorkloadKind = "kv-cache-fill";
export type KvProfile = "f16" | "q8_0";
export type LimitedPlacementTargetPolicy = "off" | "fastest" | "fastest-with-slower-retry" | "all";

export interface GuidedWorkflowTarget {
  contextTokens: number;
  contextProvenance: string;
  parallelism: number;
  parallelismProvenance: string;
  workloadKind: TargetWorkloadKind | null;
  tokens: number;
  tokensProvenance: string;
  minimumObservedTokens: number;
  minimumObservedTokensProvenance: string;
  primaryKvProfile: KvProfile | null;
  primaryKvProfileProvenance: string;
}

export interface GuidedWorkflowOptions {
  command: GuidedWorkflowCommand;
  refreshCurrentReport: boolean;
  rerunId: string | null;
  configPath: string | null;
  nonInteractive: boolean;
  dryRun: boolean;
  force: boolean;
  model: string | null;
  modelPath: string | null;
  modelPaths: string[];
  scanPaths: string[];
  excludePatterns: string[];
  contextSizes: number[];
  workloadSweep: WorkloadSweep;
  benchmarkScope: BenchmarkScope;
  target: GuidedWorkflowTarget;
  llamaServer: string | null;
  autoFetchLlama: boolean;
  llamaCppBuild: string | null;
  fetchCatalog: boolean;
  catalogIds: string[];
  destination: string | null;
  preset: string | null;
  minimalPolling: boolean;
  recommendationCategory: RecommendationCategory | null;
  evalFloorProfile: EvalFloorProfile | null;
  contextFloor: string | null;
  contextFloorTokens: number;
  guidedLayer2PolicyInputPath: string | null;
  guidedDecisionOutputPath: string | null;
  fullSpeedCurve: boolean;
  /**
   * Explicit second pass that fills the selected configured-capacity edge.
   * The default capacity sweep intentionally stops after the fixed shallow
   * control so long resident-context runs never happen implicitly.
   */
  deepContextValidation: boolean;
  continueSessionId: string | null;
  limitedPlacementTargets: LimitedPlacementTargetPolicy;
  vramUsageWarningPct: number;
  runs: number;
  downloadRetention: DownloadRetention;
}

const workloadSweeps = new Set<WorkloadSweep>(["baseline", "kv-cache-fill"]);
const benchmarkScopes = new Set<BenchmarkScope>([
  "baseline",
  "load-curves",
  "exhaustive",
  "optimize-model",
  "compare-models",
]);
const downloadRetentions = new Set<DownloadRetention>(["cleanup", "keep-all", "keep-top-3", "keep-top-1"]);
const recommendationCategories = new Set<RecommendationCategory>([
  "fastest-usable-eval",
  "right-sized",
  "best-balanced-config",
  "best-balanced-model",
  "best-long-context",
  "lowest-memory-usable-chat",
  "experimental-frontier",
]);
const evalFloorProfiles = new Set<EvalFloorProfile>([
  "crawl",
  "slow",
  "chat",
  "fast-chat",
  "coding-agent",
  "ultra-fast",
]);
const targetWorkloadKinds = new Set<TargetWorkloadKind>(["kv-cache-fill"]);
const kvProfiles = new Set<KvProfile>(["f16", "q8_0"]);
const limitedPlacementTargetPolicies = new Set<LimitedPlacementTargetPolicy>([
  "off", "fastest", "fastest-with-slower-retry", "all",
]);

function defaultOptions(command: GuidedWorkflowCommand): GuidedWorkflowOptions {
  return {
    command,
    refreshCurrentReport: false,
    rerunId: null,
    configPath: null,
    nonInteractive: false,
    dryRun: false,
    force: false,
    model: null,
    modelPath: null,
    modelPaths: [],
    scanPaths: [],
    excludePatterns: [],
    contextSizes: [],
    workloadSweep: "baseline",
    benchmarkScope: "baseline",
    target: {
      contextTokens: 0,
      contextProvenance: "",
      parallelism: 0,
      parallelismProvenance: "",
      workloadKind: null,
      tokens: 0,
      tokensProvenance: "",
      minimumObservedTokens: 0,
      minimumObservedTokensProvenance: "",
      primaryKvProfile: null,
      primaryKvProfileProvenance: "",
    },
    llamaServer: null,
    autoFetchLlama: false,
    llamaCppBuild: null,
    fetchCatalog: false,
    catalogIds: [],
    destination: null,
    preset: null,
    minimalPolling: false,
    recommendationCategory: null,
    evalFloorProfile: null,
    contextFloor: null,
    contextFloorTokens: 0,
    guidedLayer2PolicyInputPath: null,
    guidedDecisionOutputPath: null,
    fullSpeedCurve: false,
    deepContextValidation: false,
    continueSessionId: null,
    limitedPlacementTargets: "off",
    vramUsageWarningPct: -1,
    runs: 0,
    downloadRetention: "cleanup",
  };
}

function requiredValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function integer(value: string, flag: string, minimum = 0): number {
  if (!/^-?\d+$/.test(value)) throw new Error(`${flag} requires an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${flag} must be an integer >= ${minimum}`);
  }
  return parsed;
}

function oneOf<T extends string>(value: string, allowed: ReadonlySet<T>, flag: string): T {
  if (!allowed.has(value as T)) {
    throw new Error(`${flag} has unsupported value '${value}'`);
  }
  return value as T;
}

function csvStrings(value: string): string[] {
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

function csvPositiveIntegers(value: string, flag: string): number[] {
  const values = csvStrings(value).map((part) => integer(part, flag, 1));
  return [...new Set(values)];
}

function jsonPaths(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("-ModelPathsJson requires a JSON string array");
  }
  if (!Array.isArray(parsed) || parsed.some((path) => typeof path !== "string" || !path.trim())) {
    throw new Error("-ModelPathsJson requires a JSON string array");
  }
  return [...new Set(parsed.map((path) => path.trim()))];
}

/**
 * Parse the argument vector produced by Guided Run and the results rerun
 * action. This is
 * intentionally strict: a Node cutover must fail loudly on an unsupported
 * option instead of quietly running a different campaign.
 */
export function parseGuidedWorkflowArgs(argv: readonly string[]): GuidedWorkflowOptions {
  const command = argv[0];
  if (command !== "all" && command !== "report" && command !== "rerun") {
    throw new Error(`Node Guided Run supports 'all', 'report', and 'rerun', received '${command ?? ""}'`);
  }
  const out = defaultOptions(command);
  let limitedPlacementTargetsExplicit = false;
  let benchmarkScopeExplicit = false;

  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "-NonInteractive": out.nonInteractive = true; break;
      case "-DryRun": out.dryRun = true; break;
      case "-Force": out.force = true; break;
      case "-AutoFetchLlama": out.autoFetchLlama = true; break;
      case "-FetchCatalog": out.fetchCatalog = true; break;
      case "-MinimalPolling": out.minimalPolling = true; break;
      case "-FullSpeedCurve": out.fullSpeedCurve = true; break;
      case "-DeepContextValidation": out.deepContextValidation = true; break;
      case "-RefreshCurrent": out.refreshCurrentReport = true; break;
      case "-KeepDownloads": out.downloadRetention = "keep-all"; break;

      case "-Config": out.configPath = requiredValue(argv, i, flag); i++; break;
      case "-Id": out.rerunId = requiredValue(argv, i, flag); i++; break;
      case "-Model": out.model = requiredValue(argv, i, flag); i++; break;
      case "-ModelPath": out.modelPath = requiredValue(argv, i, flag); i++; break;
      case "-ModelPathsJson": out.modelPaths = jsonPaths(requiredValue(argv, i, flag)); i++; break;
      case "-ScanPath": out.scanPaths.push(requiredValue(argv, i, flag)); i++; break;
      case "-ExcludePattern": out.excludePatterns.push(requiredValue(argv, i, flag)); i++; break;
      case "-ContextSizes": out.contextSizes = csvPositiveIntegers(requiredValue(argv, i, flag), flag); i++; break;
      case "-WorkloadSweep": out.workloadSweep = oneOf(requiredValue(argv, i, flag), workloadSweeps, flag); i++; break;
      case "-BenchmarkScope":
        out.benchmarkScope = oneOf(requiredValue(argv, i, flag), benchmarkScopes, flag);
        benchmarkScopeExplicit = true;
        i++;
        break;
      case "-LimitedPlacementTargets":
        out.limitedPlacementTargets = oneOf(requiredValue(argv, i, flag), limitedPlacementTargetPolicies, flag);
        limitedPlacementTargetsExplicit = true;
        i++;
        break;
      case "-TargetContextTokens": out.target.contextTokens = integer(requiredValue(argv, i, flag), flag); i++; break;
      case "-TargetContextProvenance": out.target.contextProvenance = requiredValue(argv, i, flag); i++; break;
      case "-TargetParallelism": out.target.parallelism = integer(requiredValue(argv, i, flag), flag); i++; break;
      case "-TargetParallelismProvenance": out.target.parallelismProvenance = requiredValue(argv, i, flag); i++; break;
      case "-TargetWorkloadKind": out.target.workloadKind = oneOf(requiredValue(argv, i, flag), targetWorkloadKinds, flag); i++; break;
      case "-TargetTokens": out.target.tokens = integer(requiredValue(argv, i, flag), flag); i++; break;
      case "-TargetTokensProvenance": out.target.tokensProvenance = requiredValue(argv, i, flag); i++; break;
      case "-TargetMinimumObservedTokens": out.target.minimumObservedTokens = integer(requiredValue(argv, i, flag), flag); i++; break;
      case "-TargetMinimumObservedTokensProvenance": out.target.minimumObservedTokensProvenance = requiredValue(argv, i, flag); i++; break;
      case "-TargetPrimaryKvProfile": out.target.primaryKvProfile = oneOf(requiredValue(argv, i, flag), kvProfiles, flag); i++; break;
      case "-TargetPrimaryKvProfileProvenance": out.target.primaryKvProfileProvenance = requiredValue(argv, i, flag); i++; break;
      case "-LlamaServer": out.llamaServer = requiredValue(argv, i, flag); i++; break;
      case "-LlamaCppBuild": out.llamaCppBuild = requiredValue(argv, i, flag); i++; break;
      case "-CatalogId": out.catalogIds = csvStrings(requiredValue(argv, i, flag)); i++; break;
      case "-Destination": out.destination = requiredValue(argv, i, flag); i++; break;
      case "-Preset": out.preset = requiredValue(argv, i, flag); i++; break;
      case "-RecommendationCategory":
        out.recommendationCategory = oneOf(requiredValue(argv, i, flag), recommendationCategories, flag); i++; break;
      case "-EvalFloorProfile":
        out.evalFloorProfile = oneOf(requiredValue(argv, i, flag), evalFloorProfiles, flag); i++; break;
      case "-ContextFloor": out.contextFloor = requiredValue(argv, i, flag); i++; break;
      case "-ContextFloorTokens": out.contextFloorTokens = integer(requiredValue(argv, i, flag), flag, 1); i++; break;
      case "-GuidedLayer2PolicyInputPath": out.guidedLayer2PolicyInputPath = requiredValue(argv, i, flag); i++; break;
      case "-GuidedDecisionOutputPath": out.guidedDecisionOutputPath = requiredValue(argv, i, flag); i++; break;
      case "-ContinueSession": out.continueSessionId = requiredValue(argv, i, flag); i++; break;
      case "-VramUsageWarningPct": out.vramUsageWarningPct = integer(requiredValue(argv, i, flag), flag, -1); i++; break;
      case "-Runs": out.runs = integer(requiredValue(argv, i, flag), flag); i++; break;
      case "-DownloadRetention":
        out.downloadRetention = oneOf(requiredValue(argv, i, flag), downloadRetentions, flag); i++; break;
      default:
        throw new Error(`unsupported Node Guided Run option '${flag}'`);
    }
  }

  if (out.contextFloor && out.contextFloorTokens > 0) {
    throw new Error("-ContextFloor and -ContextFloorTokens are mutually exclusive");
  }
  if (!benchmarkScopeExplicit && out.workloadSweep === "kv-cache-fill") {
    out.benchmarkScope = out.fullSpeedCurve ? "exhaustive" : "load-curves";
  }
  if (!limitedPlacementTargetsExplicit) {
    out.limitedPlacementTargets = out.benchmarkScope === "optimize-model"
      ? "fastest-with-slower-retry"
      : "off";
  }
  if (out.command === "rerun" && !out.rerunId) {
    throw new Error("rerun requires -Id");
  }
  if (out.refreshCurrentReport && out.command !== "report") {
    throw new Error("-RefreshCurrent is supported only by the Node report command");
  }
  if (out.command !== "rerun" && out.rerunId) {
    throw new Error("-Id is supported only by the Node rerun command");
  }
  if (out.guidedDecisionOutputPath && out.benchmarkScope !== "optimize-model") {
    throw new Error("-GuidedDecisionOutputPath requires -BenchmarkScope optimize-model");
  }
  if (out.deepContextValidation && (
    out.command !== "all"
    || out.workloadSweep !== "kv-cache-fill"
    || (out.benchmarkScope !== "load-curves" && out.benchmarkScope !== "exhaustive")
  )) {
    throw new Error("-DeepContextValidation requires an all run with a load-curves or exhaustive KV cache fill scope");
  }
  if (out.continueSessionId && !out.deepContextValidation) {
    throw new Error("-ContinueSession requires -DeepContextValidation");
  }
  if (out.deepContextValidation && !out.continueSessionId) {
    throw new Error("-DeepContextValidation requires -ContinueSession so the added rows remain in the original report session");
  }
  if (out.benchmarkScope === "optimize-model" || out.benchmarkScope === "compare-models") {
    if (!out.recommendationCategory || !out.evalFloorProfile) {
      throw new Error(`${out.benchmarkScope} requires recommendation category and eval floor profile`);
    }
    if (out.minimalPolling) {
      throw new Error(`${out.benchmarkScope} requires full telemetry`);
    }
    // Catalog target scopes need every selected artifact available for the
    // campaign and its final comparison. Keep this invariant at the direct
    // CLI boundary as well as in the Ink argument builder.
    if (out.fetchCatalog) out.downloadRetention = "keep-all";
  }
  return out;
}
