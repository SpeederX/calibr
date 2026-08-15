import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { handleResultCorePayload } from "./reportData.js";
import { packagePaths, resolveArchiveDir } from "../bootstrap/paths.js";
import type { GuidedLayer2PolicyInput, GuidedWinnerPolicyInput } from "./winnerPolicy.js";

export interface ReportSession {
  bench_session_id: string;
  bench_session_started_at: string;
}

export interface ReportPublisherOptions {
  /** Results root containing runs/, current/, and decisions/. */
  resultsDir: string;
  cfg: Record<string, unknown>;
  session: ReportSession;
  recommendationCategory?: string | null;
  evalFloorProfile?: string | null;
  guidedWinnerPolicyInput?: GuidedWinnerPolicyInput | null;
  guidedLayer2PolicyInput?: GuidedLayer2PolicyInput | null;
  guidedLayer2PolicyInputPath?: string | null;
  guidedDecisionOutputPath?: string | null;
  /** Optional external evidence archive; CALIBR_ARCHIVE_DIR still takes precedence. */
  archiveDir?: string | null;
  now?: Date;
}

export interface ReportPublication {
  reportV2Path: string | null;
  recommendationPath: string | null;
  guidedDecisionPath?: string | null;
  archivePath?: string | null;
  launcherPublication: "not-published" | "published";
}

export interface RefreshPublishedReportV2Options {
  /** Results root containing current/report-v2.html. */
  resultsDir: string;
  now?: Date;
}

export class ReportPublisherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportPublisherError";
  }
}

type JsonRecord = Record<string, unknown>;
type ArtifactContents = string | Buffer;

