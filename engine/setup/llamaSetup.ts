import { createWriteStream, existsSync, promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface LlamaAsset { name: string; browser_download_url: string; size?: number; }
export interface LlamaRelease { tag_name?: string; assets: LlamaAsset[]; }
export interface LlamaHardware { gpu_name?: string | null; }
export interface LlamaSetupDeps {
  fetch?: typeof fetch;
  exists?: (path: string) => boolean;
  findServer?: (root: string) => Promise<string[]>;
  download?: (url: string, dest: string, expectedBytes?: number, force?: boolean) => Promise<void>;
  extract?: (archive: string, destination: string) => Promise<void>;
  driverVersion?: () => Promise<string>;
}
export interface LlamaSetupRequest {
  /** Runtime cache root. Managed llama.cpp installs live under cacheDir/llama. */
  cacheDir: string; hardware: LlamaHardware; llamaServer?: string | null;
  existingLlamaServer?: string | null; autoFetch?: boolean; build?: string | null; preferredBuild?: string | null; envBuild?: string | null; force?: boolean;
  persistPreferredBuild?: (tag: string) => Promise<void> | void;
  platform?: NodeJS.Platform; deps?: LlamaSetupDeps;
}
export interface LlamaSetupResult { llama_server_exe: string | null; source: "override" | "existing" | "cached" | "fetched" | "missing"; warning?: string; preferred_build_saved?: string | null; }

function platformToken(platform: NodeJS.Platform): "win" | "ubuntu" {
  if (platform === "win32") return "win";
  if (platform === "linux") return "ubuntu";
  throw new Error(`Automatic llama.cpp fetch is unsupported on ${platform}; supported platforms are Windows and Linux.`);
}
function extension(platform: NodeJS.Platform): string { return platformToken(platform) === "win" ? "\\.zip" : "\\.tar\\.gz"; }
function normalizeBuild(value?: string | null): string | null {
  if (!value) return null; const tag = /^\d{1,10}$/.test(value) ? `b${value}` : value;
  if (!/^b\d{1,10}$/.test(tag)) throw new Error(`llama.cpp build must be b<number> (or digits only), got '${value}'.`);
  return tag;
}
export function selectCudaForDriver(driver: string, versions: string[]): string | null {
  const major = Number(/^\d+/.exec(driver)?.[0] ?? 0); const floors: Record<string, number> = { "12.4": 535, "13.0": 580, "13.1": 590, "13.3": 598 };
  return [...new Set(versions)].sort((a, b) => Number(b) - Number(a)).find(v => major >= (floors[v] ?? 9999)) ?? null;
}
export async function detectNvidiaDriverVersion(
  query: () => Promise<string> = async () => {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=driver_version",
      "--format=csv,noheader,nounits",
    ], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  },
): Promise<string> {
  try {
    const stdout = await query();
    return stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  } catch {
    return "";
  }
}
export function selectLlamaAssets(release: LlamaRelease, hardware: LlamaHardware, platform: NodeJS.Platform, driver = ""): { flavor: "cuda"; cudaVersion: string; installName: string; assets: LlamaAsset[] } {
  const token = platformToken(platform);
  const ext = extension(platform);
  const gpu = hardware.gpu_name?.trim() ?? "";
  if (!/NVIDIA|GeForce|RTX|GTX|Quadro|Tesla/i.test(gpu)) {
    throw new Error(
      `Guided Run auto-fetch supports NVIDIA CUDA only; detected '${gpu || "no NVIDIA GPU"}'.`,
    );
  }
  const cudaVersions = release.assets
    .map(a => new RegExp(`^llama-.*-bin-${token}-cuda-([\\d.]+)-x64${ext}$`).exec(a.name)?.[1])
    .filter(Boolean) as string[];
  if (cudaVersions.length === 0) {
    throw new Error(
      `No official CUDA llama.cpp binary asset matched ${platform} in release '${release.tag_name ?? "latest"}'.`,
    );
  }
  const cuda = selectCudaForDriver(driver, cudaVersions);
  if (!cuda) {
    throw new Error(
      `No CUDA llama.cpp asset in release '${release.tag_name ?? "latest"}' is compatible with NVIDIA driver '${driver || "unknown"}'.`,
    );
  }
  const suffix = `${token}-cuda-${cuda}`;
  const main = release.assets.find(a => new RegExp(`^llama-.*-bin-${suffix}-x64${ext}$`).test(a.name));
  const runtime = token === "win"
    ? release.assets.find(a => new RegExp(`^cudart-llama-bin-win-cuda-${cuda}-x64\\.zip$`).test(a.name))
    : undefined;
  if (!main || (token === "win" && !runtime)) {
    throw new Error(
      `Official CUDA llama.cpp assets for CUDA ${cuda} are incomplete in release '${release.tag_name ?? "latest"}'.`,
    );
  }
  return {
    flavor: "cuda",
    cudaVersion: cuda,
    installName: `cuda-${cuda}`,
    assets: runtime ? [main, runtime] : [main],
  };
}

