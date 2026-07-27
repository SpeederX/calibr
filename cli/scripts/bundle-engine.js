#!/usr/bin/env node
// Copies Node-required assets and the narrow PowerShell doctor boundary into
// cli/engine/ so an installed package retains its portable doctor.
// Runs automatically before `npm pack` / `npm publish` (via prepack).
import { copyFileSync, mkdirSync, existsSync, statSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "..");
const repoRoot = resolve(cliRoot, "..");
const engineDir = join(cliRoot, "engine");
const engineModulesDir = join(repoRoot, "engine");

const sources = [
  { src: join(repoRoot, "config.default.json"), required: true },
  // models_catalog.json drives the curated download catalog and the CLI's
  // pre-bench disk-space gate (downloadFootprintBytes / readModelCatalog).
  { src: join(repoRoot, "models_catalog.json"), required: true },
  // default_bench_presets.json: shipped hardware-tier presets
  // (low/middle/high/all) that the CLI's GuidedRunView preset row reads.
  { src: join(repoRoot, "default_bench_presets.json"), required: true },
  // report.template.html: required by the Node report publisher.
  { src: join(repoRoot, "report.template.html"), required: true },
  // V2 is emitted alongside the diagnostic report.
  { src: join(repoRoot, "report.v2.template.html"), required: true },
];

const doctorHost = join(repoRoot, "doctor.ps1");
const doctorModules = ["platform.ps1", "config.ps1", "llama.ps1", "doctor.ps1"]
  .map(name => ({ src: join(engineModulesDir, name), required: true }));

for (const { src, required } of sources) {
  if (!existsSync(src)) {
    if (required) {
      console.error(`bundle-engine: missing required source: ${src}`);
      process.exit(1);
    }
    continue;
  }
  if (!statSync(src).isFile()) {
    console.error(`bundle-engine: not a file: ${src}`);
    process.exit(1);
  }
}
for (const { src } of [{ src: doctorHost }, ...doctorModules]) {
  if (!existsSync(src) || !statSync(src).isFile()) {
    console.error(`bundle-engine: invalid engine module: ${src}`);
    process.exit(1);
  }
}

// `cli/engine` is generated package staging, never a source directory. Rebuild
// it from an exact allowlist so retired or locally generated files cannot leak
// into `npm pack`.
if (resolve(engineDir) !== resolve(cliRoot, "engine")) {
  throw new Error(`bundle-engine: refusing to clean unexpected staging path: ${engineDir}`);
}
rmSync(engineDir, { recursive: true, force: true });
mkdirSync(engineDir, { recursive: true });
for (const { src } of sources) {
  if (!existsSync(src)) continue;
  const dest = join(engineDir, src.split(/[\\/]/).pop());
  copyFileSync(src, dest);
  // Log to stderr: npm pack --json captures stdout and chokes on prose.
  console.error(`bundle-engine: ${src} -> ${dest}`);
}

copyFileSync(doctorHost, join(engineDir, "doctor.ps1"));
console.error(`bundle-engine: ${doctorHost} -> ${join(engineDir, "doctor.ps1")}`);

const bundledModulesDir = join(engineDir, "engine");
mkdirSync(bundledModulesDir, { recursive: true });
for (const { src } of doctorModules) {
  const dest = join(bundledModulesDir, src.split(/[\\/]/).pop());
  copyFileSync(src, dest);
  console.error(`bundle-engine: ${src} -> ${dest}`);
}
