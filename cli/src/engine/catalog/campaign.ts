// Node-owned catalog campaign domain. It deliberately has no UI, planner, or
// bridge dependency: the later workflow host supplies those stages as typed
// callbacks, while this module keeps catalog selection and file ownership safe.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  intakeModel,
  planCatalogIntake,
  type CatalogEntryInput,
  type IntakeDeps,
  type IntakeResult,
  type IntakeFs,
  type ModelMetadata,
} from "./modelIntake.js";

export interface CatalogCampaignEntry extends CatalogEntryInput {
  id: string;
  model: string;
  mmproj_file?: string | null;
}

export interface CatalogPreset { models: "*" | string[]; }
export interface CatalogScopeOptions {
  preset?: CatalogPreset | null;
  catalogId?: string;
  modelRegex?: string;
  benchmarkScope?: string | null;
}

function idGlob(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/** Exact Select-ModelCatalog semantics: preset, then comma-separated ID globs, then model regex. */
export function selectCatalogScope(entries: readonly CatalogCampaignEntry[], options: CatalogScopeOptions = {}): CatalogCampaignEntry[] {
  let selected = [...entries];
  if (options.preset && options.preset.models !== "*") {
    selected = selected.filter((entry) => options.preset!.models.includes(entry.id));
  }
  const patterns = (options.catalogId ?? "").split(",").map((value) => value.trim()).filter(Boolean).map(idGlob);
  if (patterns.length) selected = selected.filter((entry) => patterns.some((pattern) => pattern.test(entry.id)));
  if (options.modelRegex) {
    let modelPattern: RegExp;
    try { modelPattern = new RegExp(options.modelRegex, "i"); }
    catch { return []; } // An invalid optional filter selects nothing.
    selected = selected.filter((entry) => modelPattern.test(entry.model));
  }
  if (options.benchmarkScope === "optimize-model") {
    if (selected.length !== 1) throw new Error(`optimize-model requires exactly one selected catalog entry; resolved ${selected.length}`);
  }
  return selected;
}

export interface DownloadManifestEntry {
  catalog_id: string;
  model: string;
  model_path: string;
  mmproj_path: string | null;
  size_bytes: number;
  downloaded_at: string;
  /** Absent in legacy records: absence is deliberately treated as user-owned. */
  mmproj_downloaded?: boolean;
}

export class DownloadManifestStore {
  constructor(readonly path: string) {}

  async read(): Promise<DownloadManifestEntry[]> {
    try {
      const raw = (await readFile(this.path, "utf8")).replace(/^\uFEFF/, "");
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value.filter(isManifestEntry) : [];
    } catch { return []; } // Existing PS behavior: corrupt/missing means no ownership.
  }

  async upsert(entry: DownloadManifestEntry): Promise<void> {
    const rest = (await this.read()).filter((item) => !samePath(item.model_path, entry.model_path));
    await this.write([...rest, entry]);
  }

  async remove(modelPath: string): Promise<void> {
    const rest = (await this.read()).filter((item) => !samePath(item.model_path, modelPath));
    if (!rest.length) {
      await rm(this.path, { force: true });
      return;
    }
    await this.write(rest);
  }

  async owns(modelPath: string): Promise<DownloadManifestEntry | null> {
    return (await this.read()).find((entry) => samePath(entry.model_path, modelPath)) ?? null;
  }

  private async write(entries: readonly DownloadManifestEntry[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
      await rename(temp, this.path);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }
}

function isManifestEntry(value: unknown): value is DownloadManifestEntry {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).model_path === "string";
}

function samePath(left: string, right: string): boolean {
  // Catalog path identity is case-insensitive across supported platforms.
  return resolve(left).toLocaleLowerCase() === resolve(right).toLocaleLowerCase();
}

export type DownloadRetention = "cleanup" | "keep-all" | "keep-top-1" | "keep-top-3";
export interface RetentionFileOps {
  exists(path: string): Promise<boolean>;
  remove(path: string): Promise<void>;
  removeDirectoryIfEmpty(path: string): Promise<void>;
}

export interface RetentionRequest {
  modelPath: string;
  mmprojPath?: string | null;
  /** Other selected catalog entries that may still consume the same projector. */
  requiredMmprojPaths?: readonly string[];
  policy?: DownloadRetention;
}

export interface RetentionOutcome { action: "deleted" | "kept-user-owned" | "kept-policy"; mmprojDeleted: boolean; }

/**
 * Cleanup is ownership-gated. A legacy manifest does not state that its
 * projector was downloaded, so we keep that projector rather than guessing.
 */
export async function applyDownloadRetention(
  request: RetentionRequest,
  manifest: DownloadManifestStore,
  files: RetentionFileOps,
): Promise<RetentionOutcome> {
  const owned = await manifest.owns(request.modelPath);
  if (!owned) return { action: "kept-user-owned", mmprojDeleted: false };
  const policy = request.policy ?? "cleanup";
  if (policy !== "cleanup") {
    // Current keep-top is intentionally deferred (it keeps all until a
    // canonical ordering exists); untagging makes the kept file permanently safe.
    await manifest.remove(request.modelPath);
    return { action: "kept-policy", mmprojDeleted: false };
  }
  if (await files.exists(request.modelPath)) await files.remove(request.modelPath);
  await manifest.remove(request.modelPath);
  let mmprojDeleted = false;
  const mmproj = request.mmprojPath;
  const neededElsewhere = mmproj && (request.requiredMmprojPaths ?? [])
    .some((path) => samePath(path, mmproj));
  // Never infer ownership of a projector: only a manifest record written by
  // this Node campaign with mmproj_downloaded=true permits its removal.
  if (mmproj && owned.mmproj_downloaded === true && !neededElsewhere && await files.exists(mmproj)) {
    await files.remove(mmproj);
    mmprojDeleted = true;
  }
  await files.removeDirectoryIfEmpty(dirname(request.modelPath));
  return { action: "deleted", mmprojDeleted };
}

export interface CatalogCampaignStage {
  /** Performs the model download + local GGUF intake. */
  intake(entry: CatalogCampaignEntry, destinationRoot: string): Promise<IntakeResult>;
  /** Paired projector is deliberately fetched before model intake. */
  ensureMmproj?(entry: CatalogCampaignEntry, destinationRoot: string): Promise<{ ok: boolean; path?: string; downloaded: boolean; error?: string }>;
  /** Replace catalog.json with this one entry before planning it. */
  writeEntryCatalog(metadata: ModelMetadata): Promise<void>;
  /** The future Node planner/campaign is injected here; it must resolve only after all rows are accounted for. */
  runEntry(entry: CatalogCampaignEntry, metadata: ModelMetadata): Promise<void>;
}

export interface CatalogCampaignInput {
  entries: readonly CatalogCampaignEntry[];
  destinationRoot: string;
  manifest: DownloadManifestStore;
  scope?: CatalogScopeOptions;
  retention?: DownloadRetention;
}

export interface CatalogCampaignOutcome {
  entry: CatalogCampaignEntry;
  status: "completed" | "skipped";
  metadata?: ModelMetadata;
  error?: string;
}

/** Intakes and processes each selected catalog entry before moving to the next. */
export async function runCatalogCampaign(input: CatalogCampaignInput, stage: CatalogCampaignStage): Promise<CatalogCampaignOutcome[]> {
  const entries = selectCatalogScope(input.entries, input.scope);
  const outcomes: CatalogCampaignOutcome[] = [];
  for (const entry of entries) {
    let projector: { ok: boolean; path?: string; downloaded: boolean; error?: string } | undefined;
    if (entry.mmproj_file && stage.ensureMmproj) {
      projector = await stage.ensureMmproj(entry, input.destinationRoot);
      // Current workflow warns through the downloader but still attempts the
      // model intake. A failed optional projector must not silently change the
      // catalog campaign's control flow here.
    }
    const result = await stage.intake(entry, input.destinationRoot);
    if (!result.ok || !result.metadata) {
      outcomes.push({ entry, status: "skipped", error: result.error ?? "intake failed" });
      continue;
    }
    if (result.downloaded) {
      await input.manifest.upsert({
        catalog_id: entry.id, model: result.metadata.model, model_path: result.metadata.path,
        mmproj_path: result.metadata.mmproj ?? null, size_bytes: result.metadata.size_bytes,
        downloaded_at: new Date().toISOString(), mmproj_downloaded: projector?.downloaded === true,
      });
    }
    await stage.writeEntryCatalog(result.metadata);
    await stage.runEntry(entry, result.metadata);
    outcomes.push({ entry, status: "completed", metadata: result.metadata });
  }
  return outcomes;
}

// Re-exported so a host can construct the same no-network intake pre-pass
// without reaching into modelIntake directly.
export { planCatalogIntake, intakeModel, type IntakeDeps, type IntakeFs };
