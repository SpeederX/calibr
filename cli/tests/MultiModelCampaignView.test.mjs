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
  cleanupCampaignArtifacts,
  restoreCampaignArtifactSnapshot,
  layer2AlternativeModelCount,
  layer2CampaignOutcome,
} from "../dist/guidedRun/MultiModelCampaignView.js";

function writeCampaignArtifacts(dataDir) {
  const batsDir = join(dataDir, "bats");
  mkdirSync(batsDir, { recursive: true });
  writeFileSync(join(dataDir, "recommendation.json"), "{}\n", "utf8");
  writeFileSync(join(dataDir, "report.html"), "legacy report\n", "utf8");
  writeFileSync(join(dataDir, "report-v2.html"), "report v2\n", "utf8");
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
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-campaign-cleanup-"));
  try {
    writeCampaignArtifacts(dataDir);
    cleanupCampaignArtifacts({ dataDir });
    assert.equal(existsSync(join(dataDir, "recommendation.json")), false);
    assert.equal(existsSync(join(dataDir, "report.html")), false);
    assert.equal(existsSync(join(dataDir, "report-v2.html")), false);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.bat")), false);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.sh")), false);

    writeCampaignArtifacts(dataDir);
    cleanupCampaignArtifacts({ dataDir, preserveRecommendation: true });
    assert.equal(existsSync(join(dataDir, "recommendation.json")), true);
    assert.equal(existsSync(join(dataDir, "report.html")), false);

    assert.equal(existsSync(join(dataDir, "report-v2.html")), false);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.bat")), false);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.sh")), false);

    writeCampaignArtifacts(dataDir);
    cleanupCampaignArtifacts({ dataDir, preserveRecommendation: true, preserveReports: true });
    assert.equal(existsSync(join(dataDir, "recommendation.json")), true);
    assert.equal(existsSync(join(dataDir, "report.html")), true);
    assert.equal(existsSync(join(dataDir, "report-v2.html")), true);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.bat")), false);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.sh")), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("campaign artifact snapshot restores exact bytes and prior absence", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-campaign-snapshot-"));
  try {
    writeCampaignArtifacts(dataDir);
    rmSync(join(dataDir, "report-v2.html"), { force: true });
    rmSync(join(dataDir, "bats", "recommended.sh"), { force: true });
    writeFileSync(join(dataDir, "layer2-policy-input.json"), "old policy\n", "utf8");
    const snapshot = captureCampaignArtifactSnapshot({ dataDir });

    writeFileSync(join(dataDir, "recommendation.json"), "replacement\n", "utf8");
    writeFileSync(join(dataDir, "report.html"), "replacement legacy\n", "utf8");
    writeFileSync(join(dataDir, "report-v2.html"), "replacement v2\n", "utf8");
    writeFileSync(join(dataDir, "bats", "recommended.bat"), "replacement bat\n", "utf8");
    writeFileSync(join(dataDir, "bats", "recommended.sh"), "replacement sh\n", "utf8");
    writeFileSync(join(dataDir, "layer2-policy-input.json"), "replacement policy\n", "utf8");
    writeFileSync(join(dataDir, "layer2-campaign-inventory.json"), "replacement inventory\n", "utf8");

    restoreCampaignArtifactSnapshot(snapshot, { dataDir });

    assert.equal(readFileSync(join(dataDir, "recommendation.json"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(dataDir, "report.html"), "utf8"), "legacy report\n");
    assert.equal(readFileSync(join(dataDir, "bats", "recommended.bat"), "utf8"), "@echo off\n");
    assert.equal(existsSync(join(dataDir, "report-v2.html")), false);
    assert.equal(existsSync(join(dataDir, "bats", "recommended.sh")), false);
    assert.equal(readFileSync(join(dataDir, "layer2-policy-input.json"), "utf8"), "old policy\n");
    assert.equal(existsSync(join(dataDir, "layer2-campaign-inventory.json")), false);

    writeFileSync(join(dataDir, "recommendation.json"), "temporary recommendation\n", "utf8");
    writeFileSync(join(dataDir, "layer2-policy-input.json"), "new policy\n", "utf8");
    writeFileSync(join(dataDir, "layer2-campaign-inventory.json"), "new inventory\n", "utf8");
    restoreCampaignArtifactSnapshot(snapshot, {
      dataDir,
      includeProvenance: false,
    });

    assert.equal(readFileSync(join(dataDir, "recommendation.json"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(dataDir, "layer2-policy-input.json"), "utf8"), "new policy\n");
    assert.equal(readFileSync(join(dataDir, "layer2-campaign-inventory.json"), "utf8"), "new inventory\n");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("campaign artifact snapshot restores canonical and provenance mtimes", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-campaign-snapshot-mtime-"));
  try {
    writeCampaignArtifacts(dataDir);
    const reportPath = join(dataDir, "report.html");
    const policyPath = join(dataDir, "layer2-policy-input.json");
    writeFileSync(policyPath, "old policy\n", "utf8");
    const reportMtime = new Date("2020-01-02T03:04:05.000Z");
    const policyMtime = new Date("2021-02-03T04:05:06.000Z");
    utimesSync(reportPath, reportMtime, reportMtime);
    utimesSync(policyPath, policyMtime, policyMtime);
    const snapshot = captureCampaignArtifactSnapshot({ dataDir });

    writeFileSync(reportPath, "replacement report\n", "utf8");
    writeFileSync(policyPath, "replacement policy\n", "utf8");
    restoreCampaignArtifactSnapshot(snapshot, { dataDir });

    const toleranceMs = 1500;
    assert.ok(Math.abs(statSync(reportPath).mtimeMs - reportMtime.getTime()) <= toleranceMs);
    assert.ok(Math.abs(statSync(policyPath).mtimeMs - policyMtime.getTime()) <= toleranceMs);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("campaign artifact snapshot restores executable and provenance file modes", {
  skip: process.platform === "win32",
}, () => {
  const dataDir = mkdtempSync(join(tmpdir(), "calibr-campaign-snapshot-mode-"));
  try {
    writeCampaignArtifacts(dataDir);
    const launcherPath = join(dataDir, "bats", "recommended.sh");
    const policyPath = join(dataDir, "layer2-policy-input.json");
    writeFileSync(policyPath, "old policy\n", "utf8");
    chmodSync(launcherPath, 0o755);
    chmodSync(policyPath, 0o640);
    const snapshot = captureCampaignArtifactSnapshot({ dataDir });

    chmodSync(launcherPath, 0o600);
    chmodSync(policyPath, 0o600);
    restoreCampaignArtifactSnapshot(snapshot, { dataDir });

    assert.equal(statSync(launcherPath).mode & 0o777, 0o755);
    assert.equal(statSync(policyPath).mode & 0o777, 0o640);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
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
