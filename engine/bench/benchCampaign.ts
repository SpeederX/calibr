// Effectful counterpart to campaignCore: it owns the static CUDA campaign's
// result/cache lifecycle but delegates every policy decision to the pure core.
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  campaignSpeedObservation,
  createCampaignState,
  createDynamicQ4RescueItem,
  enqueueCampaignItem,
  nextCampaignCommand,
  recordCampaignOutcome,
  type CampaignCounts,
  type CampaignItem,
  type CampaignOutcome,
} from "./campaignCore.js";
import { CampaignResultStore, preflightModelFiles, type StoredBenchResult } from "./campaignStore.js";
import { llamaServerLaunchSignature, runBenchCoordinator, runBenchCoordinatorBatch, type BenchCoordinatorBatchOutput, type BenchCoordinatorOutput, type BenchCoordinatorPayload } from "./benchCoordinator.js";
import type { BenchConfig, BenchItem, ResultCoreSession } from "../results/resultCore.js";

export interface BenchCampaignPayload {
  plan: CampaignItem[];
  cfg: BenchConfig & { planning?: { speed_sweep?: { decline_tolerance_pct?: number; descending_points_to_stop?: number; full_curve?: boolean } } };
  runs: number;
  session?: ResultCoreSession;
  runsDir: string;
  logsDir: string;
  eventFile: string;
  force?: boolean;
  minimalPolling?: boolean;
  fullSpeedCurve?: boolean;
  supportsQ40Kv?: boolean;
  /** Execute the selected stored row exactly once without campaign gating or expansion. */
  exactRerun?: boolean;
  targetFingerprint?: string | null;
  /** Successful optimize baselines carried forward from an earlier phase in the same session. */
  initialBaselineReadyRunConfigIds?: readonly string[];
  /** Conditional sources activated by an earlier phase in the same session. */
  initialConditionalSourceIds?: readonly string[];
  /** Primary baseline identities for target-only run configs carried from an earlier phase. */
  initialPrimarySourceByRunConfig?: Readonly<Record<string, string>>;
}
export interface CampaignRunnerDeps {
  coordinator?: (payload: BenchCoordinatorPayload) => Promise<BenchCoordinatorOutput>;
  coordinatorBatch?: (payloads: readonly BenchCoordinatorPayload[]) => Promise<BenchCoordinatorBatchOutput>;
  store?: CampaignResultStore;
  fileExists?: (path: string) => boolean;
  appendEvent?: (path: string, line: string) => Promise<void>;
  abortSignal?: AbortSignal;
  onProgress?: (snapshot: BenchCampaignProgress) => void;
}
export interface BenchCampaignOutcome {
  item: CampaignItem;
  status: "run" | "cached" | "missing" | "skip";
  result: StoredBenchResult | null;
  reason?: string;
}
export interface BenchCampaignOutput {
  ok: boolean;
  outcomes: BenchCampaignOutcome[];
  finalItems: CampaignItem[];
  counts: CampaignCounts;
  failures: Array<{ id: string; cause: string; action: string; evidence: string }>;
  aborted: boolean;
  error?: string;
}
export type BenchCampaignProgress = Pick<
  BenchCampaignOutput,
  "outcomes" | "finalItems" | "counts" | "failures"
>;

const asRecord = (value: unknown): StoredBenchResult => (typeof value === "object" && value !== null ? value as StoredBenchResult : {});
const numberOrNull = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

function observedMetric(value: unknown, unit: string): string {
  const observed = numberOrNull(value);
  return observed === null ? "-" : `${observed} ${unit}`;
}

function benchStatusLine(item: CampaignItem, result: StoredBenchResult): string {
  return [
    `${result.ok === true ? "[OK]" : "[FAIL]"} ${item.label}`,
    `prompt=${observedMetric(result.prompt_tps, "tok/s")}`,
    `eval=${observedMetric(result.eval_tps, "tok/s")}`,
    `VRAM peak=${observedMetric(result.vram_peak_mib, "MiB")}`,
  ].join(" | ");
}

