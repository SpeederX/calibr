# calibr

Interactive console for **[calibr](https://github.com/SpeederX/calibr)** — a
guided local-LLM recommender that measures which `llama.cpp`
model/configurations your hardware can actually run. It measures eval speed,
prompt speed, real VRAM, power, and shared allocation. Shared allocation is
evidence; spill, paging, or unsafe claims require target-workload,
allocation-failure, or storage evidence.

The CLI wraps the existing PowerShell engine and gives you a navigable
console UI for guided setup/runs and for browsing measured configurations.
Guided run emits a canonical decision for the selected scope. Single-model
scopes may produce at most one global launcher. Their category is explicit:
`fastest-usable-eval`, experimental `right-sized`, or experimental
`best-balanced-config`. The separate absolute floor profiles are `crawl`
(>0 eval tokens/s), `slow` (>=3), `chat` (>=7), `fast-chat` (>=15),
`coding-agent` (>=40), and `ultra-fast` (>=100). New targeted sessions
preselect `chat`; missing constraints or target coverage produce
`no-winner`.
New Optimize model sessions preselect `best-balanced-config`; the category
remains editable. Because Optimize model accepts one exact model, its
`right-sized` option applies only within-model KV and eval tie-breaks. Guided
cross-model right-sized selection is not exposed in V1.
Best-balanced config may instead show several non-dominated alternatives and
creates no launcher until the measured frontier has one unique member.

The experimental **compare models** scope adds a second decision layer:
`best-balanced-model`. It groups exact model variants by capability class,
deep-tests every model that passes the target-aligned shallow gate, and emits
one decision per class. It deliberately emits no global cross-class winner or
launcher.

![calibr guided run CLI](https://raw.githubusercontent.com/SpeederX/calibr/master/docs/cli-all.png)

![calibr full report](https://raw.githubusercontent.com/SpeederX/calibr/master/docs/report-complete.png)

## Install

```bash
npm install -g calibr
```

Then run:

```bash
calibr
```

You get an interactive menu. No flags, no PowerShell prompt to copy from a
README.

## Requirements

- **Windows 10 / 11**, **Linux**, or **experimental macOS / Metal.** On Windows the engine uses Windows-only
  perf counters (`Get-Counter \GPU Adapter Memory(*)\Shared Usage`) to detect
  silent WDDM paging. On AMD/Linux, `radeontop` exposes the equivalent GTT
  spill signal; on NVIDIA/Linux, OOMs are clean and there is no silent spill to
  detect. On macOS, memory is unified and Metal support is experimental.
- **PowerShell:** Windows PowerShell 5.1 (ships with Windows) on Windows, or
  [**PowerShell Core (`pwsh`)**](https://github.com/PowerShell/PowerShell) on
  Linux/macOS — the CLI spawns `pwsh` there.
- **Node.js 18 or newer.**
- A working **llama.cpp** build with `llama-server` (`.exe` on Windows).
  `guided run` and `init` can auto-fetch an official llama.cpp release when it
  is missing; use **configure llama path** only for custom builds or offline
  setups.
- An **NVIDIA GPU** for the headline use case. CPU-only and other backends
  bench fine, but the WDDM-paging heuristic is NVIDIA + Windows shaped. On
  **AMD Linux**, install `radeontop` + `mesa-utils` for VRAM + utilization
  metrics (else temperature-only). On ROCm-class AMD GPUs, `amd-smi` is used
  when present for richer live metrics.

### Linux dependencies

`pwsh` is required on Linux. The npm package installs the Node CLI, but the
engine still runs through PowerShell Core.

| Dependency | Required? | Used for | Typical package |
|---|---:|---|---|
| `pwsh` | yes | run `calibr.ps1` from the CLI | `powershell` (see PowerShell install docs) |
| `llama-server` | yes, auto/manual | llama.cpp inference backend | auto-fetched llama.cpp release or custom build |
| `tar` | yes for auto-fetch on Linux | extract official `.tar.gz` llama.cpp archives | usually preinstalled |
| `bash`, `chmod` | yes for `install` / launchers | `~/.local/bin/calibr` wrapper and `.sh` launchers | usually preinstalled |
| `xdg-open` | optional | open the HTML report from the CLI | `xdg-utils` |
| `lspci` | optional | GPU-name fallback | `pciutils` |
| `nvidia-smi` | optional, NVIDIA | NVIDIA VRAM / power / temp / utilization metrics | NVIDIA driver |
| `amd-smi` | optional, AMD dedicated | ROCm-class AMD VRAM / power / temp / utilization metrics | ROCm / amd-smi |
| `radeontop` | optional, AMD | AMD VRAM-used / utilization / GTT spill metrics | `radeontop` |
| `glxinfo` | optional, AMD | AMD VRAM-total detection | `mesa-utils` |

For AMD/Vulkan troubleshooting, `vulkaninfo` from `vulkan-tools` is the quick
way to check whether Vulkan sees real hardware or only `llvmpipe`.

### macOS / Metal dependencies

This path is experimental. Install Node.js 18+, npm, PowerShell Core (`pwsh`),
and use a local llama.cpp build with `llama-server` plus the Metal backend.
`doctor` detects Apple GPUs via `system_profiler`, CPU/RAM via
`sysctl`/`vm_stat`, and reports unified memory separately from desktop VRAM.

## Quickstart

```
$ calibr
calibr - status

> guided run              download, bench, report
  results                 browse measurements + canonical decisions
  configure llama path *  set llama-server
  help                    doctor and fixes
```

A typical first session:

1. **configure llama path** if you already know the exact custom build you want.
   Otherwise skip it: if `llama_server_exe` is missing, **guided run** asks
   whether to download official llama.cpp (latest, or a typed `bNNNN` build) or
   scan existing local `llama-server` binaries. One local binary is selected
   automatically; multiple binaries open a picker. Typed build tags are saved
   as the preferred auto-fetch build, and **configure llama path** can reuse or
   delete cached auto-fetched builds.
2. **guided run** -> configure: leave `source: catalog downloads`, start with the default
   starter `low` scope, choose the llama.cpp setup when prompted, and leave
   `auto-cleanup: yes`. The baseline scope is diagnostic, so it does not ask
   for a recommendation category or eval floor. The CLI shows the disk
   requirement for the selected retention policy and free space
   before it downloads catalog models. After you accept, the engine downloads
   each model, benches it, cleans it up, and moves to the next. Switch
   `auto-cleanup` to `keep all` when you want every downloaded model to survive
   in the model folder. Cleanup estimates the largest pending file; keep-all
   estimates the full pending transfer.
3. **results** - browse measured rows and the latest canonical decision. Press
   `enter` to drill into per-config detail, `o` to open Report V2 in your
   browser, `r` to re-run the selected config with `-Force`, or `q` to go
   back. The CLI falls back to the legacy report when Report V2 is unavailable.

Once the starter run works, repeat `guided run` and switch `scope` to
`middle`, `high`, `ultra`, or `all` for a broader recommendation set. The
`model` field can narrow any scope to one model from that scope.

The `baseline`, `load-curves`, and `exhaustive` benchmark scopes remain
measurement-oriented. Their reports say
`not-evaluated / recommendation_not_requested`, and they emit no recommended
launcher; this is distinct from a targeted policy returning `no-winner`.

To obtain a recommendation-complete placement comparison, choose benchmark
scope **optimize one model**. Select exactly one model. Target setup starts on
**Recommended**: choose context capacity and validation depth, while calibr
uses `kv-fill`, parallelism `1`, primary KV `f16`, and minimum cached evidence
equal to `max(1, validation depth - 1024)` tokens. Switch target setup to
**Custom** to edit workload, parallelism, KV precision, and minimum evidence
independently. With a custom model selection containing exactly one context,
that value seeds the still-editable target context. Multiple selected contexts
produce an explicit conflict until one of them, or another entered value, is
chosen. Validation depth remains a separate explicit input. For `P` placements
calibr executes one baseline and one target row per placement (`2P` primary
rows), with fresh
execution, the full placement curve, and full telemetry. Catalog runs keep the
selected download because a launcher must continue to resolve its model file.
Catalog choices identify the exact variant; local choices identify the exact
GGUF filename, so two variants with the same model name remain selectable.
The exact-model picker shows the filename, GGUF topology (`MoE`, `dense`, or
`unknown`), total GGUF size across all shards, and the capability class derived
from the exact GGUF total-parameter count. Missing or unverified metadata
remains `unknown`.

To compare several models without pretending that a smaller model wins merely
because it uses less memory, choose **compare models**. It uses the same
explicit target fields as **optimize one model**. The shallow stage preserves
the normal placement sweep but fixes context, parallelism, and primary KV to
the selected target; it builds a shortlist independently per capability group
from exact model variants that reach the chosen eval floor. It does not rank
shallow survivors. Every shortlisted model then receives the complete
**optimize one model** target curve. The final Layer 2 policy compares those
local frontiers only within their exact GGUF parameter-count capability class
and reports a class winner or explicit Pareto alternatives. With a local-folder
source, custom scope opens an exact GGUF multi-select. Applied choices remain
selected when the picker is reopened, and their exact file paths are forwarded
to the engine.

Guided **compare models** V1 publishes the Layer 2 decision only after every
shortlisted exact model has a captured deep curve. Incomplete shallow
capability or exact-identity evidence, or any failed or uncapturable deep stage,
stops the campaign without publishing partial decisions for unaffected classes.
Once complete input exists, the policy still evaluates each class independently.

Runtime is therefore closer to running **optimize one model** once per shallow
survivor than to a baseline scan. It remains smaller than a full cross-model
exhaustive matrix because models that miss the shallow floor, or a selected
capability-class filter, do not enter the deep stage.

For sub-tasks (re-bench one model, change run count):

4. Prefer repeating **guided run** and changing the visible fields. `local
   folder` defaults to `<CURRENT_PATH>`, the folder where you launched
   `calibr`; change it to your local model directory, then set `source: local
   folder` to bench existing `.gguf` files there. When you
   save a folder, calibr offers to create it if missing and reports how many
   `.gguf` models it found. In local-folder mode, `model` cycles through
   model names normally and exact GGUF files under **optimize one model**;
   **compare models** can instead use the custom-scope multi-select.
   Those files are user-owned and are never deleted by
   cleanup. Guided-run field choices stay in memory while this `calibr` session
   is open; restarting `calibr` returns non-config fields to defaults.

## Privacy and model licenses

Benchmark data stays in the platform user-data directory and is not uploaded.
The optional catalog download step fetches GGUF files from upstream model
repositories; those files keep their original licenses and terms.

## Where things are stored

After `npm install -g calibr`, the engine + defaults sit inside the
installed package. Your own data goes to `%LOCALAPPDATA%\calibr\` on Windows,
or `$XDG_DATA_HOME/calibr` (default `~/.local/share/calibr`) on Linux:

```
calibr-data/
├── config.json          your overrides
├── catalog.json         models discovered on disk
├── plan.json            test plan expanded from catalog
├── downloads.json       legacy manifest of calibr-downloaded .gguf files
├── llama-bin/           auto-fetched llama.cpp builds
├── results/*.json       one file per bench config
├── optimize-model-inventory.json session-scoped target coverage and fingerprint
├── layer2-campaign-inventory.json linked shallow/deep campaign provenance
├── layer2-policy-input.json explicit cross-model policy input
├── logs/*.log           full llama-server stderr per config
├── logs/action-trace.log human-readable user/engine action trace
├── logs/action-trace.jsonl machine-readable action trace
├── bats/recommended.bat canonical launcher when a winner exists (*.sh on Linux)
├── recommendation.json latest canonical config or per-class decision
├── report-v2.html       default decision-first report
└── report.html          legacy aggregated dashboard fallback
```

If you run from a checkout of the
[main repo](https://github.com/SpeederX/calibr), data lives under
`<repo>/data/` instead — the CLI auto-detects which mode you are in by
looking for `calibr.ps1` walking up from itself.

To override either path:

```bash
$env:CALIBR_DATA_DIR = "D:\calibr-data"
$env:CALIBR_CONFIG = "D:\calibr-data\config.json"
calibr
```

The **model folder** is separate from this app-data folder. It is the directory
you choose in **guided run** for local `.gguf` files and kept catalog downloads.
Its default is `<CURRENT_PATH>`.

## Commands

The main menu is product-facing. **Guided run** is the normal path: setup,
model selection, benchmark, cleanup, report.

### Legacy / Deprecated Advanced Commands

The individual engine verbs still exist for development and debugging, but
they are no longer promoted in the main menu. Prefer **guided run** unless you
are diagnosing the engine directly:

| Verb | What it does |
|---|---|
| `init` | Detect hardware, auto-fetch llama.cpp if requested, write `config.json` with sane defaults. |
| `discover` | Scan `scan_paths` for `*.gguf`, build the model catalog. |
| `plan` | Expand the catalog into bench configurations, sweeping the right dimension per model (context / MoE-cpu / offload). |
| `bench` | Run each pending plan entry and write a result JSON per config. Guided run exposes `cleanup` and `keep-all`; raw keep-top values are deferred and keep all files until canonical ordered retention is implemented. |
| `report` | Build Report V2 plus the legacy dashboard, persist the explicit canonical decision, and emit at most one `recommended` launcher for eligible single-model policy results. Layer 2 emits none. |
| `all` | discover → plan → bench → report, end to end. With `catalog: on`, fetches the curated set first; with auto-fetch on, downloads llama.cpp when setup is incomplete. |
| `status` | Print current config + counts (also shown as a card in the menu). |
| `doctor` | Sanity-check the system: CPU/GPU/OS + every dependency, each with a status (ok/warn/fail/missing/skipped) and the exact fix. `-Export` writes a redacted JSON bundle to attach to an issue; `-Extended` keeps full logs. In the TUI it lives under `help` → `doctor` with navigable rows. |

## Status keybinds

- `↑` / `↓` — move
- `enter` — select / drill
- `q` / `esc` — back / quit
- `o` (results screen) — open `report-v2.html`, falling back to `report.html`
- `q` / `esc` (run screen) — cancel an in-flight bench

## Known limitations

- **Task-quality scoring is not implemented.** `right-sized` uses exact total
  GGUF parameter count as capability evidence; it does not infer quality from
  filenames or file size.
- **Best-balanced is deliberately conservative.** It applies the selected
  target constraints, then uses an unweighted Pareto frontier over target eval,
  target preparation time, attributable VRAM, system RAM, and absolute shared
  class. Multiple non-dominated configurations are shown as alternatives with
  `no-winner / ambiguous_balanced_tradeoff`; calibr does not collapse them into
  a weighted score or generate a launcher.
- **Cross-model comparison is grouped, not global.** `best-balanced-model`
  compares complete local frontiers only within one capability class derived
  from exact GGUF tensor parameter totals. Missing or conflicting capability
  evidence, incomplete deep coverage, or incompatible target identities yield
  `no-winner`; Layer 2 never emits a global launcher.
- **Compare-model campaign publication is all-or-nothing in V1.** The core
  policy isolates capability groups when given complete input, but Guided run
  does not publish partial class decisions after incomplete shallow evidence or
  a failed/uncapturable deep stage.
- **Spill detection depends on platform/tooling.** Windows/NVIDIA uses WDDM
  shared-memory counters. AMD/Linux uses GTT from `radeontop` when installed.
  NVIDIA/Linux usually fails cleanly at OOM, so there is no silent spill signal
  to detect. macOS/Metal is experimental and has unified memory, not a separate
  WDDM/GTT-style spill counter.
- **Windows/NVIDIA per-process VRAM is not reliable under WDDM.** NVML /
  `nvidia-smi` may show `N/A` for process memory even when `llama-server` is
  visible, so calibr reports system-level VRAM baseline/peak and marks high
  baseline usage as possible benchmark pollution. Baseline percentage is
  `VRAM used before the run / total VRAM * 100`; memory charts subtract that
  baseline from the system peak to estimate benchmark VRAM.
- **`discover` pairs mmproj by directory.** If two model variants live
  in the same folder and physically share one `mmproj-*.gguf` file but
  the projector is only valid for one of them (different vision
  `n_embd`), bench will fail at load on the other. The curated samples
  set keeps Gemma 4 E2B and E4B in separate folders for this reason;
  for your own models, keep each multimodal variant in its own
  subfolder. `discover` now emits a `WARNING` whenever it sees one
  mmproj paired with multiple distinct text models.
- **No re-run-single-config from the results screen** yet. Use the
  bench screen with a tight `-Model` filter and `-Force` instead.

## Links

- Main repo, engine source, contributor docs:
  <https://github.com/SpeederX/calibr>
- Issues: <https://github.com/SpeederX/calibr/issues>

## Development

```bash
cd cli
npm install
npm run dev          # tsx watch-free, attaches to your TTY
npm run build        # tsc -> dist/
npm test             # install smoke test: npm pack -> install in tempdir -> assert
```

The `npm test` command exercises the full publish path: it runs
`npm pack` (which copies `calibr.ps1` and `engine/*.ps1` into the package via
the prepack script), installs the tarball into a clean temp dir, and asserts the
bundled engine resolves to the right paths and `readStatus()` loads
the bundled default config. Anything that breaks packaging fails the
smoke test before it can ship.

## Release

Maintainer flow:

1. Bump `cli/package.json` and `cli/package-lock.json`, then create a matching
   tag (`vX.Y.Z`). `npm version <patch|minor|major>` does both when the working
   tree is clean; if the release commit already contains the bump, create the
   tag manually.
2. `git push --follow-tags origin <branch>` - push the branch and the tag.
3. GitHub Actions runs `.github/workflows/release.yml` on the tag. It re-runs
   the smoke test and then publishes to npm through trusted publishing (OIDC).
   npm generates provenance automatically for the public package.

Requires npm package settings to trust this GitHub repository and the exact
workflow filename `release.yml` under **Package settings -> Trusted
publishing**. No `NPM_TOKEN` repository secret is needed for publish.

Plain commits to any branch run `.github/workflows/ci.yml` only
(build + smoke test on Windows and Ubuntu). They do not publish.

## License

MIT — see [LICENSE](./LICENSE).
