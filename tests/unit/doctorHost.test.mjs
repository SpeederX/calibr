// Contract checks for the Node-owned Doctor host. These deliberately exercise
// the real local probes, but assert only stable report/export guarantees.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";

const doctorDataDir = mkdtempSync(join(tmpdir(), "calibr-doctor-test-"));
process.env.CALIBR_STATE_DIR = join(doctorDataDir, "state");
process.env.CALIBR_CACHE_DIR = join(doctorDataDir, "cache");
process.env.CALIBR_RESULTS_DIR = join(doctorDataDir, "results");
process.env.CALIBR_LOG_DIR = join(doctorDataDir, "log");
const {
  assessDoctorGuidedBackend,
  doctorArchitectureName,
  doctorLlamaDependency,
  doctorNativeWindowsAdapterDependencies,
  doctorPlatformName,
  runDoctor,
  exportDoctor,
} = await import("../../dist/engine/diagnostics/doctor.js");

after(() => {
  rmSync(doctorDataDir, { recursive: true, force: true });
});

test("Doctor v1 preserves public platform and architecture names", () => {
  assert.equal(doctorPlatformName("win32"), "windows");
  assert.equal(doctorPlatformName("darwin"), "macos");
  assert.equal(doctorPlatformName("linux"), "linux");
  assert.equal(doctorArchitectureName("x64"), "X64");
  assert.equal(doctorArchitectureName("arm64"), "Arm64");
});

test("Doctor treats metrics as mandatory and dialogs as optional on Windows x64", () => {
  const missing = doctorNativeWindowsAdapterDependencies("win32", "x64", () => false);
  assert.equal(missing[0].name, "native-windows-metrics");
  assert.equal(missing[0].required, true);
  assert.equal(missing[0].check, "missing");
  assert.equal(missing[1].name, "native-windows-dialogs");
  assert.equal(missing[1].required, false);
  assert.equal(missing[1].check, "skipped");

  const present = doctorNativeWindowsAdapterDependencies("win32", "x64", () => true);
  assert.equal(present[0].check, "ok");
  assert.equal(present[1].check, "ok");
});

test("Doctor rejects executables whose successful help output is not llama-server help", () => {
  const dependency = doctorLlamaDependency(
    "C:\\tools\\not-llama.exe",
    {
      executable: "C:\\tools\\not-llama.exe",
      version: "unknown",
      options: [],
      cacheTypesK: [],
      cacheTypesV: [],
      helpExitCode: 0,
      ok: false,
      error: "llama-server help did not expose any CLI options",
    },
    false,
  );
  assert.equal(dependency.present, true);
  assert.equal(dependency.check, "fail");
});

test("Doctor never presents a CPU-only llama.cpp build as a supported fallback", () => {
  const cpuOnly = assessDoctorGuidedBackend(
    "C:\\llama\\llama-server.exe",
    true,
    ["cpu"],
  );
  assert.equal(cpuOnly.dependency.required, true);
  assert.equal(cpuOnly.dependency.check, "fail");
  assert.equal(cpuOnly.inference.gpuOffloadPossible, false);
  assert.equal(cpuOnly.inference.recommendedBackend, "cuda");
  assert.match(cpuOnly.inference.reason, /unavailable/i);

  const cuda = assessDoctorGuidedBackend(
    "C:\\llama\\llama-server.exe",
    true,
    ["cpu", "cuda"],
  );
  assert.equal(cuda.dependency.check, "ok");
  assert.equal(cuda.inference.gpuOffloadPossible, true);
});

test("Node Doctor returns the public v1 report without a PowerShell dependency", async () => {
  const result = await runDoctor(false);
  assert.equal(result.error, undefined);
  assert.equal(result.report?.schemaVersion, 1);
  assert.equal(typeof result.report?.generatedAt, "string");
  assert.equal(typeof result.report?.overallStatus, "string");
  assert.equal(typeof result.report?.inference?.recommendedBackend, "string");
  assert.ok(Array.isArray(result.report?.deps));
  assert.ok(result.report?.deps.some((entry) => entry.name === "node"));
  assert.ok(!result.report?.deps.some((entry) => entry.name === "powershell"));
  assert.equal(typeof result.report?.systemInfo.ram.totalMib, "number");
});

test("Node Doctor export writes parseable v1 JSON", async () => {
  const result = await exportDoctor(true);
  assert.ok(result.path, result.error);
  assert.ok(existsSync(result.path));
  const raw = readFileSync(result.path, "utf8");
  const report = JSON.parse(raw);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.extended, true);
  for (const sensitive of [os.homedir()].filter(Boolean)) {
    assert.doesNotMatch(raw.toLowerCase(), new RegExp(sensitive.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").toLowerCase()));
  }
  assert.equal(report.inference.recommendedBackend, "cuda");
  rmSync(result.path, { force: true });
});
