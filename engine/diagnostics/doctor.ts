// Node-owned Doctor. The UI and exported JSON keep the v1 report contract;
// PowerShell is not part of the diagnostic execution path.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { detectHardware, hydrateHardwareConfig } from "../setup/hardwareDetection.js";
import {
  availableLlamaBackends,
  detectLlamaBackends,
} from "../setup/llamaBackends.js";
import {
  inspectLlamaServer,
  type LlamaCapabilities,
} from "../bench/llamaCompatibility.js";
import {
  resolveNativeWindowsMetricHelper,
} from "../../adapters/windows/metricsAdapter.js";
import { findLlamaServerCandidates } from "../setup/launcher.js";
import { nativePickerHelperPath } from "../../adapters/windows/dialogAdapter.js";
import { loadConfig } from "../bootstrap/config.js";
import { CALIBR_STATE_DIR } from "../bootstrap/paths.js";

export type DoctorCheck = "ok" | "warning" | "fail" | "missing" | "skipped";

export interface DoctorDep {
  name: string; kind: string; required: boolean; present: boolean;
  version?: string | null; command?: string | null; log?: string;
  check: DoctorCheck; detail?: string | null; remediation?: string | null;
}

export interface DoctorReport {
  schemaVersion: number; calibrVersion?: string | null; generatedAt: string;
  extended: boolean; overallStatus: "ok" | "degraded" | "unable-to-start";
  inference: { gpuOffloadPossible: boolean; recommendedBackend: string; reason: string };
  systemInfo: {
    os: { platform: string; name: string; kernel?: string | null };
    cpu: { model?: string | null; arch?: string | null; coresPhysical?: number | null; threadsLogical?: number | null; flags?: Record<string, boolean> | null };
    ram: { totalMib?: number | null; availableMib?: number | null };
    gpus: Array<{ name: string; vendor?: string | null; vramTotalMib?: number | null; memoryUnified?: boolean | null; unifiedMemoryTotalMib?: number | null; backendHint?: string | null; kernelDriver?: string | null; powerW?: number | null; metalSupported?: boolean | null; vulkanDevice?: string | null }>;
  };
  deps: DoctorDep[];
}

export const DOCTOR_ISSUE_URL = "https://github.com/SpeederX/calibr/issues/new";

type Probe = { ran: boolean; status: number | null; output: string };
export function doctorPlatformName(platform: NodeJS.Platform): string {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return platform;
}

export function doctorArchitectureName(architecture: string): string {
  const names: Record<string, string> = {
    x64: "X64",
    ia32: "X86",
    arm: "Arm",
    arm64: "Arm64",
  };
  return names[architecture] ?? architecture;
}

export function doctorLlamaDependency(
  llamaPath: string,
  check: LlamaCapabilities | null,
  extended: boolean,
): DoctorDep {
  if (!llamaPath || !check) {
    return {
      name: "llama-server",
      kind: "runtime",
      required: true,
      present: false,
      check: "missing",
      detail: "llama-server not configured or not found on disk",
      remediation: "Open calibr, choose configure llama path, and select a CUDA llama-server executable.",
    };
  }
  return {
    name: "llama-server",
    kind: "runtime",
    required: true,
    present: true,
    version: check.version,
    command: `${llamaPath} --version`,
    log: limited(check.error ?? "", extended),
    check: check.ok ? "ok" : "fail",
    detail: check.ok
      ? `build ${check.version}`
      : `llama-server failed compatibility inspection (${check.error ?? "unknown error"})`,
    remediation: check.ok
      ? null
      : "Choose a compatible llama.cpp CUDA build for this CPU and backend.",
  };
}

/** Native adapters are distinct capabilities: telemetry gates Windows runs;
 * dialogs only improve path selection and always have manual-input fallback. */
