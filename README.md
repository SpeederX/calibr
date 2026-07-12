# calibr - find the local LLM setup your hardware can actually sustain

> A `--ctx-size 262144` flag silently caused Windows to page model weights to
> system RAM, dropping eval from 45 t/s to 10 t/s. No error, no warning.
> `calibr` automates the discovery of that cliff and the configuration that
> avoids it.

`calibr` is a guided local-LLM recommender for GGUF models served by
[llama.cpp](https://github.com/ggml-org/llama.cpp). It discovers or downloads
candidate models, generates launch configurations, probes real memory fit,
runs measured `llama-server` workloads, and produces ready-to-use launchers
for the winning eligible configurations.

The best-validated path is NVIDIA CUDA on Windows, including detection of the
silent WDDM VRAM-to-RAM paging cliff. Linux is supported across NVIDIA, AMD, and
CPU-only paths. macOS/Metal detection is experimental.

`calibr` is not a model-quality judge. It recommends from measured fit,
throughput, headroom, efficiency, and spill behavior on your machine.

## Quickstart

```powershell
npm install -g calibr
calibr
```

Choose `guided run`. The CLI can set up llama.cpp, download models from the
curated catalog or scan a local GGUF folder, run the benchmark campaign, and
open the results.

![calibr guided run CLI](docs/cli-all.png)

If setup fails, open `help` -> `doctor`. It checks the machine and required
tools, explains what is missing, and can export a redacted diagnostics bundle
for a GitHub issue.

## What you get

- A measured model and launch configuration: context, K/V cache, GPU or CPU
  offload, MoE placement, mmap mode, and the effective llama.cpp arguments.
- Evidence about whether the configuration loaded, served the requested
  workload, stayed inside the usable memory budget, or crossed a spill or
  pressure boundary.
- Winner views for speed, safety-balanced operation, efficiency, and overall
  performance.
- An HTML report with per-model results, comparison controls, load curves, and
  measured timelines.
- A ready launcher in `data/bats/{model}.bat` on Windows or
  `data/bats/{model}.sh` on Linux and macOS.
- Retained command and stderr logs for runs that need diagnosis.

The recommendation is the best measured eligible configuration in the selected
campaign. It is not a claim that every possible llama.cpp flag combination was
exhaustively searched.

## How it works

1. **Discover.** `calibr` scans a local folder or rotates through a curated
   catalog of GGUF models. Catalog downloads happen one model at a time, so the
   required disk working set is bounded.
2. **Calibrate fit.** Before the expensive benchmark, bounded load-only probes
   find useful allocation anchors. Dense models are probed around the highest
   non-spilling GPU-layer boundary. MoE models probe `--n-cpu-moe` placement
   and then benchmark beyond the load-fit anchor because expert activation can
   change runtime behavior.
3. **Measure.** Viable candidates run through `llama-server` with token-exact
   prompts and matching request policies. `calibr` records throughput together
   with RAM, process memory, VRAM/shared memory, power, temperature, utilization,
   disk reads, load behavior, and a streaming run timeline when the platform
   exposes those signals.
4. **Recommend.** Failed or ineligible configurations remain visible, while
   winner policies select among the measured eligible results and generate the
   launcher.

Primary context candidates use `q8_0` for both K and V cache. A symmetric
`q4_0` candidate is a conditional capacity rescue at the same context, not the
default response to a larger context. `calibr` inspects the active
`llama-server --help` before running so unsupported required arguments fail
early and optional cache requests can fall back explicitly.

Each model also receives a raw llama.cpp control, plus matched vanilla controls
when the campaign has a comparable context. Controls use the same request and
repetition policy but do not become winners or launchers. This keeps throughput
comparisons separate from the recommendation itself.

### Recommendation profiles

- **Speed:** highest measured eval throughput. It deliberately ignores spill
  and power.
- **Safety-balanced:** fastest candidate that passes the configured safety and
  resource-fit gates. Within near-ties it prefers better KV quality and cleaner
  pressure evidence. This is the default launcher policy.
- **Efficiency:** best measured tokens per watt when power telemetry exists.
- **Overall:** weighted view across measured speed, safety, and efficiency.

"Safe" is an evidence label, not an absolute hardware guarantee. On Windows it
uses observed WDDM shared-memory growth and degradation/failure evidence; on
AMD/Linux the equivalent spill signal is GTT when `radeontop` is available.
See [METRICS.md](METRICS.md) for formulas, clock ownership, eligibility rules,
and interpretation limits.

## Running a campaign

`guided run` exposes two independent controls:

- **Model scope:** `low`, `middle`, `high`, `ultra`, or `all` determines which
  catalog models participate. A local-folder run uses the GGUF files found in
  the selected directory instead.
- **Benchmark scope:** `baseline` runs the fit calibration and
  winner-eligible configs. `baseline + load curves` adds prefill and KV-fill
  diagnostics to the empirical speed winner. `exhaustive` also disables the
  adaptive early stop for the speed curve.

The default starter path uses the `low` model scope and automatically cleans up
catalog downloads after each model. You can instead keep all downloads, the
current top three, or the current winner. Files that were already in a local
folder remain user-owned and are never removed by campaign cleanup.

If `llama-server` is missing, guided run can download a compatible official
llama.cpp release, scan for existing binaries, or use a manually configured
build. Auto-fetch can follow the latest release or a pinned `bNNNN` build tag.

The `results` menu separates the model/config leaderboard from retained run
logs. It can reopen the HTML report, inspect per-config details, preview logs,
and show the effective launch profile.

## Platform support

| Platform | Status | Main telemetry |
|---|---|---|
| Windows 10/11 + NVIDIA | Primary, full feature path | `nvidia-smi` plus the WDDM shared-memory counter |
| Linux + NVIDIA | Supported | `nvidia-smi`; NVIDIA usually fails cleanly instead of silently spilling |
| Linux + AMD | Supported, tool-dependent | `amd-smi` when available; `radeontop` for live VRAM, utilization, and GTT; `glxinfo` as a VRAM-total fallback |
| Linux CPU-only | Supported | System and process telemetry without GPU-specific signals |
| macOS/Metal | Experimental | `sysctl`, `vm_stat`, and `system_profiler`; real-machine coverage is still limited |

The global CLI requires Node.js 18 or newer. Windows uses PowerShell 5.1 or
newer; Linux and macOS use PowerShell Core (`pwsh`). A llama.cpp build with
`llama-server` is required, but guided run can fetch an official build on
supported platforms.

Run `calibr doctor` for the exact dependency status and remediation on the
current machine. Manual installation details and platform-specific fallbacks
live in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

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

Benchmark data stays local under `data/` in a checkout, or under the platform
user-data directory for the npm package. `calibr` does not upload results.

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
[models_catalog.json](models_catalog.json). Campaign membership lives in
[default_bench_presets.json](default_bench_presets.json); those files are the
source of truth because the catalog changes faster than this README.

## Known limitations

- **No task-quality ranking.** `calibr` does not score coding, multilingual,
  instruction-following, reasoning, or preference quality. Use the report to
  compare measured fit and performance, then apply task-quality evidence
  separately.
- **Single-GPU planning.** There is no `--tensor-split` campaign planning or
  per-device VRAM tracking yet.
- **Telemetry varies by platform.** Windows/NVIDIA has the strongest silent
  spill signal. AMD/Linux depends on `radeontop` for GTT. macOS/Metal uses
  unified-memory reporting and remains experimental.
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

## Documentation

- [HOW-IT-WORKS.md](HOW-IT-WORKS.md): guided-run ownership, engine stages,
  TypeScript/PowerShell boundaries, workload execution, and output layout.
- [METRICS.md](METRICS.md): metric formulas, clocks, aggregation, provenance,
  aliases, eligibility, and interpretation limits.
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md): installation, platform setup,
  dependency failures, and diagnostics.
- [AGENTS.md](AGENTS.md): current product state, contribution rules,
  methodology evidence standard, and architecture direction.
- [architecture/domain.md](architecture/domain.md): canonical domain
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

Windows and Linux receive the most day-to-day coverage. Dedicated AMD/ROCm,
macOS/Metal, ARM, and less common hardware paths especially benefit from
`calibr doctor -Export` bundles and real-machine validation.

Before changing benchmark workloads, metric meaning, thresholds, pruning,
rescue behavior, or winner policy, read the evidence and approval rules in
[AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE).
