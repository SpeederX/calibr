import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureCampaignArtifactSnapshot,
  campaignLiveMetricsFromPoll,
  campaignPhaseLabel,
  campaignUserFacingIssue,
  cleanupCampaignArtifacts,
  cleanupCampaignDecisionDirectory,
  formatCampaignDuration,
  multiModelDeepStageArgs,
  parseCampaignKeyValues,
  parseCampaignModelProgress,
  restoreCampaignArtifactSnapshot,
  layer2AlternativeModelCount,
  layer2CampaignOutcome,
} from "../../dist/console/guidedRun/MultiModelCampaignView.js";

test("deep stages request an internal decision artifact without mutating their workflow args", () => {
  const stageArgs = ["all", "-BenchmarkScope", "optimize-model"];
  assert.deepEqual(
    multiModelDeepStageArgs(stageArgs, "C:/tmp/model-decision.json"),
    [
      "all",
      "-BenchmarkScope",
      "optimize-model",
      "-GuidedDecisionOutputPath",
      "C:/tmp/model-decision.json",
    ],
  );
  assert.deepEqual(stageArgs, ["all", "-BenchmarkScope", "optimize-model"]);
});

test("campaign dashboard parses live telemetry without exposing engine formatting", () => {
  assert.deepEqual(
    parseCampaignKeyValues("gpu_mem=4720 gpu_pow=40.27 gpu_temp=43 gpu_util=9 cpu_util=13 ram_used=2024 disk_r=0.1"),
    {
      gpu_mem: 4720,
      gpu_pow: 40.27,
      gpu_temp: 43,
      gpu_util: 9,
      cpu_util: 13,
      ram_used: 2024,
      disk_r: 0.1,
    },
  );
  assert.equal(campaignPhaseLabel("cache_reset"), "clearing resident context");
  assert.equal(campaignPhaseLabel("kv_cache_fill"), "filling KV cache");
  assert.equal(campaignPhaseLabel("generation"), "generating response");
  assert.equal(campaignPhaseLabel("generation_reasoning"), "generating reasoning");
  assert.equal(campaignPhaseLabel("generation_answer"), "generating answer");
  assert.equal(campaignPhaseLabel("resident_context_response"), "checking resident-context response");
  assert.equal(campaignPhaseLabel("server_ready"), "server ready");
  assert.equal(formatCampaignDuration(65_000), "1m 05s");
  assert.equal(formatCampaignDuration(3_661_000), "1h 01m");
  assert.deepEqual(
    campaignLiveMetricsFromPoll("gpu_mem=4720 gpu_pow=40.27 gpu_temp=43 gpu_util=9 ram_used=2024 disk_r=0.1"),
    {
      gpuMemoryMib: 4720,
      gpuPowerW: 40.27,
      gpuTemperatureC: 43,
      gpuUtilizationPct: 9,
      cpuUtilizationPct: null,
      ramUsedMib: 2024,
      diskReadMibPerSec: 0.1,
    },
  );
});

test("campaign dashboard tracks catalog model progress separately from run configs", () => {
  assert.deepEqual(parseCampaignModelProgress("[sample 1/2] qwen-4b"), {
    current: 1,
    total: 2,
    completed: 0,
    label: "qwen-4b",
    state: "running",
  });
  assert.deepEqual(parseCampaignModelProgress("[sample-done 1/2] qwen-4b elapsed_ms=317827"), {
    current: 1,
    total: 2,
    completed: 1,
    label: "qwen-4b",
    state: "completed",
  });
  assert.equal(parseCampaignModelProgress("[sample 3/2] invalid"), null);
  assert.equal(
    campaignUserFacingIssue("The shallow scan completed without one new shallow result session."),
    "The initial model check completed without one new initial result session.",
  );
  assert.equal(
    campaignUserFacingIssue("Qwen: no shallow baseline matches target context; shallow rows disagree."),
    "Qwen: no initial check result matches target context; initial check results disagree.",
  );
});

