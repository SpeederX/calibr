#!/usr/bin/env node
/**
 * One-way local maintenance migration for the pre-runtime-layout checkout.
 * It is deliberately dry-run by default: pass --apply and an external archive
 * root only after reviewing its printed mapping.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const archiveFlag = args.indexOf("--archive-root");
const defaultArchiveRoot = process.platform === "win32" ? "D:\\calibr_archive" : "/var/tmp/calibr_archive";
const archiveRoot = resolve(archiveFlag >= 0 ? args[archiveFlag + 1] || "" : defaultArchiveRoot);

function usage(exitCode = 0) {
  console.log("Usage: node scripts/maintenance/migrate-runtime-layout.mjs [--apply] [--archive-root ABSOLUTE_PATH]");
  console.log("Dry-run is the default. --apply first archives legacy data and root config.json, then relocates without overwriting.");
  process.exit(exitCode);
}
if (args.includes("--help") || args.includes("-h")) usage();
if (archiveFlag >= 0 && !args[archiveFlag + 1]) usage(2);
if (!isAbsolute(archiveRoot)) throw new Error("--archive-root must be an absolute path.");

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}
function repoTarget(...parts) {
  const target = resolve(repoRoot, ...parts);
  if (!inside(repoRoot, target)) throw new Error(`Unsafe repository target: ${target}`);
  return target;
}
function archiveTarget(...parts) {
  const target = resolve(archiveRoot, ...parts);
  if (!inside(archiveRoot, target)) throw new Error(`Unsafe archive target: ${target}`);
  return target;
}
if (inside(repoRoot, archiveRoot)) throw new Error("--archive-root must be external to the repository.");

const legacyData = repoTarget("data");
const rootConfig = repoTarget("config.json");
const legacyReportUi = repoTarget("report_ui");
const legacyOutput = repoTarget("output");
const archiveDir = archiveTarget("llm-lab-runtime-layout");
const archiveManifest = join(archiveDir, "manifest.json");

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function fileInventory(root) {
  if (!existsSync(root)) return [];
  const rows = [];
  async function visit(current) {
    const info = await stat(current);
    if (info.isDirectory()) {
      for (const name of (await readdir(current)).sort()) await visit(join(current, name));
    } else if (info.isFile()) {
      rows.push({ path: relative(root, current).replaceAll("\\", "/"), bytes: info.size, sha256: await hashFile(current) });
    }
  }
  await visit(root);
  return rows;
}
async function sameFile(left, right) {
  if (!existsSync(left) || !existsSync(right)) return false;
  const [a, b] = await Promise.all([stat(left), stat(right)]);
  return a.isFile() && b.isFile() && a.size === b.size && await hashFile(left) === await hashFile(right);
}
async function copyNoOverwrite(source, destination) {
  if (!existsSync(source)) return "missing";
  if (existsSync(destination)) return "exists";
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
  return "copied";
}
async function verifyTree(source, destination) {
  const sourceFiles = await fileInventory(source);
  const destinationFiles = await fileInventory(destination);
  return JSON.stringify(sourceFiles) === JSON.stringify(destinationFiles);
}
async function archiveLegacy() {
  const sources = [
    { source: legacyData, archivePath: "data" },
    { source: rootConfig, archivePath: "root-config.json" },
    // Historical report/UAT artifacts are preserved externally, never
    // promoted into active results/current.
    { source: legacyReportUi, archivePath: "report_ui" },
    { source: legacyOutput, archivePath: "output" },
  ];
  if (existsSync(archiveManifest)) {
    const manifest = JSON.parse(await readFile(archiveManifest, "utf8"));
    if (manifest.schema_version !== 1 || !Array.isArray(manifest.files)) throw new Error(`Unsupported archive manifest: ${archiveManifest}`);
    const verified = await Promise.all(manifest.files.map(async (entry) => {
      const path = archiveTarget("llm-lab-runtime-layout", entry.path);
      return typeof entry.sha256 === "string" && await sameFile(path, path) && await hashFile(path) === entry.sha256;
    }));
    if (!verified.every(Boolean)) throw new Error(`Existing archive verification failed: ${archiveDir}`);
    for (const { source, archivePath } of sources) {
      if (existsSync(source) && !(await verifyTree(source, archiveTarget("llm-lab-runtime-layout", archivePath)))) {
        throw new Error(`Legacy source changed after the archive manifest was created: ${source}`);
      }
    }
    return;
  }
  await mkdir(archiveDir, { recursive: true });
  for (const { source, archivePath } of sources) {
    const destination = archiveTarget("llm-lab-runtime-layout", archivePath);
    const outcome = await copyNoOverwrite(source, destination);
    if (outcome === "exists" && !(await verifyTree(source, destination))) throw new Error(`Archive destination already exists with different contents: ${destination}`);
    if (outcome === "copied" && !(await verifyTree(source, destination))) throw new Error(`Archive verification failed: ${destination}`);
  }
  const files = (await Promise.all(sources.map(async ({ archivePath }) => (await fileInventory(archiveTarget("llm-lab-runtime-layout", archivePath)))
    .map((entry) => ({ ...entry, path: `${archivePath}${entry.path ? `/${entry.path}` : ""}` }))))).flat();
  const manifestTemp = `${archiveManifest}.tmp-${process.pid}`;
  await writeFile(manifestTemp, JSON.stringify({ schema_version: 1, kind: "calibr-runtime-layout-legacy-archive", created_at: new Date().toISOString(), repo_root: repoRoot, files }, null, 2) + "\n", "utf8");
  await rename(manifestTemp, archiveManifest);
}

function archiveOnlyLegacyEntry(name) {
  return name === "reports"
    || name === "report.html"
    || name === "repairs"
    || /^overnight-backup-/i.test(name)
    || /^report-v(?!2\.html$)/i.test(name)
    || /^demo-evidence-/i.test(name)
    || /^uat-run-notes-/i.test(name);
}

function destinationForLegacyEntry(name) {
  if (name === "results") return repoTarget("results", "runs");
  if (name === "campaign-decisions") return repoTarget("results", "decisions");
  if (name === "logs") return repoTarget("log");
  if (name === "downloaded-models") return repoTarget("cache", "downloaded-models");
  if (name === "llama-bin") return repoTarget("cache", "llama");
  if (name === "report-v2.html" || name === "recommendation.json") return repoTarget("results", "current", name);
  if (name === "bats") return repoTarget("results", "current", "launchers");
  if (name === "diagnostics") return repoTarget("state", "diagnostics");
  if (name === "doctor-report.json") return repoTarget("state", "diagnostics", name);
  if (name === "calibrations") return repoTarget("state", "calibrations");
  if (/^(?:moe|offload)-calibration-.*\.json$/i.test(name)) return repoTarget("state", "calibrations", name);
  if (/\.(?:stdout|stderr)\.log$/i.test(name)) return repoTarget("log", "legacy", name);
  if (/^layer2-(?:campaign-inventory|policy-input)\.json$/i.test(name)) return repoTarget("results", "decisions", name);
  return repoTarget("state", name);
}
async function relocationPlan() {
  const rows = [];
  if (existsSync(legacyData)) {
    for (const name of (await readdir(legacyData)).sort()) {
      if (!archiveOnlyLegacyEntry(name)) {
        rows.push({ source: join(legacyData, name), destination: destinationForLegacyEntry(name), label: `data/${name}` });
      }
    }
  }
  if (existsSync(rootConfig)) rows.push({ source: rootConfig, destination: repoTarget("config", "config.json"), label: "config.json" });
  return rows;
}
async function relocate(row) {
  if (!inside(repoRoot, row.source) || !inside(repoRoot, row.destination)) throw new Error(`Unsafe relocation: ${row.label}`);
  if (!existsSync(row.source)) return "already-relocated";
  if (existsSync(row.destination)) {
    if (await verifyTree(row.source, row.destination)) { await rm(row.source, { recursive: true, force: true }); return "verified-existing"; }
    const destinationInfo = await stat(row.destination);
    if (!destinationInfo.isDirectory() || (await readdir(row.destination)).length !== 0) {
      return "destination-exists-no-overwrite";
    }
    // Runtime path initialization may have created an empty leaf directory.
    // Removing that verified-empty leaf lets the exact legacy tree replace it
    // without ever merging into or overwriting user data.
    await rm(row.destination, { recursive: true });
  }
  await mkdir(dirname(row.destination), { recursive: true });
  // Copy, hash-verify, then remove: this is resumable across volumes and
  // never removes a legacy source until its exact destination is proven.
  await cp(row.source, row.destination, { recursive: true, force: false, errorOnExist: true });
  if (!(await verifyTree(row.source, row.destination))) throw new Error(`Destination verification failed: ${row.label}`);
  await rm(row.source, { recursive: true, force: true });
  return "relocated";
}

const plan = await relocationPlan();
console.log(`Repository: ${repoRoot}`);
console.log(`Archive:    ${archiveDir}`);
console.log(`${apply ? "APPLY" : "DRY RUN"}: archive complete legacy data/ and root config.json before relocation.`);
for (const row of plan) console.log(`${row.label} -> ${relative(repoRoot, row.destination).replaceAll("\\", "/")}`);
if (!apply) {
  console.log("No files changed. Re-run with --apply after reviewing this mapping.");
  process.exit(0);
}
await archiveLegacy();
for (const row of plan) console.log(`${await relocate(row)}: ${row.label}`);
if (existsSync(legacyData)) {
  for (const name of (await readdir(legacyData)).sort()) {
    if (archiveOnlyLegacyEntry(name)) {
      await rm(join(legacyData, name), { recursive: true, force: true });
      console.log(`archived-and-removed: data/${name}`);
    }
  }
}
if (existsSync(legacyData) && (await readdir(legacyData)).length === 0) await rm(legacyData, { recursive: true, force: true });
// These source-root artifacts have no active runtime destination. They are
// removed only after archiveLegacy() verifies its complete hash manifest.
for (const path of [legacyReportUi, legacyOutput]) {
  if (existsSync(path)) { await rm(path, { recursive: true, force: true }); console.log(`archived-and-removed: ${basename(path)}`); }
}
console.log("Migration complete. Legacy reports remain in the external archive; results/current contains only canonical current artifacts.");
