// Pure wizard-state logic for the guided-run flow: scope/preset resolution,
// local/catalog model scanning, target derivation, and the `all` argument
// builder — all free of React/Ink so it can be unit-tested deterministically.
// GuidedRunView.tsx wires these decisions to component state, phase
// transitions, and callbacks (same split as resultMenu/resultsMenu.ts).
import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  filterCatalog,
  type CatalogEntry,
  type Preset,
} from "../api.js";
import { CAPABILITY_CLASSES, type CapabilityClassFilter } from "./multiModelCampaign.js";
import {
  EVAL_FLOOR_PROFILES,
  type EvalFloorProfile as WinnerEvalFloorProfile,
} from "../../engine/results/winnerPolicy.js";

export const GUIDED_SELECTABLE_CAPABILITY_CLASSES = CAPABILITY_CLASSES.filter(
  (capabilityClass) => capabilityClass !== "unknown",
);

export const ALL_RUNS_VALUES: number[] = [0, 1, 3, 5];
export const DOWNLOAD_RETENTION_VALUES = ["cleanup", "keep-all"] as const;
export type DownloadRetention = (typeof DOWNLOAD_RETENTION_VALUES)[number];
const WORKLOAD_SWEEP_VALUES = ["baseline", "kv-cache-fill"] as const;
export type WorkloadSweep = (typeof WORKLOAD_SWEEP_VALUES)[number];
export const BENCHMARK_SCOPE_VALUES = ["baseline", "load-curves", "exhaustive", "optimize-model", "compare-models"] as const;
export type BenchmarkScope = (typeof BENCHMARK_SCOPE_VALUES)[number];
export const TARGET_WORKLOAD_KIND_VALUES = ["kv-cache-fill"] as const;
export type TargetWorkloadKind = (typeof TARGET_WORKLOAD_KIND_VALUES)[number];
export const PRIMARY_KV_PROFILE_VALUES = ["f16", "q8_0"] as const;
export type PrimaryKvProfile = (typeof PRIMARY_KV_PROFILE_VALUES)[number];
export const LIMITED_PLACEMENT_TARGET_POLICY_VALUES = ["off", "fastest", "fastest-with-slower-retry", "all"] as const;
export type LimitedPlacementTargetPolicy = (typeof LIMITED_PLACEMENT_TARGET_POLICY_VALUES)[number];
export const GUIDED_TARGET_PROVENANCE = "guided-run-explicit";
export const GUIDED_RECOMMENDED_TARGET_PROVENANCE = "guided-run-recommended";
// Order mirrors CATEGORY_DEFINITIONS in winnerPolicy.ts: the optimize-model
// options first (fastest-usable-eval, right-sized, best-balanced-config,
// then best-long-context and lowest-memory-usable-chat, landed by
// 2026-07-25-reachable-categories-and-context-floor.md), then the
// compare-models-only best-balanced-model last.
//
// experimental-frontier is deliberately NOT included here. Its only possible
// wizard host would be optimize-model, whose session resolves to exactly one
// model_path/variant. Every candidate would therefore share one capability
// value, making the category's "largest model" objective a no-op. The value
// remains part of the persisted winner-policy taxonomy for compatibility with
// existing results, but Guided Run does not initiate it.
export const RECOMMENDATION_CATEGORY_VALUES = [
  "fastest-usable-eval",
  "right-sized",
  "best-balanced-config",
  "best-long-context",
  "lowest-memory-usable-chat",
  "best-balanced-model",
] as const;
export type RecommendationCategory = (typeof RECOMMENDATION_CATEGORY_VALUES)[number];
export type EvalFloorProfile = WinnerEvalFloorProfile;
export const DEFAULT_OPTIMIZE_RECOMMENDATION_CATEGORY: RecommendationCategory = "best-balanced-config";
export const DEFAULT_EVAL_FLOOR_PROFILE: EvalFloorProfile = "chat";
export const DEFAULT_VRAM_WARNING_PCT = 10;
export const VRAM_WARNING_STEP = 5;

export function next<T>(values: readonly T[], current: T): T {
  const i = values.indexOf(current);
  return values[(i + 1) % values.length];
}

export function previous<T>(values: readonly T[], current: T): T {
  const i = values.indexOf(current);
  return values[(i <= 0 ? values.length : i) - 1]!;
}

export function retentionLabel(policy: DownloadRetention): string {
  switch (policy) {
    case "keep-all": return "keep all (store downloaded models in the model folder)";
    default: return "yes (delete each downloaded model when its bench finishes)";
  }
}

export function workloadSweepLabel(mode: WorkloadSweep): string {
  switch (mode) {
    case "kv-cache-fill": return "baseline + KV cache fill ladder";
    default: return "baseline only";
  }
}

