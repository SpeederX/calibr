# VRAM safety budget and overhead estimate

> **Current heuristic, historical measurements.** The budget still provides
> planning headroom. The tier labels and RTX 2070 measurements below explain
> its origin, not the current guided-run UX or a universal hardware boundary.

## Why

Tier classification needs a heuristic for "will this model fit fully on the
GPU?". A naive check (`weights_size < vram_total`) overshoots — there's
~1 GiB of compute buffers, KV cache, scheduler metadata, and driver headroom
on top of weights. Without a budget, every borderline model would be
classified Tier A and then page hard at runtime (see
`wddm-paging-detection.md`).

## Approach

The historical percentage heuristic below remains useful as an early planning
guardrail, but it should not be treated as a portable physical boundary. A
fixed percentage reserves a margin that scales with the GPU size, while the
next allocation event that causes spill is usually model/workload-sized:
another context block, another layer, or an allocator transient. A 10% reserve
on 4 GB and a 10% reserve on 96 GB are not equivalent physical margins.

Preferred future shape for context planning:

```text
available_for_run = measured/system VRAM budget - pre-run baseline
headroom_mib      = available_for_run - run_dedicated_vram
next_step_cost    = measured_context_growth_mib_per_1k * next_ctx_delta / 1024
risk              = next_step_cost - headroom_mib > shared_significance_threshold
```

`measured_context_growth_mib_per_1k` must come from the same model/variant/KV
profile/parallel/offload regime, or from a cached measurement of that same
profile. Do not use a similar-model architectural estimate for report claims.
If no slope exists, the prediction is unknown and planning should fall back to a
conservative probe.

```
vram_safety_budget_mib = vram_total_mib × vram_safety_budget_pct
needed_for_tier_A      = model_size + mmproj_size + overhead_mib
tier = if needed_for_tier_A < vram_safety_budget_mib then A else C
```

Defaults:
- `vram_safety_budget_pct = 0.95`
- `overhead_mib = 1200`

Both are in `config.default.json` and overridable. MoE models bypass this
check entirely and go straight to Tier B with a `--n-cpu-moe` sweep.

## Pros

- One tunable per machine. Users with 24 GB cards can push to 0.97; desktops
  with heavy GPU compositors can drop to 0.90.
- Decouples "fits?" from "what context can it handle?" — two separate
  questions, separately tuned.
- Catches the "almost-fits-but-pages" case that the WDDM detection then
  confirms at runtime; the two work together.

## Cons

- Constants are calibrated on RTX 2070 + Qwen 3.5 series. Other architectures
  (Mamba, Phi) might draw less or more overhead.
- `overhead_mib` is one number. A per-architecture override could shave a
  few percent off the budget for known-lean families.
- Percentage reserves do not scale cleanly across hardware. Fixed OS/driver
  baseline and allocator noise are absolute MiB-scale effects, while percentage
  margins scale with installed VRAM.

## Takeaway (empirical, RTX 2070, Qwen3.5)

Overhead components on this card:

| Component               | Typical |
|-------------------------|---------|
| Compute buffer (CUDA0)  | 400-600 MiB |
| KV cache (q8_0, 16K)    | ~50 MiB |
| Recurrent / SSM state   | 50-200 MiB |
| Graph / scheduler       | ~100 MiB |
| Driver / WDDM headroom  | ~300 MiB |
| **Total**               | **~1.0-1.2 GiB** |

The 95 % safety threshold came from observing that `vram_peak ≥ 7800 MiB`
(out of 8192) on this card consistently triggered paging. 7782 MiB =
0.95 × 8192. Above that, even successful runs had elevated `shared_peak_mib`,
indicating the driver had started spilling. Below that, runs were typically
clean.
