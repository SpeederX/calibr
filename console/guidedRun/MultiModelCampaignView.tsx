import { useEffect, useRef, useState } from "react";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  createWriteStream,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Box, Text, useInput } from "ink";
import Spinner from "ink-spinner";
import {
  CALIBR_LOGS_DIR,
  openReport,
  preferredReportPath,
  readResults,
  runGuidedEngine,
  type EngineRun,
  type TraceContext,
  runtimePaths,
} from "../api.js";
import {
  normalizeExactModelPath,
  type GuidedLayer2PolicyDecision,
} from "../../engine/results/winnerPolicy.js";
import {
  buildMultiModelDeepStages,
  buildMultiModelLayer2Artifacts,
  buildMultiModelShortlist,
  captureMultiModelDeepSession,
  captureMultiModelShallowSession,
  multiModelCandidateCount,
  multiModelResultSessionKeys,
  type MultiModelCampaignSpec,
  type MultiModelDeepSession,
  type MultiModelDeepStage,
  type MultiModelShortlistDecision,
} from "./multiModelCampaign.js";

interface Props {
  campaign: MultiModelCampaignSpec;
  onExit: () => void;
}

type CampaignStatus =
  | "shallow"
  | "deep"
  | "report"
  | "complete"
  | "no-candidates"
  | "incomplete"
  | "failed";

const MAX_LOG_LINES = 500;
const LOG_VIEWPORT_LINES = 8;
const LAYER2_POLICY_INPUT_PATH = join(runtimePaths.decisions, "layer2-policy-input.json");
const LAYER2_CAMPAIGN_INVENTORY_PATH = join(runtimePaths.decisions, "layer2-campaign-inventory.json");
const PROGRESS_RE = /^\s*\[(\d+)\/(\d+)\]\s+(.+?)\s*$/;
const RUN_RE = /^\s*run\s+(\d+)\/(\d+)\b/i;
const POLL_RE = /^\s*\[poll\]\s+(.+)$/;
const PHASE_RE = /^\s*\[phase\]\s+([\w-]+)\s*$/;
const SAMPLE_RE = /^\s*\[sample\s+(\d+)\/(\d+)\]\s+(.+?)\s*$/i;
const SAMPLE_DONE_RE = /^\s*\[sample-done\s+(\d+)\/(\d+)\]\s+(.+?)\s*$/i;
const HIDDEN_TELEMETRY_RE = /^\s*\[(?:poll|phase|baseline|dlprog|dldone)\]/;

interface CampaignProgress {
  current: number;
  total: number;
  label: string;
}

interface CampaignRunProgress {
  current: number;
  total: number;
}

interface CampaignLiveMetrics {
  gpuMemoryMib: number | null;
  gpuPowerW: number | null;
  gpuTemperatureC: number | null;
  gpuUtilizationPct: number | null;
  cpuUtilizationPct: number | null;
  ramUsedMib: number | null;
  diskReadMibPerSec: number | null;
}

export interface CampaignModelProgress {
  current: number;
  total: number;
  completed: number;
  label: string;
  state: "running" | "completed";
}

export function parseCampaignKeyValues(value: string): Record<string, number> {
  const parsed: Record<string, number> = {};
  for (const part of value.trim().split(/\s+/)) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const numeric = Number(part.slice(separator + 1));
    if (Number.isFinite(numeric)) parsed[part.slice(0, separator)] = numeric;
  }
  return parsed;
}

function observedMetric(values: Record<string, number>, key: string): number | null {
  return Object.prototype.hasOwnProperty.call(values, key) ? values[key]! : null;
}

export function campaignLiveMetricsFromPoll(value: string): CampaignLiveMetrics {
  const values = parseCampaignKeyValues(value);
  return {
    gpuMemoryMib: observedMetric(values, "gpu_mem"),
    gpuPowerW: observedMetric(values, "gpu_pow"),
    gpuTemperatureC: observedMetric(values, "gpu_temp"),
    gpuUtilizationPct: observedMetric(values, "gpu_util"),
    cpuUtilizationPct: observedMetric(values, "cpu_util"),
    ramUsedMib: observedMetric(values, "ram_used"),
    diskReadMibPerSec: observedMetric(values, "disk_r"),
  };
}

export function parseCampaignModelProgress(line: string): CampaignModelProgress | null {
  const running = SAMPLE_RE.exec(line);
  const completed = running ? null : SAMPLE_DONE_RE.exec(line);
  const match = running ?? completed;
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(current) || !Number.isInteger(total) || current < 1 || total < 1 || current > total) {
    return null;
  }
  const state = running ? "running" : "completed";
  const label = match[3]!.replace(/\s+elapsed_ms=\d+\s*$/i, "").trim();
  return {
    current,
    total,
    completed: state === "completed" ? current : current - 1,
    label,
    state,
  };
}

