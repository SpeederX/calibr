# calibr - open points

Operational TODO for the current product phase. Keep this file as a live radar:
only open work, no shipped feature archaeology.

Current baseline:

- npm package line: `0.1.7`.
- `dev` contains the Phase-1 CLI, engine split, mirrored tests, expanded
  presets, report redesign, guided llama.cpp auto-fetch, Linux support,
  `doctor`, the guided-run main menu, and readiness badges.
- Public-facing docs stay in `README.md` and `cli/README.md`.
- Process rules live in `AGENTS.md`.

---

## 0.1.8 candidate track

These are the next larger product improvements to keep in view after the
current guided-run cleanup line.

Proposed order:

1. Make benchmark metrics explicit and honest in schema, live UI, and report.
2. Treat cold load/disk as per-model data and promote CPU/RAM capacity signals.
3. Expose advanced sweep profiles, then make sweep generation hardware-aware.
4. Add prompt-length prefill and KV-fill benchmark modes.
5. Add opt-in telemetry / leaderboard submission when the server-side
   Cloudflare + PHP token layer exists.
6. Add MTP/speculative decoding support if it stays small enough for 0.1.8;
   otherwise shift it to 0.1.9.

### TS bench client — current status and decisions

The CUDA/NVIDIA benchmark path is now coordinated end-to-end in TypeScript and
validated against the PowerShell path:

- `cli/src/benchClient.ts`: request builder, llama.cpp timing mapper, SSE
  parser, non-streaming runner, and a streaming runner that timestamps SSE
  chunks for `ttfr_ms` / `e2e_ttft_ms`. Unit-tested with injected fetch/clock
  (no live llama-server needed).
- `cli/src/benchCoordinator.ts`: lifecycle, readiness, metric polling, warmup,
  non-streaming throughput, streaming latency, stderr parsing, repeated runs,
  cleanup, per-run finalization, and aggregation.
- Default-on from the CLI, opt-out with `CALIBR_TS_COORDINATOR=0`.
- `engine/bench.ps1` remains the adapter/persistence layer and the fallback
  coordinator for non-CUDA providers. Do not remove that fallback until AMD,
  Linux non-NVIDIA, and Metal providers have equivalent coverage.

Decision — decouple throughput from latency:

- The recommendation winner is picked on `eval_tps`, so the throughput request
  is measured NON-streaming (uninterrupted decode = clean, stable timing).
  Per-token SSE flushing can add jitter, undesirable for the metric the winner
  depends on.
- True time-to-first-token (`ttfr_ms` / `e2e_ttft_ms`) is a SEPARATE streamed
  latency measurement (see the metric glossary / latency pass) and must not
  perturb the throughput number.

Remaining:

- Add native metric providers for AMD/Linux and Metal before enabling the
  TypeScript coordinator there. CUDA/NVIDIA now uses the complete coordinator.
- Do NOT delete the PowerShell request path.

Lifecycle migration status:

- `benchCoordinatorCli` owns `llama-server` spawn, readiness, repeated-run
  cleanup, and signal cleanup on the normal CUDA path. `serverLifecycleCli`
  remains the lifecycle bridge used by the PowerShell fallback.
- TypeScript owns the complete CUDA/NVIDIA run path: lifecycle, metric polling,
  HTTP sequence, stderr parsing, repeated runs, per-run finalization, and
  aggregation. PowerShell is the adapter/persistence layer and remains the
  fallback coordinator for non-CUDA metric providers.
- `CALIBR_TS_LIFECYCLE=0` keeps the direct PowerShell lifecycle as a fallback.

### Engine pruning before deeper migration

Before moving more logic out of PowerShell, remove or isolate legacy branches
that no longer map to the current guided-run product.

Targets:

- stale command flags kept only for old prototype workflows
- duplicated model/catalog/filter behavior across CLI screens
- old report/backlog documentation that increases context without guiding
  current work

The goal is to shrink the surface before a TypeScript benchmark-client
migration, not to rewrite the engine wholesale.

### TypeScript benchmark-client migration

Move the llama.cpp HTTP request/response handling out of PowerShell in small
steps, keeping the existing engine adapter boundary.

Good first migration targets:

- chat/completions request building
- streaming response parsing for `ttfr_ms` / `e2e_ttft_ms`
- request timing and retry/error classification
- telemetry event serialization, redaction, and upload

Keep platform probing, model discovery, planning, and launcher generation in
PowerShell until a concrete reason appears to move each one.

