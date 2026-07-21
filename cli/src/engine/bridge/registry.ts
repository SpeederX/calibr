// Op registry for the PS<->Node bridge dispatcher (dispatcherCli.ts). Each
// entry is a mechanical absorption of one former cli/src/engine/**/*Cli.ts
// wrapper's entrypoint logic - see the plan's op-registry table. Handlers
// call straight into the existing wrapped modules (resultCore.ts,
// winnerPolicy.ts, benchCoordinator.ts, ggufMetadata.ts, ...); their
// internals are never modified here.
import { BridgePayloadError, type OpHandler } from "./contract.js";
import { readGgufHeaderMetadata, type GgufHeaderMetadata } from "../discover/ggufMetadata.js";
import { resultOpsRegistry } from "./resultOps.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// gguf.metadata <- ggufMetadataCli: two payload shapes, mirroring the old
// --path / --paths-file CLI flags.
//   { path: "<file>" }        -> that file's header metadata
//   { paths: ["<file>", ...] } -> { "<path>": metadata, ... }
// readGgufHeaderMetadata never throws - it returns empty metadata on error -
// so this always resolves.
async function ggufMetadataOp(payload: unknown): Promise<unknown> {
  if (!isRecord(payload)) {
    throw new BridgePayloadError("gguf.metadata requires an object payload");
  }
  if (typeof payload.path === "string" && payload.path) {
    return readGgufHeaderMetadata(payload.path);
  }
  if (Array.isArray(payload.paths)) {
    const paths = payload.paths.filter((p): p is string => typeof p === "string" && p.length > 0);
    const out: Record<string, GgufHeaderMetadata> = {};
    for (const p of paths) out[p] = await readGgufHeaderMetadata(p);
    return out;
  }
  throw new BridgePayloadError("gguf.metadata requires payload.path or payload.paths[]");
}

export const registry: Record<string, OpHandler> = {
  // Diagnostics/tests only: returns the payload verbatim.
  "bridge.echo": (payload) => payload,
  "gguf.metadata": ggufMetadataOp,
  // result.* <- resultCoreCli (see resultOps.ts).
  ...resultOpsRegistry,
};
