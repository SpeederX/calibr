# calibr documentation

Active product documentation is organized by purpose:

- [Architecture](architecture/README.md): canonical vocabulary and architecture index.
- [Reference](reference/METRICS.md): metric semantics, provenance, and limits.
- [Console](console/HOW-IT-WORKS.md): guided-run runtime ownership and behavior.
- [Guides](guides/TROUBLESHOOTING.md): diagnostics and operational troubleshooting.
- [Project](project/ROADMAP.md): current product direction and milestones.

Runtime artifacts are separate from package resources. In a checkout they use
the root-level `state/`, `cache/`, `results/`, and `log/` directories; an
installed package uses a platform user-data root by default. Environment
overrides can select each root. Package configuration is under `config/`, and
report templates are under `templates/reports/`.

The repository-root `README.md`, `AGENTS.md`, and `CLAUDE.md` remain the
entrypoint and operating guidance.
