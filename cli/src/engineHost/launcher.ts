// llama-server discovery/build management, plus the native Windows file/
// folder pickers GuidedRunView uses to let the user choose what to launch
// or scan. All of it is "how does the user pick the llama.cpp binary and
// model folder that guided run will launch" — one cohesive concern.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { resolveNativeWindowsMetricHelper } from "../engine/bench/nativeWindowsMetricProvider.js";
import { CALIBR_DATA_DIR, CALIBR_ROOT } from "./paths.js";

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
  return {
    version,
    label: `${version ?? dir} - ${path}`,
  };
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

    paths.push(...findFileUnder(join(CALIBR_DATA_DIR, "llama-bin"), binName, 5));
  }

  const extraRoots = (process.env.CALIBR_LLAMA_SCAN_ROOTS ?? "")
    .split(delimiter)
    .map(s => s.trim())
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
    .filter(path => {
      const key = process.platform === "win32" ? path.toLowerCase() : path;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(path => ({ path, ...candidateLabel(path) }));
}

export interface CachedLlamaBuild {
  tag: string;
  flavor: string;
  path: string;
  label: string;
}

export function listCachedLlamaBuilds(): CachedLlamaBuild[] {
  const root = join(CALIBR_DATA_DIR, "llama-bin");
  if (!existsSync(root)) return [];
  const out: CachedLlamaBuild[] = [];
  const binName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  for (const tagEntry of readdirSync(root, { withFileTypes: true })) {
    if (!tagEntry.isDirectory() || tagEntry.name === "archives") continue;
    const tagDir = join(root, tagEntry.name);
    for (const flavorEntry of readdirSync(tagDir, { withFileTypes: true })) {
      if (!flavorEntry.isDirectory()) continue;
      const flavorDir = join(tagDir, flavorEntry.name);
      const servers = findFileUnder(flavorDir, binName, 4);
      for (const server of servers) {
        const label = `${tagEntry.name} ${flavorEntry.name} - ${server}`;
        out.push({ tag: tagEntry.name, flavor: flavorEntry.name, path: server, label });
      }
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

export function deleteCachedLlamaBuild(build: CachedLlamaBuild): void {
  const root = join(CALIBR_DATA_DIR, "llama-bin");
  const dir = join(root, build.tag, build.flavor);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

export function nativePickerHelperPath(): string {
  return resolveNativeWindowsMetricHelper();
}

export function nativePickerArgs(
  mode: "file" | "folder",
  opts: { title?: string; initialDir?: string; filter?: string },
): string[] {
  const args = [mode === "file" ? "--pick-file" : "--pick-folder"];
  if (opts.title) args.push("--title", opts.title);
  if (opts.initialDir) args.push("--initial-dir", opts.initialDir);
  if (mode === "file" && opts.filter) args.push("--filter", opts.filter);
  return args;
}

export type NativePickerResult =
  | { kind: "selected"; path: string }
  | { kind: "cancelled" }
  | { kind: "unavailable"; reason: string };

function pickNativePath(mode: "file" | "folder", opts: {
  title?: string;
  initialDir?: string;
  filter?: string;
}): NativePickerResult {
  if (process.platform !== "win32") return { kind: "unavailable", reason: "Windows only" };
  const helper = nativePickerHelperPath();
  if (!existsSync(helper)) return { kind: "unavailable", reason: "native picker helper is missing" };
  const result = spawnSync(helper, nativePickerArgs(mode, opts), {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) return { kind: "unavailable", reason: result.error.message };
  if (result.status !== 0) {
    const diagnostic = (result.stderr ?? "").trim();
    return { kind: "unavailable", reason: diagnostic || "native picker failed" };
  }
  const output = (result.stdout ?? "").trim();
  return output.length > 0 ? { kind: "selected", path: output } : { kind: "cancelled" };
}

/**
 * Windows picker bridge. The packaged helper owns the Common Item Dialog.
 *
 * `spawnSync` deliberately pauses Ink until the dialog closes.
 *
 * filter syntax: "Label|*.ext|Other|*.foo" — same as the native one.
 */
export function pickFileResultSync(opts: {
  title?: string;
  filter?: string;
  initialDir?: string;
} = {}): NativePickerResult {
  return pickNativePath("file", opts);
}

export function pickFolderResultSync(opts: {
  description?: string;
  initialDir?: string;
} = {}): NativePickerResult {
  return pickNativePath("folder", {
    title: opts.description,
    initialDir: opts.initialDir,
  });
}