function managedCudaCandidate(paths: readonly string[]): string | null {
  return paths.find(path => /(?:^|[\\/])cuda-\d+(?:\.\d+)*(?:[\\/]|$)/i.test(path)) ?? null;
}
async function defaultFind(root: string, platform: NodeJS.Platform): Promise<string[]> {
  const name = platform === "win32" ? "llama-server.exe" : "llama-server"; const out: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> { if (depth > 5) return; for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) { const p = join(dir, e.name); if (e.isFile() && e.name === name) out.push(p); else if (e.isDirectory()) await walk(p, depth + 1); } }
  if (existsSync(root)) await walk(root, 0); return [...new Set(out)];
}
async function defaultDownload(url: string, dest: string, expected = 0, force = false): Promise<void> { await fs.mkdir(dirname(dest), { recursive: true }); if (force) await fs.rm(dest, { force: true }); if (existsSync(dest) && (!expected || (await fs.stat(dest)).size === expected)) return; const response = await fetch(url, { headers: { "User-Agent": "calibr/0.1" } }); if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${url}`); await new Promise<void>((ok, fail) => { const out = createWriteStream(dest); response.body!.pipeTo(new WritableStream({ write(c) { return new Promise<void>((r, j) => out.write(c, e => e ? j(e) : r())); }, close() { out.end(ok); }, abort: fail })).catch(fail); }); if (expected && (await fs.stat(dest)).size !== expected) throw new Error(`Downloaded archive size mismatch for ${dest}`); }
async function defaultExtract(archive: string, destination: string): Promise<void> { await fs.mkdir(destination, { recursive: true }); const args = archive.endsWith(".zip") ? ["-xf", archive, "-C", destination] : ["-xzf", archive, "-C", destination]; await new Promise<void>((ok, fail) => { const p = spawn("tar", args, { windowsHide: true }); p.once("error", fail); p.once("close", c => c === 0 ? ok() : fail(new Error(`Archive extraction failed (${c}) for ${archive}`))); }); }
export async function setupLlamaServer(request: LlamaSetupRequest): Promise<LlamaSetupResult> {
  const platform = request.platform ?? process.platform, deps = request.deps ?? {}, exists = deps.exists ?? existsSync;
  if (request.llamaServer) { if (!exists(request.llamaServer)) throw new Error(`Selected llama-server does not exist: ${request.llamaServer}`); return { llama_server_exe: request.llamaServer, source: "override" }; }
  if (request.existingLlamaServer && exists(request.existingLlamaServer)) return { llama_server_exe: request.existingLlamaServer, source: "existing" };
  if (!request.autoFetch) return { llama_server_exe: null, source: "missing", warning: "llama-server not found; choose download or configure a local executable." };
  // Guided selection wins, then CALIBR_LLAMA_CPP_TAG, then configured preference.
  const tag = normalizeBuild(request.build ?? request.envBuild ?? request.preferredBuild), root = join(request.cacheDir, "llama"), find = deps.findServer ?? ((p: string) => defaultFind(p, platform));
  if (!request.force) {
    const cached = managedCudaCandidate(await find(tag ? join(root, tag) : root));
    if (cached) {
      if (request.build && request.persistPreferredBuild) await request.persistPreferredBuild(tag!);
      return { llama_server_exe: cached, source: "cached", preferred_build_saved: request.build ? tag : null };
    }
  }
  const api = tag ? `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${tag}` : "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest";
  const response = await (deps.fetch ?? fetch)(api, { headers: { "User-Agent": "calibr/0.1" } }); if (!response.ok) throw new Error(`Could not resolve llama.cpp release metadata from GitHub (${response.status}).`);
  const release = await response.json() as LlamaRelease;
  const driver = await (deps.driverVersion?.() ?? detectNvidiaDriverVersion());
  const plan = selectLlamaAssets(release, request.hardware, platform, driver), install = join(root, release.tag_name ?? "latest", plan.installName);
  const cached = !request.force ? await find(install) : [];
  if (cached[0]) {
    if (request.build && request.persistPreferredBuild) await request.persistPreferredBuild(tag!);
    return { llama_server_exe: cached[0], source: "cached", preferred_build_saved: request.build ? tag : null };
  }
  for (const asset of plan.assets) { const archive = join(root, "archives", asset.name); await (deps.download ?? defaultDownload)(asset.browser_download_url, archive, asset.size, request.force); await (deps.extract ?? defaultExtract)(archive, install); }
  const installed = await find(install); if (!installed[0]) throw new Error(`Downloaded llama.cpp, but llama-server was not found in ${install}.`);
  if (request.build && request.persistPreferredBuild) await request.persistPreferredBuild(tag!);
  return { llama_server_exe: installed[0], source: "fetched", preferred_build_saved: request.build ? tag : null };
}
