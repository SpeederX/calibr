// Production boundary for the pure planner.  It deliberately keeps artifact
// I/O and optional probe/round-two policy outside planCore, so the generated
// plan remains the same when no policy is supplied.
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  invokePlan,
  selectPlanCatalog,
  type CatalogEntry,
  type PlanConfig,
  type PlanItem,
  type PlanMeta,
  type PlanOptions,
  type Preset,
} from "./planCore.js";
import { applyAdaptiveCalibrationProvenance, type AdaptiveCalibration } from "./adaptiveCalibrationPlan.js";
import { resolveLiveAdaptiveCalibrations, type LiveAdaptivePlannerRuntime } from "./liveAdaptivePlanner.js";

export interface PlanPolicyContext {
  catalog: PlanMeta[];
  cfg: PlanConfig;
  options: PlanOptions;
  initialPlan: readonly PlanItem[];
}

/**
 * Deliberate opt-in seams for calibration/second-pass policy. The default is
 * an identity plan and cannot change methodology.
 */
export interface PlanPolicySeams {
  generateProbes?: (context: PlanPolicyContext) => readonly PlanItem[];
  selectRoundTwo?: (context: PlanPolicyContext & { probes: readonly PlanItem[] }) => readonly PlanItem[];
  /** Pre-resolved calibration keyed by exact model path; default is no calibration. */
  calibrationForModel?: (meta: PlanMeta) => { calibration: AdaptiveCalibration; calibrationId?: string | null } | null;
}

export interface PlanArtifactRequest {
  catalog: PlanMeta[];
  cfg: PlanConfig;
  modelsCatalog: CatalogEntry[];
  presets: Record<string, Preset>;
  options?: PlanOptions;
  planPath: string;
  policy?: PlanPolicySeams;
}

export interface PlanArtifactOutput {
  plan: PlanItem[];
  probeItems: PlanItem[];
  roundTwoItems: PlanItem[];
  planPath: string;
}

export interface LiveAdaptiveArtifactDeps {
  resolveCalibrations?: typeof resolveLiveAdaptiveCalibrations;
}

function copyItems(items: readonly PlanItem[]): PlanItem[] {
  return items.map((item) => ({ ...item, fair_control_matched_dims: item.fair_control_matched_dims ? [...item.fair_control_matched_dims] : item.fair_control_matched_dims }));
}

export function buildPlanArtifact(request: Omit<PlanArtifactRequest, "planPath">): Omit<PlanArtifactOutput, "planPath"> {
  const options = request.options ?? {};
  const initialPlan = invokePlan(request.catalog, request.cfg, request.modelsCatalog, request.presets, options);
  for (const item of initialPlan) {
    const resolved = request.policy?.calibrationForModel?.(request.catalog.find((meta) => meta.path === item.model_path) ?? item as unknown as PlanMeta);
    if (resolved) applyAdaptiveCalibrationProvenance(item, resolved);
  }
  const context: PlanPolicyContext = { catalog: request.catalog, cfg: request.cfg, options, initialPlan };
  const probeItems = copyItems(request.policy?.generateProbes?.(context) ?? []);
  const roundTwoItems = copyItems(request.policy?.selectRoundTwo?.({ ...context, probes: probeItems }) ?? []);
  // Policy outputs are appended in their explicit phases. The default has no
  // additional rows, preserving today's planCore artifact byte-for-byte after
  // JSON formatting.
  return { plan: [...initialPlan, ...probeItems, ...roundTwoItems], probeItems, roundTwoItems };
}

export async function writePlanArtifact(path: string, plan: readonly PlanItem[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function planAndWriteArtifact(request: PlanArtifactRequest): Promise<PlanArtifactOutput> {
  const output = buildPlanArtifact(request);
  await writePlanArtifact(request.planPath, output.plan);
  return { ...output, planPath: request.planPath };
}

/**
 * Production entrypoint for the adaptive planner.  Its runtime requirements
 * are explicit because cache reuse depends on a contemporaneous VRAM reading
 * and exact tokenized base arguments; guessing either would change results.
 */
export async function planAndWriteLiveAdaptiveArtifact(
  request: PlanArtifactRequest,
  runtime: LiveAdaptivePlannerRuntime,
  deps: LiveAdaptiveArtifactDeps = {},
): Promise<PlanArtifactOutput> {
  const target = request.options?.benchmarkScope === "optimize-model"
    ? request.options.optimizeTarget
    : request.options?.benchmarkScope === "compare-models"
      ? request.options.compareTarget : null;
  const probeCfg: PlanConfig = target ? {
    ...request.cfg,
    planning: {
      ...request.cfg.planning,
      offload_planning: { ...request.cfg.planning?.offload_planning, context_size: target.contextTokens, kv_type: target.primaryKvProfile },
      moe_planning: { ...request.cfg.planning?.moe_planning, context_size: target.contextTokens, kv_type: target.primaryKvProfile },
    },
  } : request.cfg;
  const selectedCatalog = selectPlanCatalog(
    request.catalog,
    request.modelsCatalog,
    request.presets,
    request.options ?? {},
  );
  const resolved = await (deps.resolveCalibrations ?? resolveLiveAdaptiveCalibrations)(selectedCatalog, probeCfg, runtime, {
    // Optimize-model deliberately performs a fresh calibration.
    reuseCache: request.options?.benchmarkScope !== "optimize-model",
  });
  return planAndWriteArtifact({
    ...request,
    options: {
      ...(request.options ?? {}),
      adaptiveCalibrations: resolved.calibrations,
      adaptiveSupportsFit: resolved.supportsFit,
      adaptiveSupportsMoe: resolved.supportsMoe,
    },
  });
}