### Benchmark metric glossary and latency pass

Make every benchmark metric explicit in the result schema and report. The
report should explain what each value measures, how it is measured, and why it
matters in the pipeline.

Candidate metric names:

- `load_ms`: `llama-server` process start to server-ready; model load plus
  backend/runtime initialization.
- `prompt_ms`: prefill / prompt-processing time reported by llama.cpp. This
  varies with prompt length, system prompt shape, context already loaded, and
  model architecture.
- `prompt_tps`: prefill throughput.
- `ttfr_ms`: time to first streamed response chunk, aligned with
  llama-benchy / vLLM-style terminology.
- `e2e_ttft_ms`: end-to-end time to first generated content token.
- `eval_tps`: decode / token-generation throughput.
- `total_request_ms`: full request duration, excluding model load.

The latency measurements are implemented. Remaining work is presentation:
document the definitions and surface them consistently in result schema,
live UI, and report.

### Prompt-length prefill sweep

Add an opt-in mode that varies prompt length to show how prefill cost scales.
This is not a quality test; it answers how quickly the model processes short,
medium, and long inputs.

Suggested buckets:

- short prompt
- medium chat/system prompt
- long synthetic prompt
- near-context stress prompt, bounded by the selected context size

Track `prompt_ms`, `prompt_tps`, memory deltas, and whether the model remains
usable under the longer prefill load.

### Sweep visibility and advanced profiles

The current sweep ranges are configurable in `config.json`, but guided run does
not expose them. Add a compact advanced/profile view before widening the sweep
surface:

- context/KV candidates from `context_candidates`
- MoE CPU split values from `planning.moecpu_sweep`: controls how many MoE
  expert/FFN layers stay on CPU instead of GPU, trading speed for lower VRAM
  pressure.
- GPU offload values from `planning.offload_sweep`: controls `--gpu-layers`,
  i.e. how many model layers llama.cpp attempts to place on GPU. Values above
  the model's real layer count are effectively capped by llama.cpp.
- MTP/speculative decoding flags once the benchmark client supports them

UX rules:

- mark these as advanced controls; users can experiment, but should not change
  them unless they understand the memory/speed tradeoff
- keep edits session-only in guided run; after restarting calibr, return to
  defaults instead of writing local config
- show the effective default values and a short explanation beside each field

The main-menu `preferences` entry exists and currently persists
`vram usage warning` as a user-level default. Guided Run mirrors that value as
a session-only override before starting a run.

Next preferences to add:

- GPU layers sweep defaults / session override
- CPU MoE sweep defaults / session override
- polling interval default / session override
- latency pass on/off if the extra streamed request becomes too expensive on
  large runs

Open design point: make sweep generation dynamic. The current defaults
(`moecpu_sweep = [28,30,32,34,36]`, `offload_sweep = [20,24,28,32,36]`) are
too tied to the original test hardware. Better candidates should depend on:

- detected VRAM / UMA budget
- model file size and estimated fixed overhead
- GGUF architecture metadata, especially layer count and max context
- whether the model is dense, MoE, multimodal, or has MTP support
- previous failure/saturation signals within the same run

### In-run model detail panel

During benchmark runs, expose a compact model-detail panel that is closed by
default and opened on demand from the CLI. It should help UAT/debugging without
turning the main progress screen into a wall of text.

Suggested fields:

- model name, variant, tier/scope, GGUF architecture
- max context from GGUF/catalog
- layer count when available from GGUF metadata
- attention/head metadata when available
- sweep mode chosen by the planner: context, offload, or MoE CPU split
- current config label and effective llama.cpp flags

Keep this as information only at first. Do not add editing controls inside the
live benchmark screen until the advanced sweep/profile view exists.

### MTP / speculative decoding support

Unsloth documents llama.cpp MTP support around `--spec-type draft-mtp` and
`--spec-draft-n-max`. Treat this as an opt-in benchmark mode, not part of the
normal recommendation path until numbers are comparable.

Catalog shape to add:

```json
{
  "mtp": {
    "supported": true,
    "mode": "draft-mtp",
    "draft_file": "mtp-gemma-4-12B-it.gguf",
    "draft_n_default": 2,
    "draft_n_sweep": [1, 2, 3, 4, 5, 6],
    "extra_memory_mib": 2048
  }
}
```

Model notes:

