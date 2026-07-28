import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveNativeWindowsDialogHelper } from "./metricsAdapter.js";

export function nativePickerHelperPath(): string {
  return resolveNativeWindowsDialogHelper();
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

function pickNativePath(
  mode: "file" | "folder",
  opts: { title?: string; initialDir?: string; filter?: string },
): NativePickerResult {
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

export function pickFileResultSync(
  opts: { title?: string; filter?: string; initialDir?: string } = {},
): NativePickerResult {
  return pickNativePath("file", opts);
}

export function pickFolderResultSync(
  opts: { description?: string; initialDir?: string } = {},
): NativePickerResult {
  return pickNativePath("folder", {
    title: opts.description,
    initialDir: opts.initialDir,
  });
}
