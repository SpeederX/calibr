#!/usr/bin/env node
// Verifies (or deliberately refreshes after a trusted Windows build) the
// SHA-256 sidecars shipped with the native Windows adapters.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const write = process.argv.slice(2).join(" ") === "--write";
const helpers = ["calibr-metrics-adapter.exe", "calibr-dialog-adapter.exe"]
  .map((name) => join(repoRoot, "adapters", "windows", "bin", "win32-x64", name));

for (const helper of helpers) {
  const sidecar = `${helper}.sha256`;
  const name = helper.split(/[\\/]/).at(-1);
  if (!existsSync(helper)) throw new Error(`native helper is missing: ${helper}`);
  const actual = createHash("sha256").update(readFileSync(helper)).digest("hex");
  if (write) {
    writeFileSync(sidecar, `${actual}  ${name}\n`, "utf8");
    console.log(`wrote ${sidecar}: ${actual}`);
    continue;
  }
  if (!existsSync(sidecar)) throw new Error(`native helper checksum is missing: ${sidecar}`);
  const declared = readFileSync(sidecar, "utf8").trim().match(new RegExp(`^([a-f0-9]{64})\\s{2}${name.replace('.', '\\.')}$`, "i"))?.[1]?.toLowerCase();
  if (!declared) throw new Error(`invalid native helper checksum format: ${sidecar}`);
  if (declared !== actual) throw new Error(`native helper SHA-256 mismatch: expected ${declared}, got ${actual}`);
  console.log(`native helper SHA-256 verified: ${actual}`);
}
