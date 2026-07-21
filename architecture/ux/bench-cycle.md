# UX flow: guided benchmark

## Goal

Turn a model selection into comparable measurements and a report without asking
the user to manage engine stages. `optimize-model` can emit one configuration
winner and canonical launcher when its target evidence is complete.
`compare-models` instead emits independent model decisions by capability class
and never emits a global launcher. Both make `no-winner` explicit.

## User journey

1. Run `calibr`.
2. Choose local models or a curated catalog scope.
3. Review the generated policy and start the run.
4. Follow model/config progress and live telemetry.
5. Inspect results in the CLI or open the generated HTML report.

Most Guided scopes make one raw `all` adapter call. PowerShell internally
performs setup, discovery, planning, benchmarking, retention, and report
emission. Catalog
models are downloaded and benchmarked one at a time. Cleanup retention keeps
disk use close to the largest active download; keep-all accumulates the selected
model set.

`compare-models` is a multi-stage campaign. It runs one target-aligned shallow
`all` call, one deep `all` call in `optimize-model` mode for every surviving
exact model path/variant, then one `report` call with the explicitly captured
multi-session policy input. The shallow stage gates eligibility but does not
rank survivors.

## Resume and artifacts

Internal stages retain separate JSON artifacts because they support caching,
resume, diagnostics, and focused tests. They are not separate UX steps.

Advanced maintainers may still invoke raw stage commands directly, but normal
product behavior must be designed around guided run.

## Success

- Every attempted config has an explicit result or failure reason.
- Cached successful work is reusable.
- For configuration scopes, the CLI and report agree on the canonical global
  decision. A unique winner produces one reproducible launcher; `no-winner`
  leaves no generated launcher behind.
- For `compare-models`, the CLI and report agree on every capability-class
  decision and no launcher is emitted.
- Guided `compare-models` V1 publishes no partial Layer 2 decision. Incomplete
  shallow capability or exact-identity evidence, or any failed/uncapturable
  deep stage, stops the campaign before final policy input and report emission.
