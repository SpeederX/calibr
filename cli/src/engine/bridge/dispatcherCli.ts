// Single versioned PS<->Node bridge entrypoint. Replaces the hand-rolled
// cli/src/engine/**/*Cli.ts wrappers with one dispatcher keyed by an
// "<area>.<action>" op name. See
// calibr-casebook/plans/2026-07-21-ps-node-bridge-contract.md for the
// contract this file implements. This is a pure consolidation of transport
// plumbing: it must not change workload construction, formulas, metric
// semantics, or fallback behavior of the modules it wraps.
//
// Request  - temp file (UTF-8, no BOM), invoked as
//   node dispatcherCli.js --json-file <path> [--result-file <path>]
//   { "bridge": 1, "op": "<area>.<action>", "payload": {} }
//
// Response - single JSON line on stdout, or written to --result-file when
// given (long-running ops keep their own file-based side protocols, e.g.
// eventFile/statusFile/stopFile, passed inside payload as today):
//   { "bridge": 1, "ok": true, "result": {} }
//   { "bridge": 1, "ok": false, "error": { "code": "...", "message": "..." } }
//
// Exit codes: 0 whenever a response envelope was written (including
// ok:false); 2 only when the dispatcher fails before it can emit one.
// stderr is strictly reserved for logs - no op handler may write to stdout.

import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  BridgePayloadError,
  type BridgeErrorCode,
  type BridgeFailure,
  type BridgeRequest,
  type BridgeResponse,
  type BridgeSuccess,
} from "./contract.js";
import { registry } from "./registry.js";

// Thrown internally while building the request envelope (usage errors,
// unreadable/unparsable/malformed --json-file). Mapped to "bad-envelope".
class EnvelopeError extends Error {}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function argumentValue(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  return index >= 0 ? (argv[index + 1] ?? "") : "";
}

function isRequestShape(value: unknown): value is BridgeRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.bridge === 1
    && typeof record.op === "string"
    && record.op.length > 0
    && "payload" in record;
}

async function readEnvelope(argv: string[]): Promise<BridgeRequest> {
  const jsonFile = argumentValue(argv, "--json-file");
  if (!jsonFile) {
    throw new EnvelopeError("usage: dispatcherCli --json-file <path> [--result-file <path>]");
  }
  let text: string;
  try {
    text = await readFile(jsonFile, "utf8");
  } catch (error) {
    throw new EnvelopeError(`could not read payload file: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EnvelopeError("invalid payload json");
  }
  if (!isRequestShape(parsed)) {
    throw new EnvelopeError('payload must be { "bridge": 1, "op": string, "payload": ... }');
  }
  return parsed;
}

function success(result: unknown): BridgeSuccess {
  return { bridge: 1, ok: true, result };
}

function failure(code: BridgeErrorCode, message: string): BridgeFailure {
  return { bridge: 1, ok: false, error: { code, message } };
}

export async function dispatch(request: BridgeRequest): Promise<BridgeResponse> {
  const handler = registry[request.op];
  if (!handler) {
    return failure("unknown-op", `unknown op: ${request.op}`);
  }
  try {
    const result = await handler(request.payload);
    return success(result);
  } catch (error) {
    if (error instanceof BridgePayloadError) {
      return failure("bad-payload", error.message);
    }
    return failure("internal", errorMessage(error));
  }
}

async function handleRequest(argv: string[]): Promise<BridgeResponse> {
  try {
    const request = await readEnvelope(argv);
    return await dispatch(request);
  } catch (error) {
    return failure("bad-envelope", errorMessage(error));
  }
}

async function writeResponse(response: BridgeResponse, resultFile: string): Promise<void> {
  const text = JSON.stringify(response);
  if (resultFile) {
    await writeFile(resultFile, text, "utf8");
  } else {
    process.stdout.write(`${text}\n`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const resultFile = argumentValue(argv, "--result-file");
  const response = await handleRequest(argv);
  try {
    await writeResponse(response, resultFile);
  } catch (error) {
    process.stderr.write(`dispatcherCli: failed to write response: ${errorMessage(error)}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
