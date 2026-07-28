# calibr roadmap

This file is the current milestone roadmap. It intentionally stays short and
priority-oriented.

Stable public contracts live in `AGENTS.md`,
[`architecture/domain.md`](../architecture/domain.md),
[`METRICS.md`](../reference/METRICS.md), and
[`HOW-IT-WORKS.md`](../console/HOW-IT-WORKS.md).

Historical note: the old v1/v2/v3 backlog was superseded by the Node + Ink CLI
methodology pivot. It remains available from git history:

```text
git show 0d73f11:ROADMAP.md
```

---

## Current product direction

Phase 1 is the installable Node.js + Ink CLI with guided run, local/catalog
model intake, benchmark execution, and report inspection.

Supported execution is entirely Node-owned and unsupported backends stop
explicitly. Doctor and its export are Node-owned; Windows dialogs and mandatory
process/WDDM/system telemetry use the packaged native Win32/PDH helper.
PowerShell has no product-runtime responsibility. A native sampler failure
stops the benchmark explicitly instead of selecting a fallback implementation
or publishing an eligible partial-telemetry result.

Later phases are conditional:

1. local backend/API boundary when multiple clients justify it;
2. web UI after the API exists and has demonstrated need;
3. opt-in leaderboard/telemetry once result semantics are stable enough.

---

## 0.1.8 — benchmark correctness and report trust

Goal: make benchmark claims honest, reproducible, and explainable before adding
more surface area.

Focus:

- process RAM telemetry: working set, private bytes, virtual bytes;
- storage-bound / paging taxonomy for mmap frontier models;
- MoE shared-memory interpretation as diagnostic until validated;
- mmap/no-mmap policy and `mmap-default` / `mmap-forced-after-oom` provenance;
- NVIDIA usable VRAM budget from driver `FB Reserved`;
- confidence, noise, and claim-gating rules;
- raw control vs fair/diagnostic rows, with clear row roles;
- report memory footprint reduction;
- updated README / METRICS / HOW-IT-WORKS once the policy stabilizes.

Exit criteria:

- normal report claims are based on observed signals, not predictive fallbacks;
- frontier/storage-bound rows are marked clearly and do not pollute normal
  recommendations;
- MoE RAM-assisted runs are not misclassified as dense spill just because WDDM
  shared memory is high;
- small benchmark/report runs do not require multi-GB tool memory.

---

## 0.1.9 — guided-run scope and advanced control polish

Goal: make guided run flexible enough for real users without hidden maintenance
interfaces.

Focus:

- custom model selector and multi-tier scope selection;
- searchable local/catalog model picker with robust stale-selection handling;
- advanced sweep controls exposed as session-only guided-run options;
- preflight model/download/space checks with clearer “total transfer” and
  “already local” handling;
- bad-signature / corrupted local file prompt before run start;
- live run detail panel for model metadata, effective flags, and sweep mode;
- clean UX around retry, rescue, skip, and failure summaries.

Exit criteria:

- users can express the common benchmark scopes from guided run;
- the app exposes every supported local-folder and catalog run control;
- preflight explains model count, config count, expected runtime, downloads, and
  likely disk/memory pressure.

---

## 0.2.0 — frontier and large-model support

Goal: make very large models measurable without pretending they are normal
VRAM-fit workloads.

Focus:

- robust GGUF multi-shard model management;
- frontier profiles for mmap-required models;
- SSD vs NVMe / storage-bound diagnostics;
- disk/read timeline chart for mmap and paging-sensitive runs;
- GPT-OSS 120B-style measured frontier classification;
- large MoE and dense near-frontier taxonomy;
- conservative calibrated smoke tests before exhaustive sweeps.

Exit criteria:

- calibr can distinguish “does not load”, “loads but crawl/storage-bound”, and
  “usable with compromise”;
- storage path and mmap mode are visible in result interpretation;
- large-model failures carry actionable reasons instead of generic “not ready”.

---

## 0.3.0 — local leaderboard and optional telemetry

Goal: turn local benchmark data into useful recommendations and, later, a
privacy-preserving corpus.

Focus:

- local leaderboard grouped by hardware fit and capability class;
- recommendation views for speed, balanced use, max context, low footprint, and
  frontier/experimental;
- opt-in benchmark submission schema;
- privacy/redaction rules: no prompts, usernames, local paths, or raw logs by
  default;
- server-side token/rate-limit layer before public leaderboard submission.

Exit criteria:

- local report can answer “what is right-sized for this machine?”;
- uploaded payloads are small, comparable, and privacy-safe;
- leaderboard claims use the same vocabulary as local reports.

---

## Later / conditional

These are not scheduled until earlier milestones justify them:

- MTP / speculative decoding benchmark mode;
- multimodal throughput benchmark mode;
- behavioral / abstention / quality bench;
- configurable scoring profiles;
- AMD dedicated GPU validation;
- macOS / Metal validation;
- Android / Termux experimental path;
- backend/API phase;
- web UI phase.