function writeCampaignArtifacts(resultsDir) {
  const batsDir = join(resultsDir, "current", "launchers");
  mkdirSync(batsDir, { recursive: true });
  mkdirSync(join(resultsDir, "decisions"), { recursive: true });
  writeFileSync(join(resultsDir, "current", "recommendation.json"), "{}\n", "utf8");
  writeFileSync(join(resultsDir, "current", "report.html"), "legacy report\n", "utf8");
  writeFileSync(join(resultsDir, "current", "report-v2.html"), "report v2\n", "utf8");
  writeFileSync(join(batsDir, "recommended.bat"), "@echo off\n", "utf8");
  writeFileSync(join(batsDir, "recommended.sh"), "#!/bin/sh\n", "utf8");
}

function frontierCandidate(runConfigId, modelPath, variant) {
  return {
    candidate: {
      runConfigId,
      model: "same-display-name",
      baseline: {
        id: `${runConfigId}-baseline`,
        run_config_id: runConfigId,
        model: "same-display-name",
        model_path: modelPath,
        variant,
      },
      workloads: {},
    },
  };
}

function modelFrontier(exactModelId, modelPath, variant, candidate) {
  return {
    exactModelId,
    model: "same-display-name",
    modelPath,
    variant,
    frontier: [candidate],
  };
}

test("campaign cleanup removes temporary recommendation, reports, and both canonical launchers", () => {
  const resultsDir = mkdtempSync(join(tmpdir(), "calibr-campaign-cleanup-"));
  try {
    writeCampaignArtifacts(resultsDir);
    cleanupCampaignArtifacts({ resultsDir });
    assert.equal(existsSync(join(resultsDir, "current", "recommendation.json")), false);
    assert.equal(existsSync(join(resultsDir, "current", "report.html")), false);
    assert.equal(existsSync(join(resultsDir, "current", "report-v2.html")), false);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.bat")), false);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.sh")), false);

    writeCampaignArtifacts(resultsDir);
    cleanupCampaignArtifacts({ resultsDir, preserveRecommendation: true });
    assert.equal(existsSync(join(resultsDir, "current", "recommendation.json")), true);
    assert.equal(existsSync(join(resultsDir, "current", "report.html")), false);

    assert.equal(existsSync(join(resultsDir, "current", "report-v2.html")), false);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.bat")), false);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.sh")), false);

    writeCampaignArtifacts(resultsDir);
    cleanupCampaignArtifacts({ resultsDir, preserveRecommendation: true, preserveReports: true });
    assert.equal(existsSync(join(resultsDir, "current", "recommendation.json")), true);
    assert.equal(existsSync(join(resultsDir, "current", "report.html")), true);
    assert.equal(existsSync(join(resultsDir, "current", "report-v2.html")), true);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.bat")), false);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.sh")), false);
  } finally {
    rmSync(resultsDir, { recursive: true, force: true });
  }
});

test("campaign decision cleanup removes completed and interrupted stage artifacts", () => {
  const resultsDir = mkdtempSync(join(tmpdir(), "calibr-campaign-decisions-"));
  const decisionDir = join(resultsDir, "decisions", "compare-models-test");
  try {
    mkdirSync(join(decisionDir, "nested"), { recursive: true });
    writeFileSync(join(decisionDir, "stage-1.json"), "{}\n", "utf8");
    writeFileSync(join(decisionDir, "nested", ".calibr-guided-decision.tmp"), "partial", "utf8");

    cleanupCampaignDecisionDirectory(decisionDir);

    assert.equal(existsSync(decisionDir), false);
    assert.doesNotThrow(() => cleanupCampaignDecisionDirectory(decisionDir));
  } finally {
    rmSync(resultsDir, { recursive: true, force: true });
  }
});