export function doctorNativeWindowsAdapterDependencies(
  platform: NodeJS.Platform,
  arch: string,
  exists: (path: string) => boolean = existsSync,
): DoctorDep[] {
  const supported = platform === "win32" && arch === "x64";
  const metricsPath = resolveNativeWindowsMetricHelper();
  const dialogsPath = nativePickerHelperPath();
  if (platform !== "win32") {
    return [
      dep({ name: "native-windows-metrics", kind: "telemetry", required: false, present: false, check: "skipped", detail: "Windows x64 only" }),
      dep({ name: "native-windows-dialogs", kind: "ui", required: false, present: false, check: "skipped", detail: "Windows only; manual path input is available" }),
    ];
  }
  const metricsPresent = supported && exists(metricsPath);
  const dialogsPresent = supported && exists(dialogsPath);
  return [
    dep({
      name: "native-windows-metrics", kind: "telemetry", required: true,
      present: metricsPresent, command: metricsPath,
      check: metricsPresent ? "ok" : "missing",
      detail: metricsPresent
        ? "persistent Windows process/WDDM/system telemetry adapter available"
        : supported
          ? "mandatory Windows telemetry adapter is missing"
          : "Windows x64 telemetry adapter is required",
      remediation: metricsPresent ? null : "Reinstall calibr for Windows x64; Guided Run cannot start without native telemetry.",
    }),
    dep({
      name: "native-windows-dialogs", kind: "ui", required: false,
      present: dialogsPresent, command: dialogsPath,
      check: dialogsPresent ? "ok" : "skipped",
      detail: dialogsPresent
        ? "one-shot Windows file/folder dialog adapter available"
        : "optional Windows dialog adapter unavailable; type paths manually",
      remediation: dialogsPresent ? null : "Reinstall calibr to restore native pickers, or continue with manual path input.",
    }),
  ];
}

export function assessDoctorGuidedBackend(
  llamaPath: string,
  nvidiaRuntimeAvailable: boolean,
  availableBackends: string[],
): { dependency: DoctorDep; inference: DoctorReport["inference"] } {
  const backendDetail = availableBackends.join(", ") || "none detected";
  const supportedCuda = nvidiaRuntimeAvailable && availableBackends.includes("cuda");
  return {
    dependency: {
      name: "llama-backends",
      kind: "backend",
      required: true,
      present: Boolean(llamaPath) && availableBackends.length > 0,
      log: backendDetail,
      check: !llamaPath || availableBackends.length === 0
        ? "missing"
        : supportedCuda
          ? "ok"
          : "fail",
      detail: supportedCuda
        ? `backends: ${backendDetail}; NVIDIA CUDA Guided Run is supported`
        : `backends: ${backendDetail}; NVIDIA CUDA Guided Run is not available`,
      remediation: supportedCuda
        ? null
        : "Select a CUDA llama.cpp build and verify that nvidia-smi detects an NVIDIA GPU.",
    },
    inference: supportedCuda
      ? {
          gpuOffloadPossible: true,
          recommendedBackend: "cuda",
          reason: "NVIDIA GPU and selected llama.cpp CUDA backend are present",
        }
      : {
          gpuOffloadPossible: false,
          recommendedBackend: "cuda",
          reason: `Guided Run unavailable: detected llama.cpp backends are ${backendDetail}; NVIDIA CUDA is required`,
        },
  };
}

