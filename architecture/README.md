# Architecture documentation

Current sources:

- [`../AGENTS.md`](../AGENTS.md) — operating and architecture direction
- [`../HOW-IT-WORKS.md`](../HOW-IT-WORKS.md) — current runtime ownership
- [`../METRICS.md`](../METRICS.md) — measurement semantics
- [`domain.md`](domain.md) — authoritative vocabulary

The active recommendation-complete Guided Run scopes are:

- `optimize-model`, which evaluates the run configs of one exact model
  path/variant against one explicit target and can emit one configuration
  winner and launcher;
- `compare-models`, which performs a target-aligned shallow screen followed by
  one complete `optimize-model` curve per survivor, then emits independent
  model decisions by capability class and no global launcher.

`domain.md` defines their vocabulary, `METRICS.md` defines eligibility and
Best-balanced Pareto semantics, and `HOW-IT-WORKS.md` defines campaign,
inventory/session linkage, and launcher behavior.

## Folder status

`ux/` contains flows written during earlier product phases. Its README
classifies what is still current and what is retained only as history.
Historical public documents do not override current behavior.

The former strict-SemVer/spec/plan/memory methodology is retired. Branch and
workflow guidance lives only in `AGENTS.md`.
