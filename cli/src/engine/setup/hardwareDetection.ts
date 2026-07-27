import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export interface DetectedHardware {
  vram_total_mib: number | null;
  vram_budget_mib: number | null;
  vram_driver_usable_mib: number | null;
  vram_budget_source: "nvidia_fb_reserved" | "physical_total_fallback" | null;
  fb_reserved_mib: number | null;
  gpu_name: string | null;
  gpu_compute_cap: string | null;
  gpu_backend_hint: "cuda" | null;
  memory_unified: false;
  unified_memory_total_mib: null;
  cpu_cores_physical: number | null;
  cpu_threads_logical: number | null;
}

export interface HardwareCommandResult {
  status: number | null;
  stdout: string;
}

export type HardwareCommandRunner = (
  command: string,
  args: readonly string[],
) => HardwareCommandResult;

export interface HardwareDetectionDeps {
  platform?: NodeJS.Platform;
  run?: HardwareCommandRunner;
  readTextFile?: (path: string) => string;
}

function defaultRun(command: string, args: readonly string[]): HardwareCommandResult {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
  };
}

function positiveInteger(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
}

function emptyHardware(): DetectedHardware {
  return {
    vram_total_mib: null,
    vram_budget_mib: null,
    vram_driver_usable_mib: null,
    vram_budget_source: null,
    fb_reserved_mib: null,
    gpu_name: null,
    gpu_compute_cap: null,
    gpu_backend_hint: null,
    memory_unified: false,
    unified_memory_total_mib: null,
    cpu_cores_physical: null,
    cpu_threads_logical: null,
  };
}

/**
 * Read the NVIDIA sources used by the product contract: the first row of the
 * stable CSV query plus FB Total/Reserved from `nvidia-smi -q`.
 */
export function detectNvidiaHardware(
  run: HardwareCommandRunner = defaultRun,
): Pick<
  DetectedHardware,
  | "vram_total_mib"
  | "vram_budget_mib"
  | "vram_driver_usable_mib"
  | "vram_budget_source"
  | "fb_reserved_mib"
  | "gpu_name"
  | "gpu_compute_cap"
  | "gpu_backend_hint"
> {
  const detected = {
    vram_total_mib: null,
    vram_budget_mib: null,
    vram_driver_usable_mib: null,
    vram_budget_source: null,
    fb_reserved_mib: null,
    gpu_name: null,
    gpu_compute_cap: null,
    gpu_backend_hint: null,
  } as Pick<
    DetectedHardware,
    | "vram_total_mib"
    | "vram_budget_mib"
    | "vram_driver_usable_mib"
    | "vram_budget_source"
    | "fb_reserved_mib"
    | "gpu_name"
    | "gpu_compute_cap"
    | "gpu_backend_hint"
  >;
  const query = run("nvidia-smi", [
    "--query-gpu=name,memory.total,compute_cap",
    "--format=csv,noheader,nounits",
  ]);
  const first = query.status === 0
    ? query.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    : undefined;
  if (first) {
    const fields = first.split(/,\s*/);
    const total = positiveInteger(fields[1]);
    if (fields[0]?.trim() && total !== null) {
      detected.gpu_name = fields[0].trim();
      detected.vram_total_mib = total;
      detected.gpu_compute_cap = fields[2]?.trim() || null;
      detected.gpu_backend_hint = "cuda";
    }
  }

  if (detected.gpu_backend_hint === "cuda") {
    const details = run("nvidia-smi", ["-q"]);
    if (details.status === 0) {
      const section = /FB Memory Usage(?<body>[\s\S]*?)(?:\r?\n\s{4}\S|\s*$)/i.exec(details.stdout);
      const body = section?.groups?.body ?? "";
      const fbTotal = positiveInteger(/\bTotal\s*:\s*(\d+)\s*MiB/i.exec(body)?.[1]);
      const reservedMatch = /\bReserved\s*:\s*(\d+)\s*MiB/i.exec(body);
      const reserved = reservedMatch ? Math.max(0, Number(reservedMatch[1])) : null;
      if (detected.vram_total_mib === null && fbTotal !== null) detected.vram_total_mib = fbTotal;
      if (reserved !== null && Number.isFinite(reserved)) {
        detected.fb_reserved_mib = Math.trunc(reserved);
        const sourceTotal = fbTotal ?? detected.vram_total_mib;
        if (sourceTotal !== null) {
          const usable = Math.max(0, sourceTotal - detected.fb_reserved_mib);
          if (usable > 0) {
            detected.vram_driver_usable_mib = usable;
            detected.vram_budget_mib = usable;
            detected.vram_budget_source = "nvidia_fb_reserved";
          }
        }
      }
    }
    if (detected.vram_budget_mib === null && detected.vram_total_mib !== null) {
      detected.vram_budget_mib = detected.vram_total_mib;
      detected.vram_budget_source = "physical_total_fallback";
    }
  }

  return detected;
}

