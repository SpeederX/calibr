import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function filesUnder(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

test("the source root contains only the active domain layout", () => {
  for (const legacy of [
    "cli",
    "data",
    "architecture",
    "native",
    "spec",
    "report_ui",
    "config.json",
    "config.default.json",
    "models_catalog.json",
    "default_bench_presets.json",
    "report.template.html",
    "report.v2.template.html",
  ]) {
    assert.equal(existsSync(join(repoRoot, legacy)), false, legacy);
  }
  for (const domain of [
    "adapters",
    "config",
    "console",
    "docs",
    "engine",
    "scripts",
    "templates",
    "tests",
  ]) {
    assert.equal(existsSync(join(repoRoot, domain)), true, domain);
  }
});

test("production and maintenance sources contain no PowerShell fallback", () => {
  const roots = ["adapters", "console", "engine", "scripts"].map((name) => join(repoRoot, name));
  const files = roots.flatMap(filesUnder);
  assert.deepEqual(
    files.filter((path) => extname(path).toLowerCase() === ".ps1")
      .map((path) => relative(repoRoot, path)),
    [],
  );
  const source = files
    .filter((path) => /\.(?:ts|tsx|js|mjs|cmd|cpp|h)$/i.test(path))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  assert.doesNotMatch(source, /(?:workflow|calibr|bench|plan|discover|report)\.ps1/i);
  assert.doesNotMatch(source, /\b(?:powershell\.exe|pwsh(?:\.exe)?)\b/i);
});

test("the retired broad runtime environment is scrubbed but never consumed", () => {
  const production = ["adapters", "console", "engine"].flatMap((name) =>
    filesUnder(join(repoRoot, name))
      .filter((path) => /\.(?:ts|tsx)$/i.test(path))
      .map((path) => ({ path, source: readFileSync(path, "utf8") })),
  );
  const references = production.flatMap(({ path, source }) =>
    source.includes("CALIBR_DATA_DIR") ? [relative(repoRoot, path)] : [],
  );
  assert.deepEqual(references, [join("engine", "bootstrap", "environment.ts")]);
  assert.match(
    readFileSync(join(repoRoot, references[0]), "utf8"),
    /delete env\.CALIBR_DATA_DIR/,
  );
});
