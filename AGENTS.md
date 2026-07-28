# calibr — repository operating guide

This is the source of truth for work in this repository. Active product
documentation is indexed in `docs/README.md`; this file overrides other public
documentation when operating guidance differs.

## Product state

calibr is an installable Node.js + Ink CLI. The primary user journey is
`guided run`: choose llama.cpp, choose local or catalog models, select scope
and policies, run the benchmark, and inspect the results/report.

Guided Run currently supports NVIDIA CUDA llama.cpp builds on Windows and
Linux. It has one implementation:

- TypeScript owns the interactive CLI, guided-run policy, every supported
  workflow, hardware/config hydration, llama-server setup
  and lifecycle, local discovery, sweep expansion, catalog download/rotation,
  campaign scheduling and result/cache persistence, repeated-run coordination,
  HTTP benchmark sequence, streaming telemetry, metric derivation, report
  publication, result aggregation, and CLI result views.
- An unsupported or uninspectable backend must stop with an explicit
  platform/backend-not-supported result. Guided Run must never fall back to a
  second PowerShell implementation.
- Doctor, including its JSON export, is Node-owned. On Windows x64, the
  packaged native Win32/PDH helper owns process/WDDM/system sampling and the
  system file/folder dialogs. If mandatory native telemetry is unavailable, the
  benchmark stops explicitly with `native_telemetry_unavailable`; it never
  substitutes a PowerShell sampler or emits an eligible partial-telemetry row.
- PowerShell has no product-runtime ownership. It does not own discovery,
  planning, benchmarking, reporting, diagnostics, dialogs, telemetry, or any
  fallback workflow.
- `engine/workflow/guidedWorkflowHost.ts` is the active Guided Run host.
  The durable catalog, plan, result, and report artifacts are Node-owned
  implementation boundaries, not separate command-line products.

Do not describe the product as a set of four commands. The supported product is
the interactive Node CLI; resumability comes from its durable artifacts.

## Operating principles

- Keep process minimal. No spec/plan ceremony unless it helps the task.
- Prefer the smallest complete implementation and verify it proportionally.
- Update `README.md` for user-visible behavior,
  `docs/reference/METRICS.md` for metric semantics, and
  `docs/console/HOW-IT-WORKS.md` for architecture/runtime changes.
- Preserve user changes in a dirty worktree. Do not reset or overwrite them.
- Use `apply_patch` for repository file edits so changes stay reviewable.
- Add cheap tests for real regressions.
- Breaking changes are acceptable during this phase; explain them in commits.
- Do not create migration shims for hypothetical users.

## Measurement and methodology decisions

Benchmark methodology is product behavior, not an implementation detail.
Before implementing a change that can alter what a metric means, how a
workload is constructed, or how results are compared, stop and obtain explicit
maintainer approval.

This includes:

- prompt, prefill, KV-fill, warm-up, cache reuse, and token-count construction;
- measurement clocks, sampling, aggregation, thresholds, and failure
  classification;
- sweep progression, pruning, rescue behavior, and winner eligibility;
- defaults that trade accuracy, quality, runtime, memory, or reproducibility.

Present a compact decision brief containing:

1. what is being measured and why;
2. the viable implementation choices;
3. the recommended choice and rationale;
4. how each choice changes metric meaning, comparability, or limitations;
5. assumptions and values that will be recorded in results.

Do not hide methodological choices to reduce interaction or cognitive load.
Keep the explanation concise, but ensure the maintainer understands the
mechanism before approving it.

### Evidence standard

Benchmark and product-methodology choices must be data-driven. A formula,
threshold, classifier, or comparison rule must be grounded in precise numeric
metrics with explicit units and provenance, then validated empirically before it
is treated as product behavior.

Do not introduce benchmark formulas or decision rules from intuition, simple
pattern matching, or uncalibrated percentages. Percentages can be useful for
display or local diagnostics, but they do not scale reliably across hardware,
memory sizes, drivers, and platforms unless backed by absolute measurements and
validated against those environments.

Before adopting a new metric interpretation or rule, run a focused proof of
concept on one representative prototype and compare the observed result against
the initial thesis. A confirming result is not enough by itself: consider
plausible alternative explanations, counterexamples, and failure modes, and
record why they are weaker or what further data would distinguish them.