function record(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function replaceExactlyOnce(template: string, marker: string, value: string): string {
  const first = template.indexOf(marker);
  if (first < 0 || template.indexOf(marker, first + marker.length) >= 0) {
    throw new ReportPublisherError(`Template must contain exactly one ${marker} marker`);
  }
  return template.slice(0, first) + value + template.slice(first + marker.length);
}

function formatNow(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function jsonLiteralEnd(source: string, start: number, declaration: string): number {
  const first = source[start];
  if (first !== "{" && first !== "[" && first !== "\"") {
    throw new ReportPublisherError(`Published Report V2 ${declaration} payload is not a JSON object, array, or string`);
  }
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (let index = start; index < source.length; index++) {
    const character = source[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") {
        inString = false;
        if (first === "\"" && stack.length === 0) return index + 1;
      }
      continue;
    }
    if (character === "\"") {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") {
      stack.push(character === "{" ? "}" : "]");
      continue;
    }
    if (character === "}" || character === "]") {
      if (stack.pop() !== character) {
        throw new ReportPublisherError(`Published Report V2 ${declaration} payload has unbalanced JSON`);
      }
      if (stack.length === 0) return index + 1;
    }
  }
  throw new ReportPublisherError(`Published Report V2 ${declaration} payload is incomplete`);
}

function extractInlinePayload(source: string, declaration: string): unknown {
  const matches = [...source.matchAll(new RegExp(`^const ${declaration}\\s*=`, "gm"))];
  if (matches.length !== 1) {
    throw new ReportPublisherError(`Published Report V2 must contain exactly one ${declaration} declaration`);
  }
  const match = matches[0]!;
  let start = match.index! + match[0].length;
  while (/\s/.test(source[start] ?? "")) start++;
  const end = jsonLiteralEnd(source, start, declaration);
  let terminator = end;
  while (/\s/.test(source[terminator] ?? "")) terminator++;
  if (source[terminator] !== ";") {
    throw new ReportPublisherError(`Published Report V2 ${declaration} declaration must end with a semicolon`);
  }
  try {
    return JSON.parse(source.slice(start, end));
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ReportPublisherError(`Published Report V2 ${declaration} payload is malformed JSON: ${detail}`);
  }
}

function validatePublishedReportV2Payloads(source: string): {
  data: unknown[];
  winners: unknown[];
  cfg: JsonRecord;
  policy: JsonRecord;
  generatedAt: string;
} {
  const data = extractInlinePayload(source, "DATA");
  const winners = extractInlinePayload(source, "WINNERS");
  const cfg = extractInlinePayload(source, "CFG");
  const policy = extractInlinePayload(source, "POLICY_DECISION");
  const generatedAt = extractInlinePayload(source, "GENERATED_AT");
  if (!Array.isArray(data)) throw new ReportPublisherError("Published Report V2 DATA payload must be a JSON array");
  if (data.some((row) => record(row) === null)) {
    throw new ReportPublisherError("Published Report V2 DATA payload must contain only JSON objects");
  }
  if (!Array.isArray(winners)) throw new ReportPublisherError("Published Report V2 WINNERS payload must be a JSON array");
  if (winners.some((winner) => record(winner) === null)) {
    throw new ReportPublisherError("Published Report V2 WINNERS payload must contain only JSON objects");
  }
  const cfgRecord = record(cfg);
  if (!cfgRecord) throw new ReportPublisherError("Published Report V2 CFG payload must be a JSON object");
  const policyRecord = record(policy);
  if (!policyRecord) throw new ReportPublisherError("Published Report V2 POLICY_DECISION payload must be a JSON object");
  if (typeof generatedAt !== "string" || !generatedAt.trim()) {
    throw new ReportPublisherError("Published Report V2 GENERATED_AT payload must be a non-empty JSON string");
  }
  return { data, winners, cfg: cfgRecord, policy: policyRecord, generatedAt };
}

async function renderReportV2(
  data: unknown,
  winners: unknown,
  cfg: unknown,
  policy: unknown,
  generatedAt: string,
): Promise<string> {
  const templatePath = packagePaths.reportV2Template;
  if (!existsSync(templatePath)) throw new ReportPublisherError(`Missing Report V2 template at ${templatePath}`);
  let html = await readFile(templatePath, "utf8");
  for (const [marker, value] of Object.entries({
    "%%NOW%%": generatedAt,
    "%%DATA%%": inlineJson(data),
    "%%WINNERS%%": inlineJson(winners),
    "%%CFG%%": inlineJson(cfg),
    "%%POLICY%%": inlineJson(policy),
  })) html = replaceExactlyOnce(html, marker, value);
  return html;
}

function dedupeKey(row: JsonRecord): string {
  const runConfig = typeof row.run_config_id === "string" ? row.run_config_id : "";
  const workload = typeof row.workload_id === "string" ? row.workload_id : "";
  const identity = runConfig && workload ? `${runConfig}|${workload}` : String(row.label ?? "");
  const modelPath = typeof row.model_path === "string" ? row.model_path : "";
  return [row.model ?? "", row.variant ?? "", process.platform === "win32" ? modelPath.replace(/\//g, "\\").toLowerCase() : modelPath, identity].join("|");
}

async function readResultRows(runsDir: string): Promise<JsonRecord[]> {
  let names: string[];
  try { names = (await readdir(runsDir)).filter((name) => name.endsWith(".json")).sort(); }
  catch (error: unknown) {
    if (isNodeError(error, "ENOENT")) return [];
    throw error;
  }
  const rows: JsonRecord[] = [];
  for (const name of names) {
    const path = join(runsDir, name);
    let parsed: unknown;
    try { parsed = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")); }
    catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ReportPublisherError(`Malformed benchmark result '${name}': ${detail}`);
    }
    const row = record(parsed);
    if (!row) throw new ReportPublisherError(`Benchmark result '${name}' must contain a JSON object`);
    if (migrateLegacyResult(row)) await atomicWrite(path, `${JSON.stringify(row, null, 2)}\n`);
    rows.push(row);
  }
  return rows;
}

function dedupeResultRows(rows: ReadonlyArray<JsonRecord>): JsonRecord[] {
  const byKey = new Map<string, JsonRecord>();
  for (const row of rows) {
    const existing = byKey.get(dedupeKey(row));
    if (!existing || String(row.timestamp ?? "") > String(existing.timestamp ?? "")) byKey.set(dedupeKey(row), row);
  }
  return [...byKey.values()];
}

const REPORT_TELEMETRY_PHASES = new Set([
  "kv_fill",
  "latency_prompt",
  "latency_eval",
  "latency_reasoning",
  "latency_answer",
]);

const REPORT_TELEMETRY_FIELDS = [
  "elapsed_ms",
  "phase",
  "event_kind",
  "vram_total_mib",
  "vram_run_mib",
  "shared_mib",
  "ram_used_mib",
  "process_working_set_mib",
  "process_private_bytes_mib",
  "process_disk_read_mb_s",
  "server_tps",
  "rolling_tps",
  "delivery_gap_ms",
] as const;

function compressReportTelemetry(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  const samples = value.flatMap((candidate) => {
    const source = record(candidate);
    if (!source || !REPORT_TELEMETRY_PHASES.has(String(source.phase ?? ""))) return [];
    const compact: JsonRecord = {};
    for (const field of REPORT_TELEMETRY_FIELDS) compact[field] = source[field] ?? null;
    return [compact];
  });
  if (samples.length <= 240) return samples;
  const stride = Math.ceil(samples.length / 240);
  const compact = samples.filter((_, index) => index % stride === 0);
  const last = samples.at(-1)!;
  if (compact.length === 0 || compact.at(-1)?.elapsed_ms !== last.elapsed_ms) compact.push(last);
  return compact;
}

function compressReportRuns(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const run = record(candidate);
    if (!run) return [];
    return [{
      run_index: run.run_index ?? null,
      eval_tps: run.eval_tps ?? null,
      telemetry: compressReportTelemetry(run.telemetry),
    }];
  });
}

/**
 * Preserve the former report contract: historical rows keep aggregates only,
 * while one report session retains a bounded timeline for UI diagnostics.
 */
function compactRunsForReport(
  rows: ReadonlyArray<JsonRecord>,
  requestedSession: ReportSession,
): JsonRecord[] {
  const latestStartedAt = requestedSession.bench_session_started_at.trim()
    || rows
      .map((row) => stringField(row, "bench_session_started_at"))
      .filter(Boolean)
      .sort()
      .at(-1)
    || "";
  return rows.map((row) => {
    if (!("runs" in row)) return row;
    return {
      ...row,
      runs: latestStartedAt && stringField(row, "bench_session_started_at") === latestStartedAt
        ? compressReportRuns(row.runs)
        : [],
    };
  });
}

function stringField(row: JsonRecord, field: string): string {
  return typeof row[field] === "string" ? row[field].trim() : "";
}

/**
 * Layer 2 is a campaign-level decision: its candidate inventories can point
 * at several deep sessions. Keep exactly those referenced measurements for
 * the policy payload instead of attributing the decision to the newest stage.
 */
function layer2CandidateRows(
  rows: ReadonlyArray<JsonRecord>,
  input: GuidedLayer2PolicyInput,
): JsonRecord[] {
  const references = new Set<string>();
  const add = (value: unknown): void => {
    const row = record(value);
    if (!row) return;
    const id = stringField(row, "id");
    const sessionId = stringField(row, "bench_session_id");
    const startedAt = stringField(row, "bench_session_started_at");
    const runConfigId = stringField(row, "run_config_id");
    const workloadId = stringField(row, "workload_id");
    if (id && sessionId && startedAt && runConfigId && workloadId) {
      references.add([id, sessionId, startedAt, runConfigId, workloadId].join("\u001f"));
    }
  };
  for (const candidate of input.candidates) {
    add(candidate.baseline);
    for (const workload of Object.values(candidate.workloads ?? {})) add(workload);
  }
  return rows.filter((row) => references.has([
    stringField(row, "id"),
    stringField(row, "bench_session_id"),
    stringField(row, "bench_session_started_at"),
    stringField(row, "run_config_id"),
    stringField(row, "workload_id"),
  ].join("\u001f")));
}

function migrateLegacyResult(row: JsonRecord): boolean {
  let changed = false;
  if (row.model == null && "family" in row) { row.model = row.family; changed = true; }
  if (row.variant == null && "quant" in row) { row.variant = row.quant; changed = true; }
  if (row.series == null && typeof row.model === "string" && row.model) {
    const match = /^(.+?)-[A-Z]?\d+(\.\d+)?B(-A\d+B)?(-it|-Instruct)?$/.exec(row.model);
    row.series = match?.[1] ?? row.model;
    changed = true;
  }
  if (changed) { delete row.family; delete row.quant; }
  return changed;
}

async function atomicWrite(path: string, text: ArtifactContents, encoding: BufferEncoding = "utf8"): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temp, text, encoding);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/**
 * Re-render the already-published snapshot with the packaged Report V2
 * template. This intentionally preserves the five embedded payloads and
 * changes only GENERATED_AT; it does not read raw runs or rebuild policy.
 */
