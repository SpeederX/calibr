import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { CALIBR_ROOT, runtimePaths } from "../bootstrap/paths.js";

const LLAMA_CACHE_ROOT = join(runtimePaths.cache, "llama");

export interface LlamaServerCandidate {
  path: string;
  label: string;
  version?: string;
}

export function normalizeLlamaBuildInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (/^\d{1,10}$/.test(trimmed)) return `b${trimmed}`;
  if (/^b\d{1,10}$/i.test(trimmed)) return `b${trimmed.slice(1)}`;
  return null;
}

function findFileUnder(root: string, filename: string, maxDepth: number): string[] {
  if (!root || maxDepth < 0 || !existsSync(root)) return [];
  const out: string[] = [];
  let entries: Array<{ name: string; isFile: () => boolean; isDirectory: () => boolean }> = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === filename.toLowerCase()) {
      out.push(full);
    } else if (entry.isDirectory() && maxDepth > 0) {
      out.push(...findFileUnder(full, filename, maxDepth - 1));
    }
  }
  return out;
}

function candidateLabel(path: string): { label: string; version?: string } {
  const version = path.match(/\b(b\d{1,5})\b/i)?.[1];
  const dir = basename(dirname(path));
  return { version, label: `${version ?? dir} - ${path}` };
}

export function findLlamaServerCandidates(): LlamaServerCandidate[] {
  const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const paths: string[] = [];
  const rootsOnly = process.env.CALIBR_LLAMA_SCAN_ROOTS_ONLY === "1";

  if (!rootsOnly) {
    for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const candidate = join(dir, binName);
      if (existsSync(candidate)) paths.push(candidate);
    }
    paths.push(...findFileUnder(LLAMA_CACHE_ROOT, binName, 5));
  }

  const extraRoots = (process.env.CALIBR_LLAMA_SCAN_ROOTS ?? "")
    .split(delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  for (const root of extraRoots) paths.push(...findFileUnder(root, binName, 5));

  if (!rootsOnly) {
    let parent = CALIBR_ROOT;
    for (let i = 0; i < 3; i++) {
      parent = dirname(parent);
      if (!parent) break;
      paths.push(...findFileUnder(parent, binName, 2));
    }
  }

  const seen = new Set<string>();
  return paths
    .filter((path) => {
      const key = process.platform === "win32" ? path.toLowerCase() : path;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((path) => ({ path, ...candidateLabel(path) }));
}

export interface CachedLlamaBuild {
  tag: string;
  flavor: string;
  path: string;
  label: string;
}

export function listCachedLlamaBuilds(): CachedLlamaBuild[] {
  if (!existsSync(LLAMA_CACHE_ROOT)) return [];
  const out: CachedLlamaBuild[] = [];
  const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  for (const tagEntry of readdirSync(LLAMA_CACHE_ROOT, { withFileTypes: true })) {
    if (!tagEntry.isDirectory() || tagEntry.name === "archives") continue;
    const tagDir = join(LLAMA_CACHE_ROOT, tagEntry.name);
    for (const flavorEntry of readdirSync(tagDir, { withFileTypes: true })) {
      if (!flavorEntry.isDirectory()) continue;
      const flavorDir = join(tagDir, flavorEntry.name);
      for (const server of findFileUnder(flavorDir, binName, 4)) {
        out.push({
          tag: tagEntry.name,
          flavor: flavorEntry.name,
          path: server,
          label: `${tagEntry.name} ${flavorEntry.name} - ${server}`,
        });
      }
    }
  }
  return out.sort((left, right) => left.label.localeCompare(right.label));
}

export function deleteCachedLlamaBuild(build: CachedLlamaBuild): void {
  const directory = join(LLAMA_CACHE_ROOT, build.tag, build.flavor);
  if (existsSync(directory)) rmSync(directory, { recursive: true, force: true });
}