- Gemma 4 MTP can use an `mtp-` prefixed draft GGUF via `--model-draft`.
- Qwen3.6 / Qwen3.5 MTP often lives in dedicated MTP GGUF repos and may not
  require a separate `--model-draft` file in the manual path.
- Unsloth suggests `--spec-draft-n-max 2` as a starting point, but recommends
  trying `1..6` because the best value is hardware-dependent.
- MTP needs extra memory; start with a conservative `extra_memory_mib` around
  2048 until measured locally.

Benchmark shape:

- baseline run without MTP
- MTP run with `draft_n_default`
- optional MTP sweep across `draft_n_sweep`
- same prompt/context/sampler settings between baseline and MTP runs
- report baseline eval t/s, MTP eval t/s, speedup, extra RAM/VRAM, best
  `spec-draft-n-max`, and failures caused by memory pressure

Keep sampler settings deterministic by default. Current bench requests set
`temperature = 0.0` and do not sweep `top_p`, `top_k`, `min_p`, or sampler
order. If sampler sweeps become useful, treat them as a separate benchmark
mode from hardware-fit recommendation.

### Benchmark telemetry and leaderboard upload

Add opt-in benchmark-result submission for a future leaderboard. Keep it
benchmark-only: no user account data, no prompt contents, no local paths, no
machine username, no raw logs.

Allowed payload shape:

- anonymous client/session id generated locally
- calibr version, llama.cpp version/backend, OS/platform family
- coarse hardware facts needed to compare results: CPU model/class, RAM size,
  GPU name, VRAM/unified-memory size, backend/tooling availability
- model id/name/variant/source metadata
- benchmark config: context, KV cache, offload flags, runs, cleanup policy
- measured timings and hardware metrics

Avoid:

- local filesystem paths
- usernames, hostnames, IP-derived identity in stored payloads
- prompt text
- action trace contents
- doctor raw export unless the user explicitly attaches it to an issue

Minimal trust model:

- PHP endpoint generates or validates a submission secret / run token.
- Client starts a run with the token and submits step/config completion events.
- Cloudflare layer handles rate limiting, bot filtering, and coarse abuse
  protection before PHP.
- Treat this as a deterrent, not proof: motivated users can still falsify
  local benchmark results.

Open choices:

- batch upload at report end vs event upload after each config completes
- whether failed configs are uploaded by default
- leaderboard schema and deduplication rules
- public opt-in wording in CLI and README privacy section

Recently shipped and removed from the TODO queue:

- Engine modularization plus mirrored PowerShell tests.
- Report UI redesign.
- Report comparison panel (2026-06): per-model single-row configs/radar/load-curve,
  vanilla-vs-config radar (eval/prompt/context/VRAM/power/temp/RAM, vanilla as
  reference, clickable row selection), prefill/KV-fill retention curve, and the
  vanilla-adjacent / workload rows separated into a collapsed diagnostics block.
  Rationale in `architecture/ux/report-experience.md`.
- Report declutter (2026-06): per-config throughput/memory bars folded into a
  tabbed diagnostics widget; global section re-cast as a collapsed "Complete
  session leaderboard" (winner per model); All results collapsed into an opt-in
  raw table with a lean default column set and a full-column toggle. This also
  resolves the old "All-results row layout review" density item and moots the
  handoff's "launch profile in the Throughput & memory widget" follow-up (that
  widget is gone; launch profiles live in the diagnostics audit table).
- llama.cpp auto-fetch and guided setup prompt.
- Main-menu guided run with setup badges.
- Dead CLI paths hidden behind the old advanced-tools screen.
- Legacy `bench -Fetch` path; guided catalog runs now use `all -FetchCatalog`.
- Linux port, dependency checks, GPU-readiness doctor path, and diagnostic
  export.
- npm trusted-publishing release path.
- Doctor issue template.
- config-level llama.cpp build pin from typed `bNNNN` downloads.
- llama.cpp cache listing / cleanup from `configure llama path`.
- per-sample elapsed markers and compact RunView sizing.
- friendlier bench summary wording.
- results-screen re-run for a selected config.
- base GGUF header metadata parsing for architecture/context cap.

---

## Near-term polish

### Auto-fetch hardening

The happy path is shipped. Remaining useful hardening:

- checksum or size validation for downloaded llama.cpp archives
- Metal/macOS auto-fetch once macOS support is actually in scope

### Linux browser opener validation

