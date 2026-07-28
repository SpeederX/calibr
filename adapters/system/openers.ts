// Launching external viewers: the OS browser (report/help URLs), the
// system file opener (benchmark log files/folder), plus reading the
// benchmark run logs themselves.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { CALIBR_LOGS_DIR, CALIBR_REPORT, CALIBR_REPORT_V2 } from "../../engine/bootstrap/paths.js";
import { traceAction } from "../../engine/logging/trace.js";
import { hasCommand } from "../../engine/diagnostics/doctor.js";

/**
 * Pick a command that opens `target` (a local file path or a URL) in a web
 * browser. On Linux we deliberately prefer real browser launchers
 * (`$BROWSER`, x-www-browser, sensible-browser) over `xdg-open`: xdg-open
 * dispatches a local .html by its text/html MIME association, which a
 * non-browser app can hijack (seen in the wild: a password manager grabbing
 * text/html, so the report opened there instead of Firefox). Browser
 * launchers and Windows `start` / macOS `open` use the browser association.
 */
function browserOpener(target: string): [string, string[]] {
  if (process.platform === "win32") return ["cmd", ["/c", "start", "", target]];
  if (process.platform === "darwin") return ["open", [target]];
  const envBrowser = process.env.BROWSER?.trim();
  if (envBrowser) return [envBrowser, [target]];
  for (const c of ["x-www-browser", "sensible-browser"]) {
    if (hasCommand(c)) return [c, [target]];
  }
  return ["xdg-open", [target]];
}

function launchDetached(cmd: string, args: string[]): boolean {
  try {
    const child = spawn(cmd, args, { windowsHide: true, detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function systemOpener(target: string): [string, string[]] {
  if (process.platform === "win32") return ["cmd", ["/c", "start", "", target]];
  if (process.platform === "darwin") return ["open", [target]];
  return ["xdg-open", [target]];
}

export interface BenchmarkLog {
  name: string;
  path: string;
  configId: string | null;
  kind: "config" | "campaign";
  sizeBytes: number;
  modifiedAt: string;
  runCount: number;
}

export function listBenchmarkLogs(): BenchmarkLog[] {
  if (!existsSync(CALIBR_LOGS_DIR)) return [];
  return readdirSync(CALIBR_LOGS_DIR)
    .filter((name) => name.endsWith(".log") && !name.startsWith("action-trace."))
    .map((name): BenchmarkLog | null => {
      const path = join(CALIBR_LOGS_DIR, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile()) return null;
        const content = readFileSync(path, "utf8");
        const runCount = [...content.matchAll(/^===== RUN \d+ =====$/gm)].length;
        const isCampaign = /\.out\.log$/i.test(name);
        return {
          name,
          path,
          configId: isCampaign ? null : name.replace(/\.log$/i, ""),
          kind: isCampaign ? "campaign" : "config",
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          runCount,
        };
      } catch {
        return null;
      }
    })
    .filter((entry): entry is BenchmarkLog => entry !== null)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

export function readBenchmarkLogTail(path: string, maxLines = 40): string[] {
  const absolute = resolve(path);
  const logsRoot = resolve(CALIBR_LOGS_DIR);
  if (absolute !== logsRoot && !absolute.startsWith(`${logsRoot}${process.platform === "win32" ? "\\" : "/"}`)) {
    return [];
  }
  try {
    return readFileSync(absolute, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-Math.max(1, maxLines));
  } catch {
    return [];
  }
}

export function openBenchmarkLog(path: string): boolean {
  if (!existsSync(path)) return false;
  const [cmd, args] = systemOpener(path);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "results",
    action: "open benchmark log",
    status: ok ? "completed" : "failed",
    message: `results > benchmark run logs > open ${ok ? "launched" : "failed"}`,
    details: { log: path },
  });
  return ok;
}

export function openBenchmarkLogsFolder(): boolean {
  mkdirSync(CALIBR_LOGS_DIR, { recursive: true });
  const [cmd, args] = systemOpener(CALIBR_LOGS_DIR);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "results",
    action: "open benchmark logs folder",
    status: ok ? "completed" : "failed",
    message: `results > benchmark run logs > open folder ${ok ? "launched" : "failed"}`,
    details: { folder: CALIBR_LOGS_DIR },
  });
  return ok;
}

/** Open a URL in the OS default browser. */
export function openUrl(url: string): void {
  const [cmd, args] = browserOpener(url);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "help",
    action: "open url",
    status: ok ? "completed" : "failed",
    message: `help > open url ${ok ? "launched" : "failed"}`,
    details: { url, command: cmd },
  });
}

/**
 * Open the generated HTML report with the OS default browser.
 * Returns true if the report exists and the open command was launched,
 * false if the report has not been generated yet.
 */
export function openReport(): boolean {
  const report = preferredReportPath();
  if (!report) {
    traceAction({
      flow: "results",
      action: "open report",
      status: "failed",
      message: "results > open report failed: no generated report is available",
      details: { preferred: CALIBR_REPORT_V2, fallback: CALIBR_REPORT },
    });
    return false;
  }
  const [cmd, args] = browserOpener(report);
  const ok = launchDetached(cmd, args);
  traceAction({
    flow: "results",
    action: "open report",
    status: ok ? "completed" : "failed",
    message: `results > open report ${ok ? "launched" : "failed"}`,
    details: { report, command: cmd, args },
  });
  return ok;
}

export function preferredReportPath(): string | null {
  if (existsSync(CALIBR_REPORT_V2)) return CALIBR_REPORT_V2;
  if (existsSync(CALIBR_REPORT)) return CALIBR_REPORT;
  return null;
}