export async function refreshPublishedReportV2(
  options: RefreshPublishedReportV2Options,
): Promise<ReportPublication> {
  const reportV2Path = join(options.resultsDir, "current", "report-v2.html");
  const lockPath = join(options.resultsDir, "current", ".report-publication.lock");
  await mkdir(dirname(lockPath), { recursive: true });
  let lock;
  try {
    lock = await open(lockPath, "wx");
  } catch {
    throw new ReportPublisherError(`Another report publication is already in progress: ${lockPath}`);
  }
  try {
    let current: string;
    try {
      current = await readFile(reportV2Path, "utf8");
    } catch (error: unknown) {
      if (isNodeError(error, "ENOENT")) {
        throw new ReportPublisherError(`No published Report V2 exists at ${reportV2Path}`);
      }
      throw error;
    }
    const payloads = validatePublishedReportV2Payloads(current);
    const refreshed = await renderReportV2(
      payloads.data,
      payloads.winners,
      payloads.cfg,
      payloads.policy,
      formatNow(options.now ?? new Date()),
    );
    await atomicWrite(reportV2Path, refreshed);
    return {
      reportV2Path,
      recommendationPath: null,
      launcherPublication: "not-published",
    };
  } finally {
    await lock?.close();
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

interface LauncherArtifact { name: string; text: string; encoding: BufferEncoding; }
const GENERATED_LAUNCHER_NAMES = ["recommended.bat", "recommended.sh"] as const;

/**
 * Clear canonical report artifacts when Layer 2 input is malformed
 * or its policy cannot be built, so the workflow cannot expose stale output.
 */
export async function clearCanonicalLayer2ReportArtifacts(resultsDir: string): Promise<{
  removed: string[];
}> {
  const removed: string[] = [];
  for (const path of [
    join(resultsDir, "current", "recommendation.json"),
    join(resultsDir, "current", "report.html"),
    join(resultsDir, "current", "report-v2.html"),
  ]) {
    try {
      await rm(path, { force: true });
      removed.push(path);
    } catch { /* match the legacy best-effort invalid-input cleanup */ }
  }
  const batsDir = join(resultsDir, "current", "launchers");
  for (const name of GENERATED_LAUNCHER_NAMES) {
    await rm(join(batsDir, name), { force: true }).catch((error: unknown) => {
      if (!isNodeError(error, "ENOENT")) throw error;
    });
  }
  return { removed };
}

function validateGuidedLayer2PolicyInput(value: unknown): asserts value is GuidedLayer2PolicyInput {
  const input = record(value);
  if (!input) throw new ReportPublisherError("Guided Layer 2 policy input must be one JSON object.");
  for (const required of ["category", "constraints", "candidates"]) {
    if (!(required in input)) throw new ReportPublisherError(`Guided Layer 2 policy input is missing '${required}'.`);
  }
  if (input.category !== "best-balanced-model") {
    throw new ReportPublisherError("Guided Layer 2 policy input category must be 'best-balanced-model'.");
  }
}

async function publishCanonical(
  resultsRoot: string,
  files: ReadonlyArray<{ path: string; text: ArtifactContents; encoding?: BufferEncoding }>,
  launcher: LauncherArtifact | null,
  removedPaths: ReadonlyArray<string> = [],
): Promise<{ archivePath: string | null }> {
  const lockPath = join(dirname(files[0]!.path), ".report-publication.lock");
  await mkdir(dirname(lockPath), { recursive: true });
  let lock;
  try {
    lock = await open(lockPath, "wx");
  } catch {
    throw new ReportPublisherError(`Another report publication is already in progress: ${lockPath}`);
  }
  const backups = new Map<string, Buffer | null>();
  const batsDir = join(resultsRoot, "current", "launchers");
  const launcherPaths = GENERATED_LAUNCHER_NAMES.map((name) => join(batsDir, name));
  try {
    for (const file of [...files, ...removedPaths.map((path) => ({ path, text: "" })), ...launcherPaths.map((path) => ({ path, text: "" }))]) {
      try { backups.set(file.path, await readFile(file.path)); }
      catch (error: unknown) {
        if (isNodeError(error, "ENOENT")) backups.set(file.path, null);
        else throw error;
      }
    }
    for (const file of files) await atomicWrite(file.path, file.text, file.encoding);
    for (const path of removedPaths) await rm(path, { force: true });
    for (const launcherPath of launcherPaths) await rm(launcherPath, { force: true });
    if (launcher) {
      const launcherPath = join(batsDir, launcher.name);
      await atomicWrite(launcherPath, launcher.text, launcher.encoding);
      if (launcher.name.endsWith(".sh")) await chmod(launcherPath, 0o755).catch(() => undefined);
    }
  } catch (error) {
    for (const file of [...files, ...removedPaths.map((path) => ({ path }))]) {
      const previous = backups.get(file.path);
      try {
        if (previous === null) await rm(file.path, { force: true });
        else if (previous) await atomicWrite(file.path, previous);
      } catch { /* preserve the original publication error */ }
    }
    try {
      for (const path of launcherPaths) await rm(path, { force: true });
      for (const [path, previous] of backups) {
        if (!launcherPaths.includes(path) || previous === null) continue;
        await atomicWrite(path, previous);
      }
    } catch { /* preserve the original publication error */ }
    throw error;
  } finally {
    await lock?.close();
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
  return { archivePath: null };
}

function evidenceKey(row: JsonRecord): string {
  return [stringField(row, "id"), stringField(row, "bench_session_id"), stringField(row, "bench_session_started_at")].join("\u001f");
}

async function publishV2EvidenceBundle(
  archiveRoot: string,
  session: ReportSession,
  reportV2Path: string,
  recommendationPath: string,
  runsDir: string,
  referencedRows: ReadonlyArray<JsonRecord>,
): Promise<string> {
  await mkdir(archiveRoot, { recursive: true });
  const safeSession = (session.bench_session_id || "layer2").replace(/[^a-zA-Z0-9._-]/g, "_");
  let destination = join(archiveRoot, `v2-${safeSession}`);
  for (let suffix = 2; existsSync(destination); suffix++) destination = join(archiveRoot, `v2-${safeSession}-${suffix}`);
  const staging = `${destination}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const wanted = new Set(referencedRows.map(evidenceKey));
  const entries: Array<{ path: string; sha256: string; role: "report" | "decision" | "launcher" | "raw-result" }> = [];
  const addFile = async (source: string, relativePath: string, role: "report" | "decision" | "launcher" | "raw-result"): Promise<void> => {
    const output = join(staging, relativePath);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(source, output);
    entries.push({ path: relativePath.replaceAll("\\", "/"), sha256: createHash("sha256").update(await readFile(output)).digest("hex"), role });
  };
  try {
    await mkdir(join(staging, "evidence"), { recursive: true });
    await addFile(reportV2Path, "report-v2.html", "report");
    // The canonical recommendation is the V2 policy decision evidence.
    await addFile(recommendationPath, "recommendation.json", "decision");
    const launchersDir = join(dirname(recommendationPath), "launchers");
    for (const name of GENERATED_LAUNCHER_NAMES) {
      const launcherPath = join(launchersDir, name);
      if (existsSync(launcherPath)) await addFile(launcherPath, join("launchers", name), "launcher");
    }
    for (const name of (await readdir(runsDir)).filter((item) => item.endsWith(".json")).sort()) {
      const source = join(runsDir, name);
      const row = record(JSON.parse((await readFile(source, "utf8")).replace(/^\uFEFF/, "")));
      if (!row || !wanted.has(evidenceKey(row))) continue;
      await addFile(source, join("evidence", name), "raw-result");
    }
    const packageVersion = await readPackageVersion();
    await atomicWrite(join(staging, "manifest.json"), JSON.stringify({
      schema_version: 1,
      kind: "calibr-v2-evidence",
      created_at: new Date().toISOString(),
      app: { name: "calibr", package_version: packageVersion },
      session,
      run_identity: {
        run_ids: [...new Set(referencedRows.map((row) => stringField(row, "id")).filter(Boolean))].sort(),
        run_config_ids: [...new Set(referencedRows.map((row) => stringField(row, "run_config_id")).filter(Boolean))].sort(),
      },
      files: entries,
    }, null, 2) + "\n");
    await rename(staging, destination);
    return destination;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function readPackageVersion(): Promise<string> {
  const candidates = [join(packagePaths.root, "package.json"), join(dirname(packagePaths.root), "package.json")];
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version;
    } catch { /* packaged resources need not include package.json */ }
  }
  return process.env.npm_package_version || "unknown";
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error
    && (error as NodeJS.ErrnoException).code === code;
}

export async function publishReport(options: ReportPublisherOptions): Promise<ReportPublication> {
  const runsDir = join(options.resultsDir, "runs");
  if (options.guidedLayer2PolicyInput && options.guidedLayer2PolicyInputPath) {
    throw new ReportPublisherError("Pass guidedLayer2PolicyInput or guidedLayer2PolicyInputPath, not both.");
  }
  if (options.guidedDecisionOutputPath && (!options.guidedWinnerPolicyInput || options.guidedLayer2PolicyInput || options.guidedLayer2PolicyInputPath)) {
    throw new ReportPublisherError("guidedDecisionOutputPath requires guidedWinnerPolicyInput only.");
  }
  let guidedLayer2PolicyInput = options.guidedLayer2PolicyInput ?? null;
  try {
    if (options.guidedLayer2PolicyInputPath) {
      const parsed = JSON.parse((await readFile(options.guidedLayer2PolicyInputPath, "utf8")).replace(/^\uFEFF/, ""));
      validateGuidedLayer2PolicyInput(parsed);
      guidedLayer2PolicyInput = parsed as GuidedLayer2PolicyInput;
    }
    if (guidedLayer2PolicyInput) validateGuidedLayer2PolicyInput(guidedLayer2PolicyInput);
  } catch (error: unknown) {
    await clearCanonicalLayer2ReportArtifacts(options.resultsDir);
    if (options.guidedLayer2PolicyInputPath) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ReportPublisherError(`Invalid guided Layer 2 policy input: ${detail}`);
    }
    throw error;
  }
  const rawRows = await readResultRows(runsDir);
  if (rawRows.length === 0) throw new ReportPublisherError("No results. Run a benchmark first.");
  const reportRows = compactRunsForReport(rawRows, options.session);
  // Layer 2 inventories own their exact multi-session provenance. Do not
  // reduce them to the latest session merely because `report` was launched
  // after the final deep stage.
  const policyRows = guidedLayer2PolicyInput
    // Every embedded candidate points at one exact session measurement.
    // Session-free dedupe would collapse repeated validation of the same
    // config across sessions and invalidate that provenance.
    ? layer2CandidateRows(reportRows, guidedLayer2PolicyInput)
    : dedupeResultRows(reportRows.filter((row) => row.bench_session_id === options.session.bench_session_id
      && row.bench_session_started_at === options.session.bench_session_started_at));
  if (policyRows.length === 0) {
    throw new ReportPublisherError(guidedLayer2PolicyInput
      ? "Guided Layer 2 policy input references no matching result rows"
      : "Explicit report session has no matching result rows");
  }

  const hardware = record(options.cfg.hardware) ?? {};
  let sessionPayload;
  try {
    const payloadOptions = {
      action: "report-payload",
      cfg: options.cfg,
      vramTotalMib: numberValue(hardware.vram_total_mib),
      vramBudgetMib: numberValue(hardware.vram_budget_mib),
      vramDriverUsableMib: numberValue(hardware.vram_driver_usable_mib),
      vramBudgetSource: typeof hardware.vram_budget_source === "string" ? hardware.vram_budget_source : undefined,
      sharedConfirmMib: numberValue(record(options.cfg.wddm_detection)?.shared_delta_confirm_mib) || 500,
      recommendationCategory: options.recommendationCategory ?? undefined,
      evalFloorProfile: options.evalFloorProfile ?? undefined,
      recommendationSession: guidedLayer2PolicyInput
        ? { bench_session_id: "", bench_session_started_at: "", selection_mode: "guided-inventory" }
        : options.session,
    } as const;
    sessionPayload = handleResultCorePayload({
      ...payloadOptions,
      results: policyRows,
      guidedWinnerPolicyInput: options.guidedWinnerPolicyInput ?? null,
      guidedLayer2PolicyInput,
    });
    if (sessionPayload.ok !== true || !record(sessionPayload.result)) {
      throw new ReportPublisherError(typeof sessionPayload.error === "string" ? sessionPayload.error : "Could not build report payload");
    }
  } catch (error) {
    if (guidedLayer2PolicyInput !== null) await clearCanonicalLayer2ReportArtifacts(options.resultsDir);
    throw error;
  }
  const sessionReport = sessionPayload.result as JsonRecord;
  const policy = record(sessionReport.policyDecision) ?? {};
  if (options.guidedDecisionOutputPath) {
    const canonical = new Set([join(options.resultsDir, "current", "recommendation.json"), join(options.resultsDir, "current", "report-v2.html")].map((path) => resolve(path).toLowerCase()));
    const destination = resolve(options.guidedDecisionOutputPath);
    const batsRoot = resolve(options.resultsDir, "current", "launchers");
    const insideBats = relative(batsRoot, destination) !== "" && !relative(batsRoot, destination).startsWith(`..${sep}`) && relative(batsRoot, destination) !== "..";
    if (canonical.has(destination.toLowerCase()) || insideBats) {
      throw new ReportPublisherError("guidedDecisionOutputPath cannot replace a canonical report artifact or write inside the launcher directory.");
    }
    await atomicWrite(destination, JSON.stringify(policy));
    return { reportV2Path: null, recommendationPath: null, guidedDecisionPath: destination, launcherPublication: "not-published" };
  }
  const reportV2Rows = Array.isArray(sessionReport.reportV2Rows) ? sessionReport.reportV2Rows : sessionReport.rows;
  const reportV2Policy = record(sessionReport.reportV2PolicyDecision) ?? policy;
  const now = formatNow(options.now ?? new Date());
  const launcher = launcherForPolicy(policy, options.cfg, now, options.recommendationCategory, options.evalFloorProfile);
  const winners = launcher ? [{ model: launcher.model, winner_id: launcher.winnerId, bat: launcher.name }] : [];
  const reportV2Html = await renderReportV2(reportV2Rows, winners, sessionReport.cfg, reportV2Policy, now);
  const staleReportV1Path = join(options.resultsDir, "current", "report.html");
  const reportV2Path = join(options.resultsDir, "current", "report-v2.html");
  const recommendationPath = join(options.resultsDir, "current", "recommendation.json");
  const publication = await publishCanonical(options.resultsDir, [
    { path: reportV2Path, text: reportV2Html },
    { path: recommendationPath, text: JSON.stringify(policy) },
  ], launcher ? { name: launcher.name, text: launcher.text, encoding: launcher.encoding } : null, [staleReportV1Path]);
  let archivePath = publication.archivePath;
  const archiveDir = resolveArchiveDir(options.archiveDir ? { archive_dir: options.archiveDir } : options.cfg);
  if (archiveDir) {
    try { archivePath = await publishV2EvidenceBundle(archiveDir, options.session, reportV2Path, recommendationPath, runsDir, policyRows); }
    catch (error: unknown) { console.warn(`Warning: V2 evidence archive was not published: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { reportV2Path, recommendationPath, archivePath, launcherPublication: launcher ? "published" : "not-published" };
}

function launcherForPolicy(policy: JsonRecord, cfg: JsonRecord, now: string, requestedCategory?: string | null, requestedFloor?: string | null): { name: string; text: string; model: string; winnerId: unknown; encoding: BufferEncoding } | null {
  const frontier = Array.isArray(policy.balancedFrontier) ? policy.balancedFrontier : [];
  const winner = record(record(policy.winner)?.candidate)?.baseline;
  const row = record(winner);
  if (policy.status !== "winner" || frontier.length > 1 || !row || typeof row.model_path !== "string" || !existsSync(row.model_path)) return null;
  const pairs = String(row.extra_args ?? "").match(/(--\S+)(?:\s+("[^"]*"|[^-\s]\S*))?/g) ?? [];
  const exe = String(cfg.llama_server_exe ?? "");
  const model = String(row.model ?? "");
  const category = typeof policy.category === "string" ? policy.category : (requestedCategory ?? "");
  const constraints = record(policy.constraints);
  const evalFloorProfile = typeof constraints?.evalFloorProfile === "string" ? constraints.evalFloorProfile : (requestedFloor ?? "");
  const bench = `prompt=${String(row.prompt_tps ?? "")} t/s, eval=${String(row.eval_tps ?? "")} t/s, VRAM peak=${String(row.vram_peak_mib ?? "")} MiB`;
  const lines = process.platform === "win32"
    ? ["@echo off", `REM Auto-generated by calibr on ${now}`, `REM Model: ${model}`, `REM Bench: ${bench}`, `REM Test ID: ${String(row.id ?? "")}`, `REM Recommendation: ${category}; eval floor profile: ${evalFloorProfile}`, `REM Policy: canonical TypeScript decision; status=${String(policy.status ?? "")}`, "", `\"${exe}\" ^`, `    -m \"${row.model_path}\" ^`]
    : ["#!/usr/bin/env bash", `# Auto-generated by calibr on ${now}`, `# Model: ${model}`, `# Bench: ${bench}`, `# Test ID: ${String(row.id ?? "")}`, `# Recommendation: ${category}; eval floor profile: ${evalFloorProfile}`, `# Policy: canonical TypeScript decision; status=${String(policy.status ?? "")}`, "", `exec \"${exe}\" \\`, `    -m \"${row.model_path}\" \\`];
  if (row.mmproj_path) lines.push(process.platform === "win32" ? `    --mmproj \"${row.mmproj_path}\" ^` : `    --mmproj \"${row.mmproj_path}\" \\`);
  for (const pair of pairs) lines.push(process.platform === "win32" ? `    ${pair} ^` : `    ${pair} \\`);
  lines.push("    --metrics");
  return { name: process.platform === "win32" ? "recommended.bat" : "recommended.sh", text: `${lines.join(process.platform === "win32" ? "\r\n" : "\n")}\n`, model, winnerId: row.id, encoding: process.platform === "win32" ? "ascii" : "utf8" };
}
