# VRAM budget and overhead estimate

> Historical path name, current vocabulary. calibr no longer uses a fixed
> safety percentage as the primary VRAM budget. The canonical field is
> `hardware.vram_budget_mib`.

## Current policy

On NVIDIA, calibr derives the run budget from the driver-reported usable
framebuffer memory:

```text
vram_budget_mib = FB Memory Total - FB Memory Reserved
```

The raw driver-derived value is also stored as `vram_driver_usable_mib` for
provenance. `vram_budget_source` records where the budget came from.

When a backend cannot expose a driver usable framebuffer value, calibr falls
back to detected physical VRAM and records `physical_total_fallback`. That is
a conservative data-quality signal, not a hidden percentage.

## Why the old percentage was removed

A fixed percentage does not scale cleanly across hardware. A 5-10% margin on a
4 GB card and the same margin on a 96 GB card reserve very different absolute
amounts, while OS/driver baseline, allocator transients, and context-growth
steps are MiB-scale events.

Measured shared memory, failure state, and throughput degradation remain the
evidence for spill. The budget is a planning and pressure denominator, not
proof that a run is safe.

## Derived fields

```text
vram_run_mib               = vram_peak_mib - vram_baseline_mib
vram_available_for_run_mib = vram_budget_mib - vram_baseline_mib
vram_run_headroom_mib      = vram_budget_mib - observed_total_vram_peak_mib
vram_pressure_ratio        = vram_run_mib / vram_available_for_run_mib
```

`vram_run_headroom_mib` is signed. Negative values mean the run exceeded the
configured/driver usable budget.

## Predictive context risk

Context-step prediction uses measured growth from the same comparable profile:

```text
next_step_cost =
  measured_context_growth_mib_per_1k * next_ctx_delta / 1024

risk =
  next_step_cost - vram_run_headroom_mib > shared_significance_threshold
```

`measured_context_growth_mib_per_1k` must come from the same
model/variant/KV profile/parallel/offload regime, or from a cached measurement
of that same profile. Do not use a similar-model architectural estimate for
report claims.

## Historical grounding

On the original RTX 2070 8 GB machine, runs near 7800 MiB frequently coincided
with WDDM shared-memory movement. That observation motivated the old 95%
heuristic, but it is no longer product policy. Current classification is based
on the canonical budget plus observed shared memory, degradation, and failures.