export function campaignUserFacingIssue(value: string): string {
  return value
    .replaceAll("shallow scan", "initial model check")
    .replaceAll("shallow result sessions", "initial result sessions")
    .replaceAll("shallow result session", "initial result session")
    .replaceAll("shallow benchmark session", "initial result session")
    .replaceAll("shallow baseline", "initial check result")
    .replaceAll("shallow rows", "initial check results");
}

export function campaignPhaseLabel(value: string | null): string {
  const labels: Record<string, string> = {
    downloading: "downloading model",
    loading_model: "loading model",
    server_ready: "server ready",
    sending_prompt: "running measured request",
    warmup: "warming up",
    cache_reset: "clearing resident context",
    kv_cache_fill: "filling KV cache",
    generation: "generating response",
    generation_reasoning: "generating reasoning",
    generation_answer: "generating answer",
    resident_context_response: "checking resident-context response",
    run_complete: "configuration complete",
  };
  return value ? (labels[value] ?? value.replaceAll("_", " ")) : "preparing";
}

export function formatCampaignDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(remainder).padStart(2, "0")}s`;
  return `${remainder}s`;
}

export function multiModelDeepStageArgs(
  stageArgs: readonly string[],
  decisionOutputPath: string,
): string[] {
  return [...stageArgs, "-GuidedDecisionOutputPath", decisionOutputPath];
}

export function cleanupCampaignDecisionDirectory(path: string): void {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 }); }
  catch {}
}

function formatObservedMetric(value: number | null, suffix: string, digits = 0): string {
  return value === null ? "n/a" : value.toFixed(digits) + suffix;
}

function progressBar(current: number, total: number, width = 24): string {
  const boundedTotal = Math.max(1, total);
  const filled = Math.max(0, Math.min(width, Math.round((current / boundedTotal) * width)));
  return `${"#".repeat(filled)}${"-".repeat(width - filled)}`;
}

function campaignLogName(): string {
  return `compare-models-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
}

const CAMPAIGN_CANONICAL_ARTIFACT_RELATIVE_PATHS = [
  join("current", "report.html"),
  join("current", "report-v2.html"),
  join("current", "recommendation.json"),
  join("current", "launchers", "recommended.bat"),
  join("current", "launchers", "recommended.sh"),
] as const;
const CAMPAIGN_PROVENANCE_ARTIFACT_RELATIVE_PATHS = [
  join("decisions", "layer2-policy-input.json"),
  join("decisions", "layer2-campaign-inventory.json"),
] as const;
const CAMPAIGN_ARTIFACT_RELATIVE_PATHS = [
  ...CAMPAIGN_CANONICAL_ARTIFACT_RELATIVE_PATHS,
  ...CAMPAIGN_PROVENANCE_ARTIFACT_RELATIVE_PATHS,
];

interface CampaignArtifactCleanupOptions {
  resultsDir?: string;
  preserveRecommendation?: boolean;
  preserveReports?: boolean;
}

export function cleanupCampaignArtifacts({
  resultsDir = runtimePaths.results,
  preserveRecommendation = false,
  preserveReports = false,
}: CampaignArtifactCleanupOptions = {}): void {
  const paths = [
    join(resultsDir, "current", "launchers", "recommended.bat"),
    join(resultsDir, "current", "launchers", "recommended.sh"),
  ];
  if (!preserveRecommendation) paths.push(join(resultsDir, "current", "recommendation.json"));
  if (!preserveReports) {
    paths.push(join(resultsDir, "current", "report.html"), join(resultsDir, "current", "report-v2.html"));
  }
  for (const path of paths) {
    try { rmSync(path, { force: true, maxRetries: 2, retryDelay: 20 }); }
    catch {}
  }
}


export interface CampaignArtifactSnapshot {
  files: Array<{
    relativePath: string;
    content: Buffer | null;
    mode: number | null;
    atimeMs: number | null;
    mtimeMs: number | null;
  }>;
}

export function captureCampaignArtifactSnapshot({
  resultsDir = runtimePaths.results,
}: Pick<CampaignArtifactCleanupOptions, "resultsDir"> = {}): CampaignArtifactSnapshot {
  return {
    files: CAMPAIGN_ARTIFACT_RELATIVE_PATHS.map((relativePath) => {
      const path = join(resultsDir, relativePath);
      try {
        const stat = statSync(path);
        const content = readFileSync(path);
        return {
          relativePath,
          content,
          mode: stat.mode & 0o7777,
          atimeMs: stat.atimeMs,
          mtimeMs: stat.mtimeMs,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return {
            relativePath,
            content: null,
            mode: null,
            atimeMs: null,
            mtimeMs: null,
          };
        }
        throw error;
      }
    }),
  };
}

