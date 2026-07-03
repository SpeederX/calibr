# WDDM paging detection on Windows

> **Current mechanism, historical measurements.** Metric names remain current;
> the example data describes the experiment that established the shared-memory
> detection heuristic.

## Why

Windows does not raise a normal OOM when llama.cpp tries to allocate more VRAM
than the GPU can keep resident. The driver can page allocations into "Shared
GPU memory", a slice of system RAM mapped over PCIe. The model may continue to
run, but token generation can collapse because each token touches memory across
the PCIe boundary.

Without detection, calibr could declare a paging configuration as viable just
because it still produces tokens. We need to spot the cliff.

## Approach

Two signals are stored per test:

1. `shared_peak_mib` — peak of the Windows perf counter
   `\GPU Adapter Memory(*)\Shared Usage` minus a baseline taken before spawning
   llama-server. The baseline correction is essential: Chrome, Discord, and
   similar apps can hold hundreds of MiB of shared memory at idle.
2. `wddm_vram_saturation` — `vram_peak_mib / vram_total_mib`. This remains a
   display/diagnostic fill signal only. Current resource-fit and spill
   decisions use canonical VRAM budget headroom plus observed shared-memory
   movement, degradation, and failures rather than a universal saturation
   percentage.

A run has meaningful shared allocation when `shared_peak_mib` exceeds the
configured shared-memory significance threshold, currently 500 MiB by default.
Confirmed spill requires stronger evidence than shared allocation alone: shared
growth plus correlated degradation, instability, or failure.

## Pros

- Catches the silent-failure mode that other tools can miss.
- Uses Windows perf counters; no privileged driver API is required.
- Cheap enough to poll during the benchmark.

## Cons

- Windows-specific. Linux/AMD uses GTT when available; NVIDIA/Linux usually
  fails cleanly rather than silently spilling.
- Polling-based: a transient spike between samples can be missed.
- The 500 MiB significance threshold is empirical and should remain a policy
  value, not a claim that Windows reserves exactly that amount.

## Takeaway (empirical, RTX 2070 8 GB, Windows 11)

Local Qwen3.5-9B sweeps showed that VRAM fill alone was not enough to classify
spill. The useful signal was when shared memory started rising above baseline
and throughput degraded at higher context/KV-fill points. A dense run can be
near the VRAM wall and still healthy; it becomes spill-risk only when shared
allocation and runtime behavior support that claim.
