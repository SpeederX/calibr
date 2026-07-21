import { pathToFileURL } from "node:url";
import { startMetricPoller } from "./metricsPoller.js";

interface Args {
  pid: number;
  outFile: string;
  intervalMs: number;
}

const USAGE =
  "usage: metricsPollerCli --pid <pid> --out-file <path> [--interval-ms 150]";

function argumentValue(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  return index >= 0 ? (argv[index + 1] ?? "") : "";
}

function parseArgs(argv: string[]): Args {
  return {
    pid: Number(argumentValue(argv, "--pid")),
    outFile: argumentValue(argv, "--out-file"),
    intervalMs: Number(argumentValue(argv, "--interval-ms") || 150),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (
    !Number.isInteger(args.pid) ||
    args.pid <= 0 ||
    !args.outFile ||
    !Number.isFinite(args.intervalMs) ||
    args.intervalMs <= 0
  ) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  const stop = startMetricPoller(args);
  const shutdown = (): void => {
    stop();
    process.exitCode = 0;
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void main();
}
