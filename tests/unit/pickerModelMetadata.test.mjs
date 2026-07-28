import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  catalogPickerModelMetadata,
  formatPickerModelMetadata,
  localPickerModelMetadata,
  readLocalPickerMetadataCache,
} from "../../dist/console/guidedRun/pickerModelMetadata.js";

test("catalog picker trusts GGUF metadata only when the catalog digest and provenance match", () => {
  const metadata = catalogPickerModelMetadata({
    size_bytes: 16 * 1024 ** 3,
    sha256: "ABC123",
    gguf_metadata_catalog_sha256: "abc123",
    gguf_total_parameter_count: 25_233_142_046,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    gguf_expert_count: 8,
    gguf_expert_tensor_bytes: 12_000_000_000,
  });

  assert.equal(metadata.topology, "moe");
  assert.equal(metadata.topologySource, "gguf-expert-tensors");
  assert.equal(metadata.capabilityClass, "large");
  assert.equal(metadata.capabilitySource, "gguf-tensor-shapes");
  assert.equal(formatPickerModelMetadata(metadata), "MoE | 16.00 GB | large");
});

test("catalog picker leaves stale or unproven metadata unknown", () => {
  const stale = catalogPickerModelMetadata({
    size_bytes: 2 * 1024 ** 3,
    sha256: "current",
    gguf_metadata_catalog_sha256: "old",
    gguf_total_parameter_count: 4_000_000_000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    gguf_expert_count: 0,
    gguf_expert_tensor_bytes: 0,
  });
  assert.equal(stale.topology, "unknown");
  assert.equal(stale.capabilityClass, "unknown");
  assert.equal(stale.sizeBytes, 2 * 1024 ** 3);

  const missingSource = catalogPickerModelMetadata({
    size_bytes: 2 * 1024 ** 3,
    sha256: "same",
    gguf_metadata_catalog_sha256: "same",
    gguf_total_parameter_count: 4_000_000_000,
    gguf_expert_tensor_bytes: 0,
  });
  assert.equal(missingSource.topology, "unknown");
  assert.equal(missingSource.capabilityClass, "unknown");
});

test("local picker cache requires the exact path and total model size", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-picker-metadata-"));
  const modelPath = join(root, "nested", "Model-Q4_K_M.gguf");
  const record = {
    path: modelPath,
    model_size_bytes: 30,
    gguf_total_parameter_count: 7_000_000_000,
    gguf_total_parameter_count_source: "gguf-tensor-shapes",
    gguf_expert_count: null,
    gguf_expert_tensor_bytes: 0,
  };
  try {
    const exact = localPickerModelMetadata(modelPath, 30, [record]);
    assert.equal(exact.topology, "dense");
    assert.equal(exact.capabilityClass, "medium");

    const staleSize = localPickerModelMetadata(modelPath, 31, [record]);
    assert.equal(staleSize.topology, "unknown");
    assert.equal(staleSize.capabilityClass, "unknown");
    assert.equal(staleSize.sizeBytes, 31);

    const otherPath = localPickerModelMetadata(join(root, "other", "Model-Q4_K_M.gguf"), 30, [record]);
    assert.equal(otherPath.topology, "unknown");
    assert.equal(otherPath.capabilityClass, "unknown");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local picker cache reader accepts an object artifact and rejects invalid JSON", () => {
  const root = mkdtempSync(join(tmpdir(), "calibr-picker-cache-"));
  const cachePath = join(root, "catalog.json");
  try {
    writeFileSync(cachePath, `\uFEFF${JSON.stringify({ path: "model.gguf", size_bytes: 10 })}`);
    assert.deepEqual(readLocalPickerMetadataCache(cachePath), [{ path: "model.gguf", size_bytes: 10 }]);
    writeFileSync(cachePath, "not-json");
    assert.deepEqual(readLocalPickerMetadataCache(cachePath), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
