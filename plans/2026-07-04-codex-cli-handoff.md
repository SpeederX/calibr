# Codex CLI handoff - 2026-07-04

Use this file to continue the current calibr work from `codex-cli` without
reconstructing the whole desktop thread.

## How to resume

Start `codex-cli` from the repository root:

```powershell
cd C:\Users\ciao7\OneDrive\Desktop\modelli_AI\optimizing_config\llm-lab
codex
```

Then ask it to read, in this order:

1. `AGENTS.md` - repository operating rules and methodology guardrails.
2. `ROADMAP.md` - current milestone direction.
3. `open-points.md` - live operational backlog.
4. `architecture/design/report-claim-methodology.md` - taxonomy, row roles,
   mmap policy, claim/winner semantics.
5. This handoff file.

Suggested opening prompt:

```text
Read AGENTS.md, ROADMAP.md, open-points.md,
architecture/design/report-claim-methodology.md, and
plans/2026-07-04-codex-cli-handoff.md. Then summarize current state,
working branch, last commits, open points, and ask before changing benchmark
methodology.
```

## Branch and repo state

Current branch:

```text
feat/dynamic-vanilla-anchored-plan
```

Recent commits:

```text
6fca1e3 fix(report): keep process telemetry in compact timelines
fa7adfd fix(report): prune historical run telemetry
5300fcb docs: restore roadmap and backlog priorities
500aede fix(metrics): persist derived fit labels
075d27d feat(metrics): add process memory telemetry
d21d243 feat(metrics): ground resource fit and usability policy
59ac6bb fix(metrics): replace legacy vram safety budget
fb76cdd feat(metrics): use driver vram budget and usability axes
```

Working tree was clean after commit `6fca1e3`.

## Important collaboration rules

- Feature branches must use `feat/*`, not `codex/*`.
- Normal flow: start from `dev`, merge feature branch into `dev`, then create
  the next feature branch from updated `dev`.
- Do not reset or overwrite user changes.
- Use `apply_patch` for edits.
- Benchmark methodology is product behavior. If a change can alter metric
  meaning, workload construction, thresholds, comparability, rescue/pruning, or
  winner policy, stop and present a compact decision brief before editing.

## Current product direction

calibr is now primarily a Node.js + Ink CLI guided-run product. PowerShell is
still the raw engine adapter/fallback, but the goal is to keep moving concrete
runtime/report/telemetry responsibility to TypeScript only where useful.

Do not describe the product as four PowerShell commands. The user journey is:

```text
guided run -> select llama.cpp -> select local/catalog models -> select scope
and policy -> benchmark -> inspect results/report
```

## Methodology decisions already made

### Observed vs predictive memory claims

Keep present-tense observed claims separate from future predictive claims.

Observed:

- dedicated VRAM usage
- WDDM shared-memory delta
- process working set / private bytes / virtual bytes
- process disk read
- eval/prompt throughput
- failure state

Predictive:

- next context step risk
- estimated cliff tokens
- context growth slope

If no comparable measured slope exists, predictive fields must be
`unknown`/`unavailable`/`not-applicable`, not guessed from a similar model.
Cross-model architectural estimates are not allowed for report claims.

### VRAM budget

The old fixed percentage budget was replaced. On NVIDIA, use driver-reported
usable framebuffer:

```text
vram_driver_usable_mib = nvidia-smi FB Total - FB Reserved
vram_available_for_run_mib = vram_driver_usable_mib - vram_baseline_mib
```

Percentages are allowed for display, but not as the primary decision boundary.
Resource-fit decisions should use absolute headroom bands.

### Resource fit

Current resource-fit labels:

```text
light-fit
comfortable
loaded
max-usage
stretch
unknown
```

`loaded` is the middle resource-fit band. `right-sized-candidate` is a
recommendation/verdict, not a resource-fit label.

Resource fit is based primarily on absolute VRAM headroom plus observed memory
regime, not raw percentages.

### Decode and response usability

`decode_usability` is based on eval tokens/s and is currently the primary
top-level `usability`.

Current decode bands:

```text
>=100 t/s  ultra-fast
>=40 t/s   coding-agent
>=15 t/s   fast-chat
>=7 t/s    chat
>=3 t/s    slow
>0 t/s     crawl
0/fail     unusable
```

`response_usability` is separately derived from latency/prefill signals. It is
informational for now and should not silently replace decode usability without
a methodology decision.

### Confidence and winner eligibility

`measurement_confidence` affects winner eligibility:

- `reliable` / `noisy`: normal winner eligible.
- `limited`: fallback only when no normal candidate exists.
- `partial` / `failed`: not winner eligible.

`crawl` and `unusable` decode bands are not winner eligible.

### Claim noise gate

Normal report claims should not declare small deltas as wins. Use:

```text
combined_noise_band_pct = max(spread_candidate_pct, spread_baseline_pct, 5%)
claimable when abs(delta_pct) > combined_noise_band_pct
otherwise: parity within noise
```

This is implemented in the report template for vanilla comparison wording.

### Row roles

Controls and diagnostics must not pollute winners:

```text
candidate       = eligible calibrated config
raw_control     = raw llama.cpp default control
fair_control    = targeted comparable baseline with fair_control_target_id
diagnostic      = ablations, untargeted matched rows, prefill/KV-fill rows
```

Legacy or untargeted `vanilla-matched` rows are diagnostics unless they declare
`fair_control_target_id`.

### mmap policy

`mmap` is a loading mode, not a model property.

Current intended policy:

```text
if model_total_size_mib + mmproj_size_mib > ram_available_before_load_mib:
  choose mmap before load
else:
  try no-mmap
  if load fails with host-allocation OOM:
    retry with mmap
```

Record provenance:

```text
no-mmap
mmap-chosen
mmap-forced-after-oom
unknown
```

Do not treat a forced `--no-mmap` failure on a frontier model as proof the
model cannot run. GPT-OSS 120B is the key example: raw mmap load succeeded and
generated around ~0.8 t/s on the 8GB VRAM / 24GB RAM machine, while forced
`--no-mmap` failed by trying to allocate ~61.7GB host memory.

### MoE shared memory

Do not equate high WDDM shared memory with dense-style spill for MoE.

Current stance:

- MoE RAM/shared usage is diagnostic/ambiguous until paging/degradation/failure
  is validated.
- For MoE, high shared alone must not imply `stretch`.
- Paging/storage-bound taxonomy still needs definition based on process RAM and
  disk telemetry.

## Recent implementation state

### Process memory telemetry

TypeScript already collects and persists:

```text
process_working_set_peak_mib
process_private_bytes_peak_mib
process_virtual_bytes_peak_mib
process_disk_read_bytes_delta
process_disk_read_peak_mb_s
disk_read_peak_mb_s
mmap_mode
```

Timeline samples can include:

```text
process_working_set_mib
process_private_bytes_mib
process_disk_read_mb_s
```

### Report memory footprint fix

PowerShell report generation previously loaded every historical result with
full `runs.telemetry`, causing multi-GB memory use. It now:

- loads historical result rows with `runs=[]`;
- reloads compact runs only for the latest benchmark session;
- filters timeline phases to diagnostic phases;
- downsamples timeline points to around 240 per run;
- keeps process telemetry in compact timelines.

Measured after fix:

```text
report generation peak: ~393 MiB working set
report.html size: ~5.7 MiB
```

Commits:

```text
fa7adfd fix(report): prune historical run telemetry
6fca1e3 fix(report): keep process telemetry in compact timelines
```

## Known empirical data points

### GPT-OSS 120B

Raw mmap load succeeded and generated on this PC.

Important distinction:

- mmap/raw: loads and generates slowly.
- forced `--no-mmap`: host allocation OOM; invalid as a frontier "does not
  run" claim unless explicitly testing no-mmap.

NVMe vs SATA SSD tests suggested:

- NVMe load much faster and eval roughly around ~2 t/s in short tests.
- SATA SSD load much slower and eval roughly around ~1 t/s in short/long tests.
- Disk read waves/buffering likely matter for long mmap frontier runs.

Do not overclaim this until storage-bound taxonomy is formalized.

### MoE tests

Adaptive MoE appeared to work well and found useful n-cpu-moe regions.

Known qualitative outcome:

- Gemma 26B A4B and Qwen 30B A3B were usable and RAM-assisted.
- Ornith 35B showed good throughput and lower shared than some other MoEs.
- High shared on MoE is still ambiguous; avoid marking as dense spill until
  paging/degradation evidence exists.

### Qwen 3.5 9B

Used as a dense spill/cliff discussion case.

Important insight:

- At mid context it can be high VRAM pressure but still healthy.
- Stretch should not trigger from VRAM ratio alone.
- Shared increase plus degradation/KV-fill evidence is the stronger spill
  signal.

### Gemma E4B

Good clean VRAM-resident reference/control case:

- context-max run remains vram-only / max-usage style;
- useful negative case against MoE/frontier storage behavior.

## Current open work

### 1. UAT taxonomy/report on selected real models

Run a targeted, not exhaustive, validation set and inspect labels:

- Gemma E4B
- Qwen 3.5 9B
- Gemma 26B A4B
- Ornith 35B
- Qwen 30B A3B / Qwen 30B A3B Instruct
- GPT-OSS 120B

Check:

- `resource_fit`
- `residency`
- `memory_state`
- `decode_usability`
- `response_usability`
- `measurement_confidence`
- `recommendation`
- `mmap_mode`
- process RAM/disk fields

### 2. Frontier / paging taxonomy

Define observed storage-bound/paging states from:

- `mmap_mode`
- process working set / private bytes / virtual bytes
- process disk read delta and peak rate
- eval degradation / crawl behavior
- memory failures

Do not use WDDM shared alone for this.

### 3. MoE shared-memory interpretation

Keep current ambiguous behavior until tests show whether high shared correlates
with slower eval, paging, or memory failures.

### 4. Report UX for process memory

Add a clear diagnostics block/card:

```text
system RAM delta
process working set
process private bytes
process virtual bytes
process disk read
mmap mode
```

This is needed especially for MoE/frontier rows.

### 5. Documentation finalization

After UAT, update:

- `README.md`
- `METRICS.md`
- `HOW-IT-WORKS.md`
- possibly `architecture/design/report-claim-methodology.md`

Do not do a broad docs pass before the taxonomy survives real data.

## Useful commands

Build:

```powershell
npm --prefix cli run build
```

Targeted tests:

```powershell
node --test cli/tests/memoryPolicy.test.mjs cli/tests/resultCore.test.mjs cli/tests/winnerPolicy.test.mjs
```

Regenerate report:

```powershell
.\calibr.ps1 report
```

Check report size:

```powershell
(Get-Item .\data\report.html).Length / 1MB
```

## What not to do next

- Do not implement MoE shared-memory stretch rules from shared memory alone.
- Do not use cross-model KV/context growth estimates for report claims.
- Do not center the product around "calibr beats vanilla"; vanilla is a
  control row.
- Do not run huge exhaustive sweeps before validating taxonomy labels on a
  small targeted set.
- Do not reintroduce fixed percentage VRAM thresholds as decision boundaries.



