import { execFile } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface MetricSample {
  at: string;
  gpu_mem_mib: number;
  gpu_power_w: number;
  gpu_temp_c: number;
  gpu_util_pct: number;
  cpu_util_pct: number;
  process_vram_mib: number;
  process_working_set_mib: number;
  process_private_bytes_mib: number;
  process_virtual_bytes_mib: number;
  process_disk_read_bytes: number;
  process_disk_read_mb_s: number;
  process_page_faults: number;
  process_page_faults_per_sec: number;
  shared_mib: number;
  ram_avail_mib: number;
  disk_read_mb_s: number;
  system_page_reads_per_sec: number;
  system_pages_input_per_sec: number;
  pagefile_usage_pct: number;
}

export interface MetricPollerOptions {
  pid: number;
  outFile: string;
  intervalMs?: number;
  command?: string;
  append?: (line: string) => Promise<void>;
  now?: () => Date;
}

function num(value: string | undefined, fallback = 0): number {
  if (!value) return fallback;
  const match = value.trim().match(/^-?[\d.]+/);
  return match ? Number(match[0]) : fallback;
}

function bytesToMib(value: number): number {
  return Math.trunc(value / 1024 / 1024);
}

function kbToMib(value: number): number {
  return Math.trunc(value / 1024);
}

async function runNvidiaSmi(args: string[], command = "nvidia-smi"): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  } catch {
    return "";
  }
}

export function parseGpuQuery(stdout: string): Pick<MetricSample, "gpu_mem_mib" | "gpu_power_w" | "gpu_temp_c" | "gpu_util_pct"> {
  const line = stdout.split(/\r?\n/).find((row) => row.trim().length > 0) ?? "";
  const parts = line.split(",").map((part) => part.trim());
  return {
    gpu_mem_mib: Math.trunc(num(parts[0], 0)),
    gpu_power_w: num(parts[1], 0),
    gpu_temp_c: Math.trunc(num(parts[2], 0)),
    gpu_util_pct: Math.trunc(num(parts[3], -1)),
  };
}

export function parseComputeAppsQuery(stdout: string, pid: number): number {
  let total = 0;
  let seen = false;
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;
    if (Number(parts[0]) !== pid) continue;
    const mib = parts[2].match(/(\d+)/);
    if (!mib) continue;
    total += Number(mib[1]);
    seen = true;
  }
  return seen ? total : -1;
}

export function parseStandardNvidiaSmi(stdout: string, pid: number): number {
  let total = 0;
  let seen = false;
  const pidPattern = new RegExp(`(?<!\\d)${pid}(?!\\d)`);
  for (const line of stdout.split(/\r?\n/)) {
    if (!pidPattern.test(line)) continue;
    if (!/llama-server/i.test(line)) continue;
    const mib = line.match(/(\d+)\s*MiB/i);
    if (!mib) continue;
    total += Number(mib[1]);
    seen = true;
  }
  return seen ? total : -1;
}

async function sampleProcessVram(pid: number, command = "nvidia-smi"): Promise<number> {
  const query = await runNvidiaSmi(
    ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"],
    command,
  );
  const fromQuery = parseComputeAppsQuery(query, pid);
  if (fromQuery >= 0) return fromQuery;
  return parseStandardNvidiaSmi(await runNvidiaSmi([], command), pid);
}

interface ProcessHostMetrics {
  process_working_set_mib: number;
  process_private_bytes_mib: number;
  process_virtual_bytes_mib: number;
  process_disk_read_bytes: number;
  process_disk_read_mb_s: number;
  process_page_faults: number;
  process_page_faults_per_sec: number;
}

function emptyProcessHostMetrics(): ProcessHostMetrics {
  return {
    process_working_set_mib: -1,
    process_private_bytes_mib: -1,
    process_virtual_bytes_mib: -1,
    process_disk_read_bytes: -1,
    process_disk_read_mb_s: -1,
    process_page_faults: -1,
    process_page_faults_per_sec: -1,
  };
}

function parseKbField(text: string, field: string): number {
  const match = text.match(new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, "m"));
  return match ? Number(match[1]) : -1;
}

async function sampleLinuxProcessHostMetrics(pid: number): Promise<Omit<ProcessHostMetrics, "process_disk_read_mb_s" | "process_page_faults_per_sec">> {
  try {
    const [status, io] = await Promise.all([
      readFile(`/proc/${pid}/status`, "utf8"),
      readFile(`/proc/${pid}/io`, "utf8").catch(() => ""),
    ]);
    const rss = parseKbField(status, "VmRSS");
    const virtual = parseKbField(status, "VmSize");
    const privateKb = parseKbField(status, "RssAnon");
    const fallbackPrivateKb = parseKbField(status, "VmData");
    const readMatch = io.match(/^read_bytes:\s+(\d+)/m);
    return {
      process_working_set_mib: rss >= 0 ? kbToMib(rss) : -1,
      process_private_bytes_mib: privateKb >= 0 ? kbToMib(privateKb) : fallbackPrivateKb >= 0 ? kbToMib(fallbackPrivateKb) : -1,
      process_virtual_bytes_mib: virtual >= 0 ? kbToMib(virtual) : -1,
      process_disk_read_bytes: readMatch ? Number(readMatch[1]) : -1,
      process_page_faults: -1,
    };
  } catch {
    return {
      process_working_set_mib: -1,
      process_private_bytes_mib: -1,
      process_virtual_bytes_mib: -1,
      process_disk_read_bytes: -1,
      process_page_faults: -1,
    };
  }
}

async function sampleMacProcessHostMetrics(pid: number): Promise<Omit<ProcessHostMetrics, "process_disk_read_mb_s" | "process_page_faults_per_sec">> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "rss=,vsz=", "-p", String(pid)], {
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    const parts = stdout.trim().split(/\s+/).map((part) => Number(part));
    return {
      process_working_set_mib: Number.isFinite(parts[0]) ? kbToMib(parts[0]) : -1,
      process_private_bytes_mib: -1,
      process_virtual_bytes_mib: Number.isFinite(parts[1]) ? kbToMib(parts[1]) : -1,
      process_disk_read_bytes: -1,
      process_page_faults: -1,
    };
  } catch {
    return {
      process_working_set_mib: -1,
      process_private_bytes_mib: -1,
      process_virtual_bytes_mib: -1,
      process_disk_read_bytes: -1,
      process_page_faults: -1,
    };
  }
}

async function sampleWindowsProcessHostMetrics(pid: number): Promise<Omit<ProcessHostMetrics, "process_disk_read_mb_s" | "process_page_faults_per_sec">> {
  const script = [
    `$proc=Get-Process -Id ${pid} -ErrorAction Stop`,
    "$ws=[math]::Floor([double]$proc.WorkingSet64/1MB)",
    "$priv=[math]::Floor([double]$proc.PrivateMemorySize64/1MB)",
    "$virt=[math]::Floor([double]$proc.VirtualMemorySize64/1MB)",
    "$read=-1; $faults=-1",
    `try { $p=Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "IDProcess=${pid}" -ErrorAction Stop | Select-Object -First 1; if ($null -ne $p) { $read=[int64]$p.IOReadBytesPersec; $faults=[int64]$p.PageFaultsPersec } } catch { }`,
    "Write-Output ((\'{0},{1},{2},{3},{4}\' -f $ws,$priv,$virt,$read,$faults))",
  ].join("; ");
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], {
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 1024 * 1024,
    });
    const [ws, privateBytes, virtualBytes, readBytes, pageFaults] = stdout.trim().split(",");
    return {
      process_working_set_mib: Math.trunc(num(ws, -1)),
      process_private_bytes_mib: Math.trunc(num(privateBytes, -1)),
      process_virtual_bytes_mib: Math.trunc(num(virtualBytes, -1)),
      process_disk_read_bytes: Math.trunc(num(readBytes, -1)),
      process_page_faults: Math.trunc(num(pageFaults, -1)),
    };
  } catch {
    return {
      process_working_set_mib: -1,
      process_private_bytes_mib: -1,
      process_virtual_bytes_mib: -1,
      process_disk_read_bytes: -1,
      process_page_faults: -1,
    };
  }
}

const processReadState = new Map<number, { atMs: number; bytes: number }>();
const processPageFaultState = new Map<number, { atMs: number; faults: number }>();
const processHostMetricsCache = new Map<number, { atMs: number; value: ProcessHostMetrics }>();
const processHostMetricsPending = new Map<number, Promise<ProcessHostMetrics>>();

