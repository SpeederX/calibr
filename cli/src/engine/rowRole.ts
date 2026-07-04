export type RowRole = "candidate" | "raw_control" | "fair_control" | "diagnostic";

export interface RowRoleSource {
  row_role?: unknown;
  control_kind?: unknown;
  workload_kind?: unknown;
  fair_control_target_id?: unknown;
}

const VALID_ROW_ROLES = new Set<RowRole>(["candidate", "raw_control", "fair_control", "diagnostic"]);

export function normalizeRowRole(value: unknown): RowRole | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return VALID_ROW_ROLES.has(normalized as RowRole) ? normalized as RowRole : null;
}

function fairControlTarget(source: RowRoleSource): string {
  return typeof source.fair_control_target_id === "string"
    ? source.fair_control_target_id.trim()
    : "";
}

export function inferRowRole(source: RowRoleSource): RowRole {
  const explicit = normalizeRowRole(source.row_role);
  // A row is a fair_control only when it declares which candidate profile it
  // compares against; an undeclared matched row cannot back a fair-baseline
  // claim and is a diagnostic, even when a stored row_role says otherwise
  // (legacy matched rows predate the target field).
  if (explicit === "fair_control") return fairControlTarget(source) ? "fair_control" : "diagnostic";
  if (explicit) return explicit;

  const controlKind = typeof source.control_kind === "string" ? source.control_kind : "";
  if (controlKind === "vanilla") return "raw_control";
  if (controlKind === "vanilla-matched") return fairControlTarget(source) ? "fair_control" : "diagnostic";
  if (controlKind === "vanilla-adjacent") return "diagnostic";
  if (controlKind) return "diagnostic";

  const workload = typeof source.workload_kind === "string" ? source.workload_kind : "baseline";
  if (workload && workload !== "baseline") return "diagnostic";

  return "candidate";
}

export function isCandidateRow(source: RowRoleSource): boolean {
  return inferRowRole(source) === "candidate";
}
