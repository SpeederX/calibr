# Methodology Records

This area stores data-bound methodology records for calibr. Use it when a
benchmark, planning, or report decision becomes product behavior or is being
validated as a candidate product behavior.

These records complement `architecture/design/report-claim-methodology.md`.
The design document describes the broader claim contract; methodology records
capture concrete use cases, numeric evidence, formulas, alternatives,
prototype validation, tradeoffs, and known limits.

## Folder Selection

Place a record where the methodological decision originates:

- `plan/`: decisions that choose what will be measured before execution. This
  includes sweep generation, context anchors, mmap/no-mmap policy, rescue and
  pruning behavior, and candidate eligibility before a run starts.
- `benchmark/`: decisions that define how measurement is performed. This
  includes workload construction, prompts, warmup, clocks, telemetry sampling,
  aggregation, and failure classification during execution.
- `report/`: decisions that interpret measured data after execution. This
  includes taxonomies, resource fit, residency, confidence, noise gates,
  winner eligibility, report claims, and result presentation semantics.

Do not choose the folder primarily from the UI screen or implementation module
that exposes the rule. The folder is the rule's primary methodological origin,
not a claim that only one phase is affected.

Cross-cutting phenomena must be split by the methodological meaning they have
in each phase:

- a planning record explains how the phenomenon changes what calibr chooses to
  run;
- a benchmark record explains how the phenomenon changes what calibr measures
  or how it samples telemetry;
- a report record explains how the phenomenon changes interpretation, claims,
  taxonomy, or winner eligibility.

For example, mmap policy may need a planning record for load-mode selection, a
benchmark record for process RAM/disk telemetry, and a report record for
frontier/storage-bound interpretation. Driver VRAM budget may need a planning
record for candidate generation and a report record for headroom semantics.

Related records should share a parent milestone or feature name so the
connection is explicit. If no parent milestone exists, treat the phenomenon as
a single feature and reference the related records from each file.

If origin is ambiguous for a specific rule, choose the earliest product phase
whose output changes because of the decision: `plan` before `benchmark`,
`benchmark` before `report`.

## Record Workflow

1. Start from `template.md`.
2. Write the use case and thesis before implementing a new rule when possible.
3. Add an embedded numeric evidence snapshot with units and provenance.
   Prefer inline tables or short excerpts over external files.
4. Record the formula, method, or taxonomy being proposed.
5. Validate with a focused prototype or empirical iteration.
6. Record alternatives and counterarguments, not only confirming evidence.
7. Mark the status and link impacted code, UX, and docs.

Suggested statuses:

- `proposed`: thesis exists, evidence still incomplete.
- `prototype`: a focused PoC or empirical iteration is in progress.
- `validated`: evidence supports the rule within stated limits.
- `shipped`: implemented as product behavior.
- `retired`: superseded by a later record or invalidated by evidence.

## Evidence Attachments

Methodology records should be understandable without opening runtime result
folders. Put the minimal numeric evidence directly in the record whenever
possible.

If an external evidence artifact is necessary, keep it small and store it next
to the record in:

```text
<record-file-name>-attachments/
```

Use attachments for compact CSV extracts, short log excerpts, or screenshots
that would make the record hard to read inline. Do not attach full benchmark
result folders, generated reports, or volatile runtime directories as the only
source of truth.