function processReadRate(pid: number, bytes: number, nowMs: number): number {
  if (bytes < 0) return -1;
  const previous = processReadState.get(pid);
  processReadState.set(pid, { atMs: nowMs, bytes });
  if (!previous || nowMs <= previous.atMs || bytes < previous.bytes) return 0;
  return ((bytes - previous.bytes) / 1024 / 1024) / ((nowMs - previous.atMs) / 1000);
}

function processPageFaultRate(pid: number, faults: number, nowMs: number): number {
  if (faults < 0) return -1;
  const previous = processPageFaultState.get(pid);
  processPageFaultState.set(pid, { atMs: nowMs, faults });
  if (!previous || nowMs <= previous.atMs || faults < previous.faults) return 0;
  return (faults - previous.faults) / ((nowMs - previous.atMs) / 1000);
}

async function sampleProcessHostMetrics(pid: number, nowMs: number): Promise<ProcessHostMetrics> {
  if (!Number.isInteger(pid) || pid <= 0) return emptyProcessHostMetrics();
  const cached = processHostMetricsCache.get(pid);
  if (cached && nowMs - cached.atMs < 500) return cached.value;
  const pending = processHostMetricsPending.get(pid);
  if (pending) return pending;
  const promise = (async () => {
    const raw = process.platform === "win32"
      ? await sampleWindowsProcessHostMetrics(pid)
      : process.platform === "linux"
        ? await sampleLinuxProcessHostMetrics(pid)
        : process.platform === "darwin"
          ? await sampleMacProcessHostMetrics(pid)
          : {
              process_working_set_mib: -1,
              process_private_bytes_mib: -1,
              process_virtual_bytes_mib: -1,
              process_disk_read_bytes: -1,
              process_page_faults: -1,
            };
    const value = {
      ...raw,
      process_disk_read_mb_s: processReadRate(pid, raw.process_disk_read_bytes, nowMs),
      process_page_faults_per_sec: processPageFaultRate(pid, raw.process_page_faults, nowMs),
    };
    processHostMetricsCache.set(pid, { atMs: nowMs, value });
    processHostMetricsPending.delete(pid);
    return value;
  })().catch((error) => {
    processHostMetricsPending.delete(pid);
    throw error;
  });
  processHostMetricsPending.set(pid, promise);
  return promise;
}

async function sampleWindowsSystemMetrics(): Promise<{ shared_mib: number; disk_read_mb_s: number; system_page_reads_per_sec: number; system_pages_input_per_sec: number; pagefile_usage_pct: number }> {
  if (process.platform !== "win32") return { shared_mib: -1, disk_read_mb_s: 0, system_page_reads_per_sec: -1, system_pages_input_per_sec: -1, pagefile_usage_pct: -1 };
  const script = [
    "$s=-1; $d=0; $pageReads=-1; $pagesInput=-1; $pagefile=-1; $ci=[System.Globalization.CultureInfo]::InvariantCulture",
    "try { $c=Get-Counter '\\GPU Adapter Memory(*)\\Shared Usage' -MaxSamples 1 -ErrorAction Stop; $s=[int](($c.CounterSamples | Measure-Object CookedValue -Sum).Sum/1MB) } catch {}",
    "$diskCounters = @('\\PhysicalDisk(_Total)\\Disk Read Bytes/sec', '\\Disco fisico(_Total)\\Byte letti da disco/sec')",
    "foreach ($counter in $diskCounters) { try { $c=Get-Counter $counter -MaxSamples 1 -ErrorAction Stop; $d=[double](($c.CounterSamples | Select-Object -First 1).CookedValue/1MB); break } catch {} }",
    "$pageReadCounters = @('\\Memory\\Page Reads/sec', '\\Memoria\\Letture pagine/sec')",
    "foreach ($counter in $pageReadCounters) { try { $c=Get-Counter $counter -MaxSamples 1 -ErrorAction Stop; $pageReads=[double](($c.CounterSamples | Select-Object -First 1).CookedValue); break } catch {} }",
    "$pagesInputCounters = @('\\Memory\\Pages Input/sec', '\\Memoria\\Input pagine/sec')",
    "foreach ($counter in $pagesInputCounters) { try { $c=Get-Counter $counter -MaxSamples 1 -ErrorAction Stop; $pagesInput=[double](($c.CounterSamples | Select-Object -First 1).CookedValue); break } catch {} }",
    "$pagefileCounters = @('\\Paging File(_Total)\\% Usage', '\\File di paging(_Total)\\% In uso')",
    "foreach ($counter in $pagefileCounters) { try { $c=Get-Counter $counter -MaxSamples 1 -ErrorAction Stop; $pagefile=[double](($c.CounterSamples | Select-Object -First 1).CookedValue); break } catch {} }",
    "Write-Output ([string]::Format($ci, '{0},{1},{2},{3},{4}', $s,$d,$pageReads,$pagesInput,$pagefile))",
  ].join("; ");
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], {
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 1024 * 1024,
    });
    const [shared, disk, pageReads, pagesInput, pagefile] = stdout.trim().split(",");
    return {
      shared_mib: Math.trunc(num(shared, -1)),
      disk_read_mb_s: num(disk, 0),
      system_page_reads_per_sec: num(pageReads, -1),
      system_pages_input_per_sec: num(pagesInput, -1),
      pagefile_usage_pct: num(pagefile, -1),
    };
  } catch {
    return { shared_mib: -1, disk_read_mb_s: 0, system_page_reads_per_sec: -1, system_pages_input_per_sec: -1, pagefile_usage_pct: -1 };
  }
}

