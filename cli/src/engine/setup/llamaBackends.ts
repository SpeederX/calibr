import { readdirSync } from "node:fs";
import { dirname } from "node:path";

export interface LlamaBackends {
  cuda: boolean;
  vulkan: boolean;
  metal: boolean;
  hip: boolean;
  sycl: boolean;
  cpu: boolean;
}

function emptyBackends(): LlamaBackends {
  return {
    cuda: false,
    vulkan: false,
    metal: false,
    hip: false,
    sycl: false,
    cpu: false,
  };
}

function libraryExtension(platform: NodeJS.Platform): string {
  if (platform === "win32") return ".dll";
  if (platform === "darwin") return ".dylib";
  return ".so";
}

/**
 * Inspect llama-server's sibling ggml libraries without starting the server.
 */
export function detectLlamaBackends(
  executable: string,
  platform: NodeJS.Platform = process.platform,
  listFiles: (directory: string) => string[] = (directory) => readdirSync(directory),
): LlamaBackends {
  const backends = emptyBackends();
  if (!executable.trim()) return backends;

  let names: string[];
  try {
    names = listFiles(dirname(executable));
  } catch {
    return backends;
  }

  const extension = libraryExtension(platform);
  for (const rawName of names) {
    const name = rawName.toLowerCase();
    if (!name.endsWith(extension) || !name.includes("ggml-")) continue;
    if (name.includes("ggml-cuda")) backends.cuda = true;
    if (name.includes("ggml-vulkan")) backends.vulkan = true;
    if (name.includes("ggml-metal")) backends.metal = true;
    if (name.includes("ggml-hip")) backends.hip = true;
    if (name.includes("ggml-sycl")) backends.sycl = true;
    if (name.includes("ggml-cpu")) backends.cpu = true;
  }
  return backends;
}

export function availableLlamaBackends(backends: LlamaBackends): string[] {
  return (Object.keys(backends) as Array<keyof LlamaBackends>)
    .filter((name) => backends[name])
    .sort();
}

/** Explain why a detected build cannot enter the CUDA-only Guided workflow. */
export function llamaBackendWarnings(
  gpuName: string | null | undefined,
  backends: LlamaBackends,
): string[] {
  const gpu = gpuName?.trim() ?? "";
  if (/(?:NVIDIA|GeForce|RTX|GTX|Quadro|Tesla)/i.test(gpu)) {
    if (backends.cuda) return [];
    return [
      `NVIDIA GPU '${gpu}' detected but the selected llama.cpp build has no CUDA backend. Guided Run does not fall back to Vulkan or CPU; select a CUDA build.`,
    ];
  }
  if (/(?:AMD|Radeon)/i.test(gpu)) {
    return [`AMD GPU '${gpu}' detected. Guided Run currently supports NVIDIA CUDA only.`];
  }
  if (/(?:Intel|Arc)/i.test(gpu)) {
    return [`Intel GPU '${gpu}' detected. Guided Run currently supports NVIDIA CUDA only.`];
  }
  if (backends.cuda) return [];
  const detected = availableLlamaBackends(backends).join(", ") || "unknown";
  return [`Available llama.cpp backends are '${detected}', but Guided Run currently supports NVIDIA CUDA only.`];
}

export function selectedLlamaBackend(
  backends: LlamaBackends,
  configuredHint: string | null | undefined,
): string {
  const hint = configuredHint?.trim().toLowerCase() ?? "";
  if (hint && hint in backends && backends[hint as keyof LlamaBackends]) return hint;
  return ["cuda", "hip", "vulkan", "metal", "sycl", "cpu"]
    .find((name) => backends[name as keyof LlamaBackends]) ?? "unknown";
}