For benchmark methodology, record:

1. the numeric inputs used, with units and source;
2. the proposed formula or rule;
3. the hypothesis it is meant to test;
4. the prototype or empirical iteration used to validate it;
5. alternative explanations considered;
6. known limits across hardware, platform, backend, model architecture, or
   workload shape.

Methodology decision history, grounding cases, alternatives, validation
attachments, and raw evidence do not live in the public repository. Public
documentation retains only the active, reproducible contract needed to
understand emitted results and shipped behavior. Do not link public files to
internal paths or record names.

When presenting a decision for approval, identify where it originates: planning
chooses what will be measured, benchmarking defines how measurement is
performed, and reporting interprets measured data. If origin is ambiguous, use
the earliest product phase whose output changes: planning before benchmarking,
benchmarking before reporting.

A decision is methodological when two technically valid implementations could
produce numbers with different meanings, or when a formula/rule changes how
metrics are interpreted. Refactors that preserve workload, formulas,
provenance, and interpretation remain routine.

## Architecture direction

Current phase: ship and harden the TypeScript CLI.

Later phases are conditional, not scheduled:

1. a local HTTP/backend boundary when multiple clients justify it;
2. a web UI only after that API exists and has a demonstrated need.

Do not scaffold NestJS or Angular ahead of those decisions. Preserve the
single Node workflow and native Windows helper boundary. Do not add PowerShell
runtime ownership or use a second implementation to expand Guided Run support.

## Documentation coordination

Public product contracts must stay in sync:

- `docs/architecture/domain.md` defines canonical terms and what they mean in the
  product language.
- `docs/reference/METRICS.md` defines emitted metrics, values, formulas, provenance, gates,
  and interpretation limits.
- `docs/console/HOW-IT-WORKS.md` describes the shipped architecture and runtime behavior.
- `README.md` describes the supported user journey and visible behavior.

When a change adds, renames, removes, or changes the semantics of a metric,
taxonomy value, classifier, recommendation, winner rule, or report claim, update
all applicable public contracts in the same change or explicitly state why a
layer is not applicable. Do not introduce a new emitted value only in code or
report wording.

A practical check before finishing such work:

1. Does `domain.md` contain the product term if users or contributors will see
   it?
2. Does `docs/reference/METRICS.md` define the compact contract if code/report emits or
   consumes a metric or label?
3. Has the maintainer approved the supporting evidence and rationale if the
   rule affects measurement, interpretation, or recommendation?
4. Do `docs/console/HOW-IT-WORKS.md` or `README.md` need user-facing updates?

## Public repository boundary

- Agents never push to a public remote. Public pushes are manual maintainer
  actions.
- Publish only distilled product contracts. Do not copy decision history,
  grounding cases, raw validation data, or internal record indexes into this
  repository.
- Canonical public contracts have one copy: vocabulary in
  `docs/architecture/domain.md`, metric semantics in
  `docs/reference/METRICS.md`, runtime behavior in
  `docs/console/HOW-IT-WORKS.md`, and user behavior in `README.md`.

## Vocabulary

`docs/architecture/domain.md` is authoritative. Use `lineage`, `series`, `model`,
`variant`, `run config`, `sweep`, `level`, `winner`, `backend`, `WDDM`,
`saturation`, and `headroom`. Do not reintroduce `family`, `quant`, or the old
A/B/C tier terminology.

## Branch flow

- Normal work starts from `dev`.
- Feature branches use the `feat/<name>` prefix. Do not create `codex/*`
  branches in this repository.
- Feature branches merge into `dev`.
- After a feature branch is merged, update `dev` before creating the next
  feature branch. Avoid stacking unrelated feature branches in series.
- `dev` is promoted to `master` for release.
- Hotfixes on `master` must be merged back into `dev`.

## Check in with the maintainer for

- new top-level dependencies;
- schema/public-interface breaks with lasting consequences;
- language/framework changes or a new engine adapter;
- a phase transition;
- benchmark or telemetry methodology changes, including implicit workload
  construction;
- changes to metric semantics, comparability, aggregation, thresholds,
  pruning, rescue, or winner policy;
- work likely to exceed half a day.

Routine implementation and consistency decisions do not need a check-in.
