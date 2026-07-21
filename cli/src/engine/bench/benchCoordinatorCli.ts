import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  runBenchCoordinator,
  stopActiveBenchServers,
  type BenchCoordinatorOutput,
  type BenchCoordinatorPayload,
} from "./benchCoordinator.js";
import { METRIC_SCHEMA_VERSION } from "../results/resultCore.js";

const USAGE =
  "usage: benchCoordinatorCli --json-file <payload> --result-file <result>";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(error: string): BenchCoordinatorOutput {
  return {
    ok: false,
    result: {
      ok: false,
      error,
      metric_schema_version: METRIC_SCHEMA_VERSION,
      model_storage: "not-measured",
      paging_state: "not-measured",
      storage_diagnostic_reason:
        "No successful measured run is available for storage diagnostics.",
      process_virtual_headroom_gap_mib: null,
    },
    runs: [],
    attempts: [],
    error,
  };
}

function argumentValue(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  return index >= 0 ? (argv[index + 1] ?? "") : "";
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
  const payloadPath = argumentValue(argv, "--json-file");
  const resultPath = argumentValue(argv, "--result-file");

  if (!payloadPath || !resultPath) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  let writePromise: Promise<void> | null = null;
  let shuttingDown = false;
  let parentTimer: NodeJS.Timeout | null = null;

  const writeOutputOnce = (output: BenchCoordinatorOutput): Promise<void> => {
    writePromise ??= writeFile(resultPath, JSON.stringify(output), "utf8");
    return writePromise;
  };

  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (parentTimer) clearInterval(parentTimer);
    stopActiveBenchServers();

    void writeOutputOnce(failure(reason))
      .catch((error) => {
        process.stderr.write(
          `failed to write bench coordinator shutdown result: ${errorMessage(error)}\n`,
        );
      })
      .finally(() => {
        process.exit(130);
      });
  };

  process.once("SIGINT", () =>
    shutdown("bench coordinator interrupted by SIGINT"),
  );
  process.once("SIGTERM", () =>
    shutdown("bench coordinator interrupted by SIGTERM"),
  );

  let output: BenchCoordinatorOutput;
  try {
    const payload = JSON.parse(
      await readFile(payloadPath, "utf8"),
    ) as BenchCoordinatorPayload;
    const parentPid = Number(payload.parentPid);

    if (Number.isFinite(parentPid) && parentPid > 0) {
      parentTimer = setInterval(() => {
        if (!isProcessAlive(parentPid)) {
          shutdown(`bench coordinator parent process ${parentPid} exited`);
        }
      }, 1_000);
      parentTimer.unref?.();
    }

    output = await runBenchCoordinator(payload);
  } catch (error) {
    output = failure(errorMessage(error));
  } finally {
    if (parentTimer) clearInterval(parentTimer);
  }

  await writeOutputOnce(output);
  if (!output.ok) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void main();
}
