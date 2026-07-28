// Production catalog implementation for the three Guided Run catalog seams.
// It deliberately depends on the workflow *types* only: guidedWorkflowHost
// wires this adapter as an effect, keeping the Ink/UI and host unchanged.
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readGgufHeaderMetadata } from "../discover/ggufMetadata.js";
import { writeCatalogAtomically } from "../discover/localDiscovery.js";
import { readModelCatalog, readPresetCatalog, type CatalogEntry, type Preset } from "./catalogData.js";
import { CALIBR_CACHE_DIR, CALIBR_STATE_DIR } from "../bootstrap/paths.js";
import type { GuidedWorkflowOptions } from "../workflow/guidedWorkflowArgs.js";
import type { GuidedWorkflowDeps, PreparedCatalogEntry, WorkflowCatalogEntry, WorkflowRuntime } from "../workflow/guidedWorkflowCore.js";
import {
  DownloadManifestStore,
  applyDownloadRetention,
  selectCatalogScope,
  type CatalogCampaignEntry,
  type CatalogScopeOptions,
  type RetentionFileOps,
} from "./campaign.js";
import { intakeModel, type IntakeDeps, type IntakeFs, type IntakeResult, type ModelMetadata } from "./modelIntake.js";
import { downloadModel, type DownloadModelPayload, type DownloadModelResult } from "./modelDownload.js";
import { realDownloadDeps } from "./nodeDownloadDeps.js";

type CatalogEffects = Pick<GuidedWorkflowDeps, "resolveCatalogEntries" | "prepareCatalogEntry" | "completeCatalogEntry">;

export interface CatalogProgressMarker {
  kind: "phase" | "download-complete" | "download-progress" | "warning" | "retention";
  line: string;
}

export interface NodeCatalogGuidedRunAdapterOptions {
  /** Test seams; production defaults read the installed catalog and presets. */
  entries?: readonly CatalogCampaignEntry[];
  presets?: Record<string, Preset>;
  /** Durable catalog/download manifest root. */
  stateDir?: string;
  /** Ephemeral/rebuildable download cache root. */
  cacheDir?: string;
  catalogPath?: string;
  emitMarker?: (marker: CatalogProgressMarker) => void;
  download?: (payload: DownloadModelPayload, onProgress: (bytes: number, total: number, speedMibps: number) => void) => Promise<DownloadModelResult>;
  intake?: (entry: CatalogCampaignEntry, destinationRoot: string, deps: IntakeDeps) => Promise<IntakeResult>;
  writeCatalog?: (path: string, rows: readonly ModelMetadata[]) => Promise<void>;
  retentionFiles?: RetentionFileOps;
}

interface PreparedState {
  selectionKey: string;
  entry: CatalogCampaignEntry;
  metadata: ModelMetadata;
}

const realRetentionFiles: RetentionFileOps = {
  exists: async (path) => existsSync(path),
  remove: async (path) => { await rm(path, { force: true }); },
  removeDirectoryIfEmpty: async (path) => {
    try { if (readdirSync(path).length === 0) await rm(path); } catch { /* best-effort cleanup */ }
  },
};

function pickMmproj(dir: string): string | null {
  try {
    const files = readdirSync(dir).filter((file) => /^mmproj-.*\.gguf$/i.test(file));
    const rank = (file: string) => /F16/i.test(file) ? 0 : /BF16/i.test(file) ? 1 : /F32/i.test(file) ? 2 : 3;
    const selected = files.sort((left, right) => rank(left) - rank(right) || left.localeCompare(right))[0];
    return selected ? join(dir, selected) : null;
  } catch { return null; }
}

const intakeFs: IntakeFs = {
  exists: existsSync,
  sizeBytes: (path) => statSync(path).size,
  pickMmproj,
  join,
  baseName: basename,
  dirName: dirname,
  stripGgufExt: (name) => name.replace(/\.gguf$/i, ""),
};

function scopeFor(options: GuidedWorkflowOptions, presets: Record<string, Preset>): CatalogScopeOptions {
  return {
    preset: options.preset ? presets[options.preset] ?? null : null,
    catalogId: options.catalogIds.join(","),
    modelRegex: options.model ?? undefined,
    benchmarkScope: options.benchmarkScope,
  };
}

function destinationFor(runtime: WorkflowRuntime, options: GuidedWorkflowOptions, cacheDir: string): string {
  if (options.destination) return options.destination;
  if (options.scanPaths[0]?.trim()) return options.scanPaths[0];
  const paths = runtime.cfg.scan_paths;
  if (Array.isArray(paths) && typeof paths[0] === "string" && paths[0].trim()) return paths[0];
  return join(cacheDir, "downloaded-models");
}

/**
 * Create production effects for `GuidedWorkflowHostEffects.catalog`.
 * Each selected entry replaces catalog.json atomically before planning.
 * Cleanup runs when that entry completes; shared projectors remain protected
 * while a later entry or a still-retained earlier model can consume them.
 */
