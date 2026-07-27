// Local GGUF discovery for the Node workflow. This owns the canonical
// catalog.json record consumed by planning, so discovery is not allowed to
// invent a second, UI-only model shape.
import { readdir, rename, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseModelIdentity, type ModelMetadata } from "../catalog/modelIntake.js";
import { readGgufHeaderMetadata, type GgufBlockTensorBytes, type GgufHeaderMetadata } from "./ggufMetadata.js";

export interface LocalDiscoveryConfig {
  scan_paths?: string[];
  exclude_patterns?: string[];
  dense_overrides?: string[];
}

export interface CuratedModelMetadata {
  hf_file?: string;
  reasoning_mode?: string | null;
  template_note?: string | null;
}

export interface LocalDiscoveryInput {
  config: LocalDiscoveryConfig;
  /** Shipped catalog entries used only for the optional presentation metadata. */
  curatedModels?: readonly CuratedModelMetadata[];
}

export interface LocalDiscoveryIssue {
  kind: "missing-scan-path" | "unreadable-directory" | "incomplete-shards" | "unreadable-file";
  path: string;
  message: string;
}

export interface LocalDiscoveryResult {
  catalog: ModelMetadata[];
  issues: LocalDiscoveryIssue[];
}

export interface LocalDiscoveryDeps {
  readHeader(path: string): Promise<GgufHeaderMetadata>;
  readDir(path: string): Promise<readonly { name: string; isFile(): boolean; isDirectory(): boolean }[]>;
  fileSize(path: string): Promise<number>;
}

const realDeps: LocalDiscoveryDeps = {
  readHeader: readGgufHeaderMetadata,
  readDir: (path) => readdir(path, { withFileTypes: true }),
  fileSize: async (path) => (await stat(path)).size,
};

interface FileEntry { path: string; name: string; size: number; }
interface ShardIdentity { base: string; index: number; total: number; }

export function ggufShardIdentity(name: string): ShardIdentity | null {
  const match = /^(?<base>.+)-(?<index>\d{5})-of-(?<total>\d{5})\.gguf$/i.exec(name);
  if (!match?.groups) return null;
  return { base: match.groups.base, index: Number(match.groups.index), total: Number(match.groups.total) };
}

function wildcard(pattern: string): RegExp {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

function isExcluded(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => wildcard(pattern).test(name));
}

