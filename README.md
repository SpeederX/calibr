# calibr - find the local LLM setup your hardware can actually sustain

> A `--ctx-size 262144` flag silently caused Windows to page model weights to
> system RAM, dropping eval from 45 t/s to 10 t/s. No error, no warning.
> `calibr` automates the discovery of that cliff and the configuration that
> avoids it.

`calibr` is a guided local-LLM recommender for GGUF models served by
[llama.cpp](https://github.com/ggml-org/llama.cpp). It discovers or downloads
candidate models, generates launch configurations, probes real memory fit,
runs measured `llama-server` workloads, and produces one ready-to-use launcher
when the selected campaign has a winning eligible configuration.

Guided Run currently supports NVIDIA CUDA on Windows and Linux. Windows support
includes detection of the silent WDDM VRAM-to-RAM paging cliff. Other backends
are reported as unsupported in the app; they are never routed to a separate
benchmark engine.

`calibr` is not a model-quality judge. It recommends from measured fit,
throughput, headroom, efficiency, and spill behavior on your machine.

## Quickstart

```console
npm install -g calibr
calibr
```

Choose `guided run`. The CLI can set up llama.cpp, download models from the
curated catalog or scan a local GGUF folder, run the benchmark campaign, and
open the results.

If setup fails, open `help` -> `doctor`. It checks the machine and required
tools, explains what is missing, and can export a redacted diagnostics bundle
for a GitHub issue.

## What you get

- A measured model and launch configuration: context, K/V cache, GPU or CPU
  offload, MoE CPU/GPU allocation, mmap mode, and the effective llama.cpp
  arguments.
- Evidence about whether the configuration loaded, served the requested
  workload, stayed inside the usable memory budget, or crossed a spill or
  pressure boundary.
- An experimental configured capacity-cost sweep for dense context campaigns.
  Each configured context that can contain the request receives the same exact
  2,048-token raw prompt and 128-token decode control. This default pass reports
  initial speed at each configured capacity without silently starting a long
  fill. After the report is published, the CLI can explicitly extend that same
  report with one progressive resident-context curve at the highest valid
  context whose declared CUDA buffers remain within the observed device
  budget.
- Diagnostic scopes that publish measurements without pretending a
  recommendation was attempted (`not-evaluated / recommendation_not_requested`).
- In targeted scopes, one recommendation category evaluated against explicit
  constraints, with a visible `no-winner` when required target evidence is
  missing.
- A decision-first dashboard at `results/current/report-v2.html`, opened by
  default from the CLI, with report navigation, recorded hardware at a glance,
  target coverage, the measured KV cache fill curve, configuration and resource
  frontiers, failed rows, plain-language alternatives, selectable two-option
  comparison, absolute summary values, a display-only 0.1-0.9 radar with point
  values on hover or focus, inline help, and sortable/filterable technical
  details. Its standalone HTML embeds only the result snapshot linked to the
  current decision.
- A canonical `results/current/launchers/recommended.bat` launcher on Windows,
  or `recommended.sh` on Linux, when one unique winner exists. A
  `no-winner` decision, including a multi-option Best-balanced frontier,
  removes generated launchers instead of preserving a stale choice.
- Retained command and stderr logs for runs that need diagnosis.

The recommendation is the best measured eligible configuration in the selected
campaign. It is not a claim that every possible llama.cpp flag combination was
exhaustively searched.

## How it works

1. **Discover.** `calibr` scans a local folder or rotates through a curated
   catalog of GGUF models. With automatic cleanup, catalog downloads happen one
   model at a time and disk use stays close to the largest active download.
   Keep-all retention requires space for the full pending model set. An
   `optimize-model` catalog run always keeps its selected model so a generated
   launcher cannot point to a deleted file.
2. **Calibrate fit.** Before the expensive benchmark, bounded load-only probes
   find useful allocation anchors. Dense models are probed around a measured
   load-fit boundary inside the configured memory budget. MoE models probe
   `--n-cpu-moe` settings
   and then benchmark beyond the load-fit anchor because expert activation can
   change runtime behavior.
3. **Measure.** Viable candidates run through `llama-server` with token-exact
   prompts and matching request policies. Non-multimodal dense `load-curves`
   and `exhaustive` context sweeps first measure the fixed capacity control at
   each configured context. The highest valid control with non-negative declared CUDA-buffer
   headroom becomes the selected edge; calibr retains the first valid control
   beyond that budget. If the user explicitly chooses long-context depth
   validation after the shallow report, calibr extends one resident prefix
   through the configured checkpoints at the selected edge and republishes the
   same report. A complete stored curve is reused as one
   lane; a partial cache match reruns the complete lane so checkpoints never
   mix server lifecycles. `calibr` records segment and cumulative
   prompt timing, cache reuse, and decode timing together with whole-system
   RAM pressure, `llama-server` resident/private process memory, VRAM/shared
   memory, power, temperature, utilization, disk reads, load behavior, and a
   streaming run timeline when the platform exposes those signals. Reports
   keep system RAM pressure separate from the process-resident RAM used to
   compare configurations.
4. **Recommend.** Failed or ineligible configurations remain visible.
   Configuration policies emit at most one global recommendation and launcher
   when every required target is measured. Best-balanced can instead expose
   multiple non-dominated alternatives. Multi-model campaigns emit one
   independent model decision per capability class and no global launcher.

Primary context candidates use `f16` for both K and V cache. `q8_0/q8_0` is a
conditional same-context capacity fallback and never replaces that F16 control;
`exhaustive` additionally measures q8_0 alongside F16. A symmetric `q4_0`
candidate remains a later conditional capacity rescue, not the default response
to a larger context. Capacity fallbacks require direct load/KV-allocation OOM
evidence from their linked source.
`calibr` inspects the active
`llama-server --help` before running so unsupported required arguments fail
early and optional cache requests can fall back explicitly.

Each model also receives a raw llama.cpp control, plus matched vanilla controls
when the campaign has a comparable context. Controls use the same request and
repetition policy but do not become winners or launchers. This keeps throughput
comparisons separate from the recommendation itself.

### Recommendation contract

Guided `baseline`, `load-curves`, and `exhaustive` are diagnostic scopes. They
do not ask for a recommendation category or eval floor, generate no launcher,
and report `not-evaluated / recommendation_not_requested` rather than a failed
constraint set.

Targeted `optimize-model` and `compare-models` keep the recommendation category
separate from its constraints:

`optimize-model` preselects experimental `best-balanced-config`; the user can
switch to `fastest-usable-eval`, experimental `right-sized`, `best-long-context`,
or `lowest-memory-usable-chat`.
`compare-models` uses experimental `best-balanced-model`.

- **fastest-usable-eval:** ranks eligible measured candidates by the selected
  target workload's eval throughput.
- **right-sized:** experimental; selects the highest-capability eligible model
  before applying KV-quality and target-eval tie-breaks within the same model.
  Equal total parameters across different models return
  `no-winner / ambiguous_top_candidates`; calibr does not invent a cross-model
  quality tie-break.
- **best-balanced-config:** experimental and conservative; after normal target
  eligibility, keeps the Pareto frontier that maximizes target eval throughput
  while minimizing cold KV cache fill time, attributable VRAM, system RAM, and
  the fixed-threshold shared-growth class. It uses no weighted score,
  percentage tolerance, or headroom veto. One non-dominated config is the
  winner; multiple alternatives return
  `no-winner / ambiguous_balanced_tradeoff` and no launcher.
- **best-balanced-model:** experimental; groups exact model paths by GGUF
  total-parameter capability class, compares the union of their complete local
  Best-balanced frontiers, and names a class winner only when one model owns
  that frontier. Otherwise it shows the measured model alternatives. It does
  not apply a weighted score or rank models by exact parameter count inside a
  class.
- **best-long-context:** ranks eligible measured candidates by their validated
  run-config context in tokens. Ties on equal context across different models
  return `no-winner / ambiguous_top_candidates`; equal context within the same
  model breaks on the higher measured target eval. The category rewards context
  capacity, not speed.
- **lowest-memory-usable-chat:** minimizes memory via an exact Pareto frontier
  over attributable VRAM, system RAM, and shared-allocation class. Eval is a
  constraint only. Run-config context must be at least a configurable context
  floor (low=8192, medium=16384, high=32768 tokens; default medium). A
  singleton frontier is the winner; multiple non-dominated alternatives return
  `no-winner / ambiguous_memory_tradeoff` and no launcher.
- **experimental-frontier:** diagnostic; identifies the largest-capability
  configuration that technically runs, measured by total GGUF parameters.
  Accepts `crawl` decode and does not require target workload coverage. Never
  produces a launcher — returns `frontier-observed`, not `winner_selected`. The
  claim states the configuration runs technically, not that it is recommended
  for use.

Guided Run exposes the six product categories that have a meaningful current
scope: `optimize-model` cycles `best-balanced-config` (its default),
`fastest-usable-eval`, `right-sized`, `best-long-context`, and
`lowest-memory-usable-chat`; `compare-models` uses `best-balanced-model`.
`experimental-frontier` remains a result-policy taxonomy for compatible stored
evidence, but the current UI does not start that campaign. In the
single-model `optimize-model` scope every candidate shares one exact model
capability, so its capability ranking would be a no-op.

When the wizard's recommendation category is `lowest-memory-usable-chat`, a
"context floor" row appears (indented under the category/eval-floor rows).
It cycles the preset names read from `config.recommendation.context_floor_presets`
(never a hardcoded `low`/`medium`/`high` -- an added preset appears in the
wizard for free) plus a `manual` option that opens a numeric entry for an
explicit absolute token count. The row starts on the configured
`context_floor_default`. Selecting a preset records its name; entering a
manual value records an explicit absolute token count. Those states are
mutually exclusive by construction. The selection persists across Guided Run
sessions the same way the recommendation category and eval floor do. If
neither selection nor a configured default resolves, the run is valid and
floor-free; calibr never invents a threshold.

The eval floor is an explicit absolute constraint, not a category. The
selectable usability profiles are `crawl` (>0 eval tokens/s), `slow` (>=3),
`chat` (>=7), `fast-chat` (>=15), `coding-agent` (>=40), and
`ultra-fast` (>=100); `unusable` is not winner-eligible. New targeted
Guided Run sessions preselect `chat` and record it explicitly. The policy
contract also requires context, parallelism, required target workloads, and
provenance. The `optimize-model` Guided Run
captures those values explicitly, measures the allocation curve as baselines,
and promotes the canonical KV cache fill target under its recorded policy.
Missing target rows or required balanced axes return `no-winner` rather than
promoting a baseline-only result.

For `optimize-model` and `compare-models`, target setup starts on
`Recommended`. The user chooses context capacity; calibr sets a `kv-cache-fill`
workload, parallelism `1`, and primary KV `f16`. It derives validation depth as
`min(32000, context capacity - context reserve - generated tokens)` and minimum
observed evidence as `max(1, validation depth - 1024)`. The default reserve is
512 tokens and the default measured generation is 128 tokens; the active
configuration values replace those defaults. Validation depth remains editable,
and a manual value is recorded as an explicit user choice. Switching target
setup to `Custom` also exposes parallelism, primary KV, and minimum observed
tokens as independent inputs; KV cache fill remains the canonical workload.
When a custom model selection contains exactly one context, calibr uses it to
seed the target context. With multiple selected contexts, context capacity
reports the conflict until the user chooses one of them or enters another
value. Context capacity must exceed the reserve plus generated tokens;
otherwise Recommended has no valid validation depth and the run cannot start.

`optimize-model` resolves exactly one model path/variant and one target:
context, parallelism, KV cache fill target tokens, minimum observed tokens, and
primary KV profile. It first measures the complete allocation curve as
baselines, then runs one cold KV cache fill row at every successful
positive-eval non-limited placement, plus any limited placements selected by
the chosen policy. Context, allocation, and runtime settings stay identical to
the linked baseline. The nested 8-token resident-context probe is advisory and
never becomes a required workload or ranking axis. The scope disables adaptive
run-config pruning, forces a fresh run, and requires full telemetry. Session,
build, row identity, and a fingerprint of the target contract are checked
before recommendation input is reconstructed.
The model selector shows each catalog variant separately; for local folders it
selects the exact GGUF file rather than an ambiguous model name. Exact local
file selection also applies to baseline, load-curve, and exhaustive scopes;
leaving the selector on `all local models` keeps the full folder unfiltered.
The exact-model picker shows the filename, GGUF topology (`MoE`, `dense`, or
`unknown`), total GGUF size across all shards, and the capability class derived
from the exact GGUF total-parameter count. Missing or unverified metadata
remains `unknown`.

`compare-models` uses the same explicit target. Its initial screening fixes
context, parallelism, and primary KV while preserving the normal adaptive
baseline run-config sweep. It does not choose a winner during screening:
shortlisting is performed independently per capability group, and every
shortlisted model receives a fresh full target validation. The final report
compares the non-dominated measured options inside their capability class. A class filter is
optional; grouping by class remains the default. With a local-folder source,
its custom scope is an exact GGUF multi-selection: reopening the picker keeps
the applied choices, and the selected file paths are passed to the engine
without collapsing them to model names.

Guided `compare-models` publishes its final comparison only after every
shortlisted model has a captured full validation. Missing exact
capability/identity evidence or any validation failure stops the campaign
without publishing partial class
decisions. Once the campaign is complete, each capability class is evaluated
independently.

Capability ranking uses the total parameter count derived from GGUF tensor
shapes. For validated MoE adapters, active parameter count is emitted
separately and does not replace total parameters in the ranking. File size and
model names are not capability proxies.

Memory labels are per-row evidence, not absolute hardware guarantees. On
Windows, result details preserve the raw WDDM shared-memory total before the
server, at model-ready, and at request peak, alongside the baseline-adjusted
growth used by current confidence policy. The raw totals are system-wide
provenance and do not change selection by themselves. Labels combine the
growth signal with target-workload, paging, or failure evidence. Doctor can
expose AMD/Linux GTT diagnostics through `radeontop`, but AMD is not a supported
Guided Run backend. VRAM headroom is evidence and never an autonomous veto.
Shared-memory growth from a baseline-only run is not by itself proof of spill
or failure.
See [Metrics](docs/reference/METRICS.md) for formulas, clock ownership, eligibility rules,
and interpretation limits.

## Running a campaign

`guided run` exposes independent controls:

- **Model scope:** `low`, `middle`, `high`, `ultra`, or `all` determines which
  catalog models participate. A local-folder run uses the GGUF files found in
  the selected directory instead.
- **Benchmark scope:** `baseline` runs the fast measurement path but does not
  auto-promote a recommendation. `baseline + load curves` adds the experimental
  dense-context protocol: one exact 2,048-prompt-token and 128-decode-token
  capacity control per configured context. The post-run screen explains that
  this is a shallow control and offers an explicit long-context depth
  validation, which adds one progressive resident-context curve to the same
  report. The edge
  is the highest valid control with `cuda_buffer_headroom_mib >= 0`; the first
  valid control beyond the observed budget remains visible and larger controls
  in that lane are skipped. Target recommendation coverage still has to be
  complete across every structurally eligible run config.
  `exhaustive` also disables the adaptive
  early stop for the baseline GPU/CPU allocation curve. It preserves that
  complete baseline curve but does not apply a target workload to every run
  config. `optimize-model` selects one exact model, measures every planned
  placement as a baseline, then applies one KV cache fill target only to
  promoted placements. `compare-models` runs a target-aligned initial baseline
  sweep across the selected model scope, keeps every model with at least one
  candidate above the eval floor, then deeply validates every
  survivor. It is substantially deeper than baseline but avoids a full matrix
  over every context, KV profile, workload, and run config.
- **Limited-placement targets:** choose whether `optimize-model` target
  promotion, including the deep stage of `compare-models`, and MoE diagnostic
  expansion in `exhaustive` also test limited configurations: `off`,
  `fastest`, `fastest-with-slower-retry`, or `all`. `off` is the default for
  `exhaustive` and `compare-models`; `optimize-model` defaults to
  `fastest-with-slower-retry`. A placement is not affirmatively non-limited
  when the shared counter is missing, shared growth reaches the configured
  floor, or its existing confidence is already limited. Conditional Q4 rescue
  rows also remain limited. The default 500 MiB shared-growth floor is a
  confidence gate for this choice, not proof of OOM, paging, spill, or an
  unsafe run. `fastest` tests at most one limited placement and only when it
  strictly outperforms the best non-limited baseline. Retry tests one
  progressively slower limited placement only after the previous exact-config
  target workload fails, and stops at that same speed boundary. If no successful
  positive-eval non-limited baseline exists, `fastest` tests the fastest
  limited placement and retry may walk all successful positive-eval limited
  placements. `all` includes every such limited placement, even one slower
  than a non-limited baseline.
- **Recommendation category:** `fastest-usable-eval`, experimental
  `right-sized`, experimental `best-balanced-config`, or the
  `best-balanced-model` category selected by `compare-models`. New
  `optimize-model` sessions preselect `best-balanced-config`. Because that scope
  accepts one exact model, its `right-sized` option resolves run-config ties
  within that model; Guided cross-model right-sized selection is not exposed in
  the current product.
- **Eval floor:** one explicit usability lower boundary: `crawl` (>0 eval
  tokens/s), `slow` (>=3), `chat` (>=7), `fast-chat` (>=15),
  `coding-agent` (>=40), or `ultra-fast` (>=100). New targeted sessions
  preselect `chat`.

The default starter path uses the `low` model scope and automatically cleans up
catalog downloads after each model. You can instead keep all downloads. Files
that were already in a local folder remain user-owned and are never removed by
campaign cleanup. Catalog-backed `optimize-model` always uses keep-all for the
selected model.

If `llama-server` is missing, guided run can download a compatible official
NVIDIA CUDA llama.cpp release, scan for existing binaries, or use a manually
configured build. Auto-fetch can follow the latest release or a pinned
`b<number>` build tag and never selects Vulkan or CPU.

The `results` menu separates the model/config leaderboard from retained run
logs. The report scoreboard groups successful measured candidates first by
exact model and then by matching workload, target depth, context, parallelism,
and KV profile. Capability-class and hardware-fit controls appear only when
those recorded dimensions actually divide the candidate set. Raw or matched
controls, incomplete measurements, and failed attempts remain visible in
separate sections outside candidate ordering. Sorting and filtering are
display-only. The menu can apply the current report layout to the
already-published result and policy snapshot without rerunning a benchmark or
recalculating its decision, reopen it, inspect per-config details, preview logs,
and show the effective launch profile.

## Platform support

| Platform | Status | Main telemetry |
|---|---|---|
| Windows 10/11 + NVIDIA CUDA | Supported, primary path | `nvidia-smi` plus native Win32/PDH process, paging, and WDDM counters |
| Linux + NVIDIA CUDA | Supported | `nvidia-smi`; NVIDIA usually fails cleanly instead of silently spilling |
| AMD / Vulkan / HIP | Not supported by Guided Run | Detected and rejected explicitly; Doctor diagnostics are not product support |
| CPU-only | Not supported by Guided Run | Detected and rejected explicitly |
| macOS / Metal | Not supported by Guided Run | Future validation remains conditional |

The global CLI requires Node.js 18 or newer. Guided Run, Doctor, diagnostics
export, and report orchestration are Node-owned; no product runtime requires
PowerShell. On Windows x64, the packaged native Win32/PDH helper provides system
file/folder dialogs and mandatory process/WDDM/system sampling. If that helper
is missing, malformed, times out, or exits during sampling, the benchmark stops
with `native_telemetry_unavailable` rather than producing an eligible result
from incomplete telemetry. This fail-closed boundary changes no metric names,
units, sampling clocks, or workload construction.
A CUDA llama.cpp build with `llama-server` is required. Guided Run auto-fetches
only a compatible official NVIDIA CUDA build on supported platforms; it does
not fall back to Vulkan or CPU binaries.

Open **help → doctor** for the exact dependency status and remediation on the
current machine. Manual installation details and platform-specific fallbacks
live in [Troubleshooting](docs/guides/TROUBLESHOOTING.md).

## How Calibr differs

These projects overlap with parts of `calibr`, but operate at different layers.
This comparison was checked against their implementations on 2026-07-11.

| Tool | Best at | Where `calibr` differs |
|---|---|---|
| [llmfit](https://github.com/AlexsJones/llmfit) | Fast catalog-based model ranking, analytical fit estimates, and RAM/VRAM/core what-if simulation | It primarily estimates feasibility. `calibr` runs GGUF configurations on the current machine, observes memory behavior, and returns a measured launcher |
| [whichllm](https://github.com/Andyyyy64/whichllm) | Hugging Face discovery, external quality signals, and rapid GPU, upgrade, and multi-GPU simulation | Fit, KV use, partial offload, and throughput are heuristic. `calibr` is narrower but validates actual llama.cpp behavior locally |
| [LocalMaxxing](https://github.com/LottoLottoLotto/localmaxxing-cli) | Reproducible performance and quality evaluation across llama.cpp, vLLM, SGLang, Ollama, and OpenAI-compatible endpoints | It executes user-defined experiments rather than discovering models, planning fit, selecting a configuration, or generating a winner launcher |
| [llama.cpp tools](https://github.com/ggml-org/llama.cpp/tree/master/tools) | Canonical PP/TG parameter grids plus allocator-aware, multi-GPU and MoE memory fitting through `llama-fit-params` | Memory fit is projected and benchmark rows are not ranked. `calibr` adds adaptive load probes, server workloads, OS telemetry, eligibility policies, reports, and launchers |
| [llama-sweep-bench](https://github.com/ikawrakow/ik_llama.cpp/blob/main/docs/parameters.md#sweep_bench) | Dense PP/TG curves while one KV cache is progressively filled | It measures one supplied configuration without system telemetry, launch-configuration search, failure policy, or winner selection |
| [Bench360](https://github.com/slinusc/bench360) | Research-oriented post-deployment experiments across serving backends, task quality, batch/concurrent load, and energy | It assumes a deployment has already been selected. `calibr` operates upstream by finding and validating a feasible llama.cpp configuration |

The distinction is deliberate: `calibr` is an empirical decision layer above
llama.cpp, not a replacement for llama.cpp's low-level benchmark and allocation
tools, a model-quality suite, or a general multi-backend experiment framework.

## Privacy and model licenses

Benchmark artifacts stay local. A checkout uses its runtime roots
(`state/`, `cache/`, `results/`, and `log/`); an installed package uses the
platform user-data directory by default. `calibr` does not upload results.

The optional catalog step downloads GGUF files from their upstream model
repositories. Those files retain their original licenses, access requirements,
and terms.

## Included model catalog

The bundled catalog favors official or accountable model lineages and widely
used GGUF publishers. It deliberately avoids random reuploads, one-off remixes,
and untraceable fine-tunes because its purpose is to provide a reliable local
baseline.

| Scope | Intended hardware | Typical contents |
|---|---|---|
| `low` | 2-4 GB VRAM or iGPU-class machines | Small dense models and starter references |
| `middle` | About 8 GB VRAM and 24-32 GB RAM | Compact 3B-9B dense models and small active-parameter MoE |
| `high` | 12-24 GB VRAM and 32-96 GB RAM | 12B-27B dense, coder, and reasoning models |
| `ultra` | 24-48 GB VRAM/UMA and 64-128 GB RAM | 30B-40B class and workstation-oriented entries |
| `all` | Machines with enough disk and time | Every catalog entry |

The exact model IDs, variants, sizes, and upstream repositories live in
[config/models_catalog.json](config/models_catalog.json). Campaign membership lives in
[config/default_bench_presets.json](config/default_bench_presets.json); those files are the
source of truth because the catalog changes faster than this README.

## Known limitations

- **No task-quality ranking.** `calibr` does not score coding, multilingual,
  instruction-following, reasoning, or preference quality. Use the report to
  compare measured fit and performance, then apply task-quality evidence
  separately.
- **Single-GPU planning.** There is no `--tensor-split` campaign planning or
  per-device VRAM tracking yet.
- **Guided Run is CUDA-only today.** Windows/NVIDIA has the strongest silent
  spill signal; Linux/NVIDIA is supported without WDDM. AMD/Linux GTT and
  macOS/Metal Doctor diagnostics are not supported Guided Run paths.
- **Windows process VRAM is not reliably attributable per PID.** Under WDDM,
  `calibr` reports the system-level dedicated-VRAM baseline and peak rather than
  pretending they belong only to `llama-server`.
- **MoE intake still has a filename heuristic fallback.** Ambiguous local
  filenames can require an explicit dense override.
- **Catalog downloads do not perform Hugging Face authentication.** Gated
  models must be accepted and downloaded separately when the upstream
  repository requires credentials.
- **Backend compatibility still matters.** Older llama.cpp builds may not
  recognize newer architectures. `calibr` identifies that load failure and
  skips the remaining configs for the affected model.
- **The capacity-edge protocol is experimental.** Its first implementation
  applies only to non-multimodal dense/context `load-curves` and `exhaustive`
  sweeps. Models paired with an `mmproj` are excluded. Linux CUDA user
  acceptance testing is pending; other sweep types retain their existing
  workload policy.

## Documentation

- [How it works](docs/console/HOW-IT-WORKS.md): guided-run ownership, runtime helper
  boundaries, workload execution, and output layout.
- [Metrics](docs/reference/METRICS.md): metric formulas, clocks, aggregation, provenance,
  aliases, eligibility, and interpretation limits.
- [Troubleshooting](docs/guides/TROUBLESHOOTING.md): installation, platform setup,
  dependency failures, and diagnostics.
- [AGENTS.md](AGENTS.md): current product state, contribution rules,
  methodology evidence standard, and architecture direction.
- [Domain vocabulary](docs/architecture/domain.md): canonical domain
  vocabulary.

## Direction

Near-term work focuses on deeper load characterization, MTP-aware measurement,
and an optional online leaderboard that remains distinct from the local session
leaderboard. A backend service or web UI is a later, conditional phase and will
only be introduced when the shipped CLI creates a concrete need.

## Contributing

Useful first contributions include a verified catalog entry, a cross-platform
runtime report, or a focused fix backed by reproducible logs. Catalog entries
should use accountable upstreams, correct model limits, and resolvable
Hugging Face files.

Windows/NVIDIA CUDA and Linux/NVIDIA CUDA receive the supported-path coverage.
Doctor bundles from AMD/ROCm, macOS/Metal, ARM, and less common hardware can
inform future support, but those diagnostics do not make the backend supported.

Before changing benchmark workloads, metric meaning, thresholds, pruning,
rescue behavior, or winner policy, read the evidence and approval rules in
[AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE).
