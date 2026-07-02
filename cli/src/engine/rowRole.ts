export type RowRole = "candidate" | "raw_control" | "fair_control" | "diagnostic";

export interface RowRoleSource {
  row_role?: unknown;
  control_kind?: unknown;
  workload_kind?: unknown;
}

const VALID_ROW_ROLES = new Set<RowRole>(["candidate", "raw_control", "fair_control", "diagnostic"]);

export function normalizeRowRole(value: unknown): RowRole | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return VALID_ROW_ROLES.has(normalized as RowRole) ? normalized as RowRole : null;
}

export function inferRowRole(source: RowRoleSource): RowRole {
  const explicit = normalizeRowRole(source.row_role);
  if (explicit) return explicit;

  const controlKind = typeof source.control_kind === "string" ? source.control_kind : "";
  if (controlKind === "vanilla") return "raw_control";
  if (controlKind === "vanilla-matched") return "fair_control";
  if (controlKind === "vanilla-adjacent") return "diagnostic";
  if (controlKind) return "diagnostic";

  const workload = typeof source.workload_kind === "string" ? source.workload_kind : "baseline";
  if (workload && workload !== "baseline") return "diagnostic";

  return "candidate";
}

export function isCandidateRow(source: RowRoleSource): boolean {
  return inferRowRole(source) === "candidate";
}