test("campaign artifact snapshot restores exact bytes and prior absence", () => {
  const resultsDir = mkdtempSync(join(tmpdir(), "calibr-campaign-snapshot-"));
  try {
    writeCampaignArtifacts(resultsDir);
    rmSync(join(resultsDir, "current", "report-v2.html"), { force: true });
    rmSync(join(resultsDir, "current", "launchers", "recommended.sh"), { force: true });
    writeFileSync(join(resultsDir, "decisions", "layer2-policy-input.json"), "old policy\n", "utf8");
    const snapshot = captureCampaignArtifactSnapshot({ resultsDir });

    writeFileSync(join(resultsDir, "current", "recommendation.json"), "replacement\n", "utf8");
    writeFileSync(join(resultsDir, "current", "report.html"), "replacement legacy\n", "utf8");
    writeFileSync(join(resultsDir, "current", "report-v2.html"), "replacement v2\n", "utf8");
    writeFileSync(join(resultsDir, "current", "launchers", "recommended.bat"), "replacement bat\n", "utf8");
    writeFileSync(join(resultsDir, "current", "launchers", "recommended.sh"), "replacement sh\n", "utf8");
    writeFileSync(join(resultsDir, "decisions", "layer2-policy-input.json"), "replacement policy\n", "utf8");
    writeFileSync(join(resultsDir, "decisions", "layer2-campaign-inventory.json"), "replacement inventory\n", "utf8");

    restoreCampaignArtifactSnapshot(snapshot, { resultsDir });

    assert.equal(readFileSync(join(resultsDir, "current", "recommendation.json"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(resultsDir, "current", "report.html"), "utf8"), "legacy report\n");
    assert.equal(readFileSync(join(resultsDir, "current", "launchers", "recommended.bat"), "utf8"), "@echo off\n");
    assert.equal(existsSync(join(resultsDir, "current", "report-v2.html")), false);
    assert.equal(existsSync(join(resultsDir, "current", "launchers", "recommended.sh")), false);
    assert.equal(readFileSync(join(resultsDir, "decisions", "layer2-policy-input.json"), "utf8"), "old policy\n");
    assert.equal(existsSync(join(resultsDir, "decisions", "layer2-campaign-inventory.json")), false);

    writeFileSync(join(resultsDir, "current", "recommendation.json"), "temporary recommendation\n", "utf8");
    writeFileSync(join(resultsDir, "decisions", "layer2-policy-input.json"), "new policy\n", "utf8");
    writeFileSync(join(resultsDir, "decisions", "layer2-campaign-inventory.json"), "new inventory\n", "utf8");
    restoreCampaignArtifactSnapshot(snapshot, {
      resultsDir,
      includeProvenance: false,
    });

    assert.equal(readFileSync(join(resultsDir, "current", "recommendation.json"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(resultsDir, "decisions", "layer2-policy-input.json"), "utf8"), "new policy\n");
    assert.equal(readFileSync(join(resultsDir, "decisions", "layer2-campaign-inventory.json"), "utf8"), "new inventory\n");
  } finally {
    rmSync(resultsDir, { recursive: true, force: true });
  }
});

test("campaign artifact snapshot restores canonical and provenance mtimes", () => {
  const resultsDir = mkdtempSync(join(tmpdir(), "calibr-campaign-snapshot-mtime-"));
  try {
    writeCampaignArtifacts(resultsDir);
    const reportPath = join(resultsDir, "current", "report.html");
    const policyPath = join(resultsDir, "decisions", "layer2-policy-input.json");
    writeFileSync(policyPath, "old policy\n", "utf8");
    const reportMtime = new Date("2020-01-02T03:04:05.000Z");
    const policyMtime = new Date("2021-02-03T04:05:06.000Z");
    utimesSync(reportPath, reportMtime, reportMtime);
    utimesSync(policyPath, policyMtime, policyMtime);
    const snapshot = captureCampaignArtifactSnapshot({ resultsDir });

    writeFileSync(reportPath, "replacement report\n", "utf8");
    writeFileSync(policyPath, "replacement policy\n", "utf8");
    restoreCampaignArtifactSnapshot(snapshot, { resultsDir });

    const toleranceMs = 1500;
    assert.ok(Math.abs(statSync(reportPath).mtimeMs - reportMtime.getTime()) <= toleranceMs);
    assert.ok(Math.abs(statSync(policyPath).mtimeMs - policyMtime.getTime()) <= toleranceMs);
  } finally {
    rmSync(resultsDir, { recursive: true, force: true });
  }
});

test("campaign artifact snapshot restores executable and provenance file modes", {
  skip: process.platform === "win32",
}, () => {
  const resultsDir = mkdtempSync(join(tmpdir(), "calibr-campaign-snapshot-mode-"));
  try {
    writeCampaignArtifacts(resultsDir);
    const launcherPath = join(resultsDir, "current", "launchers", "recommended.sh");
    const policyPath = join(resultsDir, "decisions", "layer2-policy-input.json");
    writeFileSync(policyPath, "old policy\n", "utf8");
    chmodSync(launcherPath, 0o755);
    chmodSync(policyPath, 0o640);
    const snapshot = captureCampaignArtifactSnapshot({ resultsDir });

    chmodSync(launcherPath, 0o600);
    chmodSync(policyPath, 0o600);
    restoreCampaignArtifactSnapshot(snapshot, { resultsDir });

    assert.equal(statSync(launcherPath).mode & 0o777, 0o755);
    assert.equal(statSync(policyPath).mode & 0o777, 0o640);
  } finally {
    rmSync(resultsDir, { recursive: true, force: true });
  }
});

test("campaign summary counts same-label variants by exact model identity", () => {
  const q8 = frontierCandidate("q8", "C:/models/shared-q8.gguf", "Q8_0");
  const q4 = frontierCandidate("q4", "C:/models/shared-q4.gguf", "Q4_K_M");
  const group = {
    winnerModel: null,
    winnerVariant: null,
    winnerExactModelId: null,
    frontier: [q8, q4],
    modelFrontiers: [
      modelFrontier("c:/models/shared-q8.gguf|q8_0", "C:/models/shared-q8.gguf", "Q8_0", q8),
      modelFrontier("c:/models/shared-q4.gguf|q4_k_m", "C:/models/shared-q4.gguf", "Q4_K_M", q4),
    ],
  };

  assert.equal(layer2AlternativeModelCount(group), 2);
  assert.equal(layer2CampaignOutcome(group), "2 model alternatives");
});

test("campaign summary preserves case-sensitive POSIX model identities", () => {
  const upper = frontierCandidate("upper", "/models/Case.gguf", "Q4_K_M");
  const lower = frontierCandidate("lower", "/models/case.gguf", "Q4_K_M");
  const group = {
    winnerModel: null,
    winnerVariant: null,
    winnerExactModelId: null,
    frontier: [upper, lower],
    modelFrontiers: [
      modelFrontier("/models/Case.gguf :: Q4_K_M", "/models/Case.gguf", "Q4_K_M", upper),
      modelFrontier("/models/case.gguf :: Q4_K_M", "/models/case.gguf", "Q4_K_M", lower),
    ],
  };

  assert.equal(layer2AlternativeModelCount(group), 2);
});
test("campaign summary resolves a winner through winnerExactModelId and variant", () => {
  const q8 = frontierCandidate("q8", "C:/models/shared-q8.gguf", "Q8_0");
  const q4 = frontierCandidate("q4", "C:/models/shared-q4.gguf", "Q4_K_M");
  const group = {
    winnerModel: "same-display-name",
    winnerVariant: "Q8_0",
    winnerExactModelId: "c:/models/shared-q8.gguf|q8_0",
    frontier: [q8],
    modelFrontiers: [
      modelFrontier("c:/models/shared-q8.gguf|q8_0", "C:/models/shared-q8.gguf", "Q8_0", q8),
      modelFrontier("c:/models/shared-q4.gguf|q4_k_m", "C:/models/shared-q4.gguf", "Q4_K_M", q4),
    ],
  };

  assert.equal(layer2CampaignOutcome(group), "same-display-name [Q8_0]");
});
