import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const catalog = readJson("../../config/models_catalog.json");
const presets = readJson("../../config/default_bench_presets.json");
const models = catalog.models ?? [];
const catalogIds = models.map((model) => model.id);
const catalogIdSet = new Set(catalogIds);
const explicitPresets = Object.entries(presets.presets ?? {})
  .filter(([, preset]) => preset.models !== "*");

test("catalog models have unique ids and every required field", () => {
  assert.ok(models.length > 0, "catalog must contain at least one model");
  assert.equal(
    catalogIdSet.size,
    catalogIds.length,
    `duplicate catalog ids: ${catalogIds.filter((id, index) => catalogIds.indexOf(id) !== index).join(", ")}`,
  );

  const required = ["id", "model", "hf_repo", "hf_file", "target_dir", "size_bytes"];
  const missing = models.flatMap((model) =>
    required
      .filter((field) => model[field] === null || model[field] === undefined)
      .map((field) => `${model.id ?? "<unknown>"}: missing ${field}`),
  );
  assert.deepEqual(missing, []);
});

test("every explicit preset id resolves to one catalog entry", () => {
  const unknown = explicitPresets.flatMap(([name, preset]) =>
    (preset.models ?? [])
      .filter((id) => !catalogIdSet.has(id))
      .map((id) => `${name}: ${id}`),
  );
  assert.deepEqual(unknown, []);
});

test("every catalog id belongs to exactly one explicit preset", () => {
  const memberships = new Map(catalogIds.map((id) => [id, []]));
  for (const [name, preset] of explicitPresets) {
    for (const id of preset.models ?? []) {
      if (memberships.has(id)) memberships.get(id).push(name);
    }
  }

  const invalid = [...memberships]
    .filter(([, names]) => names.length !== 1)
    .map(([id, names]) => `${id}: ${names.join("+") || "none"}`);
  assert.deepEqual(invalid, []);
});
