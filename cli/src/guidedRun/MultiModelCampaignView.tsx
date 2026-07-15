import React, { useEffect, useRef, useState } from "react";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Box, Text, useInput } from "ink";
import {
  CALIBR_DATA_DIR,
  CALIBR_RECOMMENDATION,
  openReport,
  preferredReportPath,
  readResults,
  runEngine,
  type EngineRun,
  type TraceContext,
} from "../engine.js";
import {
  normalizeExactModelPath,
  type GuidedLayer2PolicyDecision,
} from "../engine/results/winnerPolicy.js";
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

const MAX_LOG_LINES = 18;
const LAYER2_POLICY_INPUT_PATH = join(CALIBR_DATA_DIR, "layer2-policy-input.json");
const LAYER2_CAMPAIGN_INVENTORY_PATH = join(CALIBR_DATA_DIR, "layer2-campaign-inventory.json");

const CAMPAIGN_CANONICAL_ARTIFACT_RELATIVE_PATHS = [
  "report.html",
  "report-v2.html",
  "recommendation.json",
  join("bats", "recommended.bat"),
  join("bats", "recommended.sh"),
] as const;
const CAMPAIGN_PROVENANCE_ARTIFACT_RELATIVE_PATHS = [
  "layer2-policy-input.json",
  "layer2-campaign-inventory.json",
] as const;
const CAMPAIGN_ARTIFACT_RELATIVE_PATHS = [
  ...CAMPAIGN_CANONICAL_ARTIFACT_RELATIVE_PATHS,
  ...CAMPAIGN_PROVENANCE_ARTIFACT_RELATIVE_PATHS,
];

interface CampaignArtifactCleanupOptions {
  dataDir?: string;
  preserveRecommendation?: boolean;
  preserveReports?: boolean;
}

