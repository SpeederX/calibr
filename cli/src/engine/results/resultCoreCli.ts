import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { pathToFileURL } from "node:url";
import {
  aggregateBenchResult,
  buildReportRows,
  deriveResultFields,
  finalizeBenchRun,
  getFailureReason,
  runStats,
} from "./resultCore.js";

type ResultCoreAction = "aggregate" | "finalize-run" | "derive" | "failure" | "run-stats" | "report-fields" | "report-payload";

interface ResultCorePayload {
  action: ResultCoreAction;
  item?: unknown;
  cfg?: unknown;
  runs?: unknown;
  run?: unknown;
  stderr?: string;
  result?: Record<string, unknown>;
  results?: Array<Record<string, unknown>>;
  vramTotalMib?: number;
  vramBudgetMib?: number;
  vramDriverUsableMib?: number;
  vramBudgetSource?: string;
  sharedConfirmMib?: number;
  sharedMinorUpperMib?: number;
  sharedPressureUpperMib?: number;
  session?: unknown;
}

function failure(error: string): Record<string, unknown> {
  return { ok: false, error };
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

async function readPayload(): Promise<string> {
  const argv = process.argv.slice(2);
  const jsonIdx = argv.indexOf("--json");
  const jsonFileIdx = argv.indexOf("--json-file");
  if (jsonIdx >= 0) return argv[jsonIdx + 1] ?? "";
  if (jsonFileIdx >= 0) return readFile(argv[jsonFileIdx + 1] ?? "", "utf8");
  return readStdin();
}

function handle(payload: ResultCorePayload): Record<string, unknown> {
  if (payload.action === "aggregate") {
    if (!payload.item || !payload.cfg || !Array.isArray(payload.runs)) {
      return failure("aggregate requires item, cfg, and runs[]");
    }
    return {
      ok: true,
      result: aggregateBenchResult({
        item: payload.item as never,
        cfg: payload.cfg as never,
        runs: payload.runs as never,
        session: payload.session as never,
      }),
    };
  }
  if (payload.action === "finalize-run") {
    if (!payload.run || !payload.cfg || typeof payload.stderr !== "string") {
      return failure("finalize-run requires run, cfg, and stderr");
    }
    return {
      ok: true,
      result: finalizeBenchRun({
        run: payload.run as never,
        cfg: payload.cfg as never,
        stderr: payload.stderr,
      }),
    };
  }
  if (payload.action === "derive") {
    if (!payload.result) return failure("derive requires result");
    return {
      ok: true,
      result: deriveResultFields(payload.result, payload.vramTotalMib ?? 0, {
        vramBudgetMib: positiveNumber(payload.vramBudgetMib) ?? positiveNumber(payload.vramDriverUsableMib),
      }),
    };
  }
  if (payload.action === "failure") {
    if (!payload.result) return failure("failure requires result");
    return {
      ok: true,
      result: getFailureReason(payload.result, payload.sharedConfirmMib ?? 500),
    };
  }
  if (payload.action === "run-stats") {
    if (!payload.result) return failure("run-stats requires result");
    return {
      ok: true,
      result: runStats(payload.result),
    };
  }
  if (payload.action === "report-fields") {
    if (!Array.isArray(payload.results)) return failure("report-fields requires results[]");
    return {
      ok: true,
      result: buildReportRows(payload.results, payload.vramTotalMib ?? 0, {
        vramBudgetMib: positiveNumber(payload.vramBudgetMib),
        vramDriverUsableMib: positiveNumber(payload.vramDriverUsableMib),
        vramBudgetSource: typeof payload.vramBudgetSource === "string" ? payload.vramBudgetSource : null,
        sharedThresholdMib: positiveNumber(payload.sharedConfirmMib),
        sharedMinorUpperMib: positiveNumber(payload.sharedMinorUpperMib),
        sharedPressureUpperMib: positiveNumber(payload.sharedPressureUpperMib),
      }),
    };
  }
  if (payload.action === "report-payload") {
    if (!Array.isArray(payload.results) || !payload.cfg || typeof payload.cfg !== "object") {
      return failure("report-payload requires results[] and cfg");
    }
    const cfg = structuredClone(payload.cfg as Record<string, unknown>);
    const hardware = cfg.hardware && typeof cfg.hardware === "object"
      ? cfg.hardware as Record<string, unknown>
      : {};
    hardware.system_ram_total_mib = Math.round(totalmem() / 1024 / 1024);
    cfg.hardware = hardware;
    return {
      ok: true,
      result: {
        rows: buildReportRows(payload.results, payload.vramTotalMib ?? 0, {
          vramBudgetMib: positiveNumber(payload.vramBudgetMib) ?? positiveNumber(hardware.vram_budget_mib),
          vramDriverUsableMib: positiveNumber(payload.vramDriverUsableMib) ?? positiveNumber(hardware.vram_driver_usable_mib),
          vramBudgetSource: typeof payload.vramBudgetSource === "string"
            ? payload.vramBudgetSource
            : typeof hardware.vram_budget_source === "string" ? hardware.vram_budget_source : null,
          sharedThresholdMib: positiveNumber(payload.sharedConfirmMib) ?? positiveNumber((cfg.wddm_detection as Record<string, unknown> | undefined)?.shared_delta_confirm_mib),
          sharedMinorUpperMib: positiveNumber(payload.sharedMinorUpperMib) ?? positiveNumber((cfg.wddm_detection as Record<string, unknown> | undefined)?.shared_minor_upper_mib),
          sharedPressureUpperMib: positiveNumber(payload.sharedPressureUpperMib) ?? positiveNumber((cfg.wddm_detection as Record<string, unknown> | undefined)?.shared_pressure_upper_mib),
        }),
        cfg,
      },
    };
  }
  return failure(`unknown action: ${String(payload.action)}`);
}

async function main(): Promise<void> {
  let raw = "";
  try {
    raw = await readPayload();
  } catch (error) {
    process.stdout.write(JSON.stringify(failure(`could not read payload: ${error instanceof Error ? error.message : String(error)}`)) + "\n");
    return;
  }

  let payload: ResultCorePayload;
  try {
    payload = JSON.parse(raw) as ResultCorePayload;
  } catch {
    process.stdout.write(JSON.stringify(failure("invalid payload json")) + "\n");
    return;
  }

  try {
    process.stdout.write(JSON.stringify(handle(payload)) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify(failure(error instanceof Error ? error.message : String(error))) + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