There is a reported Linux bug around opening the HTML report from the CLI.
Validate on a Linux machine because the Windows workspace cannot reproduce the
`xdg-open` / desktop-session edge cases.

### Result detail copy cleanup

The result-detail TUI now exposes decode/response usability, but the surrounding
copy still contains a legacy "decode usability" fragment in one line. Clean this
up together with the broader normal-vs-diagnostic report/CLI polish pass; it is
copy-only and does not affect stored result semantics.

---

## Engine and benchmark correctness

### NVIDIA driver usable VRAM budget

Status: implemented as the canonical NVIDIA budget source; keep this item open
for validation on additional NVIDIA cards and for UI/report wording polish.
`hardware.vram_budget_mib` is derived from the driver-reported framebuffer
limit from `nvidia-smi -q` when available:

```text
fb_total_mib
fb_reserved_mib
vram_budget_mib = fb_total_mib - fb_reserved_mib
```

For each run, derive:

```text
vram_baseline_mib
vram_peak_mib
vram_run_mib              = vram_peak_mib - vram_baseline_mib
vram_available_for_run_mib = vram_budget_mib - vram_baseline_mib
vram_run_headroom_mib      = vram_budget_mib - vram_peak_mib
```

Do not introduce another empirical "clean ceiling" as the primary budget. Spill
and degradation remain observed signals (`shared_peak_mib`, fit failure,
throughput degradation), not budget predictors.

Implemented notes:

- parse `FB Memory Usage / Reserved` from `nvidia-smi -q` on NVIDIA paths;
- persist `vram_budget_mib`, `vram_driver_usable_mib`, `fb_reserved_mib`, and
  `vram_budget_source = nvidia_fb_reserved`;
- use the driver usable budget in planning and memory policy when available;
- fall back to detected physical VRAM when the driver field is not available;

Remaining:

- validate on 4 GB, 12/16 GB, 24 GB, and large-VRAM NVIDIA cards;
- update remaining historical docs/specs that still mention the removed
  percentage-era budget vocabulary.

### NVIDIA physical telemetry enrichment

`nvidia-smi -q` exposes stable hardware limits that can improve confidence and
diagnostics without changing the core benchmark metric:

- clocks: current/max graphics, SM, memory, video clocks;
- performance state and clock-event throttling reasons;
- power: instantaneous draw, current/default/max power limits;
- thermals: current temperature, target temperature, max operating temperature,
  slowdown and shutdown temperatures;
- PCIe: generation, link width, Tx/Rx throughput.

Use these as diagnostic/confidence fields, not as winner metrics at first.
Potential derived fields:

```text
thermal_headroom_c = slowdown_temp_c - gpu_temp_peak_c
power_limit_ratio  = gpu_power_peak_w / current_power_limit_w
clock_ratio        = observed_sm_clock_mhz / max_sm_clock_mhz
pcie_rx_tx_mb_s    = sampled PCIe host/device traffic during run
```

These can explain noisy runs, throttling, storage/shared-memory behavior, and
PCIe pressure during spill scenarios.

### Frontier storage and mmap comparison

GPT-OSS 120B on the RTX 2070 / 24 GB RAM workstation is a useful frontier case:
raw mmap loading can run slowly, while forced `--no-mmap` can fail by requiring
the full model buffer in host RAM. Keep this as a measured frontier diagnostic,
not a normal recommendation claim.

Next validation:

- compare the same GPT-OSS 120B shard set from SATA SSD vs NVMe;
- keep mmap enabled for the frontier control path unless a no-mmap probe is
  explicitly testing load failure behavior;
- capture load time, eval t/s, process working set/private bytes, system RAM
  delta, disk read throughput, and paging/storage-bound symptoms;
- distinguish `mmap-chosen` from `mmap-forced-after-oom` in results so failed
  no-mmap probes do not pollute frontier comparisons.

### MoE shared-memory interpretation

Recent MoE tests show two distinct regimes that the report must not collapse:

- MoE RAM-assisted execution with high process working set/private bytes but low
  WDDM shared allocation can still be a valid `max-usage` result.
- MoE runs with high WDDM shared allocation are currently demoted toward
  `stretch`, but this needs a dedicated diagnostic because shared memory may be
  either harmless Windows accounting, a real pressure signal, or a performance
  limiter depending on the model and split.

Add a targeted MoE diagnostic:

- compare best/near-best `n-cpu-moe` points with low-shared vs high-shared
  behavior;