let previousCpuTimes: { idle: number; total: number } | null = null;

function sampleCpuUtilization(): number {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  const previous = previousCpuTimes;
  previousCpuTimes = { idle, total };
  if (!previous) return -1;
  const totalDelta = total - previous.total;
  const idleDelta = idle - previous.idle;
  if (totalDelta <= 0) return -1;
  return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)));
}

let systemMetricsCache = { atMs: 0, value: { shared_mib: -1, disk_read_mb_s: 0, system_page_reads_per_sec: -1, system_pages_input_per_sec: -1, pagefile_usage_pct: -1 } };
let systemMetricsPending: Promise<{ shared_mib: number; disk_read_mb_s: number; system_page_reads_per_sec: number; system_pages_input_per_sec: number; pagefile_usage_pct: number }> | null = null;

async function sampleWindowsSystemMetricsCached(nowMs: number): Promise<{ shared_mib: number; disk_read_mb_s: number; system_page_reads_per_sec: number; system_pages_input_per_sec: number; pagefile_usage_pct: number }> {
  if (nowMs - systemMetricsCache.atMs < 1000) return systemMetricsCache.value;
  if (!systemMetricsPending) {
    systemMetricsPending = sampleWindowsSystemMetrics().then((value) => {
      systemMetricsCache = { atMs: Date.now(), value };
      systemMetricsPending = null;
      return value;
    });
  }
  return systemMetricsPending;
}

export async function collectMetricSample(
  pid: number,
  command = "nvidia-smi",
  now = () => new Date(),
  includeSystemMetrics = false,
): Promise<MetricSample> {
  const gpu = parseGpuQuery(await runNvidiaSmi(
    ["--query-gpu=memory.used,power.draw,temperature.gpu,utilization.gpu", "--format=csv,noheader,nounits"],
    command,
  ));
  const at = now();
  const system = includeSystemMetrics
    ? await sampleWindowsSystemMetricsCached(at.getTime())
    : { shared_mib: -1, disk_read_mb_s: 0, system_page_reads_per_sec: -1, system_pages_input_per_sec: -1, pagefile_usage_pct: -1 };
  const processHost = await sampleProcessHostMetrics(pid, at.getTime()).catch(() => emptyProcessHostMetrics());
  return {
    at: at.toISOString(),
    ...gpu,
    cpu_util_pct: sampleCpuUtilization(),
    process_vram_mib: await sampleProcessVram(pid, command),
    ...processHost,
    shared_mib: system.shared_mib,
    ram_avail_mib: Math.trunc(os.freemem() / 1024 / 1024),
    disk_read_mb_s: system.disk_read_mb_s,
    system_page_reads_per_sec: system.system_page_reads_per_sec,
    system_pages_input_per_sec: system.system_pages_input_per_sec,
    pagefile_usage_pct: system.pagefile_usage_pct,
  };
}

export function startMetricPoller(options: MetricPollerOptions): () => void {
  const intervalMs = Math.max(50, options.intervalMs ?? 150);
  const append = options.append ?? ((line: string) => appendFile(options.outFile, line, "utf8"));
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const sample = await collectMetricSample(options.pid, options.command, options.now, true);
      await append(`${JSON.stringify(sample)}\n`);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(tick, intervalMs);
    }
  };

  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