export function benchmarkScopeLabel(scope: BenchmarkScope): string {
  switch (scope) {
    case "load-curves": return "baseline + KV cache fill ladder";
    case "exhaustive": return "exhaustive (KV cache fill ladder + complete speed scan)";
    case "optimize-model": return "optimize one model (test all planned allocations)";
    case "compare-models": return "Compare models (screen, then validate)";
    default: return "baseline (fast calibration only)";
  }
}

export function evalFloorTps(profile: EvalFloorProfile): number {
  return EVAL_FLOOR_PROFILES[profile].evalFloorTps;
}

export const RECOMMENDED_KV_EVIDENCE_SLACK_TOKENS = 1024;
export const RECOMMENDED_VALIDATION_DEPTH_TOKENS = 32000;
export const DEFAULT_CONTEXT_RESERVE_TOKENS = 512;
export const DEFAULT_GENERATED_TOKENS = 128;

export function recommendedMinimumObservedTokens(targetTokens: number): number {
  return Math.max(1, Math.trunc(targetTokens) - RECOMMENDED_KV_EVIDENCE_SLACK_TOKENS);
}

export function finiteInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function maximumValidValidationDepthTokens(
  contextTokens: number,
  contextReserveTokens = DEFAULT_CONTEXT_RESERVE_TOKENS,
  generatedTokens = DEFAULT_GENERATED_TOKENS,
): number {
  return Math.max(
    0,
    finiteInteger(contextTokens, 0)
      - finiteInteger(contextReserveTokens, DEFAULT_CONTEXT_RESERVE_TOKENS)
      - finiteInteger(generatedTokens, DEFAULT_GENERATED_TOKENS),
  );
}

export function recommendedValidationDepthTokens(
  contextTokens: number,
  contextReserveTokens = DEFAULT_CONTEXT_RESERVE_TOKENS,
  generatedTokens = DEFAULT_GENERATED_TOKENS,
): number | null {
  const maximum = maximumValidValidationDepthTokens(
    contextTokens,
    contextReserveTokens,
    generatedTokens,
  );
  return maximum > 0 ? Math.min(RECOMMENDED_VALIDATION_DEPTH_TOKENS, maximum) : null;
}

export function targetContextFromSelection(
  contextSizes: readonly number[] | null | undefined,
  targeted: boolean,
): number | null {
  if (!targeted || contextSizes?.length !== 1) return null;
  const value = Math.trunc(contextSizes[0]!);
  return value > 0 ? value : null;
}

export function recommendationCategoryLabel(category: RecommendationCategory | null): string {
  if (!category) return "<choose>";
  if (category === "best-balanced-model") return "Best-balanced model (experimental)";
  // fastest-usable-eval, best-long-context, and lowest-memory-usable-chat are
  // not tagged "experimental" in README.md; right-sized and
  // best-balanced-config are. Mirror that distinction here instead of
  // blanket-labelling every non-default category as experimental.
  if (category === "fastest-usable-eval" || category === "best-long-context" || category === "lowest-memory-usable-chat") {
    return category;
  }
  return category + " (experimental)";
}

export function evalFloorProfileLabel(profile: EvalFloorProfile | null): string {
  if (!profile) return "<choose>";
  const operator = profile === "crawl" ? ">" : ">=";
  return profile + " (generation " + operator + " " + evalFloorTps(profile) + " tok/s)";
}

export function policyForBenchmarkScope(scope: BenchmarkScope): {
  workloadSweep: WorkloadSweep;
  fullSpeedCurve: boolean;
  optimizeModel: boolean;
  compareModels: boolean;
} {
  switch (scope) {
    case "load-curves": return { workloadSweep: "kv-cache-fill", fullSpeedCurve: false, optimizeModel: false, compareModels: false };
    case "exhaustive": return { workloadSweep: "kv-cache-fill", fullSpeedCurve: true, optimizeModel: false, compareModels: false };
    case "optimize-model": return { workloadSweep: "baseline", fullSpeedCurve: true, optimizeModel: true, compareModels: false };
    case "compare-models": return { workloadSweep: "baseline", fullSpeedCurve: false, optimizeModel: false, compareModels: true };
    default: return { workloadSweep: "baseline", fullSpeedCurve: false, optimizeModel: false, compareModels: false };
  }
}

export function limitedPlacementTargetPolicyForScope(scope: BenchmarkScope): LimitedPlacementTargetPolicy {
  return scope === "optimize-model" ? "fastest-with-slower-retry" : "off";
}

export function limitedPlacementTargetPolicyLabel(policy: LimitedPlacementTargetPolicy): string {
  switch (policy) {
    case "fastest": return "only the fastest";
    case "fastest-with-slower-retry": return "fastest, retry slower on failure";
    case "all": return "all limited configurations";
    default: return "off";
  }
}

