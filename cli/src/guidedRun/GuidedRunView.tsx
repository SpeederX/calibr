import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  CALIBR_CATALOG,
  readModelCatalog,
  filterCatalog,
  catalogDownloadPlanBytes,
  freeBytesOn,
  downloadDestination,
  formatBytes,
  loadConfig,
  cachedResultsCount,
  readPresetCatalog,
  findLlamaServerCandidates,
  normalizeLlamaBuildInput,
  pickFolderSync,
  traceAction,
  updateLocalConfigField,
  type CatalogEntry,
  type LlamaServerCandidate,
  type Preset,
  type TraceContext,
} from "../engine.js";
import { CustomScopeView } from "./CustomScopeView.js";
import {
  TargetContextChoiceView,
  targetContextCapacityLabel,
} from "./TargetContextChoiceView.js";
import {
  formatPickerModelMetadata,
  localPickerModelMetadata,
  readLocalPickerMetadataCache,
} from "./pickerModelMetadata.js";
import {
  CAPABILITY_CLASSES,
  type CapabilityClassFilter,
  type MultiModelCampaignSpec,
} from "./multiModelCampaign.js";
import {
  EVAL_FLOOR_PROFILES,
  EVAL_FLOOR_PROFILE_VALUES,
  type EvalFloorProfile as WinnerEvalFloorProfile,
} from "../engine/results/winnerPolicy.js";

export const GUIDED_SELECTABLE_CAPABILITY_CLASSES = CAPABILITY_CLASSES.filter(
  (capabilityClass) => capabilityClass !== "unknown",
);

interface Props {
  onRun: (args: string[], label: string, trace?: TraceContext) => void;
  onCampaign?: (campaign: MultiModelCampaignSpec) => void;
  onCancel: () => void;
  session?: GuidedRunSession;
  onSessionChange?: (patch: Partial<GuidedRunSession>) => void;
}

