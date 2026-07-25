// Pure resolver for the configurable context floor consumed by the
// lowest-memory-usable-chat recommendation category (constraints.
// contextFloorTokens / contextFloorProvenance in winnerPolicy.ts). This is
// the SINGLE reader of config.recommendation.context_floor_presets /
// context_floor_default in the whole codebase -- no other module (TypeScript
// or PowerShell) may re-read or reimplement this table. PowerShell reaches
// this resolver through the bridge (see resultOps.ts's "context-floor"
// action) instead of duplicating the preset lookup.
//
// See calibr-casebook/plans/2026-07-25-reachable-categories-and-context-floor.md.

export interface ContextFloorResolution {
  tokens: number;
  provenance: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function recommendationConfig(config: unknown): Record<string, unknown> | null {
  if (!isRecord(config)) return null;
  return isRecord(config.recommendation) ? config.recommendation : null;
}

function presetTable(config: unknown): Record<string, unknown> | null {
  const recommendation = recommendationConfig(config);
  if (!recommendation) return null;
  return isRecord(recommendation.context_floor_presets) ? recommendation.context_floor_presets : null;
}

function defaultPresetName(config: unknown): string | null {
  const recommendation = recommendationConfig(config);
  return recommendation ? nonEmptyString(recommendation.context_floor_default) : null;
}

/**
 * Resolve the context floor for a guided winner request.
 *
 * Precedence: an explicit token count always wins over a preset name; when
 * neither is supplied, `recommendation.context_floor_default` is resolved
 * against `recommendation.context_floor_presets`.
 *
 * A missing/malformed config, an unknown preset name, or a non-integer /
 * non-positive token count all resolve to `null` (no floor) rather than
 * throwing -- an absent floor is a valid, floor-free run. `explicitTokens`
 * follows the "optional" contract literally: pass `null`/`undefined` for
 * "not supplied". A concrete but invalid number (e.g. `0` or `-1`) is an
 * explicit-but-invalid request and is rejected rather than silently falling
 * through to the preset -- callers that use `0` as a CLI "unset" sentinel
 * must translate it to `null`/`undefined` before calling this function.
 *
 * The caller is responsible for surfacing a clear error when it explicitly
 * requested a preset/token count that failed to resolve; this function only
 * distinguishes "resolved" from "not resolved", not "why".
 */
export function resolveContextFloor(
  config: unknown,
  presetName?: string | null,
  explicitTokens?: number | null,
): ContextFloorResolution | null {
  if (explicitTokens !== null && explicitTokens !== undefined) {
    const tokens = positiveInteger(explicitTokens);
    return tokens === null ? null : { tokens, provenance: "manual" };
  }

  const presets = presetTable(config);
  if (!presets) return null;
  const name = nonEmptyString(presetName) ?? defaultPresetName(config);
  if (!name || !Object.hasOwn(presets, name)) return null;

  const tokens = positiveInteger(presets[name]);
  return tokens === null ? null : { tokens, provenance: `preset:${name}` };
}

/**
 * The preset names declared in `recommendation.context_floor_presets`, in
 * declaration order (empty when the config is missing/malformed). Display
 * only -- callers must still resolve tokens through resolveContextFloor()
 * rather than reading `config.recommendation.context_floor_presets[name]`
 * directly, so this stays the single reader of the key path.
 */
export function contextFloorPresetNames(config: unknown): string[] {
  const presets = presetTable(config);
  return presets ? Object.keys(presets) : [];
}

/**
 * `recommendation.context_floor_default`, when it names a preset that
 * actually exists in the table (null otherwise: missing config, malformed
 * table, or a default that does not resolve). Display/preselection only --
 * mirrors the fallback resolveContextFloor() itself applies when no preset
 * name is explicitly requested.
 */
export function contextFloorDefaultPresetName(config: unknown): string | null {
  const presets = presetTable(config);
  const name = defaultPresetName(config);
  return name && presets && Object.hasOwn(presets, name) ? name : null;
}