export interface GuidedOptimizeTarget {
  contextTokens: number;
  parallelism: number;
  workloadKind: TargetWorkloadKind;
  targetTokens: number;
  targetTokensProvenance?: string;
  minimumObservedTokens: number;
  minimumObservedTokensProvenance?: string;
  primaryKvProfile: PrimaryKvProfile;
}

export function recommendationCategoryForScope(
  scope: BenchmarkScope,
  current: RecommendationCategory | null,
): RecommendationCategory | null {
  if (scope === "compare-models") return "best-balanced-model";
  if (scope === "optimize-model") {
    return current && current !== "best-balanced-model"
      ? current
      : DEFAULT_OPTIMIZE_RECOMMENDATION_CATEGORY;
  }
  return current === "best-balanced-model" ? null : current;
}

export function modelNameFromGgufFileName(fileName: string): string {
  const base = fileName
    .replace(/\.gguf$/i, "")
    .replace(/-\d{5}-of-\d{5}$/i, "");
  const patterns = [
    /^(.+?)[.-](UD-Q\d+_K_XL)$/i,
    /^(.+?)[.-](UD-Q\d+_K_M)$/i,
    /^(.+?)[.-](UD-Q\d+_K_S)$/i,
    /^(.+?)[.-](Q\d+_K_[A-Z]+)$/i,
    /^(.+?)[.-](Q\d+_\d+)$/i,
    /^(.+?)[.-](IQ\d+_[A-Z_]+)$/i,
    /^(.+?)[.-](MXFP4|BF16|F16|F32)$/i,
  ];
  for (const pattern of patterns) {
    const match = base.match(pattern);
    if (match?.[1]) return match[1];
  }
  return base;
}

interface GgufShardIdentity {
  base: string;
  index: number;
  total: number;
}

function ggufShardIdentity(fileName: string): GgufShardIdentity | null {
  const match = fileName.match(/^(?<base>.+)-(?<index>\d{5})-of-(?<total>\d{5})\.gguf$/i);
  if (!match?.groups) return null;
  return {
    base: match.groups.base,
    index: Number.parseInt(match.groups.index, 10),
    total: Number.parseInt(match.groups.total, 10),
  };
}

export function isSelectableModelGguf(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith(".gguf") || lower.startsWith("mmproj")) return false;
  const shard = ggufShardIdentity(fileName);
  return !shard || (shard.index === 1 && shard.total >= 1);
}

export interface GuidedModelChoice {
  value: string;
  label: string;
  model: string;
  catalogId?: string;
  modelPath?: string;
  modelSizeBytes?: number;
  shardPaths?: readonly string[];
}

export function scanLocalModelChoices(root: string): GuidedModelChoice[] {
  if (!root.trim() || !existsSync(root)) return [];
  const stack = [root];
  const choices: GuidedModelChoice[] = [];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const files: Array<{ entry: string; path: string; sizeBytes: number }> = [];
    for (const entry of entries) {
      const path = resolve(dir, entry);
      try {
        const st = statSync(path);
        if (st.isDirectory()) stack.push(path);
        else if (st.isFile()) files.push({ entry, path, sizeBytes: st.size });
      } catch {
        // Ignore files that disappear or cannot be read during the scan.
      }
    }
    for (const file of files) {
      if (!isSelectableModelGguf(file.entry)) continue;
      const shard = ggufShardIdentity(file.entry);
      let modelFiles = [file];
      if (shard) {
        const siblings = files.flatMap((candidate) => {
          const sibling = ggufShardIdentity(candidate.entry);
          return sibling
            && sibling.base.toLowerCase() === shard.base.toLowerCase()
            && sibling.total === shard.total
            && sibling.index >= 1
            && sibling.index <= shard.total
            ? [{ ...candidate, shardIndex: sibling.index }]
            : [];
        }).sort((left, right) => left.shardIndex - right.shardIndex);
        const siblingIndexes = new Set(siblings.map(sibling => sibling.shardIndex));
        const complete = Array.from(
          { length: shard.total },
          (_, index) => index + 1,
        ).every(index => siblingIndexes.has(index));
        if (!complete) continue;
        modelFiles = siblings;
      }
      choices.push({
        value: `path:${file.path}`,
        label: file.entry,
        model: modelNameFromGgufFileName(file.entry),
        modelPath: file.path,
        modelSizeBytes: modelFiles.reduce((sum, modelFile) => sum + modelFile.sizeBytes, 0),
        shardPaths: modelFiles.map(modelFile => modelFile.path),
      });
    }
  }
  return choices.sort((left, right) => left.label.localeCompare(right.label));
}
export function scanLocalModelNames(root: string): string[] {
  return [...new Set(scanLocalModelChoices(root).map(choice => choice.model))].sort();
}