function probe(command: string, args: string[] = []): Probe {
  try {
    const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    return { ran: !result.error, status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
  } catch { return { ran: false, status: null, output: "" }; }
}

export function hasCommand(cmd: string): boolean {
  try { return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0; }
  catch { return false; }
}

function limited(text: string, extended: boolean): string | undefined {
  if (!text) return undefined;
  return extended ? text : text.split(/\r?\n/).slice(0, 40).join("\n");
}
function dep(input: DoctorDep): DoctorDep { return input; }
function linuxText(path: string): string { try { return readFileSync(path, "utf8"); } catch { return ""; } }
function linuxFlags(): Record<string, boolean> | null {
  if (process.platform !== "linux") return null;
  const wanted = ["avx", "avx2", "fma", "bmi1", "bmi2", "f16c", "sse4_2", "avx512f"];
  const line = /^flags\s*:\s*(.+)$/mi.exec(linuxText("/proc/cpuinfo"))?.[1] ?? "";
  const present = new Set(line.split(/\s+/));
  return Object.fromEntries(wanted.map((flag) => [flag, present.has(flag)]));
}
function linuxDriver(): string | null {
  if (process.platform !== "linux") return null;
  for (const name of ["amdgpu", "nvidia", "radeon", "i915", "nouveau", "xe"]) {
    if (linuxText(`/sys/module/${name}/uevent`)) return name;
  }
  return null;
}
function osReleaseValue(text: string, key: string): string {
  const value = new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
  return value.replace(/^(['"])(.*)\1$/, "$2");
}
function operatingSystemName(): string {
  if (process.platform === "win32") {
    return os.version().trim() || `Windows ${os.release()}`;
  }
  if (process.platform === "darwin") {
    const version = probe("sw_vers", ["-productVersion"]);
    return version.ran && version.status === 0 && version.output
      ? `macOS ${version.output.split(/\r?\n/)[0]}`
      : "macOS";
  }
  if (process.platform === "linux") {
    const release = linuxText("/etc/os-release");
    const name = osReleaseValue(release, "NAME") || "Linux";
    const versionId = osReleaseValue(release, "VERSION_ID");
    return versionId ? `${name} ${versionId}` : name;
  }
  return `${os.type()} ${os.release()}`;
}
function parseVulkan(text: string): { name: string; hardware: boolean }[] {
  const rows: { name: string; hardware: boolean }[] = [];
  let name = "", type = "";
  const flush = () => { if (name) rows.push({ name, hardware: !/CPU/i.test(type) }); name = ""; type = ""; };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*GPU\d+\s*:/i.test(line)) flush();
    const n = /deviceName\s*=\s*(.+?)\s*$/.exec(line); if (n) name = n[1]!.trim();
    const t = /deviceType\s*=\s*(\S+)/.exec(line); if (t) type = t[1]!;
  }
  flush(); return rows;
}
function vendor(name: string | null | undefined): string | null {
  if (!name) return null;
  if (/AMD|Radeon/i.test(name)) return "AMD";
  if (/NVIDIA|GeForce|RTX|GTX|Quadro|Tesla/i.test(name)) return "NVIDIA";
  if (/Intel|Arc/i.test(name)) return "Intel";
  if (/Apple/i.test(name)) return "Apple";
  return null;
}
function packageHint(): string { return process.platform === "linux" ? "sudo apt install" : "Install"; }
function version(): string | null {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    return JSON.parse(raw).version ?? null;
  } catch { return null; }
}

/** Build the complete public Doctor v1 report without invoking PowerShell. */
export function createDoctorReport(extended: boolean): DoctorReport {
  const cfg = loadConfig();
  const detected = detectHardware();
  // The default config intentionally contains null hardware fields. Reuse the
  // production hydrator so those nulls do not erase a live detection.
  const hydrated = hydrateHardwareConfig(cfg);
  const hardware = (hydrated.hardware ?? {}) as typeof detected;
  const gpuName = hardware.gpu_name ?? null;
  const gpuVendor = vendor(gpuName);
  const flags = linuxFlags();
  const driver = linuxDriver();
  const vkProbe = !/NVIDIA/i.test(gpuName ?? "") && process.platform !== "darwin" ? probe("vulkaninfo", ["--summary"]) : null;
  const vk = vkProbe?.ran && vkProbe.status === 0 ? parseVulkan(vkProbe.output) : [];
  const hardwareVk = vk.find((device) => device.hardware);
  const configured = typeof cfg.llama_server_exe === "string" && existsSync(cfg.llama_server_exe) ? cfg.llama_server_exe : "";
  const llamaPath = configured || findLlamaServerCandidates()[0]?.path || "";
  const llamaBackends = detectLlamaBackends(llamaPath);
  const availableBackends = availableLlamaBackends(llamaBackends);
  const deps: DoctorDep[] = [];
  const nodeVersion = process.version;
  const nodeMajor = Number(/^v(\d+)/.exec(nodeVersion)?.[1] ?? 0);
  deps.push(dep({ name: "node", kind: "runtime", required: true, present: true, version: nodeVersion, command: "node --version", check: nodeMajor >= 18 ? "ok" : "warning", detail: nodeMajor >= 18 ? `Node ${nodeVersion}` : `Node ${nodeVersion} is older than the supported 18+`, remediation: nodeMajor >= 18 ? null : "Upgrade Node.js to version 18 or later." }));
  deps.push(doctorLlamaDependency(
    llamaPath,
    llamaPath ? inspectLlamaServer(llamaPath) : null,
    extended,
  ));
  deps.push(...doctorNativeWindowsAdapterDependencies(process.platform, process.arch));
  if (flags) {
    const absent = ["avx2", "fma", "bmi2"].filter((name) => !flags[name]);
    deps.push(dep({ name: "cpu-instructions", kind: "cpu", required: false, present: true, check: absent.length ? "warning" : "ok", detail: absent.length ? `CPU lacks: ${absent.join(", ")} - stock llama.cpp prebuilts may crash with SIGILL` : "AVX2/FMA/BMI2 present - stock prebuilts are safe", remediation: absent.length ? "Use a llama.cpp build compiled for this CPU's instruction set." : null }));
    deps.push(dep({ name: "gpu-driver", kind: "gpu-driver", required: false, present: Boolean(driver), version: driver, command: "sysfs DRM driver", check: driver === "radeon" ? "warning" : driver ? "ok" : "skipped", detail: driver === "radeon" ? "legacy radeon driver: hardware Vulkan may be unavailable" : driver ? `${driver} kernel driver` : "no GPU kernel driver detected in sysfs", remediation: driver === "radeon" ? "Switch to amdgpu when supported, or use CPU inference." : null }));
  }
  if (gpuVendor === "NVIDIA") {
    deps.push(dep({ name: "vulkan-runtime", kind: "gpu", required: false, present: false, check: "skipped", detail: "not used on NVIDIA - inference goes through CUDA + nvidia-smi, not Vulkan" }));
  } else if (process.platform !== "darwin") {
    if (!vkProbe?.ran || vkProbe.status !== 0) deps.push(dep({ name: "vulkan-runtime", kind: "gpu", required: false, present: false, command: "vulkaninfo --summary", check: "missing", detail: "vulkaninfo not available - cannot verify a hardware Vulkan device", remediation: `${packageHint()} Vulkan tools and GPU drivers.` }));
    else if (hardwareVk) deps.push(dep({ name: "vulkan-runtime", kind: "gpu", required: false, present: true, command: "vulkaninfo --summary", log: limited(vkProbe.output, extended), check: "ok", detail: `hardware Vulkan: ${hardwareVk.name}` }));
    else deps.push(dep({ name: "vulkan-runtime", kind: "gpu", required: false, present: true, command: "vulkaninfo --summary", log: limited(vkProbe.output, extended), check: "warning", detail: "only software Vulkan device - GPU offload would be slower than CPU", remediation: "Install a hardware Vulkan driver or use CPU inference." }));
  }
  if (process.platform === "linux" && gpuVendor === "AMD") {
    for (const name of ["amd-smi", "radeontop", "glxinfo"]) {
      const present = hasCommand(name);
      deps.push(dep({ name: name === "glxinfo" ? "mesa-utils" : name, kind: "metrics", required: false, present, check: present ? "ok" : name === "amd-smi" ? "skipped" : "warning", detail: present ? `${name} available` : `${name} not found`, remediation: present ? null : `${packageHint()} ${name}.` }));
    }
  } else deps.push(dep({ name: "radeontop", kind: "metrics", required: false, present: false, check: "skipped", detail: "Linux+AMD only" }));
  if (gpuVendor === "NVIDIA" || hasCommand("nvidia-smi")) {
    const smi = probe("nvidia-smi", ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"]);
    deps.push(dep({ name: "nvidia-smi", kind: "metrics", required: false, present: smi.ran && smi.status === 0, command: "nvidia-smi", log: limited(smi.output, extended), check: smi.ran && smi.status === 0 ? "ok" : "warning", detail: smi.ran && smi.status === 0 ? "NVIDIA metrics + VRAM available" : "NVIDIA GPU detected but nvidia-smi missing/failing", remediation: smi.ran && smi.status === 0 ? null : "Install the NVIDIA driver (provides nvidia-smi)." }));
  }
  const nvidiaRuntimeAvailable = detected.gpu_backend_hint === "cuda";
  const backendAssessment = assessDoctorGuidedBackend(
    llamaPath,
    nvidiaRuntimeAvailable,
    availableBackends,
  );
  deps.push(backendAssessment.dependency);
  const gpus = gpuName ? [{ name: gpuName, vendor: gpuVendor, vramTotalMib: hardware.vram_total_mib ?? null, memoryUnified: hardware.memory_unified ?? false, unifiedMemoryTotalMib: hardware.unified_memory_total_mib ?? null, backendHint: hardware.gpu_backend_hint ?? null, kernelDriver: driver, powerW: null, metalSupported: process.platform === "darwin" ? true : null, vulkanDevice: hardwareVk ? `${hardwareVk.name} (hardware)` : vk.length ? "llvmpipe (software only)" : null }] : [];
  const inference = backendAssessment.inference;
  const overallStatus = deps.some((entry) => entry.required && (entry.check === "fail" || entry.check === "missing")) ? "unable-to-start" : deps.some((entry) => entry.check === "warning" || entry.check === "fail" || (!entry.required && entry.check === "missing")) ? "degraded" : "ok";
  return { schemaVersion: 1, calibrVersion: version(), generatedAt: new Date().toISOString(), extended, overallStatus, inference, systemInfo: { os: { platform: doctorPlatformName(process.platform), name: operatingSystemName(), kernel: os.release() }, cpu: { model: os.cpus()[0]?.model ?? null, arch: doctorArchitectureName(os.arch()), coresPhysical: hardware.cpu_cores_physical ?? null, threadsLogical: hardware.cpu_threads_logical ?? os.cpus().length ?? null, flags }, ram: { totalMib: Math.floor(os.totalmem() / 1048576), availableMib: Math.floor(os.freemem() / 1048576) }, gpus }, deps };
}

export async function runDoctor(extended: boolean): Promise<{ report?: DoctorReport; error?: string }> {
  try { return { report: createDoctorReport(extended) }; }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

function redactText(text: string, includeHostname: boolean): string {
  const homes = [
    process.env.USERPROFILE,
    process.env.HOME,
    os.homedir(),
  ].filter((value): value is string => Boolean(value));
  const variants = [...new Set(homes.flatMap((value) => [
    value,
    value.replace(/\\/g, "/"),
  ]))];
  if (includeHostname) variants.push(os.hostname());
  variants.sort((left, right) => right.length - left.length);

  return variants.reduce((redacted, value) => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return redacted.replace(new RegExp(escaped, "gi"), "<redacted>");
  }, text);
}

function redactValue(value: unknown, key = ""): unknown {
  // Home paths can occur in any field. The hostname is only expected in raw
  // command/log output; applying short identity strings to enums such as
  // `recommendedBackend: "cuda"` could corrupt the public contract.
  if (typeof value === "string") {
    return redactText(value, key === "log" || key === "command");
  }
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entry]) => [
        entryKey,
        redactValue(entry, entryKey),
      ]),
    );
  }
  return value;
}
export async function exportDoctor(extended: boolean): Promise<{ path?: string; error?: string }> {
  const path = join(CALIBR_STATE_DIR, "diagnostics", "doctor-report.json");
  const result = await runDoctor(extended);
  if (!result.report) return { error: result.error ?? "doctor report unavailable" };
  try {
    mkdirSync(join(CALIBR_STATE_DIR, "diagnostics"), { recursive: true });
    writeFileSync(path, JSON.stringify(redactValue(result.report), null, 2), "utf8");
    return { path };
  }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}
