# <Methodology Record Title>

Status: proposed
Product area: plan | benchmark | report
Decision type: observed rule | predictive rule | display-only metric | diagnostic flag
Impacted UX:
Impacted code:
Impacted docs:
Metrics:
Methodology risk: low | medium | high
Related records:
Supersedes:

## Use Case

Describe the real product or benchmark case that created the need for this
method, formula, or taxonomy.

## Thesis

State the hypothesis this record is testing.

## Numeric Evidence

Embed the minimal data snapshot needed to understand the decision. Prefer a
small table with units over a pointer to runtime files. Include hardware,
backend, model, run/session date when available, and whether each value is
observed, derived, or configured.

If the values were extracted from local result/log files, mention the extraction
source as provenance, but do not make the record depend on those files still
existing. The record should remain understandable from the table itself.

If external evidence files are truly needed, keep them minimal and place them
beside the record in a sibling attachment folder named:

```text
<record-file-name>-attachments/
```

Prefer inline tables or short excerpts. Attachments are for compact evidence
artifacts that would make the record unreadable inline, not for dumping full
runtime folders.

Example:

| Case | Context | KV | VRAM run | Shared | Eval t/s | Interpretation |
|---|---:|---|---:|---:|---:|---|
| Qwen 9B clean pressure | 65k | q8/q8 | 7.6 GiB | 218 MiB | 49.8 | high VRAM pressure, no observed spill |

## Method / Formula / Rule

Write the deterministic method, formula, threshold, classifier, or taxonomy.
If a value is a display-only percentage or diagnostic ratio, say so explicitly.

## Tradeoffs

Explain what this choice improves, what it sacrifices, and which cases it may
misclassify or underrepresent.

## Alternatives Considered

List plausible alternatives and counterarguments. Explain why each alternative
was rejected, deferred, or requires more data.

## Prototype Validation

Describe the focused PoC or empirical iteration used to validate the thesis.
Include expected outcome, observed outcome, and whether the result supports or
weakens the thesis.

## Scope And Limits

State where the rule is known to apply or not apply across hardware, platform,
backend, model architecture, and workload shape.

## Product Decision

Record whether this becomes product behavior. Include implementation notes,
claim wording, and any docs or UI updates required.

## Validation Records

### YYYY-MM-DD - <model/hardware/backend>

- Inputs:
- Expected:
- Observed:
- Interpretation:
- Follow-up:
