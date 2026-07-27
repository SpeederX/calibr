#!/usr/bin/env node
// Verifies (or deliberately refreshes after a trusted Windows build) the
// SHA-256 sidecar shipped with the native Windows metrics helper.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "..");
const helper = join(cliRoot, "bin", "win32-x64", "calibr-win-metrics.exe");
const sidecar = `${helper}.sha256`;
const write = process.argv.slice(2).join(" ") === "--write";

if (!existsSync(helper)) {
  throw new Error(`native helper is missing: ${helper}`);
}

const actual = createHash("sha256").update(readFileSync(helper)).digest("hex");
if (write) {
  writeFileSync(sidecar, `${actual}  calibr-win-metrics.exe\n`, "utf8");
  console.log(`wrote ${sidecar}: ${actual}`);
  process.exit(0);
}

if (!existsSync(sidecar)) {
  throw new Error(`native helper checksum is missing: ${sidecar}`);
}
const declared = readFileSync(sidecar, "utf8").trim().match(/^([a-f0-9]{64})\s{2}calibr-win-metrics\.exe$/i)?.[1]?.toLowerCase();
if (!declared) {
  throw new Error(`invalid native helper checksum format: ${sidecar}`);
}
if (declared !== actual) {
  throw new Error(`native helper SHA-256 mismatch: expected ${declared}, got ${actual}`);
}
console.log(`native helper SHA-256 verified: ${actual}`);
