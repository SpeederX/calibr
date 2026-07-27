import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inferRowRole } from "../rowRole.js";
import type { BenchItem, ResultCoreSession } from "../results/resultCore.js";

export type StoredBenchResult = Record<string, unknown>;

export class CampaignStoreError extends Error {
  constructor(
    message: string,
    readonly code: "invalid-result-id" | "malformed-result",
  ) {
    super(message);
    this.name = "CampaignStoreError";
  }
}

export interface CampaignCacheRequest {
  id: string;
  requestedRuns: number;
  force?: boolean;
  benchmarkScope?: string | null;
  session: ResultCoreSession;
  item?: BenchItem;
}

export interface CampaignCacheHit {
  result: StoredBenchResult;
  reused: true;
}

const SAFE_RESULT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function assertSafeResultId(id: string): void {
  if (!SAFE_RESULT_ID.test(id)) {
    throw new CampaignStoreError(
      `Unsafe benchmark result id: ${JSON.stringify(id)}`,
      "invalid-result-id",
    );
  }
}

function isRecord(value: unknown): value is StoredBenchResult {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sessionId(session: ResultCoreSession): string {
  return session.bench_session_id || "unknown";
}

function sessionStartedAt(session: ResultCoreSession): string {
  return session.bench_session_started_at || "";
}

function llamaVersion(session: ResultCoreSession): string {
  return session.llama_server_version || "unknown";
}

function successfulCacheMatchesRuns(result: StoredBenchResult, requestedRuns: number): boolean {
  if (Array.isArray(result.runs)) return result.runs.length === requestedRuns;
  return requestedRuns === 1;
}

export function missingModelFiles(
  item: Pick<BenchItem, "model_path" | "mmproj_path">,
  fileExists: (path: string) => boolean = existsSync,
): string[] {
  const missing: string[] = [];
  if (!item.model_path || !fileExists(item.model_path)) missing.push(item.model_path || "<missing model_path>");
  if (item.mmproj_path && !fileExists(item.mmproj_path)) missing.push(item.mmproj_path);
  return missing;
}

export function preflightModelFiles(
  item: Pick<BenchItem, "model_path" | "mmproj_path">,
  fileExists: (path: string) => boolean = existsSync,
): { ok: true; missing: [] } | { ok: false; missing: string[] } {
  const missing = missingModelFiles(item, fileExists);
  return missing.length === 0 ? { ok: true, missing: [] } : { ok: false, missing };
}

export class CampaignResultStore {
  constructor(readonly resultsDir: string) {}

  pathFor(id: string): string {
    assertSafeResultId(id);
    return join(this.resultsDir, `${id}.json`);
  }

  async read(id: string): Promise<StoredBenchResult | null> {
    const path = this.pathFor(id);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error: unknown) {
      if (isNodeError(error, "ENOENT")) return null;
      throw error;
    }
    try {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
      if (!isRecord(parsed)) throw new Error("result root must be an object");
      return parsed;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CampaignStoreError(`Malformed benchmark result '${id}': ${detail}`, "malformed-result");
    }
  }

  async write(id: string, result: StoredBenchResult): Promise<void> {
    const path = this.pathFor(id);
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(result, null, 2)}\n`, "utf8");
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  async remove(id: string): Promise<void> {
    await rm(this.pathFor(id), { force: true });
  }

  async reusable(request: CampaignCacheRequest): Promise<CampaignCacheHit | null> {
    if (request.force || request.benchmarkScope === "optimize-model") return null;
    const cached = await this.read(request.id);
    if (!cached) return null;

    if (cached.ok !== true) {
      if (String(cached.llama_server_version ?? "unknown") !== llamaVersion(request.session)) return null;
    } else if (!successfulCacheMatchesRuns(cached, Math.max(1, Math.trunc(request.requestedRuns)))) {
      return null;
    }

    if (!("measurement_session_id" in cached)) {
      cached.measurement_session_id = cached.bench_session_id ?? "unknown";
      cached.measurement_session_started_at = cached.bench_session_started_at ?? "";
    }
    cached.bench_session_id = sessionId(request.session);
    cached.bench_session_started_at = sessionStartedAt(request.session);
    if (!("row_role" in cached) || !cached.row_role) {
      cached.row_role = inferRowRole(request.item ?? cached);
    }
    cached.cache_reused = true;
    await this.write(request.id, cached);
    return { result: cached, reused: true };
  }
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error
    && (error as NodeJS.ErrnoException).code === code;
}
