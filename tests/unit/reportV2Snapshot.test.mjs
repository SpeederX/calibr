import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactReportV2Policy,
  selectReportV2Rows,
} from "../../dist/engine/results/reportData.js";

const session = (id, startedAt) => ({
  bench_session_id: id,
  bench_session_started_at: startedAt,
});

test("Report V2 keeps only the explicit session and strips unused run timelines", () => {
  const old = { id:"old", ...session("old-session", "2026-07-14T10:00:00.000Z") };
  const current = {
    id:"current",
    ...session("current-session", "2026-07-15T10:00:00.000Z"),
    telemetry:[{ elapsed_ms:1 }],
    runs:[{ run_index:1, telemetry:[{ elapsed_ms:1 }] }],
  };
  const selected = selectReportV2Rows([old, current], {
    session:session("current-session", "2026-07-15T10:00:00.000Z"),
  });
  assert.deepEqual(selected.map((row) => row.id), ["current"]);
  assert.equal("telemetry" in selected[0], false);
  assert.equal("runs" in selected[0], false);
});

test("Report V2 Layer 2 rows follow linked candidate evidence across sessions", () => {
  const baseline = {
    id:"baseline-a",
    run_config_id:"config-a",
    workload_id:"baseline",
    ...session("deep-a", "2026-07-15T10:00:00.000Z"),
  };
  const workload = {
    id:"fill-a",
    run_config_id:"config-a",
    workload_id:"kv-cache-fill:32000",
    workload_kind:"kv-cache-fill",
    workload_target_tokens:32000,
    prompt_n:32000,
    prompt_ms:1600,
    prompt_tps:20000,
    eval_n:128,
    eval_ms:640,
    eval_tps:200,
    resident_context_response:{
      ok:true,
      output_tokens:8,
      response_latency_ms:175,
    },
    ...session("deep-a", "2026-07-15T10:00:00.000Z"),
  };
  const unrelated = {
    id:"other",
    run_config_id:"config-other",
    workload_id:"baseline",
    ...session("deep-other", "2026-07-15T11:00:00.000Z"),
  };
  const policy = {
    category:"best-balanced-model",
    grouping:"capability-class",
    groups:[{
      modelFrontiers:[{
        localDecision:{
          candidates:[{
            candidate:{ baseline, workloads:{ "kv-cache-fill:32000":workload } },
            workloads:[{ result:workload }],
          }],
        },
      }],
    }],
  };
  assert.deepEqual(
    selectReportV2Rows([unrelated, baseline, workload], policy).map((row) => row.id).sort(),
    ["baseline-a", "fill-a"],
  );
});

test("Report V2 policy drops repeated run and telemetry blocks without changing decisions", () => {
  const compact = compactReportV2Policy({
    category:"best-balanced-config",
    status:"winner",
    runs:[{ run_index:1 }],
    winner:{
      eligible:true,
      candidate:{
        baseline:{ id:"winner", telemetry:[{ elapsed_ms:1 }], runs:[{ run_index:1 }] },
      },
    },
  });
  assert.equal(compact.category, "best-balanced-config");
  assert.equal(compact.status, "winner");
  assert.equal("runs" in compact, false);
  assert.deepEqual(compact.winner, {
    eligible:true,
    candidate:{ baseline:{ id:"winner" } },
  });
});