- keep context, KV cache, mmap mode, and run count identical;
- record whether high shared memory correlates with eval/prompt drop, latency,
  or instability;
- if high shared does not degrade throughput, treat it as a MoE-specific
  residency note rather than an automatic `stretch` signal.

Open methodology correction: until this is validated, high WDDM shared memory
for MoE must be treated as `unknown` / diagnostic-only, not as automatic
`stretch`. Dense spill and MoE RAM-assisted residency are different regimes.

### Paging / storage-bound residency taxonomy

The current taxonomy distinguishes VRAM pressure, WDDM shared allocation, and
MoE mixed residency, but it does not yet classify paging-to-disk behavior.
This is the missing layer for frontier models and may also explain dense or MoE
slowdowns when RAM/shared pressure crosses into storage-backed paging.

Define and validate a storage residency layer for both dense and MoE:

- `process_working_set_peak_mib`: physical RAM resident in the llama-server
  process;
- `process_private_bytes_peak_mib`: private committed process memory;
- `process_virtual_bytes_peak_mib`: virtual address space, expected to become
  very large with mmap / mapped shards;
- `process_disk_read_bytes_delta` and `process_disk_read_peak_mb_s`: storage
  activity during load/run;
- mmap mode: `no-mmap`, `mmap-chosen`, or `mmap-forced-after-oom`.

Important interpretation rule:

- Dense spill is primarily VRAM/shared/degradation evidence.
- MoE mixed residency is expected when CPU expert offload is used.
- Paging/storage-bound must be detected from disk/process telemetry and
  throughput behavior, not inferred from WDDM shared memory alone.

Use GPT-OSS 120B on SATA SSD vs NVMe as the first validation case.

### Disk read as a per-model cold-load datum

`disk_read_peak_mb_s` is captured only during the load phase. After the first
cold load the GGUF sits in the OS page cache, so every later config/run of the
same model reads ~0 MB/s. The per-row disk number is therefore misleading: only
the first cold run carries signal (model load-from-disk throughput).

Proposed: treat disk read (and load time) as a PER-MODEL datum, not a
per-config-row column. The report's disk view should show, per model, the
cold-load characteristics (load time + cold-load disk throughput) — a more
honest and more interesting framing. Pairs naturally with `load_sec`, already
measured per run.

### VRAM baseline and process attribution

Dedicated VRAM is currently reported as system-level baseline/peak. Keep that
framing explicit in docs and report tooltips:

- baseline VRAM used before each config run
- baseline / total VRAM percentage, with a configurable warning threshold
- external/system VRAM pressure during the run, so users can spot polluted
  benchmarks caused by browsers, IDEs, games, or other GPU workloads

Platform note: on Windows/NVIDIA WDDM, NVML / `nvidia-smi` does not expose
reliable per-PID dedicated-memory values. The process table may show
`llama-server`, but memory is often `N/A`; do not present system-level VRAM as
exact `llama-server` VRAM. If Linux/NVIDIA exposes reliable per-process memory
through `nvidia-smi --query-compute-apps`, treat it as a future platform-specific
enhancement, not the cross-platform baseline.

### Baseline warning during guided runs

The configurable baseline threshold is currently surfaced in preferences and
the generated report. Add an immediate warning before benchmark execution and
keep it visible during the run when:

`VRAM used before run / total VRAM * 100 >= configured threshold`

The warning should be explicit rather than decorative: show the measured
baseline, total VRAM, computed percentage, and configured threshold. A visible
warning marker in the live run header is useful, but it must not flicker or
hide the numeric explanation.

### Report follow-ups (after the 2026-06 comparison/declutter redesign)

The per-model comparison panel and the Complete session leaderboard shipped.
Remaining open items:

- **Per-config load curves.** The prefill/KV-fill curve is generated only at the
  anchor config, so the load-curve chart is per-model, not switchable per
  selected config. Per-config curves need an engine/methodology change (running
  the workload sweep across more configs) — methodology approval required.
- **Leaderboard scope override.** The Complete session leaderboard follows the
  page data-scope toggle; consider an independent "all sessions" view inside it
  so cross-model ranking does not depend on the page scope.
- **Diagnostics bar density.** The tabbed per-config bars cover real configs plus
  the vanilla control; a model with many context candidates is still a tall list
  inside the collapsed diagnostics.

### Intake & guided-run UX follow-ups (2026-06, after the Node intake migration)

