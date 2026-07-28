# Architecture documentation

Current sources:

- [`../../AGENTS.md`](../../AGENTS.md) — operating and architecture direction
- [`../console/HOW-IT-WORKS.md`](../console/HOW-IT-WORKS.md) — current runtime ownership
- [`../reference/METRICS.md`](../reference/METRICS.md) — measurement semantics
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

## Scope

This folder contains the active architecture vocabulary and its index.
Historical working documents do not define current behavior. Branch and
workflow guidance lives only in `AGENTS.md`.
