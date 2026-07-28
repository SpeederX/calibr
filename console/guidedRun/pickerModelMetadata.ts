import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  capabilityClassForTotalParamsB,
  type GuidedCapabilityClass,
} from "../../engine/results/winnerPolicy.js";

export type PickerModelTopology = "moe" | "dense" | "unknown";

export interface PickerModelMetadata {
  sizeBytes: number | null;
  topology: PickerModelTopology;
  topologySource: "gguf-expert-tensors" | "gguf-expert-count" | null;
  capabilityClass: GuidedCapabilityClass;
  capabilitySource: "gguf-tensor-shapes" | null;
}

export interface LocalPickerMetadataRecord {
  path?: string | null;
  size_bytes?: number | null;
  model_size_bytes?: number | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: string | null;
  gguf_expert_count?: number | null;
  gguf_expert_tensor_bytes?: number | null;
}

export interface CatalogPickerMetadataEntry {
  size_bytes?: number | null;
  sha256?: string | null;
  gguf_metadata_catalog_sha256?: string | null;
  gguf_total_parameter_count?: number | null;
  gguf_total_parameter_count_source?: string | null;
  gguf_expert_count?: number | null;
  gguf_expert_tensor_bytes?: number | null;
}

function finiteNonNegativeBytes(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function exactTotalParameters(value: unknown, source: unknown): number | null {
  return source === "gguf-tensor-shapes"
    && typeof value === "number"
    && Number.isSafeInteger(value)
    && value > 0
    ? value
    : null;
}

function topologyFromExpertMetadata(
  expertCount: unknown,
  expertTensorBytes: unknown,
): Pick<PickerModelMetadata, "topology" | "topologySource"> {
  const count = typeof expertCount === "number" && Number.isSafeInteger(expertCount)
    ? expertCount
    : null;
  const bytes = finiteNonNegativeBytes(expertTensorBytes);
  if (bytes !== null && bytes > 0) {
    return { topology: "moe", topologySource: "gguf-expert-tensors" };
  }
  if (count !== null && count > 1) {
    return { topology: "moe", topologySource: "gguf-expert-count" };
  }
  if (bytes === 0) {
    return { topology: "dense", topologySource: "gguf-expert-tensors" };
  }
  return { topology: "unknown", topologySource: null };
}

function metadataFromVerifiedFields(
  sizeBytes: number | null,
  totalParameterCount: unknown,
  totalParameterCountSource: unknown,
  expertCount: unknown,
  expertTensorBytes: unknown,
): PickerModelMetadata {
  const total = exactTotalParameters(totalParameterCount, totalParameterCountSource);
  const capabilityClass = capabilityClassForTotalParamsB(total === null ? null : total / 1e9);
  return {
    sizeBytes,
    ...topologyFromExpertMetadata(expertCount, expertTensorBytes),
    capabilityClass,
    capabilitySource: total === null ? null : "gguf-tensor-shapes",
  };
}

function normalizedPathKey(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function readLocalPickerMetadataCache(path: string): LocalPickerMetadataRecord[] {
  if (!existsSync(path)) return [];
  try {
    let raw = readFileSync(path, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed: unknown = JSON.parse(raw);
    const records = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
    return records.filter((record): record is LocalPickerMetadataRecord => Boolean(record) && typeof record === "object");
  } catch {
    return [];
  }
}

export function localPickerModelMetadata(
  modelPath: string,
  actualSizeBytes: number | null,
  records: readonly LocalPickerMetadataRecord[],
): PickerModelMetadata {
  const sizeBytes = finiteNonNegativeBytes(actualSizeBytes);
  if (sizeBytes === null) {
    return metadataFromVerifiedFields(null, null, null, null, null);
  }
  const pathKey = normalizedPathKey(modelPath);
  const record = records.find((candidate) => {
    if (typeof candidate.path !== "string" || !candidate.path.trim()) return false;
    const recordedSize = finiteNonNegativeBytes(candidate.model_size_bytes ?? candidate.size_bytes);
    return normalizedPathKey(candidate.path) === pathKey && recordedSize === sizeBytes;
  });
  if (!record) {
    return metadataFromVerifiedFields(sizeBytes, null, null, null, null);
  }
  return metadataFromVerifiedFields(
    sizeBytes,
    record.gguf_total_parameter_count,
    record.gguf_total_parameter_count_source,
    record.gguf_expert_count,
    record.gguf_expert_tensor_bytes,
  );
}

function normalizedDigest(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().toLowerCase()
    : null;
}

export function catalogPickerModelMetadata(entry: CatalogPickerMetadataEntry): PickerModelMetadata {
  const sizeBytes = finiteNonNegativeBytes(entry.size_bytes);
  const catalogHash = normalizedDigest(entry.sha256);
  const metadataHash = normalizedDigest(entry.gguf_metadata_catalog_sha256);
  const verified = catalogHash !== null
    && metadataHash === catalogHash
    && entry.gguf_total_parameter_count_source === "gguf-tensor-shapes";
  if (!verified) {
    return metadataFromVerifiedFields(sizeBytes, null, null, null, null);
  }
  return metadataFromVerifiedFields(
    sizeBytes,
    entry.gguf_total_parameter_count,
    entry.gguf_total_parameter_count_source,
    entry.gguf_expert_count,
    entry.gguf_expert_tensor_bytes,
  );
}

export function formatPickerModelMetadata(metadata: PickerModelMetadata): string {
  const topology = metadata.topology === "moe" ? "MoE" : metadata.topology;
  const size = metadata.sizeBytes === null
    ? "unknown size"
    : `${(metadata.sizeBytes / (1024 ** 3)).toFixed(2)} GB`;
  return `${topology} | ${size} | ${metadata.capabilityClass}`;
}