export function catalogExactModelChoices(entries: CatalogEntry[]): GuidedModelChoice[] {
  return entries
    .filter(entry => isSelectableModelGguf(entry.hf_file) && !entry.model.toLowerCase().startsWith("mmproj"))
    .map(entry => ({
      value: `catalog:${entry.id}`,
      label: `${entry.model} [${entry.variant ?? entry.hf_file}]`,
      model: entry.model,
      catalogId: entry.id,
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

export function decodeExactModelSelection(value: string | null): {
  catalogId?: string;
  modelPath?: string;
} | null {
  if (!value) return null;
  if (value.startsWith("catalog:") && value.length > "catalog:".length) {
    return { catalogId: value.slice("catalog:".length) };
  }
  if (value.startsWith("path:") && value.length > "path:".length) {
    return { modelPath: value.slice("path:".length) };
  }
  return null;
}

export function catalogModelNamesForScope(
  catalog: CatalogEntry[],
  presets: Record<string, Preset>,
  scope: string,
): string[] {
  const entries = (() => {
    if (scope === "all" || scope === "custom") return catalog;
    const preset = presets[scope];
    if (!preset) return catalog;
    if (preset.models === "*") return catalog;
    if (Array.isArray(preset.models)) return filterCatalog(catalog, { catalogId: preset.models.join(",") });
    return catalog;
  })();
  return [...new Set(entries
    .filter(e => isSelectableModelGguf(e.hf_file) && !e.model.toLowerCase().startsWith("mmproj"))
    .map(e => e.model)
    .filter(Boolean))]
    .sort();
}

export function catalogEntriesForPresetScopes(
  catalog: CatalogEntry[],
  presets: Record<string, Preset>,
  scopes: string[],
): CatalogEntry[] {
  if (scopes.includes("all")) return catalog;
  const byId = new Map<string, CatalogEntry>();
  for (const scope of scopes) {
    const preset = presets[scope];
    if (!preset) continue;
    const entries = preset.models === "*"
      ? catalog
      : Array.isArray(preset.models)
        ? filterCatalog(catalog, { catalogId: preset.models.join(",") })
        : [];
    for (const entry of entries) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

export function catalogIdsForPresetScopes(
  catalog: CatalogEntry[],
  presets: Record<string, Preset>,
  scopes: string[],
): string {
  return catalogEntriesForPresetScopes(catalog, presets, scopes)
    .map(e => e.id)
    .join(",");
}

export function catalogModelNamesForCatalogIds(catalog: CatalogEntry[], catalogIds: string): string[] {
  return [...new Set(filterCatalog(catalog, { catalogId: catalogIds })
    .filter(e => isSelectableModelGguf(e.hf_file) && !e.model.toLowerCase().startsWith("mmproj"))
    .map(e => e.model)
    .filter(Boolean))]
    .sort();
}

export function catalogModelValuesForScope(
  catalog: CatalogEntry[],
  presets: Record<string, Preset>,
  scope: string,
  catalogIds: string,
  exactModel: boolean,
): string[] {
  if (!exactModel) {
    return catalogIds
      ? catalogModelNamesForCatalogIds(catalog, catalogIds)
      : catalogModelNamesForScope(catalog, presets, scope);
  }
  const entries = catalogIds
    ? filterCatalog(catalog, { catalogId: catalogIds })
    : catalogEntriesForPresetScopes(catalog, presets, [scope]);
  return catalogExactModelChoices(entries).map(choice => choice.value);
}

export function reconcileGuidedModelSelection(current: string | null, choices: string[]): string | null {
  if (current === null) return null;
  return choices.includes(current) ? current : null;
}

export function compactPath(path: string, max = 58): string {
  if (path.length <= max) return path;
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const tail = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    const prefix = /^[A-Za-z]:/.test(normalized) ? normalized.slice(0, 2) : "";
    return `${prefix}/.../${tail}`;
  }
  return `...${path.slice(Math.max(0, path.length - max + 3))}`;
}

export function countGgufModels(root: string): number {
  return scanLocalModelChoices(root).length;
}

export type LlamaDecisionLike =
  | { kind: "download"; build: string }
  | { kind: "local"; path: string }
  | null;

// Context floor for lowest-memory-usable-chat: a preset name (read from
// config.recommendation.context_floor_presets, never hardcoded here) or an
// explicit manual token count. The two are structurally exclusive -- a
// selection is EITHER a preset OR a manual count, never both at once -- so
// "both set" is unrepresentable rather than merely unvalidated: buildAllArgs
// below can only ever emit one of them from this shape. `tokens: null` in the manual
// arm means "manual chosen, no value entered/submitted yet" and never
// reaches buildAllArgs as an emitted flag.
export const CONTEXT_FLOOR_MANUAL_OPTION = "manual";
export type ContextFloorSelectionValue =
  | { kind: "preset"; preset: string }
  | { kind: "manual"; tokens: number | null };
export type ContextFloorSelection = ContextFloorSelectionValue | null;

export function contextFloorSelectionLabel(selection: ContextFloorSelection): string {
  if (!selection) return "<choose>";
  if (selection.kind === "manual") {
    return selection.tokens === null ? "manual (<choose>)" : `manual (${selection.tokens} tokens)`;
  }
  return selection.preset;
}

// Mirrors the "category"/"floor" in-place cycling rows: advances one step
// through [...presetNames, "manual"]. Landing on a preset commits it
// directly; landing on "manual" returns a fresh (unentered) manual
// selection -- GuidedRunView opens TargetNumberInputView for it and only
// commits a concrete token count on submit, so an abandoned (esc) entry
// leaves the prior committed selection untouched rather than resting in an
// incomplete state.
export function computeContextFloorStepPatch(
  current: ContextFloorSelection,
  presetNames: readonly string[],
): ContextFloorSelectionValue {
  const cycle: string[] = [...presetNames, CONTEXT_FLOOR_MANUAL_OPTION];
  const currentToken = current?.kind === "manual"
    ? CONTEXT_FLOOR_MANUAL_OPTION
    : current?.preset ?? CONTEXT_FLOOR_MANUAL_OPTION;
  const nextToken = next(cycle, currentToken);
  return nextToken === CONTEXT_FLOOR_MANUAL_OPTION
    ? { kind: "manual", tokens: null }
    : { kind: "preset", preset: nextToken };
}

export interface AllArgsOpts {
  decision: LlamaDecisionLike;
  modelFolder: string;
  fetchCatalog: boolean;
  model: string | null;
  modelPaths?: readonly string[] | null;
  customIds: string;
  currentPreset: string;
  runs: number;
  downloadRetention: DownloadRetention;
  recommendationCategory?: RecommendationCategory | null;
  evalFloorProfile?: EvalFloorProfile | null;
  contextFloorSelection?: ContextFloorSelection;
  minimalPolling: boolean;
  vramUsageWarningPct?: number | null;
  rerunAll: boolean;
  contextSizes?: number[] | null;
  workloadSweep: WorkloadSweep;
  fullSpeedCurve?: boolean;
  benchmarkScope?: BenchmarkScope;
  limitedPlacementTargetPolicy?: LimitedPlacementTargetPolicy;
  optimizeTarget?: GuidedOptimizeTarget | null;
}

// Pure arg builder for `all` (exported for tests). An exact catalog/file
// selection overrides the preset/custom pool; legacy name selections still use
// -Model. -Runs passes the per-config run count through.
export function buildAllArgs(o: AllArgsOpts): { args: string[]; label: string } {
  const args: string[] = ["all"];
  const parts: string[] = [];
  const effectiveBenchmarkScope = o.benchmarkScope
    ?? (o.workloadSweep === "kv-cache-fill"
      ? (o.fullSpeedCurve ? "exhaustive" : "load-curves")
      : "baseline");
  const optimizeModel = effectiveBenchmarkScope === "optimize-model";
  const compareModels = effectiveBenchmarkScope === "compare-models";
  const targetedScope = optimizeModel || compareModels;
  if (targetedScope && o.minimalPolling) {
    throw new Error("targeted campaigns require full telemetry for balanced resource evidence");
  }
  if (targetedScope && (!o.recommendationCategory || !o.evalFloorProfile)) {
    throw new Error("targeted campaigns require a recommendation category and generation floor profile");
  }
  const effectiveDownloadRetention = targetedScope && o.fetchCatalog
    ? "keep-all"
    : o.downloadRetention;
  if (o.decision?.kind === "download") {
    args.push("-AutoFetchLlama"); parts.push("-AutoFetchLlama");
    if (o.decision.build) { args.push("-LlamaCppBuild", o.decision.build); parts.push(`-LlamaCppBuild ${o.decision.build}`); }
  } else if (o.decision?.kind === "local") {
    args.push("-LlamaServer", o.decision.path); parts.push(`-LlamaServer "${o.decision.path}"`);
  }
  const folder = o.modelFolder.trim();
  if (folder) {
    args.push("-ScanPath", folder); parts.push(`-ScanPath "${folder}"`);
    if (o.fetchCatalog) {
      args.push("-Destination", folder); parts.push(`-Destination "${folder}"`);
    }
  }
  if (o.fetchCatalog) { args.push("-FetchCatalog"); parts.push("-FetchCatalog"); }
  const exactModel = decodeExactModelSelection(o.model);
  const localComparePaths = compareModels && !o.fetchCatalog
    ? [...new Set((o.modelPaths ?? []).filter(path => path.trim().length > 0))]
    : [];
  if (compareModels && !o.fetchCatalog) {
    if (localComparePaths.length > 0) {
      const pathsJson = JSON.stringify(localComparePaths);
      args.push("-ModelPathsJson", pathsJson);
      parts.push(`-ModelPathsJson <${localComparePaths.length} exact paths>`);
    }
  } else if (exactModel?.catalogId) {
    args.push("-CatalogId", exactModel.catalogId);
    parts.push(`-CatalogId "${exactModel.catalogId}"`);
  } else if (exactModel?.modelPath) {
    args.push("-ModelPath", exactModel.modelPath);
    parts.push(`-ModelPath "${exactModel.modelPath}"`);
  } else if (o.model) {
    args.push("-Model", o.model); parts.push(`-Model "${o.model}"`);
  } else if (o.fetchCatalog && o.customIds) {
    args.push("-CatalogId", o.customIds); parts.push(`-CatalogId "${o.customIds}"`);
  } else if (o.fetchCatalog && o.currentPreset !== "all" && o.currentPreset !== "custom") {
    args.push("-Preset", o.currentPreset); parts.push(`-Preset ${o.currentPreset}`);
  }
  const customContextSizes = !compareModels && o.fetchCatalog && o.customIds && o.contextSizes && o.contextSizes.length > 0
    ? o.contextSizes
    : null;
  if (customContextSizes) {
    const csv = customContextSizes.join(",");
    args.push("-ContextSizes", csv); parts.push(`-ContextSizes ${csv}`);
  }
  if (o.workloadSweep !== "baseline") {
    args.push("-WorkloadSweep", o.workloadSweep);
    parts.push(`-WorkloadSweep ${o.workloadSweep}`);
  }
  if (o.fullSpeedCurve) { args.push("-FullSpeedCurve"); parts.push("-FullSpeedCurve"); }
  if (!targetedScope && effectiveBenchmarkScope !== "baseline") {
    args.push("-BenchmarkScope", effectiveBenchmarkScope);
    parts.push(`-BenchmarkScope ${effectiveBenchmarkScope}`);
  }
  if (o.limitedPlacementTargetPolicy) {
    args.push("-LimitedPlacementTargets", o.limitedPlacementTargetPolicy);
    parts.push(`-LimitedPlacementTargets ${o.limitedPlacementTargetPolicy}`);
  }
  if (targetedScope) {
    const target = o.optimizeTarget;
    if (!target) throw new Error(`${effectiveBenchmarkScope} requires an explicit target`);
    args.push("-BenchmarkScope", optimizeModel ? "optimize-model" : "compare-models");
    parts.push(`-BenchmarkScope ${optimizeModel ? "optimize-model" : "compare-models"}`);
    args.push("-TargetContextTokens", String(target.contextTokens));
    args.push("-TargetContextProvenance", GUIDED_TARGET_PROVENANCE);
    args.push("-TargetParallelism", String(target.parallelism));
    args.push("-TargetParallelismProvenance", GUIDED_TARGET_PROVENANCE);
    args.push("-TargetPrimaryKvProfile", target.primaryKvProfile);
    args.push("-TargetPrimaryKvProfileProvenance", GUIDED_TARGET_PROVENANCE);
    parts.push(
      `-TargetContextTokens ${target.contextTokens}`,
      `-TargetParallelism ${target.parallelism}`,
      `-TargetPrimaryKvProfile ${target.primaryKvProfile}`,
    );
    if (compareModels) {
      args.push("-ContextSizes", String(target.contextTokens));
      parts.push(`-ContextSizes ${target.contextTokens}`);
    } else {
      const targetTokensProvenance = target.targetTokensProvenance ?? GUIDED_TARGET_PROVENANCE;
      const minimumObservedTokensProvenance = target.minimumObservedTokensProvenance ?? GUIDED_TARGET_PROVENANCE;
      args.push("-TargetWorkloadKind", target.workloadKind);
      args.push("-TargetTokens", String(target.targetTokens));
      args.push("-TargetTokensProvenance", targetTokensProvenance);
      args.push("-TargetMinimumObservedTokens", String(target.minimumObservedTokens));
      args.push("-TargetMinimumObservedTokensProvenance", minimumObservedTokensProvenance);
      parts.push(
        `-TargetWorkloadKind ${target.workloadKind}`,
        `-TargetTokens ${target.targetTokens}`,
        `-TargetMinimumObservedTokens ${target.minimumObservedTokens}`,
      );
    }
  }
  if (o.runs > 0)        { args.push("-Runs", String(o.runs)); parts.push(`-Runs ${o.runs}`); }
  if (effectiveDownloadRetention !== "cleanup") {
    args.push("-DownloadRetention", effectiveDownloadRetention);
    parts.push(`-DownloadRetention ${effectiveDownloadRetention}`);
  }
  if (targetedScope) {
    args.push("-RecommendationCategory", o.recommendationCategory!);
    parts.push("-RecommendationCategory " + o.recommendationCategory);
    args.push("-EvalFloorProfile", o.evalFloorProfile!);
    parts.push("-EvalFloorProfile " + o.evalFloorProfile);
    // Only lowest-memory-usable-chat reads a context floor; every other
    // category emits neither flag. The selection's own shape (preset XOR
    // manual, see ContextFloorSelection) makes emitting both structurally
    // impossible here -- exactly one branch below can ever push an arg.
    if (o.recommendationCategory === "lowest-memory-usable-chat" && o.contextFloorSelection) {
      if (o.contextFloorSelection.kind === "preset") {
        args.push("-ContextFloor", o.contextFloorSelection.preset);
        parts.push(`-ContextFloor ${o.contextFloorSelection.preset}`);
      } else if (o.contextFloorSelection.tokens !== null) {
        args.push("-ContextFloorTokens", String(o.contextFloorSelection.tokens));
        parts.push(`-ContextFloorTokens ${o.contextFloorSelection.tokens}`);
      }
    }
  }
  if (o.rerunAll || targetedScope) { args.push("-Force"); parts.push("-Force"); }
  if (o.minimalPolling)  { args.push("-MinimalPolling"); parts.push("-MinimalPolling"); }
  if (typeof o.vramUsageWarningPct === "number" && Number.isFinite(o.vramUsageWarningPct)) {
    args.push("-VramUsageWarningPct", String(o.vramUsageWarningPct));
    parts.push(`-VramUsageWarningPct ${o.vramUsageWarningPct}`);
  }
  return { args, label: parts.length ? `all ${parts.join(" ")}` : "all" };
}

export type TargetNumberField = "contextTokens" | "parallelism" | "targetTokens" | "minimumObservedTokens";

export interface GuidedRunSession {
  fetchCatalog?: boolean;
  modelFolder?: string;
  model?: string | null;
  currentPreset?: string;
  customIds?: string;
  customModelPaths?: string[] | null;
  customCtxSizes?: number[] | null;
  workloadSweep?: WorkloadSweep;
  benchmarkScope?: BenchmarkScope;
  limitedPlacementTargetPolicy?: LimitedPlacementTargetPolicy;
  recommendationCategory?: RecommendationCategory | null;
  evalFloorProfile?: EvalFloorProfile;
  contextFloorSelection?: ContextFloorSelection;
  targetContextTokens?: number | null;
  targetParallelism?: number | null;
  targetWorkloadKind?: TargetWorkloadKind | null;
  targetTokens?: number | null;
  targetTokensProvenance?: string | null;
  targetMinimumObservedTokens?: number | null;
  targetMinimumObservedTokensProvenance?: string | null;
  targetPrimaryKvProfile?: PrimaryKvProfile | null;
  targetCustom?: boolean;
  runs?: number;
  downloadRetention?: DownloadRetention;
  minimalPolling?: boolean;
  vramUsageWarningPct?: number;
  llamaDecision?: { kind: "download"; build: string } | { kind: "local"; path: string } | null;
  capabilityClassFilter?: CapabilityClassFilter;
}

export function clampVramWarningPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value / VRAM_WARNING_STEP) * VRAM_WARNING_STEP));
}

// ---------------------------------------------------------------------------
// Trickier wizard transitions: scope changes, custom-selection persistence,
// and target-setup derivation. Each function takes the current relevant state
// slice plus whatever external (catalog/preset/config) data it needs, and
// returns the patch GuidedRunView should apply via its existing setState
// calls and onSessionChange. No React/Ink, no I/O — deterministic and unit
// tested in guidedRunReducer.test.mjs.
// ---------------------------------------------------------------------------

export interface ScopeSelectionPatch {
  currentPreset: string;
  selectedScopeNames: string[];
  customIds: string;
  customCtxSizes: null;
  model: string | null;
}

// Mirrors the former GuidedRunView#applyScopeSelection body: a single named
// tier (not "all") clears customIds; "all" clears it too; two or more named
// tiers expand to an explicit catalog id list. The previously selected model
// survives only if it is still a valid choice under the new scope.
export function computeScopeSelectionPatch(
  checked: string[],
  currentModel: string | null,
  optimizeModel: boolean,
  catalog: CatalogEntry[],
  presets: Record<string, Preset>,
): ScopeSelectionPatch {
  const nextScopes = checked.length > 0 ? checked : ["all"];
  const nextCustomIds = nextScopes.length === 1 && nextScopes[0] !== "all"
    ? ""
    : nextScopes[0] === "all"
      ? ""
      : catalogIdsForPresetScopes(catalog, presets, nextScopes);
  const nextPreset = nextCustomIds ? "all" : (nextScopes[0] ?? "all");
  const nextModels = catalogModelValuesForScope(catalog, presets, nextPreset, nextCustomIds, optimizeModel);
  const nextModel = currentModel && nextModels.includes(currentModel) ? currentModel : null;
  return {
    currentPreset: nextPreset,
    selectedScopeNames: nextCustomIds ? nextScopes : [nextPreset],
    customIds: nextCustomIds,
    customCtxSizes: null,
    model: nextModel,
  };
}

export interface PresetStepPatch {
  currentPreset: string;
  selectedScopeNames: string[];
  customIds: "";
  customCtxSizes: null;
  model: string | null;
}

// Mirrors the former GuidedRunView#stepPresetScope body: left/right cycles
// through the named preset tiers (a custom selection always steps back to
// "all" first), and the previously selected model survives only if valid
// under the new tier.
export function computePresetStepPatch(
  direction: 1 | -1,
  customIds: string,
  presetCycleNames: string[],
  currentPreset: string,
  currentModel: string | null,
  optimizeModel: boolean,
  catalog: CatalogEntry[],
  presets: Record<string, Preset>,
): PresetStepPatch {
  const nextPreset = customIds
    ? "all"
    : direction > 0
      ? next(presetCycleNames, currentPreset)
      : previous(presetCycleNames, currentPreset);
  const nextModels = catalogModelValuesForScope(catalog, presets, nextPreset, "", optimizeModel);
  const nextModel = currentModel && nextModels.includes(currentModel) ? currentModel : null;
  return {
    currentPreset: nextPreset,
    selectedScopeNames: [nextPreset],
    customIds: "",
    customCtxSizes: null,
    model: nextModel,
  };
}

export interface TargetContextPatch {
  targetContextTokens: number;
  targetTokens?: number | null;
  targetTokensProvenance?: string;
  targetMinimumObservedTokens?: number | null;
  targetMinimumObservedTokensProvenance?: string;
}

// Mirrors the former GuidedRunView#applyTargetContext body: in Custom mode,
// only the context itself changes; otherwise a new recommended validation
// depth (and its minimum evidence) is derived from the context/reserve/
// generated-token budget.
export function computeTargetContextPatch(
  value: number,
  targetCustom: boolean,
  targetContextReserveTokens: number,
  targetGeneratedTokens: number,
): TargetContextPatch {
  if (targetCustom) return { targetContextTokens: value };
  const recommendedTarget = recommendedValidationDepthTokens(value, targetContextReserveTokens, targetGeneratedTokens);
  const recommendedMinimum = recommendedTarget === null ? null : recommendedMinimumObservedTokens(recommendedTarget);
  return {
    targetContextTokens: value,
    targetTokens: recommendedTarget,
    targetTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
    targetMinimumObservedTokens: recommendedMinimum,
    targetMinimumObservedTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
  };
}

export interface TargetSetupTogglePatch {
  targetCustom: boolean;
  targetParallelism?: number;
  targetWorkloadKind?: TargetWorkloadKind;
  targetPrimaryKvProfile?: PrimaryKvProfile;
  targetTokens?: number | null;
  targetTokensProvenance?: string;
  targetMinimumObservedTokens?: number | null;
  targetMinimumObservedTokensProvenance?: string;
}

// Mirrors the former GuidedRunView "targetSetup" activate() case: turning
// Custom ON leaves every other target field untouched; turning it OFF resets
// parallelism/workload/KV profile to the recommended defaults and re-derives
// validation depth + minimum evidence from the current context.
export function computeTargetSetupTogglePatch(
  currentTargetCustom: boolean,
  targetContextTokens: number | null,
  targetContextReserveTokens: number,
  targetGeneratedTokens: number,
): TargetSetupTogglePatch {
  const nextCustom = !currentTargetCustom;
  if (nextCustom) return { targetCustom: true };
  const recommendedTarget = targetContextTokens === null
    ? null
    : recommendedValidationDepthTokens(targetContextTokens, targetContextReserveTokens, targetGeneratedTokens);
  const minimum = recommendedTarget === null ? null : recommendedMinimumObservedTokens(recommendedTarget);
  return {
    targetCustom: false,
    targetParallelism: 1,
    targetWorkloadKind: "kv-cache-fill",
    targetPrimaryKvProfile: "f16",
    targetTokens: recommendedTarget,
    targetTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
    targetMinimumObservedTokens: minimum,
    targetMinimumObservedTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
  };
}