// Model names discovered on disk (data/catalog.json), unioned with the curated
// catalog to give the guided-run model filter every model we know.
function readDiscoveredModelNames(): string[] {
  if (!existsSync(CALIBR_CATALOG)) return [];
  try {
    let raw = readFileSync(CALIBR_CATALOG, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const arr = JSON.parse(raw) as Array<{ model?: string }>;
    return Array.isArray(arr) ? arr.map(m => m?.model).filter((m): m is string => !!m) : [];
  } catch {
    return [];
  }
}

const ALL_RUNS_VALUES: number[] = [0, 1, 3, 5];
const DOWNLOAD_RETENTION_VALUES = ["cleanup", "keep-all"] as const;
export type DownloadRetention = (typeof DOWNLOAD_RETENTION_VALUES)[number];
const WORKLOAD_SWEEP_VALUES = ["baseline", "prefill", "kv-fill", "all"] as const;
export type WorkloadSweep = (typeof WORKLOAD_SWEEP_VALUES)[number];
const BENCHMARK_SCOPE_VALUES = ["baseline", "load-curves", "exhaustive", "optimize-model", "compare-models"] as const;
export type BenchmarkScope = (typeof BENCHMARK_SCOPE_VALUES)[number];
const TARGET_WORKLOAD_KIND_VALUES = ["kv-fill", "prefill"] as const;
export type TargetWorkloadKind = (typeof TARGET_WORKLOAD_KIND_VALUES)[number];
const PRIMARY_KV_PROFILE_VALUES = ["f16", "q8_0"] as const;
export type PrimaryKvProfile = (typeof PRIMARY_KV_PROFILE_VALUES)[number];
const GUIDED_TARGET_PROVENANCE = "guided-run-explicit";
const GUIDED_RECOMMENDED_TARGET_PROVENANCE = "guided-run-recommended";
const RECOMMENDATION_CATEGORY_VALUES = ["fastest-usable-eval", "right-sized", "best-balanced-config", "best-balanced-model"] as const;
export type RecommendationCategory = (typeof RECOMMENDATION_CATEGORY_VALUES)[number];
export type EvalFloorProfile = WinnerEvalFloorProfile;
export const DEFAULT_OPTIMIZE_RECOMMENDATION_CATEGORY: RecommendationCategory = "best-balanced-config";
export const DEFAULT_EVAL_FLOOR_PROFILE: EvalFloorProfile = "chat";
const DEFAULT_VRAM_WARNING_PCT = 10;
const VRAM_WARNING_STEP = 5;

function next<T>(values: readonly T[], current: T): T {
  const i = values.indexOf(current);
  return values[(i + 1) % values.length];
}

function previous<T>(values: readonly T[], current: T): T {
  const i = values.indexOf(current);
  return values[(i <= 0 ? values.length : i) - 1]!;
}

function retentionLabel(policy: DownloadRetention): string {
  switch (policy) {
    case "keep-all": return "keep all (store downloaded models in the model folder)";
    default: return "yes (delete each downloaded model when its bench finishes)";
  }
}

function workloadSweepLabel(mode: WorkloadSweep): string {
  switch (mode) {
    case "prefill": return "baseline + prefill curve";
    case "kv-fill": return "baseline + KV-fill curve";
    case "all": return "baseline + prefill + KV-fill (heavy)";
    default: return "baseline only";
  }
}

function benchmarkScopeLabel(scope: BenchmarkScope): string {
  switch (scope) {
    case "load-curves": return "baseline + prefill/KV load tests";
    case "exhaustive": return "exhaustive (load tests + complete speed scan)";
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

function finiteInteger(value: unknown, fallback: number): number {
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

function recommendationCategoryLabel(category: RecommendationCategory | null): string {
  if (!category) return "<choose>";
  if (category === "best-balanced-model") return "Best-balanced model (experimental)";
  return category === "fastest-usable-eval" ? category : category + " (experimental)";
}

function evalFloorProfileLabel(profile: EvalFloorProfile | null): string {
  if (!profile) return "<choose>";
  const operator = profile === "crawl" ? ">" : ">=";
  return profile + " (eval " + operator + " " + evalFloorTps(profile) + " tok/s)";
}

export function policyForBenchmarkScope(scope: BenchmarkScope): {
  workloadSweep: WorkloadSweep;
  fullSpeedCurve: boolean;
  optimizeModel: boolean;
  compareModels: boolean;
} {
  switch (scope) {
    case "load-curves": return { workloadSweep: "all", fullSpeedCurve: false, optimizeModel: false, compareModels: false };
    case "exhaustive": return { workloadSweep: "all", fullSpeedCurve: true, optimizeModel: false, compareModels: false };
    case "optimize-model": return { workloadSweep: "baseline", fullSpeedCurve: true, optimizeModel: true, compareModels: false };
    case "compare-models": return { workloadSweep: "baseline", fullSpeedCurve: false, optimizeModel: false, compareModels: true };
    default: return { workloadSweep: "baseline", fullSpeedCurve: false, optimizeModel: false, compareModels: false };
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
    /^(.+?)[.-](BF16|F16|F32)$/i,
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

function compactPath(path: string, max = 58): string {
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
  minimalPolling: boolean;
  vramUsageWarningPct?: number | null;
  rerunAll: boolean;
  contextSizes?: number[] | null;
  workloadSweep: WorkloadSweep;
  fullSpeedCurve?: boolean;
  benchmarkScope?: BenchmarkScope;
  optimizeTarget?: GuidedOptimizeTarget | null;
}

// Pure arg builder for `all` (exported for tests). A fixed model overrides the
// preset/custom pool (-Model narrows to it); otherwise custom picks or the named
// preset apply. -Runs passes the per-config run count through.
export function buildAllArgs(o: AllArgsOpts): { args: string[]; label: string } {
  const args: string[] = ["all"];
  const parts: string[] = [];
  const optimizeModel = o.benchmarkScope === "optimize-model";
  const compareModels = o.benchmarkScope === "compare-models";
  const targetedScope = optimizeModel || compareModels;
  if (targetedScope && o.minimalPolling) {
    throw new Error("targeted campaigns require full telemetry for balanced resource evidence");
  }
  if (targetedScope && (!o.recommendationCategory || !o.evalFloorProfile)) {
    throw new Error("targeted campaigns require a recommendation category and eval floor profile");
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
  const exactModel = optimizeModel ? decodeExactModelSelection(o.model) : null;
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
  if (targetedScope) {
    const target = o.optimizeTarget;
    if (!target) throw new Error(`${o.benchmarkScope} requires an explicit target`);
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
  }
  if (o.rerunAll || targetedScope) { args.push("-Force"); parts.push("-Force"); }
  if (o.minimalPolling)  { args.push("-MinimalPolling"); parts.push("-MinimalPolling"); }
  if (typeof o.vramUsageWarningPct === "number" && Number.isFinite(o.vramUsageWarningPct)) {
    args.push("-VramUsageWarningPct", String(o.vramUsageWarningPct));
    parts.push(`-VramUsageWarningPct ${o.vramUsageWarningPct}`);
  }
  return { args, label: parts.length ? `all ${parts.join(" ")}` : "all" };
}

type TargetNumberField = "contextTokens" | "parallelism" | "targetTokens" | "minimumObservedTokens";

// Three phases:
//   form        - user toggles options for `calibr all`
//   gate        - shown only when -DownloadSamples is on; pre-flight
//                 disk-space check the user must accept
//   cachePrompt - shown only when result JSONs exist in data/results/;
//                 user picks 'use cache' / 're-run all' / 'cancel'
type Phase =
  | { kind: "form" }
  | { kind: "custom" }   // CustomScopeView for model multi-pick
  | { kind: "llamaSource" }
  | { kind: "llamaDownloadVersion"; error?: string }
  | { kind: "llamaLocalPick" }
  | { kind: "llamaNoLocal" }
  | { kind: "scopeSelector"; cursor: number; checked: string[] }
  | { kind: "modelFolderInput"; error?: string }
  | { kind: "modelFolderCreate"; path: string }
  | { kind: "modelFolderSaved"; path: string; count: number; created: boolean }
  | { kind: "targetContextChoice" }
  | { kind: "targetNumberInput"; field: TargetNumberField; error?: string }
  | {
      kind: "gate";
      required: number;
      totalDownload: number;
      cachedCount: number;
      toDownload: number;
      available: number;
      entryCount: number;
      sufficient: boolean;
    }
  | { kind: "cachePrompt" };

type LlamaDecision =
  | { kind: "download"; build: string }
  | { kind: "local"; path: string };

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
  recommendationCategory?: RecommendationCategory | null;
  evalFloorProfile?: EvalFloorProfile;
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
  llamaDecision?: LlamaDecision | null;
  capabilityClassFilter?: CapabilityClassFilter;
}

function clampVramWarningPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value / VRAM_WARNING_STEP) * VRAM_WARNING_STEP));
}

export function GuidedRunView({ onRun, onCampaign, onCancel, session, onSessionChange }: Props) {
  // 'all' is the typical "I want everything" path; defaulting fetch on
  // matches what most users want (download the curated catalog + bench it).
  // Users with their own .gguf collections in the model folder toggle it off
  // in one keystroke.
  const [fetchCatalog, setFetchCatalog] = useState<boolean>(session?.fetchCatalog ?? true);
  const currentPath = process.cwd();
  const cfg = useMemo(loadConfig, []);
  const configuredModelFolder = useMemo(() => {
    const paths = cfg.scan_paths;
    return Array.isArray(paths) && paths.length > 0 && paths[0] ? paths[0] : "";
  }, [cfg]);
  const [modelFolder, setModelFolder] = useState<string>(() => session?.modelFolder || configuredModelFolder || currentPath);
  const [modelFolderDraft, setModelFolderDraft] = useState<string>("");
  const [downloadRetention, setDownloadRetention] = useState<DownloadRetention>(
    (session?.benchmarkScope === "optimize-model" || session?.benchmarkScope === "compare-models") && (session.fetchCatalog ?? true)
      ? "keep-all"
      : session?.downloadRetention ?? "cleanup",
  );
  const [recommendationCategory, setRecommendationCategory] = useState<RecommendationCategory | null>(() =>
    recommendationCategoryForScope(
      session?.benchmarkScope ?? "baseline",
      session?.recommendationCategory ?? null,
    ));
  const [evalFloorProfile, setEvalFloorProfile] = useState<EvalFloorProfile>(
    session?.evalFloorProfile ?? DEFAULT_EVAL_FLOOR_PROFILE,
  );
  const targetContextReserveTokens = finiteInteger(
    cfg?.planning?.workload_sweeps?.context_reserve_tokens,
    DEFAULT_CONTEXT_RESERVE_TOKENS,
  );
  const targetGeneratedTokens = finiteInteger(cfg?.bench?.n_predict, DEFAULT_GENERATED_TOKENS);
  const initialTargetCustom = session?.targetCustom ?? (
    (session?.targetParallelism ?? 1) !== 1
      || (session?.targetWorkloadKind ?? "kv-fill") !== "kv-fill"
      || (session?.targetPrimaryKvProfile ?? "f16") !== "f16"
      || (session?.targetTokens !== null
        && session?.targetTokens !== undefined
        && session?.targetMinimumObservedTokens !== null
        && session?.targetMinimumObservedTokens !== undefined
        && session.targetMinimumObservedTokens !== recommendedMinimumObservedTokens(session.targetTokens))
  );
  const initialRecommendedTargetTokens = session?.targetContextTokens === null
    || session?.targetContextTokens === undefined
    ? null
    : recommendedValidationDepthTokens(
        session.targetContextTokens,
        targetContextReserveTokens,
        targetGeneratedTokens,
      );
  const initialRecommendedOverride = !initialTargetCustom
    && session?.targetTokensProvenance === GUIDED_TARGET_PROVENANCE
    && session?.targetTokens !== null
    && session?.targetTokens !== undefined;
  const initialTargetTokens = initialTargetCustom || initialRecommendedOverride
    ? session?.targetTokens ?? null
    : initialRecommendedTargetTokens;
  const [targetContextTokens, setTargetContextTokens] = useState<number | null>(session?.targetContextTokens ?? null);
  const [targetParallelism, setTargetParallelism] = useState<number | null>(session?.targetParallelism ?? 1);
  const [targetWorkloadKind, setTargetWorkloadKind] = useState<TargetWorkloadKind | null>(session?.targetWorkloadKind ?? "kv-fill");
  const [targetTokens, setTargetTokens] = useState<number | null>(initialTargetTokens);
  const [targetTokensProvenance, setTargetTokensProvenance] = useState<string>(
    session?.targetTokensProvenance
      ?? (initialTargetCustom ? GUIDED_TARGET_PROVENANCE : GUIDED_RECOMMENDED_TARGET_PROVENANCE),
  );
  const [targetMinimumObservedTokens, setTargetMinimumObservedTokens] = useState<number | null>(
    initialTargetCustom || initialRecommendedOverride
      ? session?.targetMinimumObservedTokens
        ?? (initialTargetTokens ? recommendedMinimumObservedTokens(initialTargetTokens) : null)
      : initialTargetTokens === null ? null : recommendedMinimumObservedTokens(initialTargetTokens),
  );
  const [targetMinimumObservedTokensProvenance, setTargetMinimumObservedTokensProvenance] = useState<string>(
    session?.targetMinimumObservedTokensProvenance
      ?? (initialTargetCustom ? GUIDED_TARGET_PROVENANCE : GUIDED_RECOMMENDED_TARGET_PROVENANCE),
  );
  const [targetPrimaryKvProfile, setTargetPrimaryKvProfile] = useState<PrimaryKvProfile | null>(session?.targetPrimaryKvProfile ?? "f16");
  const [targetCustom, setTargetCustom] = useState<boolean>(initialTargetCustom);
  const [capabilityClassFilter, setCapabilityClassFilter] = useState<CapabilityClassFilter>(session?.capabilityClassFilter === "unknown" ? null : session?.capabilityClassFilter ?? null);
  const [targetNumberDraft, setTargetNumberDraft] = useState<string>("");
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [minimalPolling, setMinimalPolling] = useState<boolean>(
    session?.benchmarkScope === "optimize-model" || session?.benchmarkScope === "compare-models" ? false : session?.minimalPolling ?? false,
  );
  const [vramUsageWarningPct, setVramUsageWarningPct] = useState<number>(() => {
    const raw = session?.vramUsageWarningPct ?? cfg.preferences?.vram_usage_warning_pct ?? DEFAULT_VRAM_WARNING_PCT;
    return typeof raw === "number" && Number.isFinite(raw) ? clampVramWarningPct(raw) : DEFAULT_VRAM_WARNING_PCT;
  });
  const [model, setModel] = useState<string | null>(session?.model ?? null);
  const [selectedScopeNames, setSelectedScopeNames] = useState<string[]>(() => {
    if (session?.customIds) return [];
    return [session?.currentPreset ?? "low"];
  });
  // Custom selection (CustomScopeView or multi-tier scope selector) writes its
  // result here; when set, buildArgs ignores the named preset and passes
  // -CatalogId with the comma-list of picked catalog ids.
  const [customIds, setCustomIds] = useState<string>(session?.customIds ?? "");
  const [customModelPaths, setCustomModelPaths] = useState<string[] | null>(session?.customModelPaths ?? null);
  const [customCtxSizes, setCustomCtxSizes] = useState<number[] | null>(session?.customCtxSizes ?? null);
  const configuredTargetContextOptions = useMemo<number[]>(() => {
    if (!Array.isArray(cfg.context_candidates)) return [];
    return [...new Set(cfg.context_candidates
      .map((candidate: unknown) => {
        if (typeof candidate === "number") return candidate;
        if (candidate && typeof candidate === "object" && "ctx" in candidate) {
          return Number((candidate as { ctx?: unknown }).ctx);
        }
        return Number.NaN;
      })
      .filter((value: number) => Number.isSafeInteger(value) && value > 0))]
      .sort((left, right) => left - right);
  }, [cfg]);
  const selectedTargetContextOptions = useMemo<number[]>(() => {
    const selected = customCtxSizes?.length
      ? customCtxSizes
      : customIds
        ? configuredTargetContextOptions
        : [];
    return [...new Set(selected
      .filter(value => Number.isSafeInteger(value) && value > 0))]
      .sort((left, right) => left - right);
  }, [customCtxSizes, customIds, configuredTargetContextOptions]);
  const availableTargetContextOptions = selectedTargetContextOptions.length > 0
    ? selectedTargetContextOptions
    : configuredTargetContextOptions;
  const [runs, setRuns] = useState<number>(session?.runs ?? 0);
  const [benchmarkScope, setBenchmarkScope] = useState<BenchmarkScope>(
    session?.benchmarkScope ?? (session?.workloadSweep && session.workloadSweep !== "baseline" ? "load-curves" : "baseline"),
  );
  const scopePolicy = policyForBenchmarkScope(benchmarkScope);
  const targetedScope = scopePolicy.optimizeModel || scopePolicy.compareModels;
  const [llamaDecision, setLlamaDecision] = useState<LlamaDecision | null>(session?.llamaDecision ?? null);
  const [llamaVersionInput, setLlamaVersionInput] = useState<string>("");
  const [llamaCandidates, setLlamaCandidates] = useState<LlamaServerCandidate[]>([]);
  const [llamaSourceCursor, setLlamaSourceCursor] = useState(0);
  const [llamaCursor, setLlamaCursor] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [phase, setPhase] = useState<Phase>({ kind: "form" });

  const catalog = useMemo(readModelCatalog, []);
  const destination = modelFolder.trim() || currentPath;
  const modelFolderDisplay = configuredModelFolder || modelFolder !== currentPath ? compactPath(destination) : "<CURRENT_PATH>";
  const localExactModelChoices = useMemo<GuidedModelChoice[]>(
    () => scanLocalModelChoices(destination),
    [destination],
  );
  const localModels = useMemo<string[]>(
    () => [...new Set(localExactModelChoices.map(choice => choice.model))].sort(),
    [localExactModelChoices],
  );
  const localPickerMetadataRecords = useMemo(
    () => readLocalPickerMetadataCache(CALIBR_CATALOG),
    [destination],
  );
  const localCustomScopeChoices = useMemo(
    () => localExactModelChoices.flatMap(choice => {
      if (!choice.modelPath) return [];
      const metadata = localPickerModelMetadata(
        choice.modelPath,
        choice.modelSizeBytes ?? null,
        localPickerMetadataRecords,
      );
      const metadataLabel = formatPickerModelMetadata(metadata);
      return [{
        value: choice.modelPath,
        label: choice.label,
        searchText: `${choice.modelPath} ${choice.label} ${choice.model} ${metadataLabel}`,
        sizeBytes: metadata.sizeBytes ?? undefined,
        meta: metadataLabel,
      }];
    }),
    [localExactModelChoices, localPickerMetadataRecords],
  );
  const runsDefault = useMemo<number>(() => {
    const v = cfg?.bench?.runs_per_config;
    return typeof v === "number" && v > 0 ? v : 3;
  }, [cfg]);
  const llamaConfigured = Boolean(cfg.llama_server_exe && existsSync(cfg.llama_server_exe));
  const llamaLabel = (() => {
    if (llamaConfigured) return `configured (${compactPath(cfg.llama_server_exe ?? "")})`;
    if (llamaDecision?.kind === "download") return llamaDecision.build ? `download ${llamaDecision.build}` : "download latest";
    if (llamaDecision?.kind === "local") return `use local (${compactPath(llamaDecision.path)})`;
    return "choose when missing";
  })();
  const cachedCount = useMemo(cachedResultsCount, []);
  // Presets: built-in (default_bench_presets.json) + user-saved
  // (data/user_bench_presets.json) merged into one dict.
  const presets = useMemo(readPresetCatalog, []);
  // Cycle order: all, low, middle, high, ultra, then any extra user-saved presets.
  const presetNames = useMemo<string[]>(() => {
    // Keep 'all' as a fallback even if default_bench_presets.json is
    // missing/unreadable. A broken preset file should not dump a first-time
    // user into an empty or invalid scope.
    const builtin = ["all", "low", "middle", "high", "ultra"].filter(n => n === "all" || presets[n]);
    const extras = Object.keys(presets).filter(n => !builtin.includes(n)).sort();
    return [...builtin, ...extras];
  }, [presets]);
  const presetCycleNames = useMemo<string[]>(
    () => presetNames.filter(name => name !== "custom"),
    [presetNames],
  );
  const [presetIdx, setPresetIdx] = useState<number>(() => {
    const rememberedIdx = session?.currentPreset ? presetNames.indexOf(session.currentPreset) : -1;
    if (rememberedIdx >= 0) return rememberedIdx;
    const starterIdx = presetNames.indexOf("low");
    return starterIdx >= 0 ? starterIdx : 0;
  });
  const currentPreset = presetNames[presetIdx] ?? "all";
  const scopedCatalogEntries = useMemo<CatalogEntry[]>(() => {
    if (currentPreset === "all" || currentPreset === "custom") return catalog;
    const preset = presets[currentPreset];
    if (!preset || preset.models === "*") return catalog;
    return Array.isArray(preset.models)
      ? filterCatalog(catalog, { catalogId: preset.models.join(",") })
      : catalog;
  }, [catalog, presets, currentPreset]);
  const scopedCatalogModels = useMemo<string[]>(
    () => catalogModelNamesForScope(catalog, presets, currentPreset),
    [catalog, presets, currentPreset],
  );
  // In catalog mode, model selection is scoped by the selected preset/tier.
  // In local-folder mode, it lists local .gguf models found in the selected folder.
  const guidedModelChoices = useMemo<GuidedModelChoice[]>(() => {
    if (scopePolicy.optimizeModel) {
      if (!fetchCatalog) return localExactModelChoices;
      const entries = customIds
        ? filterCatalog(catalog, { catalogId: customIds })
        : scopedCatalogEntries;
      return catalogExactModelChoices(entries);
    }
    if (!fetchCatalog) {
      if (scopePolicy.compareModels) {
        if (!customModelPaths?.length) return localExactModelChoices;
        const selectedPaths = new Set(customModelPaths);
        return localExactModelChoices.filter(choice =>
          choice.modelPath !== undefined && selectedPaths.has(choice.modelPath));
      }
      return localModels.map(name => ({ value: name, label: name, model: name }));
    }
    const names = customIds
      ? catalogModelNamesForCatalogIds(catalog, customIds)
      : scopedCatalogModels;
    return names.map(name => ({ value: name, label: name, model: name }));
  }, [
    benchmarkScope,
    catalog,
    customIds,
    customModelPaths,
    fetchCatalog,
    localExactModelChoices,
    localModels,
    scopedCatalogEntries,
    scopedCatalogModels,
  ]);
  const models = useMemo<string[]>(
    () => guidedModelChoices.map(choice => choice.value),
    [guidedModelChoices],
  );
  const distinctGuidedModelCount = useMemo(
    () => new Set(guidedModelChoices.map(choice => choice.model)).size,
    [guidedModelChoices],
  );
  const modelChoices = useMemo<(string | null)[]>(() => [null, ...models], [models]);
  const selectedModelChoice = model === null
    ? null
    : guidedModelChoices.find(choice => choice.value === model) ?? null;
  useEffect(() => {
    const nextModel = reconcileGuidedModelSelection(model, models);
    if (nextModel !== model) {
      setModel(nextModel);
      onSessionChange?.({ model: nextModel });
    }
  }, [model, models, onSessionChange]);
  const presetCount = (() => {
    if (currentPreset === "custom") return null;
    const p = presets[currentPreset];
    if (!p) return null;
    if (p.models === "*") return catalog.length;
    return Array.isArray(p.models) ? p.models.length : 0;
  })();
  const presetLabel = (() => {
    if (!fetchCatalog) {
      return scopePolicy.compareModels && customModelPaths?.length
        ? `custom selection - ${customModelPaths.length} local files`
        : "all local files";
    }
    if (customIds) {
      const count = customIds.split(",").filter(Boolean).length;
      if (selectedScopeNames.length > 1) return `${selectedScopeNames.join(" + ")} · ${count} entries`;
      return `custom selection · ${count} entries`;
    }
    if (currentPreset === "custom") return "custom (pick models)";
    const p = presets[currentPreset];
    if (!p) return currentPreset;
    return `${p.label} · ${presetCount ?? "?"} entries${p.max_ctx ? `, max ctx ${p.max_ctx}` : ""}`;
  })();

  const optimizeTarget: GuidedOptimizeTarget | null = targetContextTokens !== null
    && targetParallelism !== null
    && targetWorkloadKind !== null
    && targetTokens !== null
    && targetMinimumObservedTokens !== null
    && targetPrimaryKvProfile !== null
    ? {
        contextTokens: targetContextTokens,
        parallelism: targetParallelism,
        workloadKind: targetWorkloadKind,
        targetTokens,
        targetTokensProvenance,
        minimumObservedTokens: targetMinimumObservedTokens,
        minimumObservedTokensProvenance: targetMinimumObservedTokensProvenance,
        primaryKvProfile: targetPrimaryKvProfile,
      }
    : null;
  const effectiveDownloadRetention: DownloadRetention = targetedScope && fetchCatalog
    ? "keep-all"
    : downloadRetention;
  const targetEvidenceLabel = targetWorkloadKind === "prefill"
    ? "required prompt tokens"
    : "required cached tokens";
  const targetMethodSummary = targetTokens === null || targetMinimumObservedTokens === null
    ? "kv-fill - parallel 1 - KV f16"
    : `kv-fill - parallel 1 - KV f16 - confirm >= ${targetMinimumObservedTokens} cached tokens`;
  const targetSetupLabel = targetCustom
    ? "Custom"
    : targetTokensProvenance === GUIDED_TARGET_PROVENANCE
      ? "Recommended (modified)"
      : "Recommended";
  const targetedRetentionLabel = scopePolicy.compareModels
    ? "keep selected models (required for validation)"
    : "keep selected model (required for validation and launcher)";

  const rows = [
    { kind: "llama"    as const, label: `llama.cpp:       ${llamaLabel}`, disabled: llamaConfigured },
    { kind: "folder"   as const, label: `local folder:    ${modelFolderDisplay}` },
    { kind: "fetch"    as const, label: `source:          ${fetchCatalog ? "catalog downloads" : "local folder"}` },
    { kind: "preset"   as const, label: `scope:           ${presetLabel}`, disabled: !fetchCatalog && !scopePolicy.compareModels },
    { kind: "model"    as const, label: `model:           ${selectedModelChoice?.label ?? (fetchCatalog ? "all in scope" : "all local models")}`, disabled: scopePolicy.compareModels },
    { kind: "scope"    as const, label: `benchmark scope: ${benchmarkScopeLabel(benchmarkScope)}` },
    ...(targetedScope ? [
      { kind: "targetSetup" as const, label: `target setup:    ${targetSetupLabel}`, indent: 2 },
      { kind: "targetContext" as const, label: `context capacity: ${targetContextCapacityLabel(targetContextTokens, selectedTargetContextOptions)}`, indent: 4 },
      { kind: "targetTokens" as const, label: `validation depth: ${targetTokens ?? "<choose>"} tokens`, indent: 4 },
      ...(targetCustom ? [
        { kind: "targetParallel" as const, label: `parallelism:      ${targetParallelism ?? "<choose>"}`, indent: 4 },
        { kind: "targetKind" as const, label: `workload:         ${targetWorkloadKind ?? "<choose>"}`, indent: 4 },
        { kind: "targetMinimum" as const, label: `${targetEvidenceLabel}: ${targetMinimumObservedTokens ?? "<choose>"} tokens`, indent: 4 },
        { kind: "targetKv" as const, label: `KV precision:     ${targetPrimaryKvProfile ?? "<choose>"}`, indent: 4 },
      ] : [
        { kind: "targetSummary" as const, label: targetMethodSummary, indent: 4, disabled: true },
      ]),
    ] : []),
    ...(scopePolicy.compareModels ? [
      { kind: "capabilityClass" as const, label: `capability groups: ${capabilityClassFilter ?? "all classes"}`, indent: 2 },
    ] : []),
    ...(targetedScope ? [
      { kind: "category" as const, label: "recommendation:  " + recommendationCategoryLabel(recommendationCategory), indent: 2, disabled: scopePolicy.compareModels },
      { kind: "floor"    as const, label: "eval floor:      " + evalFloorProfileLabel(evalFloorProfile), indent: 2 },
    ] : []),
    { kind: "runs"     as const, label: `runs per config: ${runs === 0 ? `default (${runsDefault} from config)` : String(runs)}` },
    { kind: "rotate"   as const, label: `auto-cleanup:    ${targetedScope && fetchCatalog ? targetedRetentionLabel : retentionLabel(effectiveDownloadRetention)}`, disabled: targetedScope && fetchCatalog },
    { kind: "polling"  as const, label: `live metrics:    ${targetedScope ? "full (required for balanced resource evidence)" : minimalPolling ? "minimal (lowest overhead; no GPU power / temp / RAM / disk strip)" : "full    (default - GPU/RAM/disk strip + extended fields in results)"}`, disabled: targetedScope },
    { kind: "advanced" as const, label: `advanced settings: VRAM warning at ${vramUsageWarningPct}% baseline` },
    { kind: "run"      as const, label: scopePolicy.compareModels ? "> start Compare models" : scopePolicy.optimizeModel ? "> start Optimize model" : "> start guided run" },
    { kind: "cancel"   as const, label: "  cancel" },
  ];

  // Build args. rerunAll toggles -Force; chosen after the cache prompt
  // (or unconditionally false if the cache is empty and the prompt is skipped).
  const contextSizesForRun = targetedScope && optimizeTarget
    ? [optimizeTarget.contextTokens]
    : customIds && customCtxSizes && customCtxSizes.length > 0 ? customCtxSizes : null;
  const buildArgs = (rerunAll: boolean, decision: LlamaDecision | null = llamaDecision) =>
    buildAllArgs({ decision, modelFolder: destination, fetchCatalog, model, modelPaths: customModelPaths, customIds, currentPreset, runs, downloadRetention: effectiveDownloadRetention, recommendationCategory, evalFloorProfile, minimalPolling, vramUsageWarningPct, rerunAll, contextSizes: contextSizesForRun, workloadSweep: scopePolicy.workloadSweep, fullSpeedCurve: scopePolicy.fullSpeedCurve, benchmarkScope, optimizeTarget });

  const traceForRun = (rerunAll: boolean, decision: LlamaDecision | null = llamaDecision): TraceContext => {
    const setup = llamaConfigured
      ? "configured llama.cpp"
      : decision?.kind === "download"
        ? "llama.cpp download"
        : decision?.kind === "local"
          ? "local llama.cpp"
          : "llama.cpp unresolved";
    const modelScope = selectedModelChoice
      ? `model ${selectedModelChoice.label}`
      : !fetchCatalog && customModelPaths?.length
        ? `custom local selection (${customModelPaths.length} files)`
        : customIds
          ? `custom picks ${customIds}`
          : currentPreset === "custom"
            ? `custom picks ${customIds || "(pending)"}`
            : `preset ${currentPreset}`;
    return {
      flow: "guided run",
      action: "start",
      message: `guided run > start (${setup}, ${fetchCatalog ? "catalog download enabled" : "local models only"}, ${modelScope})`,
      details: {
        setup,
        llamaDecision: decision,
        modelFolder: "<model_folder_dir>",
        fetchCatalog,
        preset: currentPreset,
        model: selectedModelChoice?.label ?? null,
        customIds,
        customModelPathCount: customModelPaths?.length ?? 0,
        contextSizes: contextSizesForRun,
        benchmarkScope,
        workloadSweep: scopePolicy.workloadSweep,
        fullSpeedCurve: scopePolicy.fullSpeedCurve,
        recommendationCategory,
        evalFloorProfile,
        evalFloorTps: evalFloorProfile ? evalFloorTps(evalFloorProfile) : null,
        optimizeTarget: targetedScope && optimizeTarget ? {
          contextTokens: optimizeTarget.contextTokens,
          contextProvenance: GUIDED_TARGET_PROVENANCE,
          parallelism: optimizeTarget.parallelism,
          parallelismProvenance: GUIDED_TARGET_PROVENANCE,
          workloadKind: optimizeTarget.workloadKind,
          targetTokens: optimizeTarget.targetTokens,
          targetTokensProvenance: optimizeTarget.targetTokensProvenance ?? GUIDED_TARGET_PROVENANCE,
          minimumObservedTokens: optimizeTarget.minimumObservedTokens,
          minimumObservedTokensProvenance: optimizeTarget.minimumObservedTokensProvenance ?? GUIDED_TARGET_PROVENANCE,
          primaryKvProfile: optimizeTarget.primaryKvProfile,
          primaryKvProfileProvenance: GUIDED_TARGET_PROVENANCE,
        } : null,
        runs,
        downloadRetention: effectiveDownloadRetention,
        minimalPolling,
        vramUsageWarningPct,
        rerunAll,
      },
    };
  };

  const buildCampaign = (decision: LlamaDecision | null = llamaDecision): MultiModelCampaignSpec => {
    if (!optimizeTarget || !evalFloorProfile) throw new Error("Compare models requires a complete target and eval floor.");
    const shallow = buildAllArgs({
      decision,
      modelFolder: destination,
      fetchCatalog,
      model: null,
      modelPaths: customModelPaths,
      customIds,
      currentPreset,
      runs,
      downloadRetention: "keep-all",
      recommendationCategory: "best-balanced-config",
      evalFloorProfile,
      minimalPolling: false,
      vramUsageWarningPct,
      rerunAll: true,
      contextSizes: [optimizeTarget.contextTokens],
      workloadSweep: "baseline",
      fullSpeedCurve: false,
      benchmarkScope: "compare-models",
      optimizeTarget,
    });
    return {
      shallowArgs: shallow.args,
      shallowLabel: `Compare models: ${shallow.label}`,
      shallowTrace: traceForRun(true, decision),
      modelFolder: destination,
      capabilityClassFilter,
      target: optimizeTarget,
      evalFloorProfile,
      evalFloorTps: evalFloorTps(evalFloorProfile),
      runs,
      vramUsageWarningPct,
    };
  };

  const launchCompareModels = (decision: LlamaDecision | null = llamaDecision) => {
    if (!onCampaign) throw new Error("Compare models campaign runner is unavailable.");
    onCampaign(buildCampaign(decision));
  };
  // Decide which phase comes next after the user clears the current step.
  // Order: disk gate (if fetching) → cache prompt (if cache exists) →
  // launch.
  const advanceFromGate = () => {
    if (scopePolicy.compareModels) {
      launchCompareModels();
      return;
    }
    if (scopePolicy.optimizeModel) {
      const { args, label } = buildArgs(true);
      onRun(args, label, traceForRun(true));
    } else if (cachedCount > 0) {
      setPhase({ kind: "cachePrompt" });
    } else {
      const { args, label } = buildArgs(false);
      onRun(args, label, traceForRun(false));
    }
  };

  const catalogScopeForGate = (pickedIds?: string): typeof catalog => {
    // A fixed model narrows the footprint to that one model.
    const exact = decodeExactModelSelection(model);
    if (exact?.catalogId) return filterCatalog(catalog, { catalogId: exact.catalogId });
    if (model) return filterCatalog(catalog, { model });

    const ids = pickedIds ?? customIds;
    if (ids) return filterCatalog(catalog, { catalogId: ids });

    if (currentPreset !== "all" && currentPreset !== "custom") {
      const preset = presets[currentPreset];
      if (preset?.models === "*") return catalog;
      if (Array.isArray(preset?.models)) return filterCatalog(catalog, { catalogId: preset.models.join(",") });
    }

    return catalog;
  };

  const runGate = (pickedIds?: string) => {
    const filtered = catalogScopeForGate(pickedIds);
    const { totalBytes, maxFileBytes, cachedCount, toDownload } = catalogDownloadPlanBytes(filtered, destination);
    const available = freeBytesOn(destination);
    const required = effectiveDownloadRetention === "keep-all" ? totalBytes : maxFileBytes;
    setPhase({
      kind: "gate",
      required,
      totalDownload: totalBytes,
      cachedCount,
      toDownload,
      available,
      entryCount: filtered.length,
      sufficient: available < 0 ? false : available >= required,
    });
  };

  const startAfterLlamaSetup = (decision: LlamaDecision | null = llamaDecision) => {
    // A fixed model overrides the custom-picker route.
    if (fetchCatalog && !model && currentPreset === "custom" && !customIds) {
      setPhase({ kind: "custom" });
      return;
    }
    if (fetchCatalog) {
      runGate();
    } else if (scopePolicy.compareModels) {
      launchCompareModels(decision);
    } else if (scopePolicy.optimizeModel) {
      const { args, label } = buildArgs(true, decision);
      onRun(args, label, traceForRun(true, decision));
    } else if (cachedCount > 0) {
      setPhase({ kind: "cachePrompt" });
    } else {
      const { args, label } = buildArgs(false, decision);
      onRun(args, label, traceForRun(false, decision));
    }
  };

  const scopeSelectorChoices = useMemo(
    () => ["all", ...presetNames.filter(name => name !== "all" && name !== "custom")],
    [presetNames],
  );

  const setCurrentPresetName = (name: string) => {
    const idx = presetNames.indexOf(name);
    if (idx >= 0) setPresetIdx(idx);
  };

  const openScopeSelector = () => {
    const checked = customIds
      ? selectedScopeNames
      : [currentPreset];
    setPhase({ kind: "scopeSelector", cursor: 0, checked: checked.length > 0 ? checked : [currentPreset] });
  };

  const applyScopeSelection = (checked: string[]) => {
    const nextScopes = checked.length > 0 ? checked : ["all"];
    const nextCustomIds = nextScopes.length === 1 && nextScopes[0] !== "all"
      ? ""
      : nextScopes[0] === "all"
        ? ""
        : catalogIdsForPresetScopes(catalog, presets, nextScopes);
    const nextPreset = nextCustomIds ? "all" : (nextScopes[0] ?? "all");
    const nextModels = catalogModelValuesForScope(
      catalog,
      presets,
      nextPreset,
      nextCustomIds,
      scopePolicy.optimizeModel,
    );
    const nextModel = model && nextModels.includes(model) ? model : null;

    setCurrentPresetName(nextPreset);
    setSelectedScopeNames(nextCustomIds ? nextScopes : [nextPreset]);
    setCustomIds(nextCustomIds);
    setCustomCtxSizes(null);
    setModel(nextModel);
    onSessionChange?.({
      currentPreset: nextPreset,
      customIds: nextCustomIds,
      customCtxSizes: null,
      model: nextModel,
    });
    setPhase({ kind: "form" });
  };

  const stepPresetScope = (direction: 1 | -1) => {
    if (!fetchCatalog || presetCycleNames.length === 0) return;

    const nextPreset = customIds
      ? "all"
      : direction > 0
        ? next(presetCycleNames, currentPreset)
        : previous(presetCycleNames, currentPreset);
    const nextModels = catalogModelValuesForScope(
      catalog,
      presets,
      nextPreset,
      "",
      scopePolicy.optimizeModel,
    );
    const nextModel = model && nextModels.includes(model) ? model : null;

    setCurrentPresetName(nextPreset);
    setSelectedScopeNames([nextPreset]);
    setCustomIds("");
    setCustomCtxSizes(null);
    setModel(nextModel);
    onSessionChange?.({
      currentPreset: nextPreset,
      customIds: "",
      customCtxSizes: null,
      model: nextModel,
    });
  };

  const targetNumberValue = (field: TargetNumberField): number | null => {
    if (field === "contextTokens") return targetContextTokens;
    if (field === "parallelism") return targetParallelism;
    if (field === "targetTokens") return targetTokens;
    return targetMinimumObservedTokens;
  };

  const openTargetNumberInput = (field: TargetNumberField) => {
    setTargetNumberDraft(String(targetNumberValue(field) ?? ""));
    setPhase({ kind: "targetNumberInput", field });
  };

  const applyTargetContext = (value: number): Partial<GuidedRunSession> => {
    setTargetContextTokens(value);
    if (targetCustom) return { targetContextTokens: value };

    const recommendedTarget = recommendedValidationDepthTokens(
      value,
      targetContextReserveTokens,
      targetGeneratedTokens,
    );
    const recommendedMinimum = recommendedTarget === null
      ? null
      : recommendedMinimumObservedTokens(recommendedTarget);
    setTargetTokens(recommendedTarget);
    setTargetTokensProvenance(GUIDED_RECOMMENDED_TARGET_PROVENANCE);
    setTargetMinimumObservedTokens(recommendedMinimum);
    setTargetMinimumObservedTokensProvenance(GUIDED_RECOMMENDED_TARGET_PROVENANCE);
    return {
      targetContextTokens: value,
      targetTokens: recommendedTarget,
      targetTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
      targetMinimumObservedTokens: recommendedMinimum,
      targetMinimumObservedTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
    };
  };

  const saveTargetNumber = (field: TargetNumberField, value: number) => {
    const recommendedMinimum = field === "targetTokens" && !targetCustom
      ? recommendedMinimumObservedTokens(value)
      : null;
    let contextPatch: Partial<GuidedRunSession> = {};
    if (field === "contextTokens") contextPatch = applyTargetContext(value);
    else if (field === "parallelism") setTargetParallelism(value);
    else if (field === "targetTokens") {
      setTargetTokens(value);
      setTargetTokensProvenance(GUIDED_TARGET_PROVENANCE);
      if (recommendedMinimum !== null) {
        setTargetMinimumObservedTokens(recommendedMinimum);
        setTargetMinimumObservedTokensProvenance(GUIDED_TARGET_PROVENANCE);
      }
    } else {
      setTargetMinimumObservedTokens(value);
      setTargetMinimumObservedTokensProvenance(GUIDED_TARGET_PROVENANCE);
    }
    onSessionChange?.({
      ...contextPatch,
      ...(field === "parallelism" ? { targetParallelism: value } : {}),
      ...(field === "targetTokens" ? {
        targetTokens: value,
        targetTokensProvenance: GUIDED_TARGET_PROVENANCE,
      } : {}),
      ...(field === "minimumObservedTokens" ? {
        targetMinimumObservedTokens: value,
        targetMinimumObservedTokensProvenance: GUIDED_TARGET_PROVENANCE,
      } : {}),
      ...(recommendedMinimum !== null ? {
        targetMinimumObservedTokens: recommendedMinimum,
        targetMinimumObservedTokensProvenance: GUIDED_TARGET_PROVENANCE,
      } : {}),
    });
    setSelectionError(null);
    setPhase({ kind: "form" });
  };
  const startRun = () => {
    if (targetedScope && (!recommendationCategory || !evalFloorProfile)) {
      setSelectionError("Choose a recommendation category and eval floor before starting.");
      return;
    }
    if (scopePolicy.compareModels && recommendationCategory !== "best-balanced-model") {
      setSelectionError("Compare models requires the Best-balanced model recommendation.");
      return;
    }
    if (scopePolicy.optimizeModel && recommendationCategory === "best-balanced-model") {
      setSelectionError("Best-balanced model is available only in Compare models.");
      return;
    }
    if (targetedScope && minimalPolling) {
      setSelectionError("Targeted campaigns require full telemetry. Disable minimal polling before starting.");
      return;
    }
    if (targetedScope) {
      if (!optimizeTarget) {
        setSelectionError("Complete every target field before starting.");
        return;
      }
      if (optimizeTarget.minimumObservedTokens > optimizeTarget.targetTokens) {
        setSelectionError("Minimum observed tokens cannot exceed target tokens.");
        return;
      }
      const maximumValidationDepth = maximumValidValidationDepthTokens(
        optimizeTarget.contextTokens,
        targetContextReserveTokens,
        targetGeneratedTokens,
      );
      if (optimizeTarget.targetTokens > maximumValidationDepth) {
        setSelectionError(
          `Validation depth cannot exceed ${maximumValidationDepth} tokens for this context `
          + `(${targetContextReserveTokens} reserved + ${targetGeneratedTokens} generated).`,
        );
        return;
      }
    }
    if (scopePolicy.optimizeModel) {
      if (!model || !selectedModelChoice) {
        setSelectionError("Optimize model requires exactly one selected model.");
        return;
      }
      if (fetchCatalog && !selectedModelChoice.catalogId) {
        setSelectionError("Choose one exact catalog entry for Optimize model.");
        return;
      }
      if (!fetchCatalog && !selectedModelChoice.modelPath) {
        setSelectionError("Choose one exact local GGUF file for Optimize model.");
        return;
      }
    }
    if (scopePolicy.compareModels) {
      if (model !== null || distinctGuidedModelCount < 2) {
        setSelectionError("Compare models requires at least two distinct models in the selected scope.");
        return;
      }
      if (!onCampaign) {
        setSelectionError("Compare models campaign runner is unavailable.");
        return;
      }
    }
    if (!llamaConfigured && !llamaDecision) {
      setLlamaSourceCursor(0);
      setPhase({ kind: "llamaSource" });
      return;
    }
    startAfterLlamaSetup();
  };
  const submitDownloadVersion = () => {
    const build = normalizeLlamaBuildInput(llamaVersionInput);
    if (build === null) {
      traceAction({
        flow: "guided run",
        action: "llama.cpp download",
        status: "failed",
        message: "guided run > llama.cpp > download rejected: invalid build tag",
        details: { input: llamaVersionInput },
      });
      setPhase({ kind: "llamaDownloadVersion", error: "Use bNNNN or NNNN (1-4 digits), or leave empty for latest." });
      return;
    }
    const decision: LlamaDecision = { kind: "download", build };
    traceAction({
      flow: "guided run",
      action: "llama.cpp download",
      status: "selected",
      message: `guided run > llama.cpp > download selected (${build || "latest"})`,
      details: { build: build || "latest" },
    });
    setLlamaDecision(decision);
    onSessionChange?.({ llamaDecision: decision });
    startAfterLlamaSetup(decision);
  };

  const chooseLocalLlama = () => {
    const candidates = findLlamaServerCandidates();
    if (candidates.length === 0) {
      traceAction({
        flow: "guided run",
        action: "llama.cpp scan local",
        status: "failed",
        message: "guided run > llama.cpp > scan local found no llama-server",
      });
      setLlamaCandidates([]);
      setPhase({ kind: "llamaNoLocal" });
      return;
    }
    if (candidates.length === 1) {
      const decision: LlamaDecision = { kind: "local", path: candidates[0]!.path };
      traceAction({
        flow: "guided run",
        action: "llama.cpp scan local",
        status: "selected",
        message: "guided run > llama.cpp > scan local selected the only candidate",
        details: { path: decision.path, candidateCount: 1 },
      });
      setLlamaDecision(decision);
      onSessionChange?.({ llamaDecision: decision });
      startAfterLlamaSetup(decision);
      return;
    }
    traceAction({
      flow: "guided run",
      action: "llama.cpp scan local",
      status: "completed",
      message: `guided run > llama.cpp > scan local found ${candidates.length} candidates`,
      details: { candidateCount: candidates.length },
    });
    setLlamaCandidates(candidates);
    setLlamaCursor(0);
    setPhase({ kind: "llamaLocalPick" });
  };

  const activate = (i: number) => {
    const row = rows[i];
    if ((row as { disabled?: boolean }).disabled) return;
    switch (row.kind) {
      case "llama":    setLlamaSourceCursor(0); setPhase({ kind: "llamaSource" }); break;
      case "folder":   chooseModelFolder(); break;
      case "fetch": {
        const nextFetch = !fetchCatalog;
        const nextChoices = nextFetch ? scopedCatalogModels : localModels;
        const nextModel = targetedScope
          ? null
          : model && nextChoices.includes(model) ? model : null;
        setFetchCatalog(nextFetch);
        setCustomCtxSizes(null);
        if (nextFetch) {
          setCustomModelPaths(null);
        } else {
          setCustomIds("");
          setSelectedScopeNames([currentPreset]);
        }
        if (nextFetch && targetedScope) setDownloadRetention("keep-all");
        if (nextModel !== model) setModel(nextModel);
        onSessionChange?.({
          fetchCatalog: nextFetch,
          model: nextModel,
          customCtxSizes: null,
          ...(nextFetch ? { customModelPaths: null } : { customIds: "" }),
          ...(nextFetch && targetedScope ? { downloadRetention: "keep-all" as const } : {}),
        });
        break;
      }
      case "preset": {
        if (!fetchCatalog) {
          if (scopePolicy.compareModels) setPhase({ kind: "custom" });
          break;
        }
        openScopeSelector();
        break;
      }
      case "model": {
        const nextModel = next(modelChoices, model);
        setModel(nextModel);
        onSessionChange?.({ model: nextModel });
        break;
      }
      case "scope": {
        const nextScope = next(BENCHMARK_SCOPE_VALUES, benchmarkScope);
        const nextPolicy = policyForBenchmarkScope(nextScope);
        const nextTargeted = nextPolicy.optimizeModel || nextPolicy.compareModels;
        const nextCategory = recommendationCategoryForScope(nextScope, recommendationCategory);
        setBenchmarkScope(nextScope);
        setRecommendationCategory(nextCategory);
        if (nextPolicy.compareModels && model !== null) setModel(null);
        if (nextTargeted && minimalPolling) setMinimalPolling(false);
        if (nextTargeted && fetchCatalog) setDownloadRetention("keep-all");
        onSessionChange?.({
          benchmarkScope: nextScope,
          workloadSweep: nextPolicy.workloadSweep,
          recommendationCategory: nextCategory,
          ...(nextPolicy.compareModels ? { model: null } : {}),
          ...(nextTargeted && minimalPolling ? { minimalPolling: false } : {}),
          ...(nextTargeted && fetchCatalog ? { downloadRetention: "keep-all" as const } : {}),
        });
        break;
      }
      case "targetSetup": {
        const nextCustom = !targetCustom;
        setTargetCustom(nextCustom);
        if (nextCustom) {
          onSessionChange?.({ targetCustom: true });
        } else {
          const recommendedTarget = targetContextTokens === null
            ? null
            : recommendedValidationDepthTokens(
                targetContextTokens,
                targetContextReserveTokens,
                targetGeneratedTokens,
              );
          const minimum = recommendedTarget === null
            ? null
            : recommendedMinimumObservedTokens(recommendedTarget);
          setTargetParallelism(1);
          setTargetWorkloadKind("kv-fill");
          setTargetPrimaryKvProfile("f16");
          setTargetTokens(recommendedTarget);
          setTargetTokensProvenance(GUIDED_RECOMMENDED_TARGET_PROVENANCE);
          setTargetMinimumObservedTokens(minimum);
          setTargetMinimumObservedTokensProvenance(GUIDED_RECOMMENDED_TARGET_PROVENANCE);
          onSessionChange?.({
            targetCustom: false,
            targetParallelism: 1,
            targetWorkloadKind: "kv-fill",
            targetPrimaryKvProfile: "f16",
            targetTokens: recommendedTarget,
            targetTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
            targetMinimumObservedTokens: minimum,
            targetMinimumObservedTokensProvenance: GUIDED_RECOMMENDED_TARGET_PROVENANCE,
          });
        }
        setSelectionError(null);
        break;
      }
      case "targetContext": setPhase({ kind: "targetContextChoice" }); break;
      case "targetParallel": openTargetNumberInput("parallelism"); break;
      case "targetTokens": openTargetNumberInput("targetTokens"); break;
      case "targetMinimum": openTargetNumberInput("minimumObservedTokens"); break;
      case "targetKind": {
        const nextKind = targetWorkloadKind
          ? next(TARGET_WORKLOAD_KIND_VALUES, targetWorkloadKind)
          : TARGET_WORKLOAD_KIND_VALUES[0];
        setTargetWorkloadKind(nextKind);
        setSelectionError(null);
        onSessionChange?.({ targetWorkloadKind: nextKind });
        break;
      }
      case "targetKv": {
        const nextKv = targetPrimaryKvProfile
          ? next(PRIMARY_KV_PROFILE_VALUES, targetPrimaryKvProfile)
          : PRIMARY_KV_PROFILE_VALUES[0];
        setTargetPrimaryKvProfile(nextKv);
        setSelectionError(null);
        onSessionChange?.({ targetPrimaryKvProfile: nextKv });
        break;
      }
      case "capabilityClass": {
        const values: readonly CapabilityClassFilter[] = [null, ...GUIDED_SELECTABLE_CAPABILITY_CLASSES];
        const nextFilter = next(values, capabilityClassFilter);
        setCapabilityClassFilter(nextFilter);
        onSessionChange?.({ capabilityClassFilter: nextFilter });
        break;
      }
      case "category": {
        const categoryValues = RECOMMENDATION_CATEGORY_VALUES.filter((value) => value !== "best-balanced-model");
        const nextCategory = recommendationCategory && recommendationCategory !== "best-balanced-model"
          ? next(categoryValues, recommendationCategory)
          : categoryValues[0];
        setRecommendationCategory(nextCategory);
        setSelectionError(null);
        onSessionChange?.({ recommendationCategory: nextCategory });
        break;
      }
      case "floor": {
        const nextProfile = evalFloorProfile
          ? next(EVAL_FLOOR_PROFILE_VALUES, evalFloorProfile)
          : EVAL_FLOOR_PROFILE_VALUES[0];
        setEvalFloorProfile(nextProfile);
        setSelectionError(null);
        onSessionChange?.({ evalFloorProfile: nextProfile });
        break;
      }
      case "runs": {
        const nextRuns = next(ALL_RUNS_VALUES, runs);
        setRuns(nextRuns);
        onSessionChange?.({ runs: nextRuns });
        break;
      }
      case "rotate": {
        const nextRetention = next(DOWNLOAD_RETENTION_VALUES, downloadRetention);
        setDownloadRetention(nextRetention);
        onSessionChange?.({ downloadRetention: nextRetention });
        break;
      }
      case "polling": {
        const nextPolling = !minimalPolling;
        setMinimalPolling(nextPolling);
        onSessionChange?.({ minimalPolling: nextPolling });
        break;
      }
      case "advanced": {
        const nextPct = vramUsageWarningPct >= 100
          ? 0
          : clampVramWarningPct(vramUsageWarningPct + VRAM_WARNING_STEP);
        setVramUsageWarningPct(nextPct);
        onSessionChange?.({ vramUsageWarningPct: nextPct });
        break;
      }
      case "run": startRun(); break;
      case "cancel": onCancel(); break;
    }
  };

  function normalizedModelFolder(value: string): string {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "<CURRENT_PATH>") return currentPath;
    return resolve(trimmed);
  }

  function saveModelFolder(path: string, created: boolean) {
    const count = countGgufModels(path);
    updateLocalConfigField("scan_paths", [path]);
    setModelFolder(path);
    if (!fetchCatalog) {
      setCustomModelPaths(null);
      setCustomCtxSizes(null);
      setModel(null);
      onSessionChange?.({
        modelFolder: path,
        model: null,
        customModelPaths: null,
        customCtxSizes: null,
      });
    } else {
      onSessionChange?.({ modelFolder: path });
    }
    traceAction({
      flow: "guided run",
      action: "model folder",
      status: "completed",
      message: `guided run > model folder selected (${count} model${count === 1 ? "" : "s"} found)`,
      details: {
        modelFolder: "<model_folder_dir>",
        modelCount: count,
        created,
      },
    });
    setPhase({ kind: "modelFolderSaved", path, count, created });
  }

  function chooseModelFolder() {
    if (process.platform !== "win32") {
      setModelFolderDraft(modelFolderDisplay);
      setPhase({ kind: "modelFolderInput" });
      return;
    }
    const picked = pickFolderSync({
      description: "Select the folder containing local .gguf models",
      initialDir: destination,
    });
    if (!picked) {
      traceAction({
        flow: "guided run",
        action: "model folder",
        status: "cancelled",
        message: "guided run > model folder picker cancelled",
      });
      return;
    }
    saveModelFolder(picked, false);
  }

  useInput((input, key) => {
    // The custom phase delegates all input handling to CustomScopeView
    // (which has its own useInput inside) so we MUST not also consume
    // keystrokes here — otherwise the picker can't toggle.
    if (phase.kind === "custom" || phase.kind === "targetContextChoice") return;
    if (phase.kind === "targetNumberInput") {
      if (key.escape) { setPhase({ kind: "form" }); return; }
      if (key.return) {
        const value = Number(targetNumberDraft);
        if (!Number.isSafeInteger(value) || value <= 0) {
          setPhase({ ...phase, error: "Enter a positive whole number." });
          return;
        }
        saveTargetNumber(phase.field, value);
        return;
      }
      if (key.backspace || key.delete || input === "\u007f") {
        setTargetNumberDraft(value => value.slice(0, -1));
        setPhase({ kind: "targetNumberInput", field: phase.field });
        return;
      }
      if (input && /^\d+$/.test(input)) {
        setTargetNumberDraft(value => (value + input).slice(0, 10));
        setPhase({ kind: "targetNumberInput", field: phase.field });
      }
      return;
    }
    if (phase.kind === "modelFolderInput") {
      if (key.escape) { setPhase({ kind: "form" }); return; }
      if (key.return) {
        if (!modelFolderDraft.trim()) {
          setPhase({ kind: "modelFolderInput", error: "Type or paste a folder path, or press esc to cancel." });
          return;
        }
        const nextFolder = normalizedModelFolder(modelFolderDraft);
        if (!existsSync(nextFolder)) {
          traceAction({
            flow: "guided run",
            action: "model folder",
            status: "selected",
            message: "guided run > model folder missing; asking to create",
            details: { modelFolder: "<model_folder_dir>" },
          });
          setPhase({ kind: "modelFolderCreate", path: nextFolder });
          return;
        }
        try {
          if (!statSync(nextFolder).isDirectory()) {
            setPhase({ kind: "modelFolderInput", error: "That path exists but is not a folder." });
            return;
          }
        } catch {
          setPhase({ kind: "modelFolderInput", error: "Cannot read that path. Check permissions or choose another folder." });
          return;
        }
        saveModelFolder(nextFolder, false);
        return;
      }
      if (key.backspace || key.delete || input === "\u007f") {
        setModelFolderDraft(v => v.slice(0, -1));
        setPhase({ kind: "modelFolderInput" });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setModelFolderDraft(v => v + input);
        setPhase({ kind: "modelFolderInput" });
      }
      return;
    }
    if (phase.kind === "modelFolderCreate") {
      if (key.escape || input === "q" || input === "n" || input === "N") {
        traceAction({
          flow: "guided run",
          action: "model folder create",
          status: "cancelled",
          message: "guided run > model folder create cancelled",
          details: { modelFolder: "<model_folder_dir>" },
        });
        setPhase({ kind: "modelFolderInput" });
        return;
      }
      if (key.return || input === "y" || input === "Y") {
        try {
          mkdirSync(phase.path, { recursive: true });
          traceAction({
            flow: "guided run",
            action: "model folder create",
            status: "completed",
            message: "guided run > model folder create completed",
            details: { modelFolder: "<model_folder_dir>" },
          });
          saveModelFolder(phase.path, true);
        } catch (error) {
          traceAction({
            flow: "guided run",
            action: "model folder create",
            status: "failed",
            message: "guided run > model folder create failed",
            details: { modelFolder: "<model_folder_dir>", error: error instanceof Error ? error.message : String(error) },
          });
          setPhase({ kind: "modelFolderInput", error: "Could not create that folder. Check the path or permissions." });
        }
      }
      return;
    }
    if (phase.kind === "modelFolderSaved") {
      setPhase({ kind: "form" });
      return;
    }
    if (phase.kind === "llamaSource") {
      if (key.escape || input === "q") { setPhase({ kind: "form" }); return; }
      if (key.upArrow || input === "k") { setLlamaSourceCursor(c => Math.max(0, c - 1)); return; }
      if (key.downArrow || input === "j") { setLlamaSourceCursor(c => Math.min(2, c + 1)); return; }
      if (key.return || input === " ") {
        if (llamaSourceCursor === 0) {
          setLlamaVersionInput("");
          setPhase({ kind: "llamaDownloadVersion" });
        } else if (llamaSourceCursor === 1) {
          chooseLocalLlama();
        } else {
          setPhase({ kind: "form" });
        }
      }
      return;
    }
    if (phase.kind === "llamaDownloadVersion") {
      if (key.escape) { setLlamaSourceCursor(0); setPhase({ kind: "llamaSource" }); return; }
      if (key.return) { submitDownloadVersion(); return; }
      if (key.backspace || key.delete) {
        setLlamaVersionInput(v => v.slice(0, -1));
        setPhase({ kind: "llamaDownloadVersion" });
        return;
      }
      if (input && /^[bB0-9]+$/.test(input)) {
        setLlamaVersionInput(v => (v + input).slice(0, 5));
        setPhase({ kind: "llamaDownloadVersion" });
      }
      return;
    }
    if (phase.kind === "llamaLocalPick") {
      if (key.escape || input === "q") { setLlamaSourceCursor(1); setPhase({ kind: "llamaSource" }); return; }
      if (key.upArrow || input === "k") { setLlamaCursor(c => Math.max(0, c - 1)); return; }
      if (key.downArrow || input === "j") { setLlamaCursor(c => Math.min(llamaCandidates.length - 1, c + 1)); return; }
      if (key.return || input === " ") {
        const picked = llamaCandidates[llamaCursor];
        if (picked) {
          const decision: LlamaDecision = { kind: "local", path: picked.path };
          traceAction({
            flow: "guided run",
            action: "llama.cpp pick local",
            status: "selected",
            message: "guided run > llama.cpp > pick local selected candidate",
            details: { path: picked.path, label: picked.label },
          });
          setLlamaDecision(decision);
          onSessionChange?.({ llamaDecision: decision });
          startAfterLlamaSetup(decision);
        }
      }
      return;
    }
    if (phase.kind === "llamaNoLocal") {
      if (key.escape || input === "q") { setLlamaSourceCursor(1); setPhase({ kind: "llamaSource" }); return; }
      if (input === "d" || input === "D" || key.return) {
        setLlamaVersionInput("");
        setPhase({ kind: "llamaDownloadVersion" });
      }
      return;
    }
    if (phase.kind === "scopeSelector") {
      const applyIdx = scopeSelectorChoices.length + 1;
      const customIdx = scopeSelectorChoices.length;
      const maxIdx = applyIdx + 1;
      if (key.escape || input === "q") { setPhase({ kind: "form" }); return; }
      if (key.upArrow || input === "k") {
        setPhase({ ...phase, cursor: Math.max(0, phase.cursor - 1) });
        return;
      }
      if (key.downArrow || input === "j") {
        setPhase({ ...phase, cursor: Math.min(maxIdx, phase.cursor + 1) });
        return;
      }
      if (key.return || input === " ") {
        const idx = phase.cursor;
        if (idx < scopeSelectorChoices.length) {
          const picked = scopeSelectorChoices[idx]!;
          const checked = new Set(phase.checked);
          if (picked === "all") {
            setPhase({ ...phase, checked: ["all"] });
            return;
          }
          checked.delete("all");
          checked.has(picked) ? checked.delete(picked) : checked.add(picked);
          setPhase({ ...phase, checked: [...checked] });
          return;
        }
        if (idx === customIdx) {
          setPhase({ kind: "custom" });
          return;
        }
        if (idx === applyIdx) {
          applyScopeSelection(phase.checked);
          return;
        }
        setPhase({ kind: "form" });
      }
      return;
    }
    if (phase.kind === "gate") {
      if (key.escape || input === "q" || input === "n" || input === "N") {
        setPhase({ kind: "form" });
        return;
      }
      if (phase.sufficient && (key.return || input === "y" || input === "Y" || input === " ")) {
        advanceFromGate();
      }
      return;
    }
    if (phase.kind === "cachePrompt") {
      if (key.escape || input === "q") { setPhase({ kind: "form" }); return; }
      if (input === "y" || input === "Y") {
        const r = buildArgs(false);
        onRun(r.args, r.label, traceForRun(false));
        return;
      }
      if (input === "n" || input === "N") {
        const r = buildArgs(true);
        onRun(r.args, r.label, traceForRun(true));
        return;
      }
      return;
    }
    if (key.upArrow || input === "k") setCursor(c => Math.max(0, c - 1));
    else if (key.downArrow || input === "j") setCursor(c => Math.min(rows.length - 1, c + 1));
    else if (key.leftArrow && rows[cursor]?.kind === "preset") stepPresetScope(-1);
    else if (key.rightArrow && rows[cursor]?.kind === "preset") stepPresetScope(1);
    else if (key.return || input === " ") activate(cursor);
    else if (key.escape || input === "q") onCancel();
  });

  if (phase.kind === "targetContextChoice") {
    return (
      <TargetContextChoiceView
        options={availableTargetContextOptions}
        current={targetContextTokens}
        onSelect={(value) => saveTargetNumber("contextTokens", value)}
        onManual={() => openTargetNumberInput("contextTokens")}
        onCancel={() => setPhase({ kind: "form" })}
      />
    );
  }
  if (phase.kind === "targetNumberInput") {
    const label = phase.field === "contextTokens" ? "context capacity tokens"
      : phase.field === "parallelism" ? "parallelism"
        : phase.field === "targetTokens" ? "validation depth tokens"
          : targetWorkloadKind === "prefill" ? "minimum prompt evidence tokens"
            : "minimum cached evidence tokens";
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">{label}</Text>
        <Box marginTop={1} flexDirection="column">
          <Text>value: <Text color="cyan">{targetNumberDraft || "(empty)"}</Text></Text>
          {phase.error && <Text color="red">{phase.error}</Text>}
        </Box>
        <Box marginTop={1}><Text dimColor>enter saves | backspace edits | esc cancels</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "llamaSource") {
    const sourceRows = [
      "download official llama.cpp",
      "scan existing llama-server",
      "back",
    ];
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">llama.cpp setup</Text>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>llama_server_exe is not configured. Choose how guided run should continue.</Text>
        </Box>
        <Box marginTop={1} flexDirection="column">
          {sourceRows.map((label, i) => {
            const selected = i === llamaSourceCursor;
            return (
              <Text key={label} color={selected ? "cyan" : undefined} inverse={selected}>
                {selected ? "> " : "  "}{label}
              </Text>
            );
          })}
        </Box>
        <Box marginTop={1}><Text dimColor>up/down to move | enter to select | q/esc back</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "modelFolderInput") {
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">model folder</Text>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>Paste or type the folder that contains local .gguf files.</Text>
          <Text dimColor>Catalog downloads are also stored here when you choose to keep them.</Text>
          <Text dimColor>Use <Text color="cyan">&lt;CURRENT_PATH&gt;</Text> for the folder where calibr was launched.</Text>
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text>path: <Text color="cyan">{modelFolderDraft || "(empty)"}</Text></Text>
          {phase.error && <Text color="red">{phase.error}</Text>}
        </Box>
        <Box marginTop={1}><Text dimColor>enter saves | backspace edits | esc cancels</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "modelFolderCreate") {
    return (
      <Box flexDirection="column">
        <Text bold color="yellow">model folder does not exist</Text>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>calibr could not find this folder:</Text>
          <Text color="cyan">{phase.path}</Text>
        </Box>
        <Box marginTop={1}>
          <Text>Create it now? <Text color="cyan">[y/n]</Text></Text>
        </Box>
        <Box marginTop={1}><Text dimColor>enter/y creates | n/q/esc back</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "modelFolderSaved") {
    return (
      <Box flexDirection="column">
        <Text bold color="green">model folder saved</Text>
        <Box marginTop={1} flexDirection="column">
          <Text>folder: <Text color="cyan">{phase.path}</Text></Text>
          <Text>
            In the path provided, we found <Text color="cyan">{phase.count}</Text>{" "}
            model{phase.count === 1 ? "" : "s"} available.
          </Text>
          {phase.created && <Text dimColor>The folder was created because it did not exist.</Text>}
        </Box>
        <Box marginTop={1}><Text dimColor>press any key to return</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "llamaDownloadVersion") {
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">download llama.cpp</Text>
        <Box marginTop={1} flexDirection="column">
          <Text>build tag: <Text color="cyan">{llamaVersionInput || "(latest)"}</Text></Text>
          <Text dimColor>Enter bNNNN or NNNN, 1-4 digits. Leave empty for latest.</Text>
          {phase.error && <Text color="red">{phase.error}</Text>}
        </Box>
        <Box marginTop={1}><Text dimColor>type build | enter continue | backspace edit | esc back</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "llamaLocalPick") {
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">choose local llama-server</Text>
        <Box marginTop={1} flexDirection="column">
          {llamaCandidates.map((candidate, i) => {
            const selected = i === llamaCursor;
            return (
              <Text key={candidate.path} color={selected ? "cyan" : undefined} inverse={selected}>
                {selected ? "> " : "  "}{candidate.label}
              </Text>
            );
          })}
        </Box>
        <Box marginTop={1}><Text dimColor>up/down to move | enter to use | q/esc back</Text></Box>
      </Box>
    );
  }

  if (phase.kind === "llamaNoLocal") {
    return (
      <Box flexDirection="column">
        <Text bold color="yellow">no local llama-server found</Text>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>calibr did not find llama-server on PATH, in its llama-bin folder, or nearby folders.</Text>
          <Text>Press <Text color="cyan">enter</Text> to download official llama.cpp, or <Text color="cyan">q</Text> to go back.</Text>
        </Box>
      </Box>
    );
  }

  if (phase.kind === "gate") {
    const sufficient = phase.sufficient;
    return (
      <Box flexDirection="column">
        <Text bold color={sufficient ? "yellow" : "red"}>pre-flight: download space check</Text>
        <Box marginTop={1} flexDirection="column">
          <Text>destination: <Text color="cyan">{destination}</Text></Text>
          <Text>catalog entries in scope: <Text color="cyan">{phase.entryCount}</Text></Text>
          <Text>already available locally: <Text color="green">{phase.cachedCount}</Text></Text>
          <Text>files to download: <Text color={phase.toDownload > 0 ? "yellow" : "green"}>{phase.toDownload}</Text></Text>
          <Text>total download transfer: <Text color="cyan">{formatBytes(phase.totalDownload)}</Text></Text>
          <Text>additional disk required by retention policy: <Text color="cyan">{formatBytes(phase.required)}</Text></Text>
          <Text>free on destination: <Text color={sufficient ? "green" : "red"}>{formatBytes(phase.available)}</Text></Text>
        </Box>
        <Box marginTop={1}>
          {sufficient ? (
            <Text color="yellow">
              The campaign will transfer {formatBytes(phase.totalDownload)} in total
              {phase.cachedCount > 0 ? ` (${phase.cachedCount} already cached).` : "."}
              {effectiveDownloadRetention === "keep-all"
                ? ` Keeping all downloads requires ${formatBytes(phase.required)} of additional disk. Proceed?`
                : ` Cleanup needs up to ${formatBytes(phase.required)} for the largest downloaded file. Proceed?`}
            </Text>
          ) : (
            <Text color="red">
              Not enough free space on {destination}: need {formatBytes(phase.required)},
              have {formatBytes(phase.available)}. Free up space or change the model folder.
            </Text>
          )}
        </Box>
        <Box marginTop={1}>
          <Text dimColor>
            {sufficient ? "y/enter to proceed · n/esc to back out" : "esc/q to go back"}
          </Text>
        </Box>
      </Box>
    );
  }

  if (phase.kind === "scopeSelector") {
    const customIdx = scopeSelectorChoices.length;
    const applyIdx = customIdx + 1;
    const backIdx = applyIdx + 1;
    const checked = new Set(phase.checked);
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">benchmark scope</Text>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>Pick one or more catalog tiers, or open the exact model picker.</Text>
          <Text dimColor>Multi-tier scopes run as an explicit -CatalogId list.</Text>
        </Box>
        <Box marginTop={1} flexDirection="column">
          {scopeSelectorChoices.map((name, i) => {
            const selected = phase.cursor === i;
            const mark = checked.has(name) ? "[x]" : "[ ]";
            const p = presets[name];
            const label = name === "all"
              ? "all catalog entries"
              : `${name}${p?.max_ctx ? ` · max ctx ${p.max_ctx}` : ""}`;
            return (
              <Text key={name} color={selected ? "cyan" : undefined} inverse={selected}>
                {selected ? "> " : "  "}{mark} {label}
              </Text>
            );
          })}
          <Text color={phase.cursor === customIdx ? "cyan" : undefined} inverse={phase.cursor === customIdx}>
            {phase.cursor === customIdx ? "> " : "  "}{">"} custom: pick exact models × context sizes
          </Text>
          <Text color={phase.cursor === applyIdx ? "green" : undefined} inverse={phase.cursor === applyIdx}>
            {phase.cursor === applyIdx ? "> " : "  "}{">"} apply selected tiers
          </Text>
          <Text color={phase.cursor === backIdx ? "cyan" : undefined} inverse={phase.cursor === backIdx}>
            {phase.cursor === backIdx ? "> " : "  "}back
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text dimColor>↑/↓ move · space/enter toggle/open/apply · q/esc back</Text>
        </Box>
      </Box>
    );
  }

  if (phase.kind === "custom") {
    if (!fetchCatalog && scopePolicy.compareModels) {
      return (
        <CustomScopeView
          singleContext
          initialContext={targetContextTokens}
          initialContextSizes={customCtxSizes}
          contextOptions={configuredTargetContextOptions}
          modelChoices={localCustomScopeChoices}
          initialSelectedValues={customModelPaths ?? []}
          allowSavePreset={false}
          backLabel="back to Compare models"
          onSubmitValues={(modelPaths, ctxSizes) => {
            const selectedContexts = ctxSizes && ctxSizes.length > 0 ? ctxSizes : null;
            const derivedTargetContext = targetContextFromSelection(selectedContexts, true);
            const targetPatch = derivedTargetContext === null
              ? {}
              : applyTargetContext(derivedTargetContext);
            setCustomModelPaths(modelPaths);
            setCustomIds("");
            setCustomCtxSizes(selectedContexts);
            setSelectedScopeNames([]);
            setCurrentPresetName("all");
            onSessionChange?.({
              currentPreset: "all",
              customIds: "",
              customModelPaths: modelPaths,
              customCtxSizes: selectedContexts,
              ...targetPatch,
            });
            setPhase({ kind: "form" });
          }}
          onCancel={() => setPhase({ kind: "form" })}
        />
      );
    }
    return (
      <CustomScopeView
        singleContext={targetedScope}
        initialContext={targetContextTokens}
        initialCatalogIds={customIds.split(",").map(id => id.trim()).filter(Boolean)}
        initialContextSizes={customCtxSizes}
        contextOptions={configuredTargetContextOptions}
        onSubmit={(idList, ctxSizes) => {
          const selectedContexts = ctxSizes && ctxSizes.length > 0 ? ctxSizes : null;
          const derivedTargetContext = targetContextFromSelection(selectedContexts, targetedScope);
          const targetPatch = derivedTargetContext === null
            ? {}
            : applyTargetContext(derivedTargetContext);
          setCustomIds(idList);
          setCustomModelPaths(null);
          setCustomCtxSizes(selectedContexts);
          setSelectedScopeNames([]);
          setCurrentPresetName("all");
          onSessionChange?.({
            currentPreset: "all",
            customIds: idList,
            customModelPaths: null,
            customCtxSizes: selectedContexts,
            ...targetPatch,
          });
          setPhase({ kind: "form" });
        }}
        onCancel={() => setPhase({ kind: "form" })}
        onBackToTiers={openScopeSelector}
      />
    );
  }

  if (phase.kind === "cachePrompt") {
    return (
      <Box flexDirection="column">
        <Text bold color="yellow">
          {cachedCount} cached result{cachedCount === 1 ? "" : "s"} found in data\results\.
        </Text>
        <Box marginTop={1}>
          <Text>
            Use the cached results and only bench the new configs?{" "}
            <Text color="cyan">[y/n]</Text>
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text dimColor>y = use cache, bench only new · n = re-run every config from scratch · q/esc = back</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">{scopePolicy.compareModels ? "compare models - configure" : scopePolicy.optimizeModel ? "optimize model - configure" : "guided run - configure"}</Text>
      <Box marginTop={1}><Text dimColor>destination: {destination}</Text></Box>
      <Box marginTop={1} flexDirection="column">
        {rows.map((row, i) => {
          const selected = i === cursor;
          const isDisabled = (row as { disabled?: boolean }).disabled === true;
          const indent = (row as { indent?: number }).indent ?? 0;
          return (
            <Text key={row.kind} color={selected ? "cyan" : undefined} inverse={selected} dimColor={isDisabled}>
              {selected ? "> " : "  "}{" ".repeat(indent)}{row.label}
            </Text>
          );
        })}
      </Box>
      {selectionError && <Box marginTop={1}><Text color="yellow">{selectionError}</Text></Box>}
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>
          tip: close other apps before launching. results are not reliable when heavy workloads
          (video rendering, builds, games, large downloads) run in parallel, and the bench
          can freeze the system if VRAM is already tight.
        </Text>
        <Text dimColor>
          calibr uses ~150 MB RAM and 1–3% CPU on a polling thread, and does NOT touch the GPU.
        </Text>
        <Text dimColor>
          advanced settings are session-only overrides; restart calibr to return to preferences/defaults.
        </Text>
      </Box>
      <Box marginTop={1}><Text dimColor>↑/↓ move · enter cycles or runs · q/esc back</Text></Box>
    </Box>
  );
}