The lean per-model intake (catalog mode: download/light-match/signature in Node,
no per-entry rescan) shipped. Next:

- **Custom scope + single-model selector in guided run.** Scope only exposes the
  4 tiers + `all`; wire the existing `CustomScopeView` (searchable model + ctx
  checkboxes) so a user can pick exact models. Also a **multi-tier** selector (pick
  several tiers at once), not just one. The maintainer flagged this as unlocking a
  lot. See [[custom-scope-feature]].
- **Leaderboard 2-model radar compare.** In the Complete session leaderboard, a
  checkbox to mark **max 2** models and compare them on the star/radar chart;
  first marked = baseline, with a double-arrow to swap the POV.
- **Bad-signature interactive prompt (Case C).** A present local file that does not
  match the catalog (size/signature) is currently flagged with a `[warn]` in the
  pre-pass and re-downloaded. The maintainer prefers an **immediate blocking action
  request** ("file X has a bad signature — re-download? skip?") before the run.
  Needs an Ink-side gate (run the pre-pass in the CLI, prompt, pass the decision to
  the engine). Alternative: accumulate all bad files and ask once at the start.
- **Local-folder batch reader follow-through.** `discover.ps1` now delegates GGUF
  header reads to the Node `@huggingface/gguf` reader and preloads each scanned
  folder with one batch call, so the old PowerShell GGUF parser is gone. Remaining
  work is packaging/CI hardening for the required Node build and a real-folder UAT
  on a small one-file folder plus a large model directory.

### CPU + RAM as first-class metrics

GPU metrics are strong; CPU and system RAM still need to become first-class
bench signals. This matters for CPU-only machines, APUs, and MoE partial
offload where capacity is really VRAM + spill/GTT + RAM.

Needed:

- CPU utilization percentage during inference
- capacity view across VRAM, shared/spill memory, and system RAM
- report changes that explain CPU/RAM offload instead of framing everything as
  VRAM-only

### Tool footprint and report memory pressure

Recent local footprint probes show that the interactive Ink shell is light, but
the raw PowerShell report path can become very memory-heavy even after a small
benchmark. Keep this visible because it can freeze the UI or distort benchmarks
on RAM-constrained machines.

Measured on a Qwen3.5 0.8B micro-run (`ContextSizes=4096`, `Runs=1`,
`WorkloadSweep=baseline`, 10 planned configs):

| Operation | Peak working set | Peak private bytes | Notes |
|---|---:|---:|---|
| Ink idle (`node cli/dist/index.js`) | ~72 MiB total, ~62 MiB Node | ~64 MiB total | TUI shell itself is not the issue. |
| raw discover/plan | ~300-390 MiB | ~320-380 MiB | Acceptable. |
| raw bench wrapper, excluding `llama-server` | ~250-300 MiB | ~245-320 MiB | Acceptable. |
| `llama-server` for Qwen3.5 0.8B micro-run | ~1.5 GiB working set | ~5.6 GiB private | Model/runtime footprint, expected to be separate from tool overhead. |
| raw report generation | ~6.8 GiB | ~6.77 GiB | Problematic; report/result aggregation is the next footprint target. |

Next work:

- profile `engine/report.ps1` and the result-loading path;
- avoid loading all historical results when the current report only needs the
  current session or selected scope;
- stream/partition result processing where possible;
- keep generated `.bat`/leaderboard emission from forcing full in-memory
  materialization of every result row;
- after TypeScript owns more of report generation, repeat the same footprint
  probe and compare.

### reasoning_mode wiring

Catalog entries can mark `reasoning_mode`, and the bench path now sends
`enable_thinking=false` in the chat request when `reasoning_mode = off`.
Remaining work is an isolated real-model UAT against a Qwen reasoning model to
confirm the current llama.cpp build and embedded template honor the request
flag. Add a startup flag only if that UAT demonstrates one is required.

This is especially important for Qwen reasoning models, where default thinking
can distort speed measurements.

### Gemma chat-template verification

Catalog/template notes are propagated into plan/results/report and the bench
uses `/v1/chat/completions`, which asks llama.cpp to apply the GGUF's embedded
template. Remaining work is a small Gemma 2/3/4 UAT matrix to catch malformed
or missing template metadata. Add explicit catalog-driven template wiring only
for models that fail that verification.

### KV-fill benchmark mode

Add an opt-in mode that fills KV cache to known levels before timing
generation. This reveals attention-scaling cost at high context sizes, which
the current mostly-empty-cache benchmark hides.

