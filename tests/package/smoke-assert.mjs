import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const failures = [];
function check(name, condition, detail = "") {
  if (condition) console.log(`  ok  ${name}`);
  else {
    failures.push(`${name}${detail ? ` - ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ""}`);
  }
}

function findFiles(root, predicate) {
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, predicate));
    else if (entry.isFile() && predicate(entry.name)) found.push(path);
  }
  return found;
}

const mod = await import("calibr/dist/console/api.js");
const installedRoot = resolve("node_modules", "calibr");
check("CALIBR_BUNDLED is true", mod.CALIBR_BUNDLED === true, String(mod.CALIBR_BUNDLED));
check(
  "package root resolves to the installed package",
  mod.CALIBR_ROOT.replace(/\\/g, "/").endsWith("node_modules/calibr"),
  mod.CALIBR_ROOT,
);
check(
  "installed package contains no PowerShell",
  findFiles(installedRoot, (name) => name.toLowerCase().endsWith(".ps1")).length === 0,
);

const topLevel = readdirSync(installedRoot).sort();
for (const required of ["adapters", "config", "dist", "templates", "LICENSE", "README.md", "package.json"]) {
  check(`package contains ${required}`, topLevel.includes(required), topLevel.join(", "));
}
for (const forbidden of ["data", "state", "cache", "results", "log", "tests", "engine", "console", "scripts"]) {
  check(`package excludes ${forbidden}`, !topLevel.includes(forbidden), topLevel.join(", "));
}

for (const [name, path] of [
  ["default config", mod.packagePaths.configDefault],
  ["model catalog", mod.packagePaths.catalog],
  ["bench presets", mod.packagePaths.defaultPresets],
  ["V1 report template", mod.packagePaths.reportTemplate],
  ["V2 report template", mod.packagePaths.reportV2Template],
]) {
  check(`${name} is bundled`, existsSync(path), path);
}

for (const [name, helper] of [
  ["calibr-metrics-adapter.exe", mod.packagePaths.metricsAdapter],
  ["calibr-dialog-adapter.exe", mod.packagePaths.dialogAdapter],
]) {
  const sidecar = `${helper}.sha256`;
  check(`native adapter is bundled: ${name}`, existsSync(helper), helper);
  check(`native adapter checksum is bundled: ${name}`, existsSync(sidecar), sidecar);
  if (existsSync(helper) && existsSync(sidecar)) {
    const actual = createHash("sha256").update(readFileSync(helper)).digest("hex");
    const declared = readFileSync(sidecar, "utf8").trim().split(/\s+/)[0]?.toLowerCase();
    check(`native adapter checksum matches: ${name}`, declared === actual, `declared=${declared} actual=${actual}`);
  }
}

const catalog = mod.readModelCatalog();
check("model catalog is parseable", Array.isArray(catalog) && catalog.length > 0, String(catalog?.length));
const presets = mod.readPresetCatalog();
check(
  "default presets are parseable",
  ["all", "low", "middle", "high", "ultra"].every((name) => Boolean(presets[name])),
  Object.keys(presets).join(", "),
);

for (const [envName, actual] of [
  ["CALIBR_STATE_DIR", mod.runtimePaths.state],
  ["CALIBR_CACHE_DIR", mod.runtimePaths.cache],
  ["CALIBR_RESULTS_DIR", mod.runtimePaths.results],
  ["CALIBR_LOG_DIR", mod.runtimePaths.log],
]) {
  check(`${envName} controls its runtime root`, resolve(actual) === resolve(process.env[envName]), `${actual}`);
  check(`${envName} root exists`, existsSync(actual), actual);
}
check("default model download is under cache", mod.downloadDestination({}).startsWith(mod.runtimePaths.cache));

const status = mod.readStatus();
check("status reports bundled package", status.bundled === true);
check("status exposes state root", status.stateDir === mod.runtimePaths.state);
check("status exposes cache root", status.cacheDir === mod.runtimePaths.cache);
check("status exposes results root", status.resultsDir === mod.runtimePaths.results);
check("status exposes log root", status.logDir === mod.runtimePaths.log);
check("results constant names the root", mod.CALIBR_RESULTS_DIR === mod.runtimePaths.results);
check("runs constant names raw rows", mod.CALIBR_RUNS_DIR === mod.runtimePaths.runs);
check("fresh catalog and plan are empty", status.catalogCount === 0 && status.planCount === 0);
check(
  "Guided workflow entrypoint is bundled",
  existsSync(mod.CALIBR_NODE_GUIDED_WORKFLOW),
  mod.CALIBR_NODE_GUIDED_WORKFLOW,
);

const worker = mod.runGuidedEngine(["all", "-DefinitelyInvalid"]);
let workerOutput = "";
worker.proc.stdout?.on("data", (chunk) => {
  workerOutput += String(chunk);
});
worker.proc.stderr?.on("data", (chunk) => {
  workerOutput += String(chunk);
});
const workerCode = await worker.done;
check("Guided worker module graph launches", workerCode === 1, `exit=${workerCode}`);
check(
  "Guided worker reports a structured parser failure",
  workerOutput.includes(
    "[FAIL] unsupported Node Guided Run option '-DefinitelyInvalid'",
  ),
  workerOutput,
);
check(
  "Guided worker does not fail module resolution",
  !workerOutput.includes("MODULE_NOT_FOUND"),
  workerOutput,
);

if (failures.length > 0) {
  console.error(`\nsmoke-assert: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("\nsmoke-assert: all checks passed");