function toCoreOutcome(result: StoredBenchResult): CampaignOutcome {
  const failure = asRecord(result.failure);
  return {
    ok: result.ok === true,
    eval_tps: numberOrNull(result.eval_tps),
    prompt_n: numberOrNull(result.prompt_n),
    eval_n: numberOrNull(result.eval_n),
    workload_reused_tokens:
      numberOrNull(result.workload_reused_tokens),
    cuda_buffer_headroom_mib: numberOrNull(result.cuda_buffer_headroom_mib),
    gguf_context_length: numberOrNull(result.gguf_context_length),
    effective_context_size: numberOrNull(result.effective_context_size),
    effective_parallel_slots: numberOrNull(result.effective_parallel_slots),
    effective_n_parallel: numberOrNull(result.effective_n_parallel),
    requested_n_cpu_moe: numberOrNull(result.requested_n_cpu_moe),
    failure: result.ok === true ? null : {
      cause: typeof failure.cause === "string" ? failure.cause : null,
      action: typeof failure.action === "string" ? failure.action : null,
      evidence: typeof failure.evidence === "string" ? failure.evidence : null,
    },
  };
}

function missingResult(item: CampaignItem, missing: string[]): StoredBenchResult {
  const evidence = `model file(s) not found on disk: ${missing.join(", ")}`;
  return { ok: false, id: item.id, error: evidence, failure: { phase: "preflight", cause: "model_missing", evidence, action: "skip_config_continue", retryable: false } };
}

function stampTarget(item: CampaignItem, fingerprint: string | null | undefined): CampaignItem {
  if (item.benchmark_scope !== "optimize-model" || !fingerprint) return item;
  return { ...item, target_fingerprint: fingerprint } as CampaignItem;
}

function applySpeed(result: StoredBenchResult, state: ReturnType<typeof createCampaignState>, item: CampaignItem): void {
  const observation = campaignSpeedObservation(state, item.id);
  if (!observation) return;
  result.speed_sweep_relation = observation.relation;
  result.speed_sweep_best_eval_tps = observation.bestEvalTps;
  result.speed_sweep_below_peak_count = observation.belowPeakCount;
  result.speed_sweep_stop_triggered = observation.stopTriggered;
}

function abortReason(signal: AbortSignal | undefined): string {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason;
  return "bench campaign aborted";
}

