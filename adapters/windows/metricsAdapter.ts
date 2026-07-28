import {
  spawn as spawnChild,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type {
  RawProcessHostMetrics,
  WindowsMetricProvider,
  WindowsSystemMetrics,
} from "./metricsContract.js";

const DEFAULT_TIMEOUT_MS = 2_500;
const MAX_STDOUT_BUFFER_CHARS = 256 * 1024;
const MAX_STDOUT_LINE_CHARS = 16 * 1024;

type NativeMetricKind = "process" | "system";

export interface NativeWindowsMetricProvider extends WindowsMetricProvider {
  /** Stop the persistent helper and reject any queued native request. */
  close(): void;
  /** True only while a native helper can still be started or is running. */
  readonly nativeAvailable: boolean;
}

export interface NativeWindowsMetricProviderOptions {
  /** Test seam; production resolves the executable from the installed package. */
  helperPath?: string;
  /** Test seam; production callers leave these as the current Node process values. */
  platform?: NodeJS.Platform;
  arch?: string;
  timeoutMs?: number;
  exists?: (path: string) => boolean;
  spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
}

/**
 * Windows benchmark telemetry is mandatory. This is deliberately distinct
 * from an unavailable individual counter (`-1`): it means the native helper
 * itself cannot provide a trustworthy full sample.
 */
export class NativeTelemetryUnavailableError extends Error {
  constructor(reason: string) {
    super(`native telemetry unavailable: ${reason}`);
    this.name = "NativeTelemetryUnavailableError";
  }
}

interface HelperResponse {
  ok: true;
  pid: number;
  kind: NativeMetricKind;
  process_working_set_mib: number;
  process_private_bytes_mib: number;
  process_virtual_bytes_mib: number;
  process_disk_read_bytes: number;
  process_page_faults: number;
  shared_mib: number;
  disk_read_mb_s: number;
  system_page_reads_per_sec: number;
  system_pages_input_per_sec: number;
  pagefile_usage_pct: number;
}

interface PendingRequest {
  pid: number;
  kind: NativeMetricKind;
  resolve: (value: HelperResponse) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

function resolvePackagedAdapter(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const sourceLayout = resolve(here, "bin", "win32-x64", name);
  if (existsSync(sourceLayout)) return sourceLayout;
  return resolve(here, "..", "..", "..", "adapters", "windows", "bin", "win32-x64", name);
}

export function resolveNativeWindowsMetricHelper(): string {
  return resolvePackagedAdapter("calibr-metrics-adapter.exe");
}

/** Resolve the optional one-shot Windows Common Item Dialog adapter. */
export function resolveNativeWindowsDialogHelper(): string {
  return resolvePackagedAdapter("calibr-dialog-adapter.exe");
}

function validCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && (value === -1 || value >= 0);
}

function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Strictly parse one helper response. The protocol has no request id, so the
 * provider allows exactly one native request in flight and checks its PID.
 */
export function parseNativeWindowsMetricResponse(
  line: string,
  expectedPid: number,
  expectedKind: NativeMetricKind,
): HelperResponse | null {
  let candidate: unknown;
  try {
    candidate = JSON.parse(line);
  } catch {
    return null;
  }
  if (!candidate || typeof candidate !== "object") return null;
  const value = candidate as Record<string, unknown>;
  if (value.ok !== true || !validPid(value.pid) || value.pid !== expectedPid) return null;
  if (value.kind !== expectedKind) return null;
  const fields = [
    "process_working_set_mib",
    "process_private_bytes_mib",
    "process_virtual_bytes_mib",
    "process_disk_read_bytes",
    "process_page_faults",
    "shared_mib",
    "disk_read_mb_s",
    "system_page_reads_per_sec",
    "system_pages_input_per_sec",
    "pagefile_usage_pct",
  ] as const;
  if (!fields.every((field) => validCounter(value[field]))) return null;
  const unrelated = expectedKind === "process"
    ? [
        "shared_mib",
        "disk_read_mb_s",
        "system_page_reads_per_sec",
        "system_pages_input_per_sec",
        "pagefile_usage_pct",
      ] as const
    : [
        "process_working_set_mib",
        "process_private_bytes_mib",
        "process_virtual_bytes_mib",
        "process_disk_read_bytes",
        "process_page_faults",
      ] as const;
  if (!unrelated.every((field) => value[field] === -1)) return null;
  return value as unknown as HelperResponse;
}

function mapProcess(response: HelperResponse): RawProcessHostMetrics {
  return {
    process_working_set_mib: Math.trunc(response.process_working_set_mib),
    process_private_bytes_mib: Math.trunc(response.process_private_bytes_mib),
    process_virtual_bytes_mib: Math.trunc(response.process_virtual_bytes_mib),
    process_disk_read_bytes: Math.trunc(response.process_disk_read_bytes),
    process_page_faults: Math.trunc(response.process_page_faults),
  };
}

function mapSystem(response: HelperResponse): WindowsSystemMetrics {
  return {
    shared_mib: Math.trunc(response.shared_mib),
    // The public metric contract uses zero as the unavailable disk-rate sentinel.
    disk_read_mb_s: response.disk_read_mb_s < 0 ? 0 : response.disk_read_mb_s,
    system_page_reads_per_sec: response.system_page_reads_per_sec,
    system_pages_input_per_sec: response.system_pages_input_per_sec,
    pagefile_usage_pct: response.pagefile_usage_pct,
  };
}

class Provider implements NativeWindowsMetricProvider {
  private readonly helperPath: string;
  private readonly canUseNative: boolean;
  private readonly timeoutMs: number;
  private readonly spawn: NativeWindowsMetricProviderOptions["spawn"];
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending: PendingRequest | null = null;
  private queue: Promise<void> = Promise.resolve();
  private stdoutBuffer = "";
  private disabled = false;

  constructor(options: NativeWindowsMetricProviderOptions) {
    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    this.helperPath = options.helperPath ?? resolveNativeWindowsMetricHelper();
    this.canUseNative = platform === "win32" && arch === "x64" && (options.exists ?? existsSync)(this.helperPath);
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.spawn = options.spawn ?? ((command, args, spawnOptions) =>
      spawnChild(command, [...args], { ...spawnOptions, stdio: "pipe" }) as ChildProcessWithoutNullStreams);
  }

  get nativeAvailable(): boolean {
    return this.canUseNative && !this.disabled;
  }

  async sampleProcessHostMetrics(pid: number): Promise<RawProcessHostMetrics> {
    return mapProcess(await this.request(pid, "process"));
  }

  async sampleSystemMetrics(): Promise<WindowsSystemMetrics> {
    return mapSystem(await this.request(process.pid, "system"));
  }

  close(): void {
    this.disabled = true;
    this.stop(new Error("native Windows metric provider closed"));
  }

  private request(pid: number, kind: NativeMetricKind): Promise<HelperResponse> {
    if (!this.nativeAvailable || !Number.isSafeInteger(pid) || pid <= 0) {
      return Promise.reject(new NativeTelemetryUnavailableError(
        "packaged Windows x64 helper is missing or disabled",
      ));
    }
    const request = this.queue.then(() => this.requestOne(pid, kind));
    this.queue = request.then(() => undefined, () => undefined);
    return request;
  }

  private requestOne(pid: number, kind: NativeMetricKind): Promise<HelperResponse> {
    try {
      this.start();
    } catch (error) {
      const unavailable = this.asUnavailable(error);
      this.disable(unavailable);
      return Promise.reject(unavailable);
    }
    return new Promise<HelperResponse>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.disable(new NativeTelemetryUnavailableError("helper timed out"));
      }, this.timeoutMs);
      this.pending = { pid, kind, resolve, reject, timeout };
      this.child!.stdin.write(`${JSON.stringify({ pid, kind })}\n`, (error) => {
        if (error) this.disable(new NativeTelemetryUnavailableError(`helper write failed: ${error.message}`));
      });
    });
  }

  private start(): void {
    if (this.child || !this.nativeAvailable) {
      if (!this.child) throw new Error("native Windows metric helper unavailable");
      return;
    }
    const child = this.spawn!(this.helperPath, [], { windowsHide: true });
    this.child = child;
    // This helper is an opportunistic sampler, never a reason for the CLI to
    // stay alive after benchmark work ends. Pipe handles must be unref'd too.
    child.unref?.();
    const unref = (stream: unknown): void => {
      const candidate = stream as { unref?: () => void } | null;
      candidate?.unref?.();
    };
    unref(child.stdin);
    unref(child.stdout);
    unref(child.stderr);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    // The protocol uses stdout only; continuously drain diagnostics so a
    // helper error cannot fill stderr and block the persistent process.
    child.stderr.resume();
    child.on("error", (error) => this.disable(new NativeTelemetryUnavailableError(`helper failed: ${error.message}`)));
    child.on("close", () => {
      if (!this.disabled) this.disable(new NativeTelemetryUnavailableError("helper exited"));
    });
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS) {
      this.disable(new NativeTelemetryUnavailableError("helper stdout buffer exceeded limit"));
      return;
    }
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      if (newline > MAX_STDOUT_LINE_CHARS) {
        this.disable(new NativeTelemetryUnavailableError("helper stdout line exceeded limit"));
        return;
      }
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      const pending = this.pending;
      if (!pending) {
        this.disable(new NativeTelemetryUnavailableError("helper sent an unsolicited response"));
        return;
      }
      const response = parseNativeWindowsMetricResponse(line, pending.pid, pending.kind);
      if (!response) {
        this.disable(new NativeTelemetryUnavailableError("helper sent an invalid response"));
        return;
      }
      this.pending = null;
      clearTimeout(pending.timeout);
      pending.resolve(response);
    }
  }

  private disable(error: unknown): void {
    if (this.disabled) return;
    this.disabled = true;
    this.stop(this.asUnavailable(error));
  }

  private asUnavailable(error: unknown): NativeTelemetryUnavailableError {
    if (error instanceof NativeTelemetryUnavailableError) return error;
    const reason = error instanceof Error ? error.message : String(error);
    return new NativeTelemetryUnavailableError(reason);
  }

  private stop(error: Error): void {
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    const child = this.child;
    this.child = null;
    this.stdoutBuffer = "";
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {}
    }
  }
}

/**
 * Returns the mandatory Windows x64 native telemetry provider.
 */
export function createNativeWindowsMetricProvider(
  options: NativeWindowsMetricProviderOptions,
): NativeWindowsMetricProvider {
  return new Provider(options);
}