### Multimodal throughput benchmark mode

Multimodal entries currently carry and use their paired `mmproj` when present,
but calibr does not yet run a dedicated comparison track for multimodal
overhead.

Needed:

- baseline load/inference timing with and without `--mmproj` for the same model
- image-processing speed tests across a few fixed input sizes
- audio-processing speed tests when the model exposes an audio path
- report these as throughput/latency numbers only, not quality or fidelity

---

## Model acquisition and advanced modes

### GGUF multi-shard model management

Defer until a native helper / Rust layer is justified. Workstation-sized
80B/100B+ models often ship as multiple shards, and robust handling needs more
than another string field.

Needed shape:

- catalog schema for ordered shard groups
- resumable download with partial-failure cleanup
- per-shard validation when hashes are available
- disk preflight for the whole shard set
- correct handoff of the first shard path to llama.cpp

### MTP / speculative decoding benchmark mode

Tracked in the 0.1.8 candidate section above.

### Abstention / behavioral quality bench

Speed-only recommendation is the current product. A future quality layer can
add abstention and behavioral tests, producing an honesty/quality axis beside
throughput and fit.

Open choices:

- bundled prompt set vs fetched prompt set
- result schema: per model or per model/config
- how to combine quality with speed in the final recommendation

### Configurable scoring profiles

The report has fixed profile buttons. A future version can expose sliders for:

- speed
- efficiency
- safety/headroom
- largest parameter count that fits without OOM/spill
- lowest memory footprint among acceptable winners
- honesty/quality
- hardware stress

Persist user profiles to `data/user_score_profiles.json`.

---

## Cross-platform

### Platform probe fallback chain

Windows and Linux work, but probe logic should become provider-based instead of
large OS branches. This makes macOS and Android easier to add without spreading
platform checks through the engine.

Example shape:

```text
cpu_cores  : WMI -> /proc/cpuinfo -> sysctl -> nproc -> null
ram_avail  : Win32_OS -> /proc/meminfo -> vm_stat -> null
gpu_name   : nvidia-smi -> lspci -> amd-smi -> system_profiler -> null
vram_total : nvidia-smi -> glxinfo/radeontop -> amd-smi -> manual/unified -> null
vram_used  : nvidia-smi -> radeontop -> amd-smi -> 0
gpu_util   : nvidia-smi -> radeontop -> amd-smi -> 0
gpu_temp   : nvidia-smi -> sysfs hwmon -> amd-smi -> 0
gpu_power  : nvidia-smi -> amdgpu hwmon -> amd-smi -> 0
spill      : WDDM shared counter -> GTT/radeontop -> 0
```

### AMD dedicated GPUs via amd-smi

Experimental provider wiring is in the current line: `amd-smi` is preferred
for ROCm-class metrics when present, with `radeontop` / sysfs fallbacks
preserved. Remaining work is real-machine validation on a dedicated AMD GPU
and any parser tuning needed for the exact `amd-smi --json` shape.

### Experimental macOS / Metal validation

Experimental detection is wired in the current line:

- `sysctl` / `vm_stat` for CPU + memory
- `system_profiler` for GPU + Metal capability
- unified-memory fields alongside the existing `vram_total_mib`
- npm `os` metadata includes `darwin`

Remaining: run `doctor`, `init`, and a tiny CPU/Metal smoke on real Apple
hardware or `macos-latest`, then tune the unified-memory budget if needed.

### Android experimental path

Do not port the PowerShell engine to Android. The credible path is a direct
llama.cpp adapter:

- MVP: Termux + Node CLI + direct `llama-cli` / `llama-server` adapter
- `doctor` detects Android/Termux, ARM64, RAM, storage, and Vulkan visibility
- later consumer app: Kotlin/Compose + llama.cpp Android binding or JNI

Android should get separate `mobile` / `mobile-plus` presets because RAM,
thermal throttling, storage, and battery make desktop tiers misleading.

---

## Future product phases

### Phase 2 backend

NestJS service exposing the engine operations the CLI invokes today. This
enables other clients and a shared leaderboard / feedback loop.

### Phase 3 web UI

Angular UI on top of the Phase-2 API. Do not scaffold before the API exists and
the CLI has clarified the needed workflows.

### Opt-in diagnostics upload

Once Phase 2 exists, `doctor` can optionally upload a redacted diagnostic bundle
instead of asking users to attach it manually.
