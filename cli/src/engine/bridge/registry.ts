// Op registry for the PS<->Node bridge dispatcher (dispatcherCli.ts). Each
// entry is a mechanical absorption of one former cli/src/engine/**/*Cli.ts
// wrapper's entrypoint logic - see the plan's op-registry table. Handlers
// call straight into the existing wrapped modules (resultCore.ts,
// winnerPolicy.ts, benchCoordinator.ts, ggufMetadata.ts, ...); their
// internals are never modified here.
import { BridgePayloadError, type OpHandler } from "./contract.js";
import { readGgufHeaderMetadata, type GgufHeaderMetadata } from "../discover/ggufMetadata.js";
import { inspectLlamaServer } from "../bench/llamaCompatibility.js";
import { resultOpsRegistry } from "./resultOps.js";
import { benchOpsRegistry } from "./benchOps.js";
import { planningOpsRegistry } from "./planningOps.js";
import { catalogOpsRegistry } from "./catalogOps.js";
import { lifecycleOpsRegistry } from "./lifecycleOps.js";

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

// llama.compatibility <- llamaCompatibilityCli: the old CLI took the
// executable path as a bare positional argv (no JSON envelope at all - it
// predates even the --json-file convention). The bridge normalizes that to
// a payload field like every other op; inspectLlamaServer itself (the
// wrapped module) is untouched and still returns its bare
// {ok, version, options, ...} object directly (single-wrap, like
// gguf.metadata). There was never a kill-switch for this op - none is
// invented here.
function llamaCompatibilityOp(payload: unknown): unknown {
  if (!isRecord(payload) || typeof payload.executable !== "string" || !payload.executable) {
    throw new BridgePayloadError("llama.compatibility requires payload.executable");
  }
  return inspectLlamaServer(payload.executable);
}

export const registry: Record<string, OpHandler> = {
  // Diagnostics/tests only: returns the payload verbatim.
  "bridge.echo": (payload) => payload,
  "gguf.metadata": ggufMetadataOp,
  "llama.compatibility": llamaCompatibilityOp,
  // result.* <- resultCoreCli (see resultOps.ts).
  ...resultOpsRegistry,
  // bench.run <- benchRunnerCli (see benchOps.ts).
  ...benchOpsRegistry,
  // planning.* <- moeCalibrationCli / offloadCalibrationCli (see planningOps.ts).
  ...planningOpsRegistry,
  // catalog.* <- modelDownloadCli / modelIntakeCli (see catalogOps.ts).
  ...catalogOpsRegistry,
  // bench.coordinate / bench.metrics-poll / server.lifecycle <-
  // benchCoordinatorCli / metricsPollerCli / serverLifecycleCli (see lifecycleOps.ts).
  ...lifecycleOpsRegistry,
};
