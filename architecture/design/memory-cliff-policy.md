# Memory state and context cliff policy

Shared allocation and performance spill are related observations, not
synonyms. calibr records these states:

- `dedicated`: allocation remains in dedicated VRAM;
- `saturated`: dedicated VRAM is near capacity;
- `shared_allocated`: shared growth exists but is below the significance
  threshold;
- `spill_risk`: significant shared growth exists, but no workload curve proves
  its performance cost;
- `spill_correlated_degradation`: KV-fill crosses the estimated boundary and
  throughput loses more than 20% beyond the clean expected trend;
- `moe_shared_ambiguous`: CPU expert mapping and GPU spill cannot yet be
  separated reliably.

For dense context runs, the estimated active-context boundary uses comparable
context-sweep points. The points must have the same model, variant, K/V cache
profile, parallelism, and offload/MoE regime.

```text
allocation slope =
  delta(run dedicated VRAM + shared allocation) / delta context tokens

remaining dedicated =
  available run budget - current run dedicated VRAM

next-step risk =
  next_context_delta * allocation_slope - remaining dedicated
    > shared_significance_threshold
```

The estimate describes a context-token boundary implied by memory growth. It
is not itself proof of spill. Confirmation requires median KV-fill measurements
below and above that boundary, significant shared allocation above it, and
more than 20% throughput loss relative to the clean pre-boundary trend.

Dedicated VRAM alone is not enough to estimate context growth once paging
starts: dedicated VRAM can flatten while WDDM shared memory carries the new
KV/context allocation. Use dedicated run VRAM plus shared allocation for the
growth slope.

Observed and predictive claims stay separate:

- observed spill-risk comes from shared memory growth in the current run;
- spill-imminent / estimated cliff requires a measured context-growth slope;
- if no comparable slope exists, the predictive claim is unavailable rather
  than inferred from a similar model.

Without KV-fill, dense shared growth produces the user-facing warning:
“Might spill with high context usage.” MoE remains explicitly ambiguous until
an architecture-aware method can separate intentional CPU mapping.