export function restoreCampaignArtifactSnapshot(
  snapshot: CampaignArtifactSnapshot,
  {
    resultsDir = runtimePaths.results,
    includeProvenance = true,
  }: Pick<CampaignArtifactCleanupOptions, "resultsDir"> & { includeProvenance?: boolean } = {},
): void {
  const selectedRelativePaths = includeProvenance
    ? CAMPAIGN_ARTIFACT_RELATIVE_PATHS
    : CAMPAIGN_CANONICAL_ARTIFACT_RELATIVE_PATHS;
  const selected = new Set<string>(selectedRelativePaths);
  for (const relativePath of selected) {
    rmSync(join(resultsDir, relativePath), { force: true, maxRetries: 2, retryDelay: 20 });
  }
  for (const file of snapshot.files) {
    if (!selected.has(file.relativePath) || file.content === null) continue;
    const path = join(resultsDir, file.relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
    if (file.mode !== null) chmodSync(path, file.mode);
    if (file.atimeMs !== null && file.mtimeMs !== null) {
      utimesSync(path, new Date(file.atimeMs), new Date(file.mtimeMs));
    }
  }
}

function killTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
    } catch {}
    return;
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

function deepTrace(stage: MultiModelDeepStage, index: number, total: number): TraceContext {
  return {
    flow: "guided run",
    action: "compare models deep candidate",
    message: `guided run > compare models > optimize ${stage.candidate.model}`,
    details: {
      stage: "deep",
      candidateIndex: index + 1,
      candidateCount: total,
      capabilityClass: stage.capabilityClass,
      model: stage.candidate.model,
      variant: stage.candidate.variant,
    },
  };
}

function reportTrace(): TraceContext {
  return {
    flow: "guided run",
    action: "compare models layer 2 report",
    message: "guided run > compare models > Layer 2 report",
    details: { stage: "report", category: "best-balanced-model" },
  };
}

function layer2Reason(reason: string): string {
  const labels: Record<string, string> = {
    winner_model_selected: "one model remains after balancing the measured trade-offs",
    ambiguous_model_tradeoff: "models retain different measured trade-offs",
    invalid_constraints: "the target constraints are invalid",
    incomplete_candidate_coverage: "one or more model validations are incomplete",
    incomplete_balanced_evidence: "balanced evidence is incomplete",
    target_identity_mismatch: "validated models do not share the same target",
    capability_unavailable: "capability metadata is unavailable",
    no_eligible_candidate: "no candidate satisfies the target constraints",
    no_candidates: "no deep candidate was available",
  };
  return labels[reason] ?? reason;
}


function candidateConfigKey(candidate: GuidedLayer2PolicyDecision["groups"][number]["frontier"][number]): string {
  const baseline = candidate.candidate.baseline;
  const workload = Object.values(candidate.candidate.workloads).find((result) => result != null) ?? null;
  const result = baseline ?? workload;
  return [
    candidate.candidate.runConfigId,
    normalizeExactModelPath(result?.model_path) ?? "",
    result?.variant?.trim().toLowerCase() ?? "",
  ].join("\u001f");
}

export function layer2AlternativeModelCount(group: GuidedLayer2PolicyDecision["groups"][number]): number {
  const globalFrontier = new Set(group.frontier.map(candidateConfigKey));
  const exactAlternatives = new Set<string>();
  for (const modelFrontier of group.modelFrontiers) {
    if (!modelFrontier.frontier.some((candidate) => globalFrontier.has(candidateConfigKey(candidate)))) continue;
    if (modelFrontier.exactModelId) exactAlternatives.add(modelFrontier.exactModelId);
  }
  return exactAlternatives.size;
}

export function layer2CampaignOutcome(group: GuidedLayer2PolicyDecision["groups"][number]): string {
  if (group.winnerExactModelId) {
    const winnerFrontier = group.modelFrontiers.find((frontier) =>
      frontier.exactModelId === group.winnerExactModelId);
    const model = winnerFrontier?.model || group.winnerModel || group.winnerExactModelId!;
    const variant = winnerFrontier?.variant || group.winnerVariant;
    return variant ? `${model} [${variant}]` : model;
  }
  const alternatives = layer2AlternativeModelCount(group);
  return alternatives > 0
    ? `${alternatives} model alternative${alternatives === 1 ? "" : "s"}`
    : "no winner";
}