export function createNodeCatalogGuidedRunAdapter(options: NodeCatalogGuidedRunAdapterOptions = {}): CatalogEffects {
  const stateDir = options.stateDir ?? CALIBR_STATE_DIR;
  const cacheDir = options.cacheDir ?? CALIBR_CACHE_DIR;
  const catalogPath = options.catalogPath ?? join(stateDir, "catalog.json");
  const manifest = new DownloadManifestStore(join(stateDir, "downloads.json"));
  const allEntries = (): readonly CatalogCampaignEntry[] => options.entries ?? readModelCatalog() as CatalogEntry[];
  const presets = (): Record<string, Preset> => options.presets ?? readPresetCatalog();
  const marker = (kind: CatalogProgressMarker["kind"], line: string) => options.emitMarker?.({ kind, line });
  const download = options.download ?? ((payload, onProgress) => downloadModel(payload, realDownloadDeps((p) => onProgress(p.bytes, p.total, p.speedMibps))));
  const write = options.writeCatalog ?? writeCatalogAtomically;
  const files = options.retentionFiles ?? realRetentionFiles;
  let selected: CatalogCampaignEntry[] = [];
  let destinationRoot = "";
  const selectionKeys = new Map<CatalogCampaignEntry, string>();
  const completed = new Set<string>();
  const prepared = new Map<string, PreparedState>();
  // Carries projector ownership across immediate per-model manifest cleanup
  // during this process. Without this transfer, the next entry would see the
  // shared file as user-owned and the final cleanup could never remove it.
  const ownedProjectors = new Set<string>();

  function effectiveRetention(workflowOptions: GuidedWorkflowOptions): GuidedWorkflowOptions["downloadRetention"] {
    return workflowOptions.benchmarkScope === "optimize-model" || workflowOptions.benchmarkScope === "compare-models"
      ? "keep-all"
      : workflowOptions.downloadRetention;
  }

  async function finalizeEntryRetention(state: PreparedState, policy: GuidedWorkflowOptions["downloadRetention"]): Promise<void> {
    const requiredMmprojPaths: string[] = [];
    for (const other of selected) {
      const otherKey = selectionKeys.get(other)!;
      if (otherKey === state.selectionKey) continue;
      if (!completed.has(otherKey)) {
        // A later entry has not been intaken yet, but its catalog declaration
        // is enough to keep a shared projector available for it.
        if (other.mmproj_file) requiredMmprojPaths.push(join(destinationRoot, other.target_dir, other.mmproj_file));
        continue;
      }
      // A completed earlier entry may still be retained (user-owned or a
      // non-cleanup policy). Only its actually-present model needs the shared
      // projector; this avoids leaving the projector behind after cleanup.
      const prior = prepared.get(otherKey);
      if (prior?.metadata.mmproj && await files.exists(prior.metadata.path)) {
        requiredMmprojPaths.push(prior.metadata.mmproj);
      }
    }
    const outcome = await applyDownloadRetention({
      modelPath: state.metadata.path, mmprojPath: state.metadata.mmproj,
      requiredMmprojPaths, policy,
    }, manifest, files);
    if (outcome.mmprojDeleted && state.metadata.mmproj) {
      ownedProjectors.delete(state.metadata.mmproj.toLocaleLowerCase());
    }
    marker("retention", `[rotate] ${outcome.action} ${state.metadata.path}`);
  }

  async function finalizeFailedProjector(
    selectionKey: string,
    mmprojPath: string | null,
    policy: GuidedWorkflowOptions["downloadRetention"],
  ): Promise<void> {
    if (!mmprojPath || policy !== "cleanup") return;
    for (const other of selected) {
      const otherKey = selectionKeys.get(other)!;
      if (otherKey === selectionKey) continue;
      if (!completed.has(otherKey)) {
        if (other.mmproj_file && join(destinationRoot, other.target_dir, other.mmproj_file).toLocaleLowerCase() === mmprojPath.toLocaleLowerCase()) return;
        continue;
      }
      const prior = prepared.get(otherKey);
      if (prior?.metadata.mmproj
        && prior.metadata.mmproj.toLocaleLowerCase() === mmprojPath.toLocaleLowerCase()
        && await files.exists(prior.metadata.path)) return;
    }
    if (await files.exists(mmprojPath)) {
      await files.remove(mmprojPath);
      await files.removeDirectoryIfEmpty(dirname(mmprojPath));
      ownedProjectors.delete(mmprojPath.toLocaleLowerCase());
      marker("retention", `[rotate] deleted ${mmprojPath}`);
    }
  }

  async function downloadArtifact(payload: DownloadModelPayload): Promise<DownloadModelResult> {
    marker("phase", "[phase] downloading");
    const result = await download(payload, (bytes, total, speedMibps) => marker("download-progress", `[dlprog] bytes=${bytes} total=${total} speed_mibps=${speedMibps.toFixed(2)}`));
    if (result.ok && result.action !== "skip" && result.action !== "user-owned-mismatch") {
      marker("download-complete", `[dldone] bytes=${result.bytes}`);
    }
    return result;
  }

  async function intakeDeps(): Promise<IntakeDeps> {
    return {
      fs: intakeFs,
      async ensurePresent(path, current) {
        const owned = await manifest.owns(path);
        const result = await downloadArtifact({ repo: current.hf_repo, file: current.hf_file, destPath: path, calibrOwned: owned !== null });
        // A mismatched user file is deliberately not treated as a successful
        // download: intake must not manifest or later rotate user content.
        return { ok: result.ok && result.action !== "user-owned-mismatch", reason: result.reason };
      },
      readLocalHeader: readGgufHeaderMetadata,
      // Guided catalog intake does not request optional signature telemetry.
      onWarn: (message) => marker("warning", `[warn] ${message}`),
    };
  }

  return {
    async resolveCatalogEntries(_runtime, workflowOptions): Promise<readonly WorkflowCatalogEntry[]> {
      // Keep lifecycle identity separate from catalog IDs: catalog input is not
      // trusted to be unique, while retention must distinguish every selected row.
      selected = selectCatalogScope(allEntries(), scopeFor(workflowOptions, presets())).map((entry) => ({ ...entry }));
      destinationRoot = destinationFor(_runtime, workflowOptions, cacheDir);
      selectionKeys.clear(); completed.clear(); prepared.clear(); ownedProjectors.clear();
      selected.forEach((entry, index) => selectionKeys.set(entry, `${index}:${entry.id}`));
      return selected as unknown as readonly WorkflowCatalogEntry[];
    },
    async prepareCatalogEntry(raw, runtime, workflowOptions): Promise<PreparedCatalogEntry | null> {
      const entry = raw as unknown as CatalogCampaignEntry;
      const selectionKey = selectionKeys.get(entry);
      if (!selectionKey) throw new Error(`Catalog entry was not resolved by this adapter: ${entry.id}`);
      const root = destinationFor(runtime, workflowOptions, cacheDir);
      await mkdir(root, { recursive: true });
      let mmprojOwned = false;
      let downloadedProjectorPath: string | null = null;
      if (entry.mmproj_file) {
        const mmprojPath = join(root, entry.target_dir, entry.mmproj_file);
        const normalizedMmproj = mmprojPath.toLocaleLowerCase();
        const prior = ownedProjectors.has(normalizedMmproj)
          || (await manifest.read()).some((item) => item.mmproj_path?.toLocaleLowerCase() === normalizedMmproj && item.mmproj_downloaded === true);
        const result = await downloadArtifact({ repo: entry.hf_repo, file: entry.mmproj_file, destPath: mmprojPath, calibrOwned: prior });
        const downloadedNow = result.ok && result.action !== "skip" && result.action !== "user-owned-mismatch";
        if (downloadedNow) downloadedProjectorPath = mmprojPath;
        mmprojOwned = prior || downloadedNow;
        if (mmprojOwned) ownedProjectors.add(normalizedMmproj);
        if (!result.ok) marker("warning", `[warn] projector download failed for ${entry.id}: ${result.reason ?? "unknown error"}`);
      }
      let result: IntakeResult;
      try {
        result = await (options.intake ?? ((current, destination, deps) => intakeModel({ entry: current, destRoot: destination }, deps)))(entry, root, await intakeDeps());
      } catch (error) {
        completed.add(selectionKey);
        await finalizeFailedProjector(selectionKey, downloadedProjectorPath, effectiveRetention(workflowOptions));
        throw error;
      }
      if (!result.ok || !result.metadata) {
        marker("warning", `[warn] intake skipped ${entry.id}: ${result.error ?? "intake failed"}`);
        completed.add(selectionKey);
        await finalizeFailedProjector(selectionKey, downloadedProjectorPath, effectiveRetention(workflowOptions));
        return null;
      }
      const existingOwnership = await manifest.owns(result.metadata.path);
      if (result.downloaded || (mmprojOwned && existingOwnership !== null)) {
        await manifest.upsert({ catalog_id: entry.id, model: result.metadata.model, model_path: result.metadata.path, mmproj_path: result.metadata.mmproj, size_bytes: result.metadata.size_bytes, downloaded_at: new Date().toISOString(), mmproj_downloaded: mmprojOwned || existingOwnership?.mmproj_downloaded === true });
      }
      await write(catalogPath, [result.metadata]);
      prepared.set(selectionKey, { selectionKey, entry, metadata: result.metadata });
      return { entry: entry as unknown as WorkflowCatalogEntry, catalog: { rows: [result.metadata] }, retentionState: selectionKey };
    },
    async completeCatalogEntry(item, _execution, _runtime, workflowOptions): Promise<void> {
      const selectionKey = typeof item.retentionState === "string" ? item.retentionState : selectionKeys.get(item.entry as unknown as CatalogCampaignEntry);
      if (!selectionKey) return;
      const state = prepared.get(selectionKey);
      if (!state) return;
      completed.add(selectionKey);
      await finalizeEntryRetention(state, effectiveRetention(workflowOptions));
    },
  };
}