function detectWindowsCpu(run: HardwareCommandRunner): {
  physical: number | null;
  logical: number | null;
} {
  const result = run("wmic", [
    "cpu",
    "get",
    "NumberOfCores,NumberOfLogicalProcessors",
    "/format:csv",
  ]);
  if (result.status !== 0) return { physical: null, logical: null };
  const rows = result.stdout.replace(/^\uFEFF/, "").split(/\r?\n/)
    .map((line) => line.trim()).filter(Boolean);
  const headerIndex = rows.findIndex((line) => /NumberOfCores/i.test(line));
  if (headerIndex < 0 || !rows[headerIndex + 1]) return { physical: null, logical: null };
  const headings = rows[headerIndex]!.split(",").map((value) => value.trim().toLowerCase());
  const physicalIndex = headings.indexOf("numberofcores");
  const logicalIndex = headings.indexOf("numberoflogicalprocessors");
  let physical = 0;
  let logical = 0;
  let hasPhysical = false;
  let hasLogical = false;
  for (const row of rows.slice(headerIndex + 1)) {
    const values = row.split(",").map((value) => value.trim());
    const cores = positiveInteger(values[physicalIndex]);
    const threads = positiveInteger(values[logicalIndex]);
    if (cores !== null) {
      physical += cores;
      hasPhysical = true;
    }
    if (threads !== null) {
      logical += threads;
      hasLogical = true;
    }
  }
  return {
    physical: hasPhysical ? physical : null,
    logical: hasLogical ? logical : null,
  };
}

function detectLinuxCpu(readTextFile: (path: string) => string): {
  physical: number | null;
  logical: number | null;
} {
  let text = "";
  try { text = readTextFile("/proc/cpuinfo"); } catch { return { physical: null, logical: null }; }
  let logical = 0;
  let physicalId = "";
  const pairs = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (/^processor\s*:/i.test(line)) logical++;
    const physical = /^physical id\s*:\s*(\d+)/i.exec(line);
    if (physical) physicalId = physical[1]!;
    const core = /^core id\s*:\s*(\d+)/i.exec(line);
    if (core) pairs.add(`${physicalId}/${core[1]}`);
  }
  const physical = pairs.size || logical;
  return {
    physical: physical > 0 ? physical : null,
    logical: logical > 0 ? logical : physical > 0 ? physical : null,
  };
}

function detectMacCpu(run: HardwareCommandRunner): {
  physical: number | null;
  logical: number | null;
} {
  const scalar = (name: string): number | null => {
    const result = run("sysctl", ["-n", name]);
    return result.status === 0 ? positiveInteger(result.stdout) : null;
  };
  const physical = scalar("hw.physicalcpu");
  const logical = scalar("hw.logicalcpu");
  return {
    physical: physical ?? logical,
    logical: logical ?? physical,
  };
}

export function detectHardware(deps: HardwareDetectionDeps = {}): DetectedHardware {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRun;
  const hardware = { ...emptyHardware(), ...detectNvidiaHardware(run) };
  const cpu = platform === "win32"
    ? detectWindowsCpu(run)
    : platform === "darwin"
      ? detectMacCpu(run)
      : detectLinuxCpu(deps.readTextFile ?? ((path) => readFileSync(path, "utf8")));
  hardware.cpu_cores_physical = cpu.physical;
  hardware.cpu_threads_logical = cpu.logical;
  return hardware;
}

function missing(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

/**
 * Fill only absent auto-detected fields. Explicit config remains authoritative,
 * while a fresh install receives the canonical NVIDIA budget provenance.
 */
export function hydrateHardwareConfig(
  cfg: Record<string, unknown>,
  deps: HardwareDetectionDeps = {},
): Record<string, unknown> {
  const configured = cfg.hardware && typeof cfg.hardware === "object" && !Array.isArray(cfg.hardware)
    ? cfg.hardware as Record<string, unknown>
    : {};
  const hardware = { ...configured };
  if (missing(hardware.vram_budget_mib)) {
    if (!missing(hardware.vram_driver_usable_mib)) {
      hardware.vram_budget_mib = hardware.vram_driver_usable_mib;
      hardware.vram_budget_source = missing(hardware.vram_budget_source)
        ? "nvidia_fb_reserved"
        : hardware.vram_budget_source;
    } else if (!missing(hardware.vram_total_mib)) {
      hardware.vram_budget_mib = hardware.vram_total_mib;
      hardware.vram_budget_source = "physical_total_fallback";
    }
  }
  if (configured.auto_detect === false || !missing(hardware.vram_total_mib)) {
    return { ...cfg, hardware };
  }
  const detected = detectHardware(deps) as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(detected)) {
    if (missing(hardware[key]) && !missing(value)) hardware[key] = value;
  }
  if (missing(hardware.vram_budget_mib)) {
    if (!missing(hardware.vram_driver_usable_mib)) {
      hardware.vram_budget_mib = hardware.vram_driver_usable_mib;
      hardware.vram_budget_source = "nvidia_fb_reserved";
    } else if (!missing(hardware.vram_total_mib)) {
      hardware.vram_budget_mib = hardware.vram_total_mib;
      hardware.vram_budget_source = "physical_total_fallback";
    }
  }
  return { ...cfg, hardware };
}