async function filesBelow(root: string, deps: LocalDiscoveryDeps, issues: LocalDiscoveryIssue[]): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    let entries: readonly { name: string; isFile(): boolean; isDirectory(): boolean }[];
    try {
      entries = await deps.readDir(dir);
    } catch {
      issues.push({ kind: "unreadable-directory", path: dir, message: `cannot read scan directory: ${dir}` });
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && /\.gguf$/i.test(entry.name)) {
        try {
          out.push({ path, name: entry.name, size: await deps.fileSize(path) });
        } catch {
          issues.push({ kind: "unreadable-file", path, message: `cannot stat GGUF: ${path}` });
        }
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function mergeShardHeaders(headers: readonly GgufHeaderMetadata[]): GgufHeaderMetadata {
  const first = <T>(select: (header: GgufHeaderMetadata) => T | null): T | null =>
    headers.map(select).find((value): value is T => value !== null) ?? null;
  const allPresent = <T>(select: (header: GgufHeaderMetadata) => T | null): boolean => headers.every((header) => select(header) !== null);
  const same = <T>(select: (header: GgufHeaderMetadata) => T | null): T | null => {
    const value = first(select);
    return value !== null && headers.every((header) => select(header) === value) ? value : null;
  };
  const sum = (select: (header: GgufHeaderMetadata) => number | null): number | null =>
    allPresent(select) ? headers.reduce((total, header) => total + (select(header) ?? 0), 0) : null;
  const blocks = new Map<number, GgufBlockTensorBytes>();
  for (const header of headers) for (const block of header.block_tensor_bytes) {
    const prior = blocks.get(block.block) ?? { block: block.block, bytes: 0, expert_bytes: 0 };
    prior.bytes += block.bytes;
    prior.expert_bytes += block.expert_bytes;
    blocks.set(block.block, prior);
  }
  const totalParameters = sum((header) =>
    header.total_parameter_count_source === "gguf-tensor-shapes" ? header.total_parameter_count : null);
  const activeSource = same((header) => header.active_parameter_count_source);
  const activeParameters = activeSource ? sum((header) => header.active_parameter_count) : null;
  return {
    architecture: first((header) => header.architecture),
    context_length: first((header) => header.context_length),
    block_count: first((header) => header.block_count),
    total_parameter_count: totalParameters,
    total_parameter_count_source: totalParameters === null ? null : "gguf-tensor-shapes",
    active_parameter_count: activeParameters,
    active_parameter_count_source: activeParameters === null ? null : activeSource,
    expert_parameter_count: sum((header) => header.expert_parameter_count),
    expert_count: same((header) => header.expert_count),
    expert_used_count: same((header) => header.expert_used_count),
    tensor_count: headers.reduce((total, header) => total + header.tensor_count, 0),
    tensor_data_offset: first((header) => header.tensor_data_offset),
    tensor_bytes: sum((header) => header.tensor_bytes),
    global_tensor_bytes: sum((header) => header.global_tensor_bytes),
    expert_tensor_bytes: sum((header) => header.expert_tensor_bytes),
    block_tensor_bytes: [...blocks.values()].sort((a, b) => a.block - b.block),
  };
}

function preferredMmproj(dir: string, allFiles: readonly FileEntry[]): string | null {
  const rank = (name: string): number => /F16/i.test(name) ? 0 : /BF16/i.test(name) ? 1 : /F32/i.test(name) ? 2 : 3;
  return allFiles
    .filter((file) => dirname(file.path) === dir && /^mmproj-.*\.gguf$/i.test(file.name))
    .sort((left, right) => rank(left.name) - rank(right.name) || left.name.localeCompare(right.name))[0]?.path ?? null;
}

function curatedByFilename(entries: readonly CuratedModelMetadata[]): Map<string, CuratedModelMetadata> {
  return new Map(entries.filter((entry) => entry.hf_file).map((entry) => [entry.hf_file!.toLowerCase(), entry]));
}

/** Scan local configured folders and return the canonical planner catalog. */
export async function discoverLocalCatalog(input: LocalDiscoveryInput, deps: LocalDiscoveryDeps = realDeps): Promise<LocalDiscoveryResult> {
  const scanPaths = input.config.scan_paths ?? [];
  if (scanPaths.length === 0) throw new Error("scan_paths is empty. Run setup or edit config.json.");
  const issues: LocalDiscoveryIssue[] = [];
  // Keep each configured scan root separate. Discovery performs a complete
  // recursive pass per scan_paths entry; collapsing
  // overlapping roots here would make a valid shard set look duplicated.
  const scans: FileEntry[][] = [];
  for (const configuredPath of scanPaths) {
    const absolute = resolve(configuredPath);
    try {
      const s = await stat(absolute);
      if (!s.isDirectory()) throw new Error("not a directory");
    } catch {
      issues.push({ kind: "missing-scan-path", path: configuredPath, message: `scan path not found: ${configuredPath}` });
      continue;
    }
    scans.push(await filesBelow(absolute, deps, issues));
  }

  const excluded = input.config.exclude_patterns ?? [];
  const curated = curatedByFilename(input.curatedModels ?? []);
  const catalog: ModelMetadata[] = [];
  for (const allFiles of scans) for (const file of allFiles) {
      if (isExcluded(file.name, excluded)) continue;
      const shard = ggufShardIdentity(file.name);
      if (shard && shard.index !== 1) continue;
      let files = [file];
      if (shard) {
        files = allFiles.filter((candidate) => {
          const sibling = ggufShardIdentity(candidate.name);
          return dirname(candidate.path) === dirname(file.path)
            && sibling !== null
            && sibling.base.toLowerCase() === shard.base.toLowerCase()
            && sibling.total === shard.total;
        }).sort((left, right) => (ggufShardIdentity(left.name)?.index ?? 0) - (ggufShardIdentity(right.name)?.index ?? 0));
        if (files.length !== shard.total) {
          issues.push({ kind: "incomplete-shards", path: file.path, message: `incomplete GGUF shard set for ${shard.base}: found ${files.length}/${shard.total}; skipping` });
          continue;
        }
      }
      const headers = await Promise.all(files.map((entry) => deps.readHeader(entry.path)));
      const header = files.length > 1 ? mergeShardHeaders(headers) : headers[0];
      const identity = parseModelIdentity(shard ? shard.base : file.name.replace(/\.gguf$/i, ""));
      const sizeBytes = files.reduce((total, entry) => total + entry.size, 0);
      const curatedEntry = curated.get(file.name.toLowerCase());
      const isMoe = identity.is_moe_heuristic || (header.expert_tensor_bytes ?? 0) > 0;
      catalog.push({
        role: "model", path: file.path, name: file.name, size_bytes: sizeBytes, model_size_bytes: sizeBytes,
        size_mib: Math.trunc(sizeBytes / (1024 * 1024)), shard_count: files.length, shard_paths: files.map((entry) => entry.path),
        model: identity.model, series: identity.series, variant: identity.variant,
        params_b: header.total_parameter_count === null ? 0 : header.total_parameter_count / 1e9,
        params_b_source: header.total_parameter_count_source,
        is_moe: isMoe && !(input.config.dense_overrides ?? []).includes(identity.model),
        mmproj: preferredMmproj(dirname(file.path), allFiles), dir: dirname(file.path),
        gguf_architecture: header.architecture, gguf_context_length: header.context_length, gguf_block_count: header.block_count,
        gguf_total_parameter_count: header.total_parameter_count, gguf_total_parameter_count_source: header.total_parameter_count_source,
        gguf_active_parameter_count: header.active_parameter_count, gguf_active_parameter_count_source: header.active_parameter_count_source,
        gguf_expert_parameter_count: header.expert_parameter_count, gguf_expert_count: header.expert_count,
        gguf_expert_used_count: header.expert_used_count, gguf_tensor_count: header.tensor_count,
        gguf_tensor_data_offset: header.tensor_data_offset, gguf_tensor_bytes: header.tensor_bytes,
        gguf_global_tensor_bytes: header.global_tensor_bytes, gguf_expert_tensor_bytes: header.expert_tensor_bytes,
        gguf_block_tensor_bytes: header.block_tensor_bytes,
        reasoning_mode: curatedEntry?.reasoning_mode ?? null, template_note: curatedEntry?.template_note ?? null,
      });
    }
  return { catalog, issues };
}

/** Replace catalog.json atomically: readers see either the prior full catalog or the next one. */
export async function writeCatalogAtomically(catalogPath: string, catalog: readonly ModelMetadata[]): Promise<void> {
  await mkdir(dirname(catalogPath), { recursive: true });
  const temp = `${catalogPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
    await rename(temp, catalogPath);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

export async function runLocalDiscovery(input: LocalDiscoveryInput & { catalogPath: string }, deps: LocalDiscoveryDeps = realDeps): Promise<LocalDiscoveryResult> {
  const result = await discoverLocalCatalog(input, deps);
  await writeCatalogAtomically(input.catalogPath, result.catalog);
  return result;
}