export function MultiModelCampaignView({ campaign, onExit }: Props) {
  const [status, setStatus] = useState<CampaignStatus>("shallow");
  const [stageLabel, setStageLabel] = useState("checking selected models");
  const [logs, setLogs] = useState<string[]>([]);
  const [logOffset, setLogOffset] = useState(0);
  const [showLogs, setShowLogs] = useState(false);
  const [campaignLogPath, setCampaignLogPath] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [enginePhase, setEnginePhase] = useState<string | null>(null);
  const [modelProgress, setModelProgress] = useState<CampaignModelProgress | null>(null);
  const [configProgress, setConfigProgress] = useState<CampaignProgress | null>(null);
  const [runProgress, setRunProgress] = useState<CampaignRunProgress | null>(null);
  const [liveMetrics, setLiveMetrics] = useState<CampaignLiveMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shortlist, setShortlist] = useState<MultiModelShortlistDecision | null>(null);
  const [deepProgress, setDeepProgress] = useState({ completed: 0, total: 0 });
  const [layer2Decision, setLayer2Decision] = useState<GuidedLayer2PolicyDecision | null>(null);
  const [reportPath, setReportPath] = useState<string | null>(null);
  const procRef = useRef<EngineRun | null>(null);
  const disposedRef = useRef(false);
  const layer2RecommendationCommittedRef = useRef(false);
  const preCampaignArtifactsRef = useRef<CampaignArtifactSnapshot | null>(null);
  const startedAtRef = useRef(Date.now());
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const currentConfigStartedAtRef = useRef<number | null>(null);
  const currentConfigKeyRef = useRef<string | null>(null);
  const configDurationsRef = useRef<number[]>([]);
  const currentDeepStageStartedAtRef = useRef<number | null>(null);
  const deepStageDurationsRef = useRef<number[]>([]);

  const restorePreCampaignArtifacts = () => {
    if (layer2RecommendationCommittedRef.current) return;
    const snapshot = preCampaignArtifactsRef.current;
    if (snapshot) restoreCampaignArtifactSnapshot(snapshot);
  };


  useEffect(() => {
    disposedRef.current = false;
    layer2RecommendationCommittedRef.current = false;
    startedAtRef.current = Date.now();
    currentConfigStartedAtRef.current = null;
    currentConfigKeyRef.current = null;
    currentDeepStageStartedAtRef.current = null;
    configDurationsRef.current = [];
    deepStageDurationsRef.current = [];
    setStatus("shallow");
    setStageLabel("checking selected models");
    setError(null);
    setShortlist(null);
    setDeepProgress({ completed: 0, total: 0 });
    setLayer2Decision(null);
    setReportPath(null);
    setElapsedMs(0);
    setLogs([]);
    setLogOffset(0);
    setShowLogs(false);
    setEnginePhase(null);
    setModelProgress(null);
    setConfigProgress(null);
    setRunProgress(null);
    setLiveMetrics(null);

    const logDirectory = CALIBR_LOGS_DIR;
    const campaignFileStem = campaignLogName().replace(/\.log$/, "");
    const logPath = join(logDirectory, `${campaignFileStem}.log`);
    const decisionDirectory = join(runtimePaths.decisions, campaignFileStem);
    cleanupCampaignDecisionDirectory(decisionDirectory);
    setCampaignLogPath(null);
    let logStream: ReturnType<typeof createWriteStream> | null = null;
    let logClosed = false;
    try {
      mkdirSync(logDirectory, { recursive: true });
      logStream = createWriteStream(logPath, { flags: "w", encoding: "utf8" });
      logStream.on("error", () => {
        logClosed = true;
        logStream = null;
        if (!disposedRef.current) setCampaignLogPath(null);
      });
      logStream.write(`calibr Compare models campaign\nstarted_at=${new Date().toISOString()}\n\n`);
      setCampaignLogPath(logPath);
    } catch {
      logClosed = true;
      logStream = null;
    }

    tickRef.current = setInterval(() => {
      if (!disposedRef.current) setElapsedMs(Date.now() - startedAtRef.current);
    }, 250);

    const appendRawLog = (value: string) => {
      if (logClosed || !logStream || logStream.writableEnded || logStream.destroyed) return;
      logStream.write(value);
    };

    const closeRawLog = () => {
      if (logClosed) return;
      logClosed = true;
      if (logStream && !logStream.writableEnded && !logStream.destroyed) logStream.end();
    };

    const finishCurrentConfig = () => {
      if (currentConfigStartedAtRef.current !== null) {
        const duration = Date.now() - currentConfigStartedAtRef.current;
        if (duration > 0) {
          configDurationsRef.current.push(duration);
          if (configDurationsRef.current.length > 12) configDurationsRef.current.shift();
        }
      }
      currentConfigStartedAtRef.current = null;
      currentConfigKeyRef.current = null;
    };

    const processLines = (lines: string[]) => {
      if (disposedRef.current || lines.length === 0) return;
      const visible: string[] = [];
      for (const line of lines) {
        if (!line) continue;
        const poll = POLL_RE.exec(line);
        if (poll) {
          setLiveMetrics(campaignLiveMetricsFromPoll(poll[1]!));
          continue;
        }
        const phase = PHASE_RE.exec(line);
        if (phase) {
          setEnginePhase(phase[1]!);
          continue;
        }
        const sample = parseCampaignModelProgress(line);
        if (sample) {
          setModelProgress(sample);
          if (sample.state === "running") {
            setEnginePhase(null);
            setConfigProgress(null);
            setRunProgress(null);
            setLiveMetrics(null);
          }
        }
        const progress = PROGRESS_RE.exec(line);
        if (progress) {
          const next = {
            current: Number(progress[1]),
            total: Number(progress[2]),
            label: progress[3]!,
          };
          const key = `${next.current}/${next.total}|${next.label}`;
          if (currentConfigKeyRef.current !== key) {
            finishCurrentConfig();
            currentConfigKeyRef.current = key;
            currentConfigStartedAtRef.current = Date.now();
            setRunProgress(null);
            setLiveMetrics(null);
          }
          setConfigProgress(next);
        }
        const run = RUN_RE.exec(line);
        if (run) setRunProgress({ current: Number(run[1]), total: Number(run[2]) });
        if (!HIDDEN_TELEMETRY_RE.test(line)) visible.push(line);
      }
      if (visible.length > 0) {
        setLogs((current) => [...current, ...visible].slice(-MAX_LOG_LINES));
      }
    };

    const appendStatus = (line: string) => {
      appendRawLog(`${line}\n`);
      processLines([line]);
    };

    const runStage = async (args: string[], trace?: TraceContext): Promise<number> => {
      finishCurrentConfig();
      setConfigProgress(null);
      setRunProgress(null);
      setEnginePhase(null);
      setModelProgress(null);
      setLiveMetrics(null);
      const run = runGuidedEngine(args, trace);
      procRef.current = run;
      const outputHandler = () => {
        let partial = "";
        return {
          append(value: Buffer | string) {
            const chunk = String(value);
            appendRawLog(chunk);
            const split = `${partial}${chunk}`.split(/\r?\n/);
            partial = split.pop() ?? "";
            processLines(split);
          },
          flush() {
            if (partial) processLines([partial]);
            partial = "";
          },
        };
      };
      const stdout = outputHandler();
      const stderr = outputHandler();
      run.proc.stdout?.on("data", stdout.append);
      run.proc.stderr?.on("data", stderr.append);
      const code = await run.done;
      stdout.flush();
      stderr.flush();
      finishCurrentConfig();
      if (procRef.current === run) procRef.current = null;
      return code;
    };

    const execute = async () => {
      const preCampaignArtifacts = captureCampaignArtifactSnapshot();
      preCampaignArtifactsRef.current = preCampaignArtifacts;
      const shallowExistingSessionKeys = new Set(multiModelResultSessionKeys(readResults()));
      cleanupCampaignArtifacts();
      rmSync(LAYER2_POLICY_INPUT_PATH, { force: true });
      rmSync(LAYER2_CAMPAIGN_INVENTORY_PATH, { force: true });
      setStageLabel("checking selected models");
      appendStatus("[compare models] checking selected models");
      const shallowCode = await runStage(campaign.shallowArgs, campaign.shallowTrace);
      cleanupCampaignArtifacts();
      if (disposedRef.current) {
        restorePreCampaignArtifacts();
        return;
      }
      if (shallowCode !== 0) {
        setStatus("failed");
        setError(`Initial model check failed with exit code ${shallowCode}.`);
        restorePreCampaignArtifacts();
        return;
      }

      const shallowCapture = captureMultiModelShallowSession(
        readResults(),
        shallowExistingSessionKeys,
      );
      if (!shallowCapture.rows) {
        restorePreCampaignArtifacts();
        setStatus("incomplete");
        setError(campaignUserFacingIssue(
          shallowCapture.issue ?? "The initial result session is unavailable.",
        ));
        return;
      }

      const decision = buildMultiModelShortlist(shallowCapture.rows, {
        evalFloorProfile: campaign.evalFloorProfile,
        evalFloorTps: campaign.evalFloorTps,
        target: campaign.target,
        capabilityClassFilter: campaign.capabilityClassFilter,
      });
      setShortlist(decision);
      if (decision.status === "incomplete") {
        restorePreCampaignArtifacts();
        setStatus("incomplete");
        setError(campaignUserFacingIssue(decision.issues.join(" ")));
        return;
      }
      if (decision.status === "no-candidates") {
        restorePreCampaignArtifacts();
        setStatus("no-candidates");
        return;
      }

      const deepStages = buildMultiModelDeepStages(decision, campaign);
      const deepSessions: MultiModelDeepSession[] = [];
      setStatus("deep");
      setDeepProgress({ completed: 0, total: deepStages.length });
      for (let index = 0; index < deepStages.length; index++) {
        const stage = deepStages[index]!;
        const decisionOutputPath = join(decisionDirectory, `stage-${index + 1}.json`);
        if (disposedRef.current) {
          restorePreCampaignArtifacts();
          return;
        }
        const existingSessionKeys = new Set(multiModelResultSessionKeys(readResults()));
        setStageLabel(`${stage.candidate.model} [${stage.capabilityClass}]`);
        appendStatus(`[compare models] target validation ${index + 1}/${deepStages.length}: ${stage.candidate.model} [${stage.capabilityClass}]`);
        currentDeepStageStartedAtRef.current = Date.now();
        rmSync(decisionOutputPath, { force: true });
        const code = await runStage(
          multiModelDeepStageArgs(stage.args, decisionOutputPath),
          deepTrace(stage, index, deepStages.length),
        );
        if (currentDeepStageStartedAtRef.current !== null) {
          deepStageDurationsRef.current.push(Date.now() - currentDeepStageStartedAtRef.current);
          currentDeepStageStartedAtRef.current = null;
        }
        if (disposedRef.current) {
          restorePreCampaignArtifacts();
          return;
        }
        if (code !== 0) {
          restorePreCampaignArtifacts();
          setStatus("failed");
          setError(`${stage.candidate.model} validation failed with exit code ${code}.`);
          return;
        }
        let capture: ReturnType<typeof captureMultiModelDeepSession>;
        try {
          const localRecommendation = JSON.parse(readFileSync(decisionOutputPath, "utf8")) as unknown;
          capture = captureMultiModelDeepSession(
            readResults(),
            existingSessionKeys,
            stage,
            localRecommendation,
          );
        } finally {
          rmSync(decisionOutputPath, { force: true });
          cleanupCampaignArtifacts();
        }
        if (!capture.session) {
          restorePreCampaignArtifacts();
          setStatus("incomplete");
          setError(capture.issue ?? `${stage.candidate.model}: validation provenance is unavailable.`);
          return;
        }
        deepSessions.push(capture.session);
        setDeepProgress({ completed: index + 1, total: deepStages.length });
      }

      const artifacts = buildMultiModelLayer2Artifacts(deepSessions, campaign);
      writeFileSync(LAYER2_POLICY_INPUT_PATH, `${JSON.stringify(artifacts.input, null, 2)}\n`, "utf8");
      writeFileSync(LAYER2_CAMPAIGN_INVENTORY_PATH, `${JSON.stringify({
        schema_version: 1,
        benchmark_scope: "compare-models",
        category: "best-balanced-model",
        shallow_session: {
          bench_session_id: decision.benchSessionId,
          bench_session_started_at: decision.benchSessionStartedAt,
        },
        deep_sessions: deepSessions.map((session) => ({
          capability_class: session.stage.capabilityClass,
          model: session.stage.candidate.model,
          variant: session.stage.candidate.variant,
          model_path: session.stage.candidate.modelPath,
          bench_session_id: session.benchSessionId,
          bench_session_started_at: session.benchSessionStartedAt,
          result_count: session.rows.length,
          policy_candidate_count: session.policyCandidates.length,
        })),
        policy_input_file: "layer2-policy-input.json",
      }, null, 2)}\n`, "utf8");
      setStatus("report");
      setStageLabel("building the model comparison");
      appendStatus("[compare models] comparing capability groups and generating the final report");
      restoreCampaignArtifactSnapshot(preCampaignArtifacts, { includeProvenance: false });
      const reportCode = await runStage(
        ["report", "-GuidedLayer2PolicyInputPath", LAYER2_POLICY_INPUT_PATH],
        reportTrace(),
      );
      if (disposedRef.current) {
        restorePreCampaignArtifacts();
        return;
      }
      if (reportCode !== 0) {
        restorePreCampaignArtifacts();
        setStatus("failed");
        setError(`Final comparison report failed with exit code ${reportCode}.`);
        return;
      }
      const completedReportPath = preferredReportPath();
      if (!completedReportPath) {
        restorePreCampaignArtifacts();
        setStatus("failed");
        setError("Final comparison completed without a generated report artifact.");
        return;
      }
      layer2RecommendationCommittedRef.current = true;
      cleanupCampaignArtifacts({ preserveRecommendation: true, preserveReports: true });
      setLayer2Decision(artifacts.decision);
      setReportPath(completedReportPath);
      setStageLabel("comparison complete");
      setStatus("complete");
    };
    void execute()
      .catch((caught) => {
        restorePreCampaignArtifacts();
        if (disposedRef.current) return;
        setStatus("failed");
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        cleanupCampaignDecisionDirectory(decisionDirectory);
        closeRawLog();
        if (tickRef.current) {
          clearInterval(tickRef.current);
          tickRef.current = null;
        }
        if (!disposedRef.current) setElapsedMs(Date.now() - startedAtRef.current);
      });
    return () => {
      disposedRef.current = true;
      if (tickRef.current) {
        clearInterval(tickRef.current);
        tickRef.current = null;
      }
      killTree(procRef.current?.proc.pid);
      procRef.current = null;
      cleanupCampaignDecisionDirectory(decisionDirectory);
      closeRawLog();
      restorePreCampaignArtifacts();
    };
  }, [campaign]);

  useInput((input, key) => {
    const running = status === "shallow" || status === "deep" || status === "report";
    if (input === "l" || input === "L") {
      setShowLogs((value) => !value);
      setLogOffset(0);
      return;
    }
    if (showLogs && key.upArrow) {
      setLogOffset((value) => Math.min(Math.max(0, logs.length - LOG_VIEWPORT_LINES), value + 1));
      return;
    }
    if (showLogs && key.downArrow) {
      setLogOffset((value) => Math.max(0, value - 1));
      return;
    }
    if (showLogs && key.pageUp) {
      setLogOffset((value) => Math.min(Math.max(0, logs.length - LOG_VIEWPORT_LINES), value + LOG_VIEWPORT_LINES));
      return;
    }
    if (showLogs && key.pageDown) {
      setLogOffset((value) => Math.max(0, value - LOG_VIEWPORT_LINES));
      return;
    }
    if (status === "complete" && reportPath) {
      if (input === "y" || input === "Y" || input === "o" || input === "O" || key.return) {
        openReport();
        onExit();
        return;
      }
      if (input !== "n" && input !== "N" && input !== "q" && !key.escape) return;
    } else if (input !== "q" && !key.escape && !(key.return && !running)) {
      return;
    }
    killTree(procRef.current?.proc.pid);
    restorePreCampaignArtifacts();
    onExit();
  });

  const candidateCount = shortlist ? multiModelCandidateCount(shortlist) : 0;
  const running = status === "shallow" || status === "deep" || status === "report";
  const stageNumber = status === "shallow" || status === "no-candidates"
    ? 1
    : status === "deep"
      ? 2
      : status === "report" || status === "complete" || stageLabel === "building the model comparison"
        ? 3
        : deepProgress.total > 0 ? 2 : 1;
  const stageTitle = status === "shallow"
    ? "Check selected models"
    : status === "deep"
      ? "Validate each eligible model"
      : status === "report"
        ? "Choose balanced models by capability class"
        : stageLabel;
  const averageConfigMs = configDurationsRef.current.length > 0
    ? configDurationsRef.current.reduce((sum, value) => sum + value, 0) / configDurationsRef.current.length
    : 0;
  const averageDeepStageMs = deepStageDurationsRef.current.length > 0
    ? deepStageDurationsRef.current.reduce((sum, value) => sum + value, 0) / deepStageDurationsRef.current.length
    : 0;
  let etaMs = 0;
  if (running && configProgress && averageConfigMs > 0) {
    etaMs += Math.max(0, configProgress.total - configProgress.current) * averageConfigMs;
  }
  if (status === "deep" && averageDeepStageMs > 0) {
    const laterModels = Math.max(0, deepProgress.total - deepProgress.completed - 1);
    etaMs += laterModels * averageDeepStageMs;
    if (!configProgress) etaMs += averageDeepStageMs;
  }
  const logEnd = Math.max(LOG_VIEWPORT_LINES, logs.length - logOffset);
  const logStart = Math.max(0, logEnd - LOG_VIEWPORT_LINES);
  const visibleLogs = logs.slice(logStart, logEnd);
  const recentActivity = logs.slice(-3);

  return (
    <Box flexDirection="column">
      <Box>
        <Text bold color="cyan">Compare models</Text>
        <Text dimColor>
          {"  "}{formatCampaignDuration(elapsedMs)}
          {etaMs > 0 ? `  eta ~${formatCampaignDuration(etaMs)}` : ""}
        </Text>
      </Box>
      <Text dimColor>
        target: context capacity {campaign.target.contextTokens.toLocaleString("en-US")} | validation depth {campaign.target.targetTokens.toLocaleString("en-US")}
      </Text>
      <Text dimColor>
        method: KV cache fill | parallel {campaign.target.parallelism} | KV {campaign.target.primaryKvProfile} |
        floor {campaign.evalFloorProfile} ({campaign.evalFloorTps} tok/s)
      </Text>

      <Box marginTop={1} flexDirection="column">
        <Text bold>
          Stage {stageNumber}/3 [{progressBar(stageNumber, 3)}] {stageTitle}
        </Text>
        {running && (
          <Text color="cyan">
            <Spinner type="dots" /> {stageLabel} <Text dimColor>| {campaignPhaseLabel(enginePhase)}</Text>
          </Text>
        )}
      </Box>

      {status === "shallow" && modelProgress && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            models checked [{progressBar(modelProgress.completed, modelProgress.total)}] {modelProgress.completed}/{modelProgress.total}
          </Text>
          <Text dimColor>
            {modelProgress.state === "running" ? "current" : "completed"} {modelProgress.current}/{modelProgress.total}: {modelProgress.label}
            {" | "}{Math.max(0, modelProgress.total - modelProgress.completed)} remaining
          </Text>
        </Box>
      )}

      {status === "deep" && deepProgress.total > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            models validated [{progressBar(deepProgress.completed, deepProgress.total)}] {deepProgress.completed}/{deepProgress.total}
          </Text>
          <Text dimColor>{Math.max(0, deepProgress.total - deepProgress.completed)} remaining</Text>
        </Box>
      )}

      {configProgress && running && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            run configuration [{progressBar(configProgress.current, configProgress.total)}] {configProgress.current}/{configProgress.total}
            {runProgress ? ` | repeat ${runProgress.current}/${runProgress.total}` : ""}
          </Text>
          <Text dimColor>{configProgress.label}</Text>
        </Box>
      )}

      {liveMetrics && (status === "shallow" || status === "deep") && (
        <Box marginTop={1}>
          <Text color="cyan">
            GPU {formatObservedMetric(liveMetrics.gpuMemoryMib, " MiB")} |
            power {formatObservedMetric(liveMetrics.gpuPowerW, " W")} |
            temp {formatObservedMetric(liveMetrics.gpuTemperatureC, " C")} |
            util {formatObservedMetric(liveMetrics.gpuUtilizationPct, "%")} |
            CPU {formatObservedMetric(liveMetrics.cpuUtilizationPct, "%")} |
            RAM delta {formatObservedMetric(liveMetrics.ramUsedMib, " MiB")} |
            disk {formatObservedMetric(liveMetrics.diskReadMibPerSec, " MB/s", 1)}
          </Text>
        </Box>
      )}

      {shortlist && shortlist.groups.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Eligible models by capability class ({candidateCount})</Text>
          {shortlist.groups.map((group) => (
            <Text key={group.capabilityClass}>
              {group.capabilityClass}: {group.candidates.map((candidate) => candidate.model).join(", ")}
            </Text>
          ))}
        </Box>
      )}

      {status === "no-candidates" && (
        <Box marginTop={1}><Text color="yellow">No model reached the selected generation floor in the initial check.</Text></Box>
      )}
      {status === "incomplete" && (
        <Box marginTop={1}><Text color="yellow">Target validation is incomplete, so no cross-model recommendation was published.</Text></Box>
      )}
      {layer2Decision && (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Best-balanced model by capability class</Text>
          {layer2Decision.groups.map((group) => {
            const outcome = layer2CampaignOutcome(group);
            return (
              <Text key={group.capabilityClass}>
                {group.capabilityClass}: {outcome} ({layer2Reason(group.reason)})
              </Text>
            );
          })}
        </Box>
      )}
      {status === "complete" && (
        <Box marginTop={1} flexDirection="column">
          <Text color="green">Comparison complete; the final report is ready.</Text>
          {reportPath && (
            <>
              <Text>open report in browser? <Text color="green">[y / enter]</Text> yes <Text dimColor>-</Text> <Text>[n / esc]</Text> back to menu</Text>
              <Text dimColor>{reportPath}</Text>
            </>
          )}
        </Box>
      )}
      {error && <Box marginTop={1}><Text color="red">{error}</Text></Box>}

      <Box marginTop={1} flexDirection="column">
        <Text bold>{showLogs ? "Technical log" : "Recent activity"}</Text>
        {(showLogs ? visibleLogs : recentActivity).length === 0 ? (
          <Text dimColor>waiting for engine output</Text>
        ) : (
          (showLogs ? visibleLogs : recentActivity).map((line, index) => (
            <Text key={`${showLogs ? logStart + index : logs.length - recentActivity.length + index}:${line}`} dimColor>
              {line}
            </Text>
          ))
        )}
        {showLogs && logs.length > LOG_VIEWPORT_LINES && (
          <Text dimColor>
            lines {logStart + 1}-{Math.min(logEnd, logs.length)} of {logs.length} | arrows/Page Up/Page Down scroll
          </Text>
        )}
        {campaignLogPath && <Text dimColor>full log: {campaignLogPath}</Text>}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          l {showLogs ? "hide" : "show"} technical log
          {running
            ? " | q/esc cancel campaign"
            : status === "complete" && reportPath
              ? " | y/enter open report | n/esc back"
              : " | enter/q/esc back"}
        </Text>
      </Box>
    </Box>
  );
}
