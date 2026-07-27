import { createServer } from "node:net";
import { collectGpuMemoryUsedMib } from "../bench/metricsPoller.js";
import { estimateInitialOffload, type GgufWeightMetadata } from "./offloadEstimator.js";
import { buildOffloadBenchmarkCandidates, estimateOffloadCliff, type OffloadProbeObservation } from "./offloadPlanner.js";
import { runLoadProbe, type LoadProbePayload, type LoadProbeResult } from "./offloadProbe.js";

export interface OffloadCalibrationPayload {
  executable: string;
  modelPath: string;
  mmprojPath?: string | null;
  mmprojMib?: number;
  baseArgs: string[];
  host?: string;
  contextSize: number;
  kvType: string;
  timeoutMs: number;
  vramTotalMib: number;
  vramBudgetMib: number;
  sharedConfirmMib?: number;
  parentPid?: number;
  signal?: AbortSignal;
  metadata: GgufWeightMetadata;
  planning?: {
    runtimeReserveMib?: number;
    benchmarkOffsets?: number[];
    maxProbeCount?: number;
    stableSampleCount?: number;
    stableToleranceMib?: number;
    maxReadySamples?: number;
    sampleIntervalMs?: number;
  };
}

/** Validate the calibration inputs before starting load probes. */
export function validateOffloadCalibrationPayload(payload: Partial<OffloadCalibrationPayload>): string | null {
  if (!payload.executable) return "missing executable";
  if (!payload.modelPath) return "missing modelPath";
  if (!Array.isArray(payload.baseArgs)) return "baseArgs must be an array";
  if (!Number.isFinite(payload.contextSize) || Number(payload.contextSize) <= 0) return "contextSize must be positive";
  if (!payload.kvType) return "missing kvType";
  if (!Number.isFinite(payload.timeoutMs) || Number(payload.timeoutMs) <= 0) return "timeoutMs must be positive";
  if (!Number.isFinite(payload.vramTotalMib) || Number(payload.vramTotalMib) <= 0) return "vramTotalMib must be positive";
  if (!Number.isFinite(payload.vramBudgetMib) || Number(payload.vramBudgetMib) <= 0) return "vramBudgetMib must be positive";
  if (Number.isFinite(payload.vramTotalMib) && Number(payload.vramBudgetMib) > Number(payload.vramTotalMib)) {
    return "vramBudgetMib must not exceed vramTotalMib";
  }
  if (!payload.metadata || !Number.isFinite(payload.metadata.gguf_block_count) || Number(payload.metadata.gguf_block_count) <= 0) {
    return "metadata.gguf_block_count must be positive";
  }
  return null;
}

export interface OffloadCalibrationResult {
  mode: "context" | "offload" | "fallback";
  calibrated: boolean;
  block_count: number;
  baseline_vram_mib: number | null;
  vram_budget_cap_mib: number;
  available_mib: number;
  structural_estimate_layers: number;
  predicted_fit_layers: number;
  verified_fit_layers: number | null;
  first_spill_layers: number | null;
  benchmark_layers: number[];
  probe_count: number;
  probes: LoadProbeResult[];
  reason: string;
}

export interface OffloadCalibrationDeps {
  collectBaseline?: () => Promise<{ gpu_mem_mib: number }>;
  findPort?: () => Promise<number>;
  runProbe?: (payload: LoadProbePayload) => Promise<LoadProbeResult>;
  onProbe?: (event: {
    current: number;
    total: number;
    requestedLayers: number;
    result?: LoadProbeResult;
  }) => void;
}

function removeOption(args: string[], names: string[], takesValue = true): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!names.includes(args[i])) {
      out.push(args[i]);
      continue;
    }
    if (takesValue && i + 1 < args.length) i += 1;
  }
  return out;
}

export function buildOffloadProbeArgs(payload: OffloadCalibrationPayload, layers: number, port: number): string[] {
  let base = [...payload.baseArgs];
  base = removeOption(base, ["--gpu-layers", "-ngl"]);
  base = removeOption(base, ["--ctx-size", "-c"]);
  base = removeOption(base, ["--cache-type-k", "-ctk"]);
  base = removeOption(base, ["--cache-type-v", "-ctv"]);
  base = removeOption(base, ["--port"]);
  base = removeOption(base, ["--host"]);
  base = removeOption(base, ["--fit", "-fit"]);
  base = removeOption(base, ["--cache-ram"]);
  base = base.filter((arg) => arg !== "--no-warmup");
  const args = ["-m", payload.modelPath];
  if (payload.mmprojPath) args.push("--mmproj", payload.mmprojPath);
  args.push(
    ...base,
    "--ctx-size", String(Math.max(1, Math.trunc(payload.contextSize))),
    "--gpu-layers", String(Math.max(0, Math.trunc(layers))),
    "--cache-type-k", payload.kvType,
    "--cache-type-v", payload.kvType,
    "--fit", "off",
    "--no-warmup",
    "--cache-ram", "0",
    "--host", payload.host ?? "127.0.0.1",
    "--port", String(port),
  );
  return args;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!port) throw new Error("could not allocate a probe port");
  return port;
}

