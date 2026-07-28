import { test } from "node:test";
import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

const migrationSource = new URL(
  "../../scripts/maintenance/migrate-runtime-layout.mjs",
  import.meta.url,
);

async function fixtureFile(root, relativePath, contents = relativePath) {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
}

test("legacy runtime migration archives first, maps domains, and resumes", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "calibr-runtime-migration-fixture-"));
  const archiveRoot = await mkdtemp(join(tmpdir(), "calibr-runtime-migration-archive-"));
  t.after(async () => {
    await Promise.all([
      rm(fixture, { recursive: true, force: true }),
      rm(archiveRoot, { recursive: true, force: true }),
    ]);
  });

  const script = join(fixture, "scripts", "maintenance", "migrate-runtime-layout.mjs");
  await mkdir(dirname(script), { recursive: true });
  await copyFile(migrationSource, script);

  for (const path of [
    "data/results/run.json",
    "data/campaign-decisions/decision.json",
    "data/logs/action.log",
    "data/llama-bin/b1/cuda-13.3/llama-server.exe",
    "data/reports/historical.html",
    "data/report-v3-a.html",
    "data/report-v2.html",
    "data/report.html",
    "data/recommendation.json",
    "data/bats/launch.bat",
    "data/calibrations/existing.json",
    "data/offload-calibration-test.json",
    "data/offload-calibration-test.stdout.log",
    "data/catalog.json",
    "config.json",
    "report_ui/demo.html",
    "output/uat/artifact.png",
  ]) {
    await fixtureFile(fixture, path);
  }
  for (const path of [
    "state",
    "cache",
    "results/runs",
    "results/decisions",
    "results/current/launchers",
    "log",
    "config",
  ]) {
    await mkdir(join(fixture, path), { recursive: true });
  }

  const run = () => spawnSync(
    process.execPath,
    [script, "--apply", "--archive-root", archiveRoot],
    { cwd: fixture, encoding: "utf8" },
  );
  const first = run();
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);

  for (const path of [
    "cache/llama/b1/cuda-13.3/llama-server.exe",
    "results/runs/run.json",
    "results/decisions/decision.json",
    "results/current/report.html",
    "results/current/report-v2.html",
    "results/current/recommendation.json",
    "results/current/launchers/launch.bat",
    "state/catalog.json",
    "state/calibrations/offload-calibration-test.json",
    "log/legacy/offload-calibration-test.stdout.log",
    "config/config.json",
  ]) {
    assert.equal(existsSync(join(fixture, path)), true, path);
  }
  for (const path of ["data", "report_ui", "output", "config.json"]) {
    assert.equal(existsSync(join(fixture, path)), false, path);
  }

  const archive = join(archiveRoot, "llm-lab-runtime-layout");
  for (const path of [
    "data/reports/historical.html",
    "data/report-v3-a.html",
    "root-config.json",
    "report_ui/demo.html",
    "output/uat/artifact.png",
  ]) {
    assert.equal(existsSync(join(archive, path)), true, path);
  }
  assert.equal(existsSync(join(fixture, "results", "current", "report-v3-a.html")), false);

  const manifest = JSON.parse(await readFile(join(archive, "manifest.json"), "utf8"));
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.kind, "calibr-runtime-layout-legacy-archive");
  assert.ok(manifest.files.length >= 17);
  assert.ok(manifest.files.every((entry) => /^[a-f0-9]{64}$/.test(entry.sha256)));

  const second = run();
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.match(second.stdout, /Migration complete/);
});