export function cleanupCampaignArtifacts({
  dataDir = CALIBR_DATA_DIR,
  preserveRecommendation = false,
  preserveReports = false,
}: CampaignArtifactCleanupOptions = {}): void {
  const paths = [
    join(dataDir, "bats", "recommended.bat"),
    join(dataDir, "bats", "recommended.sh"),
  ];
  if (!preserveRecommendation) paths.push(join(dataDir, "recommendation.json"));
  if (!preserveReports) {
    paths.push(join(dataDir, "report.html"), join(dataDir, "report-v2.html"));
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
  dataDir = CALIBR_DATA_DIR,
}: Pick<CampaignArtifactCleanupOptions, "dataDir"> = {}): CampaignArtifactSnapshot {
  return {
    files: CAMPAIGN_ARTIFACT_RELATIVE_PATHS.map((relativePath) => {
      const path = join(dataDir, relativePath);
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
    dataDir = CALIBR_DATA_DIR,
    includeProvenance = true,
  }: Pick<CampaignArtifactCleanupOptions, "dataDir"> & { includeProvenance?: boolean } = {},
): void {
  const selectedRelativePaths = includeProvenance
    ? CAMPAIGN_ARTIFACT_RELATIVE_PATHS
    : CAMPAIGN_CANONICAL_ARTIFACT_RELATIVE_PATHS;
  const selected = new Set<string>(selectedRelativePaths);
  for (const relativePath of selected) {
    rmSync(join(dataDir, relativePath), { force: true, maxRetries: 2, retryDelay: 20 });
  }
  for (const file of snapshot.files) {
    if (!selected.has(file.relativePath) || file.content === null) continue;
    const path = join(dataDir, file.relativePath);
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
    winner_model_selected: "one model remains on the balanced frontier",
    ambiguous_model_tradeoff: "models expose different balanced trade-offs",
    invalid_constraints: "the target constraints are invalid",
    incomplete_candidate_coverage: "one or more deep curves are incomplete",
    incomplete_balanced_evidence: "balanced evidence is incomplete",
    target_identity_mismatch: "deep curves do not share one target identity",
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
  const [stageLabel, setStageLabel] = useState("shallow baseline scan");
  const [logs, setLogs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [shortlist, setShortlist] = useState<MultiModelShortlistDecision | null>(null);
  const [deepProgress, setDeepProgress] = useState({ completed: 0, total: 0 });
  const [layer2Decision, setLayer2Decision] = useState<GuidedLayer2PolicyDecision | null>(null);
  const [reportPath, setReportPath] = useState<string | null>(null);
  const procRef = useRef<EngineRun | null>(null);
  const disposedRef = useRef(false);
  const layer2RecommendationCommittedRef = useRef(false);
  const preCampaignArtifactsRef = useRef<CampaignArtifactSnapshot | null>(null);

  const restorePreCampaignArtifacts = () => {
    if (layer2RecommendationCommittedRef.current) return;
    const snapshot = preCampaignArtifactsRef.current;
    if (snapshot) restoreCampaignArtifactSnapshot(snapshot);
  };


  useEffect(() => {
    disposedRef.current = false;
    layer2RecommendationCommittedRef.current = false;

    const append = (value: Buffer | string) => {
      if (disposedRef.current) return;
      const next = String(value).split(/\r?\n/).filter(Boolean);
      if (next.length === 0) return;
      setLogs((current) => [...current, ...next].slice(-MAX_LOG_LINES));
    };

    const runStage = async (args: string[], trace?: TraceContext): Promise<number> => {
      const run = runEngine(args, trace);
      procRef.current = run;
      run.proc.stdout?.on("data", append);
      run.proc.stderr?.on("data", append);
      const code = await run.done;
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
      append("[compare models] shallow baseline scan");
      const shallowCode = await runStage(campaign.shallowArgs, campaign.shallowTrace);
      cleanupCampaignArtifacts();
      if (disposedRef.current) {
        restorePreCampaignArtifacts();
        return;
      }
      if (shallowCode !== 0) {
        setStatus("failed");
        setError(`Shallow scan failed with exit code ${shallowCode}.`);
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
        setError(shallowCapture.issue ?? "The shallow result session is unavailable.");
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
        setError(decision.issues.join(" "));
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
        if (disposedRef.current) {
          restorePreCampaignArtifacts();
          return;
        }
        const existingSessionKeys = new Set(multiModelResultSessionKeys(readResults()));
        setStageLabel(`${stage.candidate.model} [${stage.capabilityClass}]`);
        append(`[compare models] target curve ${index + 1}/${deepStages.length}: ${stage.candidate.model} [${stage.capabilityClass}]`);
        const code = await runStage(stage.args, deepTrace(stage, index, deepStages.length));
        if (disposedRef.current) {
          restorePreCampaignArtifacts();
          return;
        }
        if (code !== 0) {
          restorePreCampaignArtifacts();
          setStatus("failed");
          setError(`${stage.candidate.model} target curve failed with exit code ${code}.`);
          return;
        }
        let capture: ReturnType<typeof captureMultiModelDeepSession>;
        try {
          const localRecommendation = JSON.parse(readFileSync(CALIBR_RECOMMENDATION, "utf8")) as unknown;
          capture = captureMultiModelDeepSession(
            readResults(),
            existingSessionKeys,
            stage,
            localRecommendation,
          );
        } finally {
          cleanupCampaignArtifacts();
        }
        if (!capture.session) {
          restorePreCampaignArtifacts();
          setStatus("incomplete");
          setError(capture.issue ?? `${stage.candidate.model}: deep session provenance is unavailable.`);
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
      setStageLabel("Layer 2 report");
      append("[compare models] evaluating capability groups and generating the final report");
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
        setError(`Layer 2 report failed with exit code ${reportCode}.`);
        return;
      }
      const completedReportPath = preferredReportPath();
      if (!completedReportPath) {
        restorePreCampaignArtifacts();
        setStatus("failed");
        setError("Layer 2 report completed without a generated report artifact.");
        return;
      }
      layer2RecommendationCommittedRef.current = true;
      cleanupCampaignArtifacts({ preserveRecommendation: true, preserveReports: true });
      setLayer2Decision(artifacts.decision);
      setReportPath(completedReportPath);
      setStageLabel("campaign and report complete");
      setStatus("complete");
    };
    void execute().catch((caught) => {
      restorePreCampaignArtifacts();
      if (disposedRef.current) return;
      setStatus("failed");
      setError(caught instanceof Error ? caught.message : String(caught));
    });
    return () => {
      disposedRef.current = true;
      killTree(procRef.current?.proc.pid);
      procRef.current = null;
      restorePreCampaignArtifacts();
    };
  }, [campaign]);

  useInput((input, key) => {
    const running = status === "shallow" || status === "deep" || status === "report";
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

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">Compare models</Text>
      <Text>
        {status === "shallow"
          ? "Stage 1/3: target-aligned shallow eligibility and capability grouping"
          : status === "deep"
            ? `Stage 2/3: target curves ${deepProgress.completed}/${deepProgress.total}`
            : status === "report"
              ? "Stage 3/3: capability-group decision and report"
              : stageLabel}
      </Text>
      {running && <Text color="yellow">running: {stageLabel}</Text>}

      {shortlist && shortlist.groups.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Capability groups ({candidateCount} candidate{candidateCount === 1 ? "" : "s"})</Text>
          {shortlist.groups.map((group) => (
            <Text key={group.capabilityClass}>
              {group.capabilityClass}: {group.candidates.map((candidate) => candidate.model).join(", ")}
            </Text>
          ))}
        </Box>
      )}

      {status === "no-candidates" && (
        <Box marginTop={1}><Text color="yellow">No model passed the selected eval floor in the shallow session.</Text></Box>
      )}
      {status === "incomplete" && (
        <Box marginTop={1}><Text color="yellow">Campaign coverage is incomplete; no Layer 2 decision was emitted.</Text></Box>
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
          <Text color="green">Campaign complete; Layer 2 report generated.</Text>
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
        {logs.map((line, index) => <Text key={`${index}:${line}`} dimColor>{line}</Text>)}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>{running
          ? "q/esc cancel campaign"
          : status === "complete" && reportPath
            ? "y/enter open report - n/esc back"
            : "enter/q/esc back"}</Text>
      </Box>
    </Box>
  );
}