function failedResult(payload: OffloadCalibrationPayload, reason: string, baseline: number | null, structural = 0): OffloadCalibrationResult {
  const budgetCap = Math.max(0, Math.floor(payload.vramBudgetMib));
  return {
    mode: "fallback", calibrated: false,
    block_count: Math.max(0, Math.trunc(payload.metadata.gguf_block_count ?? 0)),
    baseline_vram_mib: baseline, vram_budget_cap_mib: budgetCap,
    available_mib: Math.max(0, budgetCap - (baseline ?? 0)),
    structural_estimate_layers: structural, predicted_fit_layers: structural,
    verified_fit_layers: null, first_spill_layers: null,
    benchmark_layers: [], probe_count: 0, probes: [], reason,
  };
}

export async function calibrateOffload(
  payload: OffloadCalibrationPayload,
  deps: OffloadCalibrationDeps = {},
): Promise<OffloadCalibrationResult> {
  const blockCount = Math.max(0, Math.trunc(payload.metadata.gguf_block_count ?? 0));
  if (payload.signal?.aborted) throw payload.signal.reason ?? new Error("offload calibration aborted");
  if (blockCount === 0) return failedResult(payload, "GGUF block count unavailable", null);
  const baselineSample = await (deps.collectBaseline
    ?? (async () => ({ gpu_mem_mib: await collectGpuMemoryUsedMib() })))();
  const baseline = Number.isFinite(baselineSample.gpu_mem_mib) ? Math.max(0, baselineSample.gpu_mem_mib) : null;
  const budgetCap = Math.max(0, Math.floor(payload.vramBudgetMib));
  const available = Math.max(0, budgetCap - (baseline ?? 0));
  const mmprojMib = payload.mmprojPath ? Math.max(0, payload.mmprojMib ?? 0) : 0;
  const structural = estimateInitialOffload(payload.metadata, {
    availableMib: available,
    runtimeReserveMib: payload.planning?.runtimeReserveMib ?? 512,
    mmprojMib,
  });
  if (structural.source === "unavailable") return failedResult(payload, "GGUF weight estimate unavailable", baseline);

  const probes: LoadProbeResult[] = [];
  const observations: OffloadProbeObservation[] = [];
  const maxProbeCount = Math.max(1, Math.trunc(payload.planning?.maxProbeCount ?? 4));
  const runProbe = deps.runProbe ?? runLoadProbe;
  const findPort = deps.findPort ?? freePort;
  let cliff = estimateOffloadCliff({
    blockCount, vramBudgetCapMib: budgetCap, initialEstimate: structural.estimatedLayers,
    probes: observations, maxProbeCount,
  });

  while (!cliff.complete && cliff.next_probe_layers !== null && probes.length < maxProbeCount) {
    if (payload.signal?.aborted) throw payload.signal.reason ?? new Error("offload calibration aborted");
    const port = await findPort();
    const requested = cliff.next_probe_layers;
    deps.onProbe?.({
      current: probes.length + 1,
      total: maxProbeCount,
      requestedLayers: requested,
    });
    const result = await runProbe({
      executable: payload.executable,
      args: buildOffloadProbeArgs(payload, requested, port),
      baseUrl: `http://${payload.host ?? "127.0.0.1"}:${port}`,
      timeoutMs: payload.timeoutMs,
      requestedLayers: requested,
      vramTotalMib: payload.vramTotalMib,
      vramBudgetMib: payload.vramBudgetMib,
      sharedConfirmMib: payload.sharedConfirmMib,
      stableSampleCount: payload.planning?.stableSampleCount,
      stableToleranceMib: payload.planning?.stableToleranceMib,
      maxReadySamples: payload.planning?.maxReadySamples,
      sampleIntervalMs: payload.planning?.sampleIntervalMs,
      signal: payload.signal,
    });
    deps.onProbe?.({
      current: probes.length + 1,
      total: maxProbeCount,
      requestedLayers: requested,
      result,
    });
    probes.push(result);
    observations.push(result);
    cliff = estimateOffloadCliff({
      blockCount, vramBudgetCapMib: budgetCap, initialEstimate: structural.estimatedLayers,
      probes: observations, maxProbeCount,
    });
  }

  const verified = cliff.verified_fit_layers;
  if (verified === blockCount) {
    return {
      mode: "context", calibrated: true, block_count: blockCount,
      baseline_vram_mib: baseline, vram_budget_cap_mib: budgetCap, available_mib: available,
      structural_estimate_layers: structural.estimatedLayers,
      predicted_fit_layers: cliff.predicted_fit_layers,
      verified_fit_layers: verified, first_spill_layers: cliff.first_spill_layers,
      benchmark_layers: [], probe_count: probes.length, probes,
      reason: "full model offload verified under VRAM budget",
    };
  }
  if (verified === null) {
    return {
      ...failedResult(payload, "no VRAM-budget GPU-layer probe was verified", baseline, structural.estimatedLayers),
      predicted_fit_layers: cliff.predicted_fit_layers,
      first_spill_layers: cliff.first_spill_layers,
      probe_count: probes.length,
      probes,
    };
  }
  return {
    mode: "offload", calibrated: true, block_count: blockCount,
    baseline_vram_mib: baseline, vram_budget_cap_mib: budgetCap, available_mib: available,
    structural_estimate_layers: structural.estimatedLayers,
    predicted_fit_layers: cliff.predicted_fit_layers,
    verified_fit_layers: verified, first_spill_layers: cliff.first_spill_layers,
    benchmark_layers: buildOffloadBenchmarkCandidates(verified, blockCount, payload.planning?.benchmarkOffsets),
    probe_count: probes.length, probes,
    reason: cliff.complete ? cliff.reason : "bounded calibration used the best verified fit",
  };
}
