import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export interface ServerLifecyclePayload {
  executable: string;
  args: string[];
  baseUrl: string;
  timeoutMs: number;
  pollIntervalMs?: number;
  statusFile: string;
  stopFile: string;
  stdoutFile: string;
  stderrFile: string;
  parentPid?: number;
}

export type ServerLifecycleState =
  "started" | "ready" | "timeout" | "exited" | "stopped" | "aborted" | "error";

export interface ServerLifecycleStatus {
  state: ServerLifecycleState;
  supervisorPid: number;
  serverPid: number | null;
  startedAt: string;
  loadMs: number | null;
  exitCode: number | null;
  error?: string;
}

export interface ReadinessDeps {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isExited?: () => boolean;
  abortSignal?: AbortSignal;
}

export interface ServerReadinessResult {
  ready: boolean;
  loadMs: number;
  reason: "ready" | "timeout" | "exited" | "aborted";
}

const DEFAULT_POLL_INTERVAL_MS = 250;
const MAX_READINESS_REQUEST_MS = 1_000;
const PROCESS_STOP_GRACE_MS = 3_000;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function closeFileDescriptor(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Best-effort cleanup: the descriptor may already have been closed.
  }
}

export function validateLifecyclePayload(
  payload: ServerLifecyclePayload,
): string | null {
  if (!payload.executable) return "missing executable";
  if (!Array.isArray(payload.args)) return "args must be an array";
  if (!payload.baseUrl) return "missing baseUrl";
  if (!Number.isFinite(payload.timeoutMs) || payload.timeoutMs <= 0) {
    return "timeoutMs must be positive";
  }
  if (
    payload.pollIntervalMs !== undefined &&
    (!Number.isFinite(payload.pollIntervalMs) || payload.pollIntervalMs <= 0)
  ) {
    return "pollIntervalMs must be positive";
  }
  if (
    !payload.statusFile ||
    !payload.stopFile ||
    !payload.stdoutFile ||
    !payload.stderrFile
  ) {
    return "missing lifecycle file path";
  }
  return null;
}

export async function waitForServerReady(
  baseUrl: string,
  timeoutMs: number,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  deps: ReadinessDeps = {},
): Promise<ServerReadinessResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? Date.now;
  const sleep = deps.sleep ?? delay;
  const intervalMs = Math.max(1, Math.trunc(pollIntervalMs));
  const started = nowMs();
  const modelsUrl = `${normalizeBaseUrl(baseUrl)}/v1/models`;

  while (nowMs() - started < timeoutMs) {
    if (deps.abortSignal?.aborted) {
      return {
        ready: false,
        loadMs: nowMs() - started,
        reason: "aborted",
      };
    }
    if (deps.isExited?.()) {
      return {
        ready: false,
        loadMs: nowMs() - started,
        reason: "exited",
      };
    }

    const controller = new AbortController();
    const requestTimeoutMs = Math.min(
      MAX_READINESS_REQUEST_MS,
      Math.max(1, intervalMs * 2),
    );
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    const abortRequest = (): void => controller.abort(deps.abortSignal?.reason);
    deps.abortSignal?.addEventListener("abort", abortRequest, { once: true });

    try {
      const response = await fetchImpl(modelsUrl, {
        signal: controller.signal,
      });
      const body = response.ok ? await response.text() : "";
      if (response.ok && body.length > 10) {
        return {
          ready: true,
          loadMs: nowMs() - started,
          reason: "ready",
        };
      }
    } catch {
      // The server is still starting or closed the probe connection.
    } finally {
      clearTimeout(timer);
      deps.abortSignal?.removeEventListener("abort", abortRequest);
    }

    await sleep(intervalMs);
  }

  return {
    ready: false,
    loadMs: nowMs() - started,
    reason: "timeout",
  };
}

function writeStatus(path: string, status: ServerLifecycleStatus): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(status), "utf8");
  renameSync(temporaryPath, path);
}

export function stopProcessTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;

  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }

  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // The process already exited between the checks above.
    }
  }
}

function processExists(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function baseStatus(startedAt: string): ServerLifecycleStatus {
  return {
    state: "error",
    supervisorPid: process.pid,
    serverPid: null,
    startedAt,
    loadMs: null,
    exitCode: null,
  };
}

async function waitForExit(
  isExited: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!isExited() && Date.now() < deadline) await delay(50);
  return isExited();
}

export async function superviseServer(
  payload: ServerLifecyclePayload,
): Promise<ServerLifecycleStatus> {
  const validationError = validateLifecyclePayload(payload);
  const startedAt = new Date().toISOString();

  if (validationError) {
    const status = { ...baseStatus(startedAt), error: validationError };
    writeStatus(payload.statusFile, status);
    return status;
  }

  mkdirSync(dirname(payload.stdoutFile), { recursive: true });
  mkdirSync(dirname(payload.stderrFile), { recursive: true });
  const stdoutFd = openSync(payload.stdoutFile, "a");
  const stderrFd = openSync(payload.stderrFile, "a");

  let child: ChildProcess;
  try {
    child = spawn(payload.executable, payload.args, {
      stdio: ["ignore", stdoutFd, stderrFd],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
  } catch (error) {
    closeFileDescriptor(stdoutFd);
    closeFileDescriptor(stderrFd);
    const status = {
      ...baseStatus(startedAt),
      error: errorMessage(error),
    };
    writeStatus(payload.statusFile, status);
    return status;
  }

  let exited = false;
  let exitCode: number | null = null;
  let spawnError: string | null = null;

  child.once("error", (error) => {
    spawnError = error.message;
    exited = true;
  });
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  let current: ServerLifecycleStatus = {
    state: "started",
    supervisorPid: process.pid,
    serverPid: child.pid ?? null,
    startedAt,
    loadMs: null,
    exitCode: null,
  };
  writeStatus(payload.statusFile, current);

  const readiness = await waitForServerReady(
    payload.baseUrl,
    payload.timeoutMs,
    payload.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    {
      isExited: () =>
        exited || Boolean(spawnError) || !processExists(payload.parentPid),
    },
  );

  current = {
    ...current,
    state: spawnError
      ? "error"
      : readiness.reason === "ready"
        ? "ready"
        : readiness.reason,
    loadMs: readiness.loadMs,
    exitCode,
    ...(spawnError ? { error: spawnError } : {}),
  };
  writeStatus(payload.statusFile, current);

  if (readiness.ready && !spawnError) {
    while (
      !exited &&
      !existsSync(payload.stopFile) &&
      processExists(payload.parentPid)
    ) {
      await delay(100);
    }
  }

  if (!exited) {
    stopProcessTree(child);
    if (!(await waitForExit(() => exited, PROCESS_STOP_GRACE_MS))) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may have exited just before the forced kill.
      }
    }
  }

  closeFileDescriptor(stdoutFd);
  closeFileDescriptor(stderrFd);

  current = {
    ...current,
    state: spawnError
      ? "error"
      : existsSync(payload.stopFile)
        ? "stopped"
        : readiness.ready
          ? "exited"
          : current.state,
    exitCode,
    ...(spawnError ? { error: spawnError } : {}),
  };
  writeStatus(payload.statusFile, current);
  return current;
}
