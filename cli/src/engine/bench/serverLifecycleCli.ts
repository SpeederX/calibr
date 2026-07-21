import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  superviseServer,
  type ServerLifecyclePayload,
  type ServerLifecycleStatus,
} from "./serverLifecycle.js";

const USAGE = "usage: serverLifecycleCli --json-file <path>";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(message: string): ServerLifecycleStatus {
  return {
    state: "error",
    supervisorPid: process.pid,
    serverPid: null,
    startedAt: new Date().toISOString(),
    loadMs: null,
    exitCode: null,
    error: message,
  };
}

function writeResult(result: ServerLifecycleStatus): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function argumentValue(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  return index >= 0 ? (argv[index + 1] ?? "") : "";
}

async function main(): Promise<void> {
  const path = argumentValue(process.argv.slice(2), "--json-file");
  if (!path) {
    writeResult(failure(USAGE));
    process.exitCode = 2;
    return;
  }

  let payload: ServerLifecyclePayload;
  try {
    payload = JSON.parse(
      await readFile(path, "utf8"),
    ) as ServerLifecyclePayload;
  } catch (error) {
    writeResult(failure(errorMessage(error)));
    process.exitCode = 2;
    return;
  }

  const result = await superviseServer(payload);
  writeResult(result);
  if (result.state === "error") process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void main();
}
