// Action-trace logging: a JSONL event stream (for tooling) plus a padded
// human-readable log, both under CALIBR_LOGS_DIR. Every CLI flow calls
// traceAction() as it makes decisions; nothing else in the app depends on
// these internals beyond the three exported functions.
import { appendFileSync, mkdirSync } from "node:fs";
import {
  CALIBR_ACTION_TRACE,
  CALIBR_ACTION_TRACE_LOG,
  CALIBR_CACHE_DIR,
  CALIBR_LOGS_DIR,
  CALIBR_ROOT,
  CALIBR_STATE_DIR,
  CALIBR_TRACE_SESSION_ID,
  runtimePaths,
} from "../bootstrap/paths.js";

export type TraceStatus = "started" | "selected" | "completed" | "failed" | "cancelled" | "skipped";

export interface TraceContext {
  flow: string;
  action: string;
  message?: string;
  details?: Record<string, unknown>;
}

export interface TraceEvent extends TraceContext {
  status: TraceStatus;
  source?: "cli" | "engine";
  details?: Record<string, unknown>;
}

function replaceAllLiteral(value: string, search: string, replacement: string): string {
  if (!search) return value;
  return value.split(search).join(replacement);
}

function redactTraceString(value: string): string {
  let out = value;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  const appData = process.env.APPDATA || "";
  const replacements: Array<[string, string]> = [
    [CALIBR_STATE_DIR, "<CALIBR_STATE_DIR>"],
    [CALIBR_CACHE_DIR, "<CALIBR_CACHE_DIR>"],
    [runtimePaths.results, "<CALIBR_RESULTS_DIR>"],
    [CALIBR_LOGS_DIR, "<CALIBR_LOG_DIR>"],
    [CALIBR_ROOT, "<CALIBR_ROOT>"],
    [home, process.platform === "win32" ? "%USERPROFILE%" : "$HOME"],
    [localAppData, "%LOCALAPPDATA%"],
    [appData, "%APPDATA%"],
  ];
  for (const [needle, label] of replacements.sort((a, b) => b[0].length - a[0].length)) {
    if (!needle) continue;
    out = replaceAllLiteral(out, needle, label);
    if (process.platform === "win32") out = replaceAllLiteral(out, needle.replace(/\\/g, "/"), label);
  }
  return out;
}

function sanitizeTraceValue(value: unknown): unknown {
  if (typeof value === "string") return redactTraceString(value);
  if (Array.isArray(value)) return value.map(sanitizeTraceValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeTraceValue(item);
    }
    return out;
  }
  return value;
}

function detailsToText(details: Record<string, unknown>): string {
  const parts = Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      const rendered = typeof value === "object" ? JSON.stringify(value) : String(value);
      return `${key}=${rendered}`;
    });
  return parts.join(", ");
}

function appendHumanTraceLine(event: {
  ts: string;
  source: string;
  sessionId: string;
  flow: string;
  action: string;
  status: string;
  message: string;
  details: Record<string, unknown>;
}): void {
  const time = event.ts.slice(11, 19);
  const row = [
    time.padEnd(10),
    event.source.padEnd(8).slice(0, 8),
    event.flow.padEnd(22).slice(0, 22),
    event.action.padEnd(30).slice(0, 30),
    event.status.padEnd(10).slice(0, 10),
    (detailsToText(event.details) || event.message),
  ].join(" | ");
  appendFileSync(CALIBR_ACTION_TRACE_LOG, row + "\n", "utf8");
}

export function traceSessionStart(): void {
  try {
    mkdirSync(CALIBR_LOGS_DIR, { recursive: true });
    const now = new Date().toISOString();
    const line = "=".repeat(110);
    const header = [
      "",
      line,
      `SESSION ${CALIBR_TRACE_SESSION_ID} | ${now} | ${process.platform}`,
      line,
      "TIME       | SOURCE   | FLOW                   | ACTION                         | STATUS     | DETAILS",
      "-".repeat(110),
    ].join("\n");
    appendFileSync(CALIBR_ACTION_TRACE_LOG, header + "\n", "utf8");
    traceAction({
      flow: "session",
      action: "start",
      status: "started",
      message: "session > start",
      details: {
        sessionId: CALIBR_TRACE_SESSION_ID,
        platform: process.platform,
        stateDir: CALIBR_STATE_DIR,
        cacheDir: CALIBR_CACHE_DIR,
        resultsDir: runtimePaths.results,
        logDir: CALIBR_LOGS_DIR,
      },
    });
  } catch {
    // Trace logging must never break app startup.
  }
}

export function traceSessionEnd(reason = "user exit"): void {
  traceAction({
    flow: "session",
    action: "end",
    status: "completed",
    message: "session > end",
    details: { sessionId: CALIBR_TRACE_SESSION_ID, reason },
  });
}

export function traceAction(event: TraceEvent): void {
  try {
    mkdirSync(CALIBR_LOGS_DIR, { recursive: true });
    const details = sanitizeTraceValue(event.details ?? {}) as Record<string, unknown>;
    const line = {
      ts: new Date().toISOString(),
      source: event.source ?? "cli",
      sessionId: CALIBR_TRACE_SESSION_ID,
      flow: event.flow,
      action: event.action,
      status: event.status,
      message: redactTraceString(event.message ?? `${event.flow} > ${event.action} ${event.status}`),
      details,
    };
    appendFileSync(CALIBR_ACTION_TRACE, JSON.stringify(line) + "\n", "utf8");
    appendHumanTraceLine(line);
  } catch {
    // Trace logging must never break the app path it is trying to observe.
  }
}
