import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  runBenchCoordinator,
  stopActiveBenchServers,
  type BenchCoordinatorOutput,
  type BenchCoordinatorPayload,
} from "./benchCoordinator.js";
import { METRIC_SCHEMA_VERSION } from "../results/resultCore.js";

function failure(error: string): BenchCoordinatorOutput {
  return {
    ok: false,
    result: {
      ok: false,
      error,
      metric_schema_version: METRIC_SCHEMA_VERSION,
      model_storage: "not-measured",
      paging_state: "not-measured",
      storage_diagnostic_reason: "No successful measured run is available for storage diagnostics.",
      process_virtual_headroom_gap_mib: null,
    },
    runs: [],
    attempts: [],
    error,
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const payloadIndex = argv.indexOf("--json-file");
  const resultIndex = argv.indexOf("--result-file");
  const payloadPath = payloadIndex >= 0 ? argv[payloadIndex + 1] ?? "" : "";
  const resultPath = resultIndex >= 0 ? argv[resultIndex + 1] ?? "" : "";
  if (!payloadPath || !resultPath) {
    process.stderr.write("usage: benchCoordinatorCli --json-file <payload> --result-file <result>\n");
    process.exitCode = 2;
    return;
  }

  let wroteResult = false;
  let shuttingDown = false;
  let parentTimer: NodeJS.Timeout | null = null;
  const writeOutputOnce = async (output: BenchCoordinatorOutput): Promise<void> => {
    if (wroteResult) return;
    wroteResult = true;
    await writeFile(resultPath, JSON.stringify(output), "utf8");
  };
  const shutdown = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (parentTimer) clearInterval(parentTimer);
    stopActiveBenchServers();
    void writeOutputOnce(failure(reason))
      .catch((error) => {
        process.stderr.write(`failed to write bench coordinator shutdown result: ${error instanceof Error ? error.message : String(error)}\n`);
      })
      .finally(() => {
        process.exit(130);
      });
  };
  process.once("SIGINT", () => shutdown("bench coordinator interrupted by SIGINT"));
  process.once("SIGTERM", () => shutdown("bench coordinator interrupted by SIGTERM"));

  let output: BenchCoordinatorOutput;
  try {
    const payload = JSON.parse(await readFile(payloadPath, "utf8")) as BenchCoordinatorPayload;
    const parentPid = Number(payload.parentPid);
    if (Number.isFinite(parentPid) && parentPid > 0) {
      parentTimer = setInterval(() => {
        if (!isProcessAlive(parentPid)) shutdown(`bench coordinator parent process ${parentPid} exited`);
      }, 1000);
      parentTimer.unref?.();
    }
    output = await runBenchCoordinator(payload);
  } catch (error) {
    output = failure(error instanceof Error ? error.message : String(error));
  } finally {
    if (parentTimer) clearInterval(parentTimer);
  }
  await writeOutputOnce(output);
  if (!output.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
