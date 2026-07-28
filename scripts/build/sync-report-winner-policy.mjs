#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const templatePath = join(repoRoot, "templates", "reports", "v1", "template.html");
const checkOnly = process.argv.includes("--check");

const start = "// BEGIN GENERATED WINNER POLICY";
const end = "// END GENERATED WINNER POLICY";

const html = readFileSync(templatePath, "utf8");
const newline = html.includes("\r\n") ? "\r\n" : "\n";
const generated = `// BEGIN GENERATED WINNER POLICY - precomputed TypeScript decision
function latestReportSession(rows) {
  const startedAt = rows
    .filter(row => row && row.bench_session_started_at)
    .map(row => String(row.bench_session_started_at))
    .sort((left, right) => right.localeCompare(left))[0];
  if (!startedAt) return null;

  const latestRows = rows.filter(row => row && String(row.bench_session_started_at || '') === startedAt);
  const ids = latestRows
    .map(row => row.bench_session_id ? String(row.bench_session_id) : '')
    .filter(Boolean);
  const uniqueIds = [...new Set(ids)];
  return {
    bench_session_id: ids.length === latestRows.length && uniqueIds.length === 1 ? uniqueIds[0] : null,
    bench_session_started_at: startedAt,
  };
}

function effectivePolicyDecision() {
  const decision = POLICY_DECISION || {};
  const persisted = decision.session || {};
  if (!persisted.bench_session_id || !persisted.bench_session_started_at) {
    return { ...decision, status: 'no-winner', reason: 'recommendation_session_provenance_missing', winner: null };
  }
  if (persisted.selection_mode === 'guided-inventory') {
    const exact = DATA.some(row =>
      String(row.bench_session_id || '') === String(persisted.bench_session_id)
      && String(row.bench_session_started_at || '') === String(persisted.bench_session_started_at));
    return exact
      ? decision
      : { ...decision, status: 'no-winner', reason: 'recommendation_session_mismatch', winner: null };
  }
  const latest = latestReportSession(DATA);
  if (!latest || !latest.bench_session_id || !latest.bench_session_started_at) {
    return { ...decision, status: 'no-winner', reason: 'latest_session_provenance_missing', winner: null };
  }
  if (String(persisted.bench_session_id) !== latest.bench_session_id
      || String(persisted.bench_session_started_at) !== latest.bench_session_started_at) {
    return { ...decision, status: 'no-winner', reason: 'recommendation_session_mismatch', winner: null };
  }
  return decision;
}

function computeWinners() {
  const decision = effectivePolicyDecision();
  if (decision.status !== 'winner' || !decision.winner) return {};
  const baseline = decision.winner.candidate && decision.winner.candidate.baseline;
  if (!baseline || !baseline.model || !VIEW.some(row => row.id === baseline.id)) return {};
  return { [baseline.model]: { ...baseline, _policyDecision: decision.winner } };
}
// END GENERATED WINNER POLICY`.replace(/\n/g, newline);

let next;
let found = false;
if (html.includes(start) && html.includes(end)) {
  const pattern = new RegExp(`${start}[\\s\\S]*?${end}`);
  next = html.replace(pattern, generated);
  found = true;
}

if (!found) {
  console.error("sync-report-winner-policy: could not find report winner policy block");
  process.exit(1);
}

if (checkOnly) {
  if (next !== html) {
    console.error("sync-report-winner-policy: templates/reports/v1/template.html winner policy is out of sync");
    process.exit(1);
  }
  process.exit(0);
}

writeFileSync(templatePath, next);
console.error("sync-report-winner-policy: updated templates/reports/v1/template.html");