export async function runBenchCampaign(payload: BenchCampaignPayload, deps: CampaignRunnerDeps = {}): Promise<BenchCampaignOutput> {
  await mkdir(dirname(payload.eventFile), { recursive: true });
  await writeFile(payload.eventFile, "", "utf8");
  const append = deps.appendEvent ?? (async (path: string, line: string) => appendFile(path, `${line}\n`, "utf8"));
  const store = deps.store ?? new CampaignResultStore(payload.runsDir);
  const coordinator = deps.coordinator
    ?? ((coordinatorPayload: BenchCoordinatorPayload) => runBenchCoordinator(
      coordinatorPayload,
      { abortSignal: deps.abortSignal },
    ));
  const coordinatorBatch = deps.coordinatorBatch
    ?? ((batchPayloads: readonly BenchCoordinatorPayload[]) => runBenchCoordinatorBatch(
      batchPayloads,
      { abortSignal: deps.abortSignal },
    ));
  const speed = payload.cfg.planning?.speed_sweep;
  const fullSpeedCurve = payload.fullSpeedCurve === true
    || speed?.full_curve === true
    || payload.plan.some((item) => item.benchmark_scope === "optimize-model");
  const state = createCampaignState(payload.plan, {
    declineTolerancePct: speed?.decline_tolerance_pct,
    descendingPointsToStop: speed?.descending_points_to_stop,
    fullSpeedCurve,
    supportsQ40Kv: payload.supportsQ40Kv,
    exactRerun: payload.exactRerun,
    initialBaselineReadyRunConfigIds: payload.initialBaselineReadyRunConfigIds,
    initialConditionalSourceIds: payload.initialConditionalSourceIds,
    initialPrimarySourceByRunConfig: payload.initialPrimarySourceByRunConfig,
  });
  const outcomes: BenchCampaignOutcome[] = [];
  const failures: BenchCampaignOutput["failures"] = [];
  const requestedRuns = Math.max(1, Math.trunc(payload.runs));
  const reportProgress = (): void => {
    deps.onProgress?.({
      outcomes: [...outcomes],
      finalItems: [...state.queue],
      counts: { ...state.counts, total: state.queue.length },
      failures: [...failures],
    });
  };
  reportProgress();
  const abortedOutput = async (): Promise<BenchCampaignOutput> => {
    const error = abortReason(deps.abortSignal);
    const campaignFailure = {
      id: "campaign",
      cause: "user_cancelled",
      action: "abort_benchmark",
      evidence: error,
    };
    await append(payload.eventFile, `[ABORT] ${error}`);
    const output: BenchCampaignOutput = {
      ok: false,
      outcomes,
      finalItems: [...state.queue],
      counts: { ...state.counts, total: state.queue.length },
      failures: [...failures, campaignFailure],
      aborted: true,
      error,
    };
    reportProgress();
    return output;
  };
  const completeItem = async (
    item: CampaignItem,
    result: StoredBenchResult,
    status: BenchCampaignOutcome["status"],
  ): Promise<BenchCampaignOutput | null> => {
    const coreOutcome = toCoreOutcome(result);
    const events = recordCampaignOutcome(state, coreOutcome, {
      declineTolerancePct: speed?.decline_tolerance_pct,
      descendingPointsToStop: speed?.descending_points_to_stop,
      fullSpeedCurve,
      supportsQ40Kv: payload.supportsQ40Kv,
      exactRerun: payload.exactRerun,
    });
    if (item.benchmark_scope === "optimize-model" && payload.targetFingerprint) result.target_fingerprint = payload.targetFingerprint;
    if (!payload.exactRerun) applySpeed(result, state, item);
    if (status !== "missing") await store.write(item.id, result);
    outcomes.push({ item, status, result });
    await append(payload.eventFile, benchStatusLine(item, result));
    if (!coreOutcome.ok) {
      const failure = coreOutcome.failure;
      failures.push({ id: item.id, cause: failure?.cause ?? "unknown", action: failure?.action ?? "unknown", evidence: failure?.evidence ?? String(result.error ?? "benchmark failed") });
      if (failure?.action === "abort_benchmark") {
        const error = `Benchmark cannot continue: ${failure.cause}: ${failure.evidence}`;
        await append(payload.eventFile, `[ABORT] ${error}`);
        reportProgress();
        return { ok: false, outcomes, finalItems: [...state.queue], counts: { ...state.counts, total: state.queue.length }, failures, aborted: true, error };
      }
    }
    for (const event of events) if (event.kind === "enqueue-q4-rescue") for (const context of event.contexts) {
      const rescue = createDynamicQ4RescueItem(event.template, context);
      if (enqueueCampaignItem(state, rescue)) await append(payload.eventFile, `[RESCUE] added ${rescue.label}`);
    }
    reportProgress();
    return null;
  };

  for (;;) {
    if (deps.abortSignal?.aborted) return abortedOutput();
    const command = nextCampaignCommand(state);
    if (command.kind === "complete") {
      await append(payload.eventFile, `campaign complete: ${command.counts.ok} ok, ${command.counts.fail} fail, ${command.counts.skip} skipped`);
      reportProgress();
      return {
        ok: true,
        outcomes,
        finalItems: [...state.queue],
        counts: command.counts,
        failures,
        aborted: false,
      };
    }
    if (command.kind === "skip") {
      outcomes.push({ item: command.item, status: "skip", result: null, reason: command.reason });
      await append(payload.eventFile, `[SKIP] ${command.item.label} (${command.reason})`);
      reportProgress();
      continue;
    }
    // enqueue-q4-rescue is emitted only by recordCampaignOutcome(), never by
    // nextCampaignCommand(); keep the union explicit if core grows new events.
    if (command.kind !== "run") throw new Error(`unexpected campaign command: ${command.kind}`);
    const item = stampTarget(command.item, payload.targetFingerprint);
    // The core keeps the exact queue item pending; only mutate optional
    // provenance before execution when it is a real optimize-model row.
    if (item !== command.item) Object.assign(command.item, item);
    await append(payload.eventFile, `[${command.index}/${command.total}] ${item.label}`);
    const preflight = preflightModelFiles(item, deps.fileExists);
    let result: StoredBenchResult;
    let status: BenchCampaignOutcome["status"];
    if (!preflight.ok) {
      result = missingResult(item, preflight.missing);
      status = "missing";
      // Match the existing adapter: a missing local model is an environment
      // problem, not a reusable benchmark negative. Remove any stale row so a
      // later report cannot mistake it for evidence from this campaign.
      await store.remove(item.id);
      await append(payload.eventFile, `[MISSING] ${item.label} (${preflight.missing.join(", ")})`);
    } else {
      const coordinatorPayloadFor = (
        candidate: CampaignItem,
      ): BenchCoordinatorPayload => ({
        item: candidate as unknown as BenchItem,
        cfg: payload.cfg,
        runs: requestedRuns,
        minimalPolling: payload.minimalPolling,
        eventFile: payload.eventFile,
        appendEvents: true,
        logFile: join(payload.logsDir, `${candidate.id}.log`),
        session: payload.session,
      });
      const isResidentDiagnostic = (candidate: CampaignItem): boolean =>
        candidate.workload_kind === "kv-cache-fill"
        && candidate.workload_mode === "resident-context"
        && candidate.row_role === "diagnostic"
        && !candidate.conditional_kind
        && !candidate.mmproj_path
        && candidate.run_config_id === item.run_config_id
        && candidate.capacity_sweep_id === item.capacity_sweep_id;

      if (isResidentDiagnostic(item)) {
        const firstPayload = coordinatorPayloadFor(item);
        const signature = llamaServerLaunchSignature(firstPayload);
        const laneItems = [item];
        // A resident curve is one measurement unit. Gather the complete
        // consecutive lane before consulting cache so a partial hit can never
        // split its retained server lifecycle.
        for (let offset = state.cursor; offset < state.queue.length; offset++) {
          const candidate = state.queue[offset];
          if (!isResidentDiagnostic(candidate)) break;
          const candidatePayload = coordinatorPayloadFor(candidate);
          if (llamaServerLaunchSignature(candidatePayload) !== signature) break;
          const candidatePreflight = preflightModelFiles(candidate, deps.fileExists);
          if (!candidatePreflight.ok) break;
          laneItems.push(candidate);
        }

        const cachedLane: StoredBenchResult[] = [];
        for (const candidate of laneItems) {
          const hit = await store.reusable({
            id: candidate.id,
            requestedRuns,
            force: payload.force,
            benchmarkScope: candidate.benchmark_scope,
            session: payload.session ?? {},
            item: candidate as unknown as BenchItem,
          });
          if (!hit) break;
          cachedLane.push(hit.result);
        }

        if (cachedLane.length === laneItems.length) {
          for (let index = 0; index < laneItems.length; index++) {
            const laneItem = index === 0 ? item : (() => {
              const next = nextCampaignCommand(state);
              if (next.kind !== "run" || next.item.id !== laneItems[index].id) {
                throw new Error("resident-context cache lane diverged from campaign eligibility");
              }
              return next.item;
            })();
            await append(payload.eventFile, `[CACHE] ${laneItem.label}`);
            const completed = await completeItem(
              laneItem,
              cachedLane[index],
              "cached",
            );
            if (completed) return completed;
            if (cachedLane[index].ok !== true) break;
          }
          continue;
        }

        let batch: BenchCoordinatorBatchOutput;
        try {
          batch = await coordinatorBatch(
            laneItems.map(coordinatorPayloadFor),
          );
        } catch (error: unknown) {
          if (deps.abortSignal?.aborted) return abortedOutput();
          throw error;
        }
        for (let index = 0; index < laneItems.length; index++) {
          const laneItem = index === 0 ? item : (() => {
            const next = nextCampaignCommand(state);
            if (next.kind !== "run" || next.item.id !== laneItems[index].id) {
              throw new Error("resident-context batch diverged from campaign eligibility");
            }
            return next.item;
          })();
          const completed = await completeItem(
            laneItem,
            batch.outputs[index].result as StoredBenchResult,
            "run",
          );
          if (completed) return completed;
          if (!batch.outputs[index].ok) break;
        }
        continue;
      }

      const cached = await store.reusable({ id: item.id, requestedRuns, force: payload.force, benchmarkScope: item.benchmark_scope, session: payload.session ?? {}, item: item as unknown as BenchItem });
      if (cached) {
        result = cached.result;
        status = "cached";
        await append(payload.eventFile, `[CACHE] ${item.label}`);
      } else {
        const isCanonicalDiagnostic = (candidate: CampaignItem) =>
          candidate.workload_kind === "kv-cache-fill"
          && candidate.workload_mode !== "capacity-control"
          && candidate.row_role === "diagnostic"
          && !candidate.conditional_kind
          && !candidate.mmproj_path
          && candidate.run_config_id === item.run_config_id;
        if (isCanonicalDiagnostic(item)) {
          const firstPayload = coordinatorPayloadFor(item);
          const signature = llamaServerLaunchSignature(firstPayload);
          const batchItems = [item];
          // Only consecutive, already-unconditional queue rows are eligible.
          // Do not consume a conditional/unready row merely because its launch
          // happens to match; campaignCore must decide that when it reaches it.
          for (let offset = state.cursor; offset < state.queue.length; offset++) {
            const candidate = state.queue[offset];
            if (!isCanonicalDiagnostic(candidate)) break;
            const candidatePayload = coordinatorPayloadFor(candidate);
            if (llamaServerLaunchSignature(candidatePayload) !== signature) break;
            const candidatePreflight = preflightModelFiles(candidate, deps.fileExists);
            if (!candidatePreflight.ok) break;
            const candidateCached = await store.reusable({ id: candidate.id, requestedRuns, force: payload.force, benchmarkScope: candidate.benchmark_scope, session: payload.session ?? {}, item: candidate as unknown as BenchItem });
            if (candidateCached) break;
            batchItems.push(candidate);
          }
          if (batchItems.length > 1) {
            let batch: BenchCoordinatorBatchOutput;
            try {
              batch = await coordinatorBatch(
                batchItems.map(coordinatorPayloadFor),
              );
            } catch (error: unknown) {
              if (deps.abortSignal?.aborted) return abortedOutput();
              throw error;
            }
            for (let index = 0; index < batchItems.length; index++) {
              const batchItem = index === 0 ? item : (() => {
                const next = nextCampaignCommand(state);
                if (next.kind !== "run" || next.item.id !== batchItems[index].id) throw new Error("canonical diagnostic batch diverged from campaign eligibility");
                return next.item;
              })();
              const completed = await completeItem(batchItem, batch.outputs[index].result as StoredBenchResult, "run");
              if (completed) return completed;
              if (!batch.outputs[index].ok) break;
            }
            continue;
          }
        }
        let coordinated: BenchCoordinatorOutput;
        try {
          coordinated = await coordinator(coordinatorPayloadFor(item));
        } catch (error: unknown) {
          if (deps.abortSignal?.aborted) return abortedOutput();
          throw error;
        }
        if (deps.abortSignal?.aborted) return abortedOutput();
        result = coordinated.result;
        status = "run";
      }
    }
    if (deps.abortSignal?.aborted) return abortedOutput();
    const completed = await completeItem(item, result, status);
    if (completed) return completed;
  }
}
