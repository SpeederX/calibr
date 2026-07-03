# Report claim methodology

calibr should not rank models by vague labels such as "best", "lowest VRAM",
or "beats vanilla" without stating the measurement contract behind the claim.
Every report category is defined as:

```text
category = objective + constraints + baseline for claim
```

For cross-model leaderboard views, the category also needs an explicit grouping
axis:

```text
category = grouping mode + objective + constraints + baseline for claim
```

The benchmark engine measures candidate configurations. The report then
answers which measured candidate best satisfies a declared objective within
declared constraints, and how that candidate compares to a declared baseline.

## Roles: raw default, fair baseline, selected config

The report separates three concepts that must not be collapsed into one row.

### Raw llama.cpp default

Raw default answers:

```text
what happens if I just run llama.cpp?
```

It is a control row. It may use an easier effective context, default KV cache,
auto parallelism, mmap behavior, or other llama.cpp defaults. It is useful for
user intuition and value storytelling, but it is not necessarily a fair
workload-equivalent baseline.

### mmap policy and frontier load claims

`mmap` is not a model-architecture property. It is a llama.cpp loading mode:
with mmap enabled, GGUF tensors can remain file-backed and page in on demand;
with `--no-mmap`, llama.cpp eagerly allocates host memory for the model. The
same model can therefore load with mmap and fail with `--no-mmap`.

calibr records mmap provenance on each result:

- `no-mmap` — calibr intentionally requested eager host allocation;
- `mmap-chosen` — calibr left mmap enabled before load because the model files
  exceeded RAM currently available before load, or because base args already
  allowed mmap;
- `mmap-forced-after-oom` — calibr first tried `--no-mmap`, observed a load-time
  host-allocation OOM, then retried the same config with mmap;
- `unknown` — legacy or external result without provenance.

The planning rule is deliberately empirical and absolute, not percentage-based:

```text
if model_total_size_mib + mmproj_size_mib > ram_available_before_load_mib:
  choose mmap before load
else:
  try no-mmap; if load fails with host-allocation OOM, retry with mmap
```

The size check is only a pre-filter to avoid obviously impossible no-mmap
loads. The authoritative signal is the observed load result. A frontier model
that loads and generates with mmap must not be reported as "does not fit" just
because a forced `--no-mmap` candidate failed. Such failures are non-comparable
for frontier claims unless the claim explicitly says it is about no-mmap.

`mmap_mode` also changes how RAM and disk telemetry should be read. With mmap,
low process residency plus runtime disk I/O can indicate storage-bound paging;
with `--no-mmap`, high private/working-set memory and host allocation OOM are
expected failure modes.

Process RAM telemetry is kept separate from system RAM pressure:

```text
system pressure:
  ram_used_peak_mib = available RAM baseline - minimum available RAM

process residency:
  process_working_set_peak_mib
  process_private_bytes_peak_mib
  process_virtual_bytes_peak_mib

process storage:
  process_disk_read_bytes_delta
  process_disk_read_peak_mb_s
```

These fields must not be collapsed into a single "model RAM" claim. A MoE can
intentionally use process RAM, a large mmap-loaded model can keep file-backed
pages outside the working set until touched, and global system RAM can move for
reasons unrelated to llama-server. Claims about RAM-assisted or storage-bound
behavior should state which counter they use.

### Fair comparison baseline

Fair baseline answers:

```text
what happens when llama.cpp is constrained to a comparable workload shape?
```

It can match context, KV cache, parallelism, or another profile dimension used
by the selected calibr candidate. A fair baseline is allowed to be slower than
raw default, because raw default may have chosen a smaller/easier workload.

### Calibr selected config

Selected config answers:

```text
what should I run for this objective under these constraints?
```

It is the measured winner for a policy, not a universal optimum. It must report
its tradeoffs against raw default and, when available, fair baseline.

## Claim contract

Every non-trivial claim should be expressible as:

```text
Compared with <baseline>, calibr selected <config> because it optimized
<objective> under <constraints>, yielding <delta> with <caveat/confidence>.
```

Examples:

```text
vs raw default: -12% eval, +75% context, q8 KV, same hardware.
```

```text
vs fair baseline: +350% eval at comparable ctx/KV profile.
```

```text
raw default is faster, but it uses a smaller/easier context and default f16 KV.
```

Claims must not imply "calibr beats vanilla" unless the displayed baseline is
the exact baseline used for the delta.

Fair controls are valid only when the row declares the candidate it is matched
against (`fair_control_target_id`) and the matched dimensions
(`fair_control_matched_dims`, for example `ctx`, `parallel`, `ctk`, `ctv`).
Untargeted `vanilla-matched` rows are diagnostics, not fair baselines, because
the report cannot reconstruct which candidate/profile they explain.

### Claim noise gate

A measured delta may be stated as a claim only when it exceeds the noise of
the measurements behind it:

```text
claimable when: abs(delta_pct) > combined_noise_band_pct
combined_noise_band_pct = max(spread_candidate_pct, spread_baseline_pct, 5%)
```

Below the gate, the claim must be worded as parity:

```text
parity within noise (delta +2.1%, noise band 5%)
```

The gate applies only to measured metrics: eval/prompt throughput, power,
memory peaks. Declared config dimensions — context size, KV-cache profile,
parallelism — are facts, not measurements, and carry no noise band; "+75%
context" needs no gate. The `max(...)` combination is a deliberate simple
start; it can be refined (for example quadrature) once spreads are tracked on
both sides of every claim.

## Objectives and constraints

Objectives rank candidates. Constraints filter candidates before ranking.

Objectives include:

- maximize eval throughput;
- maximize prompt throughput;
- maximize context;
- minimize measured GPU power;
- minimize memory use relative to a baseline;
- maximize a balanced weighted score.

Constraints include:

- minimum context;
- allowed memory regime: VRAM-only, VRAM plus RAM, or RAM-assisted;
- maximum VRAM / RAM / power / temperature;
- acceptable KV cache quality;
- fit state requirements such as safe-only or spill-risk allowed.

Some user-facing labels can be either objective or constraint depending on how
they are phrased. For example, "max context" is an objective when the user asks
for as much context as possible, but "at least 32k context" is a constraint.
"Keep RAM free" is usually a constraint or a baseline-relative objective, not
an absolute objective.

## Cross-model grouping axes

Comparing configurations for one model is an optimizer problem. Comparing
different models is a leaderboard problem and needs one more explicit axis:
the model's approximate capability class.

The report supports three grouping modes:

### Overall

Overall ranking ignores model class and answers:

```text
what is the best measured candidate for this objective on this machine?
```

It is useful for exploration and "nerd view", but it can be dominated by very
small models when the objective is raw speed or memory minimization.

### By capability class

Capability class answers:

```text
what is the best candidate among models of roughly comparable capability?
```

Capability class is an a-priori model attribute. It is a rough proxy, not a
quality benchmark. It should be declared explicitly so the report does not
pretend that runtime metrics measure model intelligence.

Size bands are contiguous and total: every parameter count maps to exactly one
band, with no gaps between bands.

- `micro`: < 3B parameters;
- `small`: 3B to < 7B;
- `medium`: 7B to < 14B;
- `large`: 14B to < 35B;
- `xlarge`: 35B to < 70B;
- `frontier`: >= 70B.

Capability class is derived at report time from catalog/GGUF parameter counts.
It is never persisted in result rows, so a future band revision applies
retroactively to all stored results without data migration.

MoE models should display both total and active parameters when known. Total
parameters describe weight/theoretical capacity; active parameters describe
the average per-token compute cost. The capability class is normally based on
total model scale unless the catalog provides a better override. Example:
`Gemma 26B-A4B` can be shown as `large, active ~4B`.

### By hardware fit

Hardware fit answers:

```text
what does this model become on this machine?
```

This is the most product-oriented view. It does not ask which model is fastest
in absolute terms; it asks which measured model/config is appropriate for the
current hardware and policy.

Hardware fit is not the same as capability class:

- capability class is mostly stable across machines;
- hardware fit is measured on the current machine;
- the same model can be `stretch` on one GPU and `comfortable` on another.

The key report sentence is:

```text
Capability class tells what the model is.
Hardware fit tells what it becomes on this machine.
```

## Resource fit, usability, degradation, confidence, and status

Hardware fit must not collapse every report concern into one linear label.
calibr tracks separate concepts and can derive user-facing recommendations from
their intersection.

### Resource fit

Resource fit describes how the run config loads the machine. It is a position
relative to the hardware's available resources, not a model size label and not
a speed label.

```text
light-fit -> comfortable -> loaded -> max-usage -> stretch
```

- `light-fit`: runs easily and leaves substantial resources unused.
- `comfortable`: runs well with healthy headroom.
- `loaded`: uses the hardware meaningfully while still retaining a sane
  operating margin. It is the middle load band between comfortable and
  max-usage.
- `max-usage`: uses most of the machine but still has an explainable safety
  margin.
- `stretch`: runs at or beyond the practical resource edge, based on observed
  evidence such as high shared-memory pressure, spill-risk / spill-confirmed
  residency, mixed-pressure, or architecture-specific RAM pressure.

High VRAM fill ratio alone is not enough to call a run `stretch`. A dense run
can be at very high dedicated-VRAM utilization and remain a healthy
`max-usage` candidate when shared memory stays near the noise floor and
throughput remains stable.

For dense CUDA runs, VRAM pressure is the primary input because dedicated VRAM
is usually the first practical bottleneck. For MoE and other RAM-assisted
architectures, RAM pressure must be part of the resource-fit calculation rather
than treated as a simple warning. RAM use is not automatically bad: a dense
model with explicit CPU offload or a MoE with CPU-resident experts can be a
healthy RAM-assisted regime. The problematic case is involuntary spill or
paging that correlates with instability or throughput collapse.

Shared-memory pressure is tracked as a separate class and can raise the minimum
resource-fit bucket:

```text
none       < shared_noise_floor_mib   (default 500)
minor      floor - shared_minor_upper_mib      (default 1024 MiB)
pressure   shared_minor_upper_mib - shared_pressure_upper_mib (default 2048 MiB)
high       >= shared_pressure_upper_mib
```

These MiB values are empirical per-machine policy defaults, calibrated on the
original WDDM / RTX 2070 8 GB machine. They are not universal laws and they
are deliberately not pure percentages of VRAM: shared memory includes fixed
OS/driver components that do not scale with VRAM size. The confirmation floor
must have one source of truth: the winner safety policy and the
residency/memory policy read `wddm_detection.shared_delta_confirm_mib`, not
independent hard-coded copies. The higher `minor` / `pressure` / `high` bands
are explicit policy keys (`wddm_detection.shared_minor_upper_mib` and
`wddm_detection.shared_pressure_upper_mib`) and should still be interpreted as
machine-policy defaults, not universal hardware laws.

### Residency and spill state

Resource fit says how much of the machine is loaded. Residency says whether
the run is operating in an intended memory regime or paying an unintended
transfer/paging cost.

Residency is an observed/present-tense classification. It uses what the run
actually measured: dedicated VRAM, shared memory, RAM, throughput, spread, and
failure state. Predictive claims about a future context step are separate and
require a measured context-growth slope.

Initial residency states:

- `vram-only`: dense/context-only run stayed within dedicated VRAM, below the
  pressure threshold.
- `vram-pressure`: dense/context-only run stayed within dedicated VRAM but used
  a high share of the available VRAM run budget.
- `shared-allocated`: shared memory grew above the configured significance
  threshold, but correlated throughput degradation was not confirmed.
- `spill-risk`: shared memory grew above threshold and KV-fill validation is
  missing, so high-context spill is a warning rather than a confirmed claim.
- `spill-confirmed`: shared growth and KV-fill throughput degradation are
  correlated across the estimated cliff.
- `mixed-expected`: MoE, CPU expert, or partial-offload run where RAM/shared
  memory is part of the intended strategy.
- `mixed-pressure`: mixed/offload run with significant shared-memory pressure.
- `memory-failed`: load or execution failed with a memory-related cause.

Available VRAM run budget:

```text
vram_available_for_run = vram_budget_mib - vram_baseline_mib
vram_pressure_ratio    = vram_run_peak_mib / vram_available_for_run
```

Budget source priority:

```text
vram_budget_mib = NVIDIA FB Memory Total - FB Memory Reserved
                  or detected physical VRAM when the driver field is unavailable
```

`vram_budget_mib` is the single canonical planning/report budget. On NVIDIA,
the preferred source is the driver-reported usable framebuffer budget from
`nvidia-smi -q`, not a fixed percentage of total VRAM. The result records the
budget source and `vram_run_headroom_mib` so report code can distinguish "how
full was the run budget" from a total-VRAM headroom display.

`vram_pressure_ratio` is a descriptive fill signal. It is useful for display,
but it is not a decision boundary for resource fit and must not be the only
reason a run becomes `stretch`. Resource fit uses signed absolute MiB headroom
against `vram_budget_mib`, plus observed pressure evidence such as significant
shared memory, spill-risk / spill-confirmed residency, mixed-pressure, or
measured degradation.

Run headroom:

```text
vram_run_headroom_mib = vram_budget_mib - observed_total_vram_peak_mib
```

Initial resource-fit headroom tiers are fixed MiB bands by hardware budget, not
universal percentages:

| `vram_budget_mib` | `light-fit` if headroom >= | `comfortable` if headroom >= | `loaded` if headroom >= | `max-usage` if headroom >= |
|---:|---:|---:|---:|---:|
| <= 4096 | 2048 MiB | 1024 MiB | 512 MiB | 0 MiB |
| <= 8192 | 4096 MiB | 2048 MiB | 1024 MiB | 0 MiB |
| <= 16384 | 6144 MiB | 4096 MiB | 2048 MiB | 0 MiB |
| <= 24576 | 12288 MiB | 8192 MiB | 4096 MiB | 0 MiB |
| > 24576 | 24576 MiB | 16384 MiB | 8192 MiB | 0 MiB |

Negative headroom starts from `stretch`. Shared-memory pressure, confirmed or
suspected spill, or mixed-pressure can also raise the bucket to `stretch`.
Minor shared allocation can raise a very light run to at least `loaded`, because
it means the config is interacting with host/shared memory even if the amount is
below the spill significance threshold.

Resource fit is **session-scoped**. It uses the session's observed total VRAM
peak against the canonical driver/runtime budget, so the same config can
legitimately carry different fit labels in different sessions (a browser or IDE
open during one session changes the observed headroom). Cross-session views
must display the session baseline/headroom next to fit labels and must not
blindly rank rows by resource fit computed under different background load.
Ranking across sessions is done on measured metrics; fit is shown as session
context.

For dense/context-only runs, RAM is not part of the normal residency decision
unless shared memory rises. For MoE and explicit partial-offload runs, mixed
CPU/GPU memory use is expected and is classified separately from dense spill.

`spilling` must not be inferred from RAM use alone. A MoE that uses RAM by
design is not automatically spilling. A dense model that explicitly offloads
layers to CPU is not automatically spilling. Spill is a stronger claim that
needs both memory evidence and runtime evidence.

For dense CUDA runs, split the wall into two signals:

```text
vram_saturated = dedicated VRAM is at or near the practical wall, usually
                 visible as the first non-noise shared-memory movement
spilling       = shared/system memory rises meaningfully above baseline
                 and the run shows degradation, instability, or completion risk
```

`shared_peak_mib` is already stored as growth above the pre-run shared-memory
baseline. This makes it a better primary spill signal than a hard-coded VRAM
percentage or a machine-specific "safe VRAM budget" stored in configuration.
The useful threshold to calibrate is the delta-shared noise floor: how much
shared-memory growth is normal background drift, and how much indicates real
spill/paging pressure.

Existing VRAM-safety thresholds can remain useful as anticipatory warnings, but
they should be treated as policy heuristics rather than the source of truth for
confirmed spill.

### Observed vs predictive memory claims

The report must keep present-tense observations separate from future-tense
predictions:

```text
observed / present:
  this run used X VRAM, Y shared memory, Z RAM, and reached this throughput

predictive / future:
  the next context/KV step is likely to hit the memory wall
```

Observed claims are always available for a completed run. Predictive claims are
available only when calibr has a comparable context-growth slope:

```text
context_growth_mib_per_1k =
  delta(run dedicated VRAM + shared allocation) / delta(context_tokens / 1024)
```

The slope is measured only from comparable rows:

- same model and variant;
- same K/V cache profile;
- same parallelism;
- same offload / MoE regime;
- baseline context rows where context is the changing dimension.

Use `run dedicated VRAM + shared allocation` rather than dedicated VRAM alone.
Once WDDM spill starts, dedicated VRAM can flatten while shared memory carries
the additional KV/context allocation.

Prediction policy:

```text
measured slope          -> allowed for next-step/cliff prediction
cached measured slope   -> allowed only for the same profile key
cross-model estimate    -> not allowed for report claims
missing slope           -> prediction is unknown
```

Do not infer a slope from a similar architecture or model size for normal
report claims. A cross-model estimate can be used only as an explicitly
speculative planning probe, and should be treated like a conservative unknown
in user-facing reporting.

This distinction keeps `spill-risk` and `spill-imminent` from collapsing:

```text
spill-risk      = shared memory grew now; validation is missing or incomplete
spill-imminent  = the next step is predicted to cross the wall from measured
                  slope + current absolute headroom
```

The first is observed. The second is predictive and may be unavailable. For
next-step risk, the estimated overflow should exceed the configured
shared-memory significance threshold; a tiny predicted overflow is not enough
to claim meaningful spill risk.

`unknown` and `not-applicable` must remain distinct:

- `unknown`: calibr lacks a comparable measured next context step or slope;
- `not-applicable`: the run is already at the model's declared maximum context,
  so no next context step exists.

Grounding examples from the local RTX 2070 data:

- `Qwen 9B @ 65k`: VRAM-saturated, little shared growth, stable throughput.
  This is a `max-usage` / edge-stable dense case, not confirmed spill.
- `Qwen 9B @ 131k+`: VRAM-saturated, shared grows, throughput collapses and/or
  becomes noisy. This is spill/degradation evidence.
- `Gemma E4B @ 131k`: full model context, stable throughput, low shared growth.
  This is healthy `max-usage` without a cliff.
- `Gemma 26B-A4B`: RAM-assisted MoE behavior must be judged on stability and
  the local `n-cpu-moe` performance surface, not by dense spill rules.

`right-sized` is not a raw resource-fit bucket. It is a derived recommendation.
The final user-facing recommendation is derived later from the intersection of
resource fit, usability, degradation, confidence, objective, and constraints.

```text
resource_fit == loaded can become recommendation == right-sized candidate only
when the other axes also support that verdict
```

### Usability band

Usability is not resource fit. It describes whether the measured speed is
practical for the intended use.

Usability has two sub-signals:

- `decode_usability`: the existing absolute decode-speed band from `eval_tps`;
- `response_usability`: a latency/prefill band from the best available
  response-start signal (`e2e_ttft_ms`, `client_ttft_ms`, `ttfr_ms`,
  `server_prefill_ms`, or `prompt_ms`).

The top-level `usability` follows `decode_usability`. `response_usability` is
reported separately as interactivity/prefill behavior. This avoids demoting a
valid long-context benchmark row globally just because it intentionally performs
a large prefill.

Initial bands can be simple and adjustable:

- `ultra-fast`: faster than normal reading/typing needs; useful for very small
  models or batch/local-agent loops;
- `coding-agent`: enough decode throughput for agentic coding loops where token
  volume is high;
- `fast-chat`: comfortably interactive chat;
- `chat`: practical interactive floor;
- `slow`: usable only with patience or batch/offline expectations;
- `crawl`: technically responds, but mostly useful as a frontier/curiosity
  result;
- `unusable`: does not provide a practical response or cannot complete the
  benchmark.

The numeric thresholds are policy values, not laws. A starting point for local
chat could be:

```text
ultra-fast    >= 100 eval tokens/s
coding-agent  >= 40 and < 100 eval tokens/s
fast-chat     >= 15 and < 40 eval tokens/s
chat          >= 7  and < 15 eval tokens/s
slow          >= 3  and < 7 eval tokens/s
crawl         >  0  and < 3 eval tokens/s
```

Other modes can use different thresholds. For example, offline batch use may
accept lower eval throughput than interactive chat.

Initial response-usability thresholds:

```text
instant     <= 1 s to first useful response / prefill proxy
responsive  <= 3 s
waiting     <= 10 s
background  <= 30 s
blocked     > 30 s
```

When no latency signal exists in a legacy row, calibr does not demote the row
from decode usability; the missing signal is a data gap, not a hidden estimate.

Normal winner eligibility requires decode usability to be at least `slow`.
`crawl` and `unusable` rows can remain visible as diagnostics or experimental
frontier evidence, but they do not win normal categories.

### Degradation

Degradation answers a different question from usability:

```text
usability   = is it fast enough in absolute terms?
degradation = did it collapse relative to what this model/config family can do?
```

This axis is required because a run can still be `usable` while clearly
collapsing relative to its own safe plateau. Qwen 9B at medium context can be
fast and max-usage, while Qwen 9B at very high context can remain above
the interactive usability floor but lose most of its throughput due to spill or
context pressure.

The implemented dense-model measurement is cliff-based, from the KV-fill
diagnostic:

```text
expected_eval    = eval extrapolated from the clean pre-cliff KV-fill trend
degradation_pct  = max(0, (expected_eval - measured_eval) / expected_eval)
```

An earlier draft defined degradation against the median of "nearby stable/safe
configs". That formulation was dropped: "nearby" was undefined and the
definition was circular (whether a config counts as safe partly depends on
degradation evidence). It can return later only with a non-circular anchor
and a minimum-sample rule.

Attribution is per row, not per model:

```text
diagnostic KV-fill rows at/beyond the estimated cliff
                                  -> carry the measured cliff degradation
all other rows                    -> degradation unknown unless separately
                                     measured
```

A model with a measured cliff at high context must not propagate that
degradation label to its low-context rows. `unknown` is not `none`: rules must
not treat a missing measurement as evidence of health, and must not demote a
row for lacking KV-fill coverage.

Initial bands:

- `none`: less than 15% loss from plateau;
- `mild`: 15-30% loss;
- `severe`: 30-50% loss;
- `critical`: more than 50% loss.

Spill should not be confirmed by memory alone. A strong spill signal needs both
memory evidence and runtime evidence, for example:

```text
confirmed_or_likely_spill =
  shared_class in {pressure, high}
  and degradation in {severe, critical}
  and the workload crosses the expected context / KV pressure boundary
```

MoE degradation must be calculated on an equivalent MoE sampling surface, such
as the local `n-cpu-moe` performance curve, not by reusing dense context-only
assumptions.

For MoE models, degradation is the loss relative to the best local expert
allocation curve, not the loss relative to a dense context-only plateau. The
main sampling axis is usually `n-cpu-moe` / expert placement, with context and
KV cache as secondary stressors. This remains experimental until calibr has
enough MoE sweeps to reliably bracket local peaks.

### Measurement confidence

Confidence describes how much the report should trust the measurement. It is
orthogonal to both resource fit and usability.

- `reliable`: complete run, required metrics present, repeated runs agree
  within policy tolerance, no structural warning.
- `noisy`: complete run, but spread or telemetry suggests instability.
- `limited`: result is useful but claim scope is limited, such as rescue mode,
  aggressive cache downgrade, missing fair baseline, or unvalidated spill risk.
- `partial`: the model loaded or produced partial evidence, but the benchmark
  did not complete the normal measurement contract.
- `failed`: no measured result can be used for ranking.

Confidence affects claim wording and winner eligibility. It should not be
encoded as a resource-fit bucket.

Winner eligibility gate:

```text
reliable, noisy   -> eligible for normal winner selection
limited           -> eligible only as an explicitly marked fallback, when the
                     model has no reliable/noisy candidate; the winner claim
                     must be worded as tentative
partial, failed   -> never a winner
```

The fallback must be deterministic and explicit (a marked fallback winner, not
a silent promotion). No distance heuristics: either the model has a
reliable/noisy candidate or it does not.

### Result status

Status is the execution outcome:

```text
ok / skipped / failed
```

`unusable` is a recommendation/usability conclusion, not a successful hardware
fit class. A failed load has no measured resource-fit winner; it can still be
reported as an informative failure.

### Derived recommendation labels

The report may show a compact label for readability, but the derivation must
preserve the independent axes.

Derived recommendations must be generated by an ordered precedence tree, not by
a flat table with `any` cells. A flat table is easy to leave incomplete or to
make overlapping; a precedence tree is total and deterministic because the
first matching rule wins.

Initial neutral recommendation tree:

```text
1. status == failed
   -> failed

2. usability == unusable
   -> unusable

3. usability == crawl
   -> experimental

4. degradation == critical
   -> stretch compromise

5. degradation == severe
   -> stretch compromise

6. resource_fit == stretch
   -> edge candidate

7. resource_fit == max-usage
   -> max-usage candidate

8. resource_fit == loaded
   -> right-sized candidate

9. resource_fit == comfortable
   -> balanced / efficient candidate

10. resource_fit == light-fit
   -> efficient candidate
```

Severe or critical degradation always demotes to `stretch compromise`,
regardless of resource fit. When that combination appears with a *sane* fit
(`comfortable` or `loaded`), the pairing is anomalous: throughput collapse
without resource pressure suggests a polluted measurement or external
interference rather than a genuine hardware edge. That row's measurement
confidence is capped at `noisy` so the claim wording reflects the suspicion.

Confidence does not normally select the recommendation class. It modulates the
claim strength:

```text
reliable -> normal claim
noisy    -> noisy claim
limited  -> limited/tentative claim
partial  -> partial evidence only
failed   -> no measured claim
```

For example, `edge + reliable` and `edge + limited` remain the same class, but
the second must be worded as a limited or tentative claim.

User objective is also outside this neutral tree. It can enter in two places:

- before the tree, as a constraint/filter over candidate configs;
- after the tree, as the ranking function within a recommendation class.

The neutral tree produces a verdict for a measured run. The objective turns
those verdicts into a leaderboard.

### Row role and eligibility

Every result row should carry an explicit role before report ranking:

```text
candidate    = calibr-generated config eligible for recommendations/winners
raw_control  = raw llama.cpp default control row
fair_control = baseline constrained to a declared comparable profile
diagnostic   = stress/probe row such as prefill, KV-fill, timeline, storage,
               frontier, or other non-ranking measurement
```

Classification axes such as resource fit, usability, degradation, confidence,
and status can be computed for every row. Recommendation and winner selection
must only consider rows whose role is eligible for the category, normally:

```text
row_role == candidate
```

Control and diagnostic rows remain visible because they explain claims, but
they do not win normal recommendation categories.

Decided baseline policy (July 2026):

- raw default remains the "what llama.cpp does by itself" control row;
- fair baseline is generated against a declared target candidate/profile,
  not against the largest or most extreme planner profile by accident;
- diagnostic matched rows may still exist, but must be marked as `diagnostic`
  unless they are the declared `fair_control` for a specific claim.

A `fair_control` row must record its target at generation time:

```text
fair_control_target_id     = id of the candidate row/profile it matches
fair_control_matched_dims  = declared matched dimensions, e.g.
                             [ctx, parallel, ctk, ctv, fa]
fair_control_reason        = short human-readable statement of what the
                             comparison is for
```

These fields are part of the stored row schema, not report-time derivation: a
matched row generated without a declared target cannot be repaired later and
must be classified as `diagnostic`, not `fair_control`. Historical
`llama_cpp_matched_*` rows that follow the largest planner profile (such as
Qwen 9B matched at 262k context) are extreme diagnostics, not fair baselines.

Normal report views and diagnostic drilldowns should stay separate:

```text
normal user/report view:
  raw_control
  best calibr candidate
  clear claim

diagnostic/drilldown view:
  explicit vanilla
  parallel ablation
  KV-cache ablation
  stress / spill / KV-fill / prefill rows
```

The normal report answers "what should I run, and what is the tradeoff against
raw llama.cpp?" Diagnostic rows answer "which underlying change caused the
difference?" They are valuable for methodology, debugging, and advanced users,
but they should not compete in normal winner selection.

Proposed July control policy:

```text
raw_control  = llama-server -m <model>
fair_control = llama-server -m <model> -c <raw_effective_ctx>
               plus explicit matched dimensions declared in the row
```

Matched dimensions can include `parallel 1` when raw default used multiple
slots and the selected candidate is single-slot, and `ctk/ctv q8_0` when the
claim intentionally compares against calibr's normalized KV-cache profile. The
row must show which dimensions were matched so the report does not imply it is
still raw llama.cpp default behavior.

For methodology validation, use explicit diagnostic ablations instead of one
large "matched" row that changes multiple dimensions at once. Example sequence
for Gemma E4B:

```text
A raw_control:
  llama-server -m <model>

B explicit vanilla:
  llama-server -m <model> -c <raw_effective_ctx> -ctk f16 -ctv f16

C parallel ablation:
  llama-server -m <model> -c <raw_effective_ctx> -ctk f16 -ctv f16 --parallel 1

D KV-cache ablation:
  llama-server -m <model> -c <raw_effective_ctx> -ctk q8_0 -ctv q5_1
  plus -fa on when the selected llama.cpp build requires Flash Attention for
  quantized V cache

E combined ablation:
  llama-server -m <model> -c <raw_effective_ctx> --parallel 1 -ctk q8_0 -ctv q5_1
  plus -fa on when the selected llama.cpp build requires Flash Attention for
  quantized V cache
```

This separates four questions:

- does making llama.cpp's implicit default explicit change the result?
- how much does `parallel 1` change throughput and memory?
- how much does the chosen KV-cache profile change throughput and memory?
- how much does the combined calibr-like profile change?

The diagnostic row must record whether Flash Attention was off, auto, or
forced on. Quantized V cache can require Flash Attention; if a build only loads
the profile with `-fa on`, that is part of the measured profile rather than an
invisible implementation detail.

## Architecture and sampling

Architecture changes how calibr samples the surface. It does not replace the
objective/constraint model.

- Dense models often have smoother, more monotonic offload/context behavior.
- MoE models can have non-monotonic performance across `--n-cpu-moe` values.
- Hybrid / sliding-window / sparse-KV architectures can change how context
  growth translates into memory pressure.

Therefore:

```text
architecture + fit state -> sampling strategy
constraints + objective -> winner selection
baseline -> claim wording
```

MoE is a model property, not a report category. A MoE model can be comfortable,
tight, RAM-assisted, OOM, or spill-risk. MoE tuning remains experimental until
the sampling strategy is dense enough around observed performance peaks.

## Demo categories for July 2026

The demo leaderboard should prefer a small number of readable categories over a
large table of ambiguous numbers. Candidate categories:

### Fastest usable eval

- Objective: maximize eval tokens/s.
- Constraints: successful run, safe fit, minimum context floor, no extreme KV
  downgrade unless explicitly marked.
- Baselines: raw default and fair baseline when available.

### Best long-context config

- Objective: maximize context.
- Constraints: minimum usable eval threshold, declared memory regime, spill-risk
  state shown explicitly.
- Baselines: raw default for value story; fair baseline for profile comparison.

### Best balanced config

- Objective: weighted score across speed, context, safety, and resource use.
- Constraints: safe fit, minimum context, no severe cache-quality downgrade by
  default.
- Baselines: raw default and fair baseline.

### Lowest memory for usable chat

- Objective: minimize VRAM/RAM relative to raw default or another declared
  baseline.
- Constraints: same model or comparable class, minimum context, minimum eval
  throughput.
- Baseline: raw default or selected balanced config.

### Experimental frontier

- Objective: show what calibr can measure, not claim a closed optimum.
- Constraints: successful load or informative failure, logs retained, caveats
  explicit.
- Baseline: raw default if it loads; otherwise "raw default failed".

Experimental frontier is a narrative category derived from the axes above, not
a hardware-fit bucket. It usually means high capability class plus limited,
partial, slow, or failure-adjacent evidence.

MoE belongs here for the July presentation unless the performance-sweep method
is tightened enough to confidently capture the local peak.

Open point: evaluate models estimated to be unusable, stretch, or frontier-only
on small hardware. Example grounding case: GPT-OSS 120B on an 8 GB VRAM / 24 GB
RAM machine. The goal is to determine whether calibr can improve load stability
or speed, and to identify whether the bottleneck is GPU, CPU, RAM, shared
memory, mmap paging, or storage. This should include SSD / OS page cache
behavior, strategies to improve storage-bound execution, and comparison between
SATA SSD, NVMe, and the OS primary disk when possible. These runs are frontier
diagnostics, not normal recommendation candidates.

Near-term validation set:

- `Qwen 3.5 9B`: dense spill/cliff grounding, especially 65k -> 131k in 16k
  context increments.
- `Gemma 4 E4B`: dense full-context max-usage grounding with no spill cliff.
- `Gemma 4 26B-A4B`: RAM-assisted MoE grounding around the local
  `n-cpu-moe` peak.
- `Qwen3-30B-A3B`, `Ornith-1.0-35B-Q4_K_M`, and
  `Qwen3.5-122B-A10B-MTP`: additional MoE / frontier-ish grounding to avoid
  overfitting MoE policy to one Gemma case.
- `MiniMax-M2.7-UD-IQ2_M`: large multi-shard frontier-ish diagnostic and MoE /
  RAM-assisted stress case.
- `GPT-OSS 120B`: frontier/storage-bound diagnostic on 8 GB VRAM / 24 GB RAM.
- One additional ~70B model can be added later if available, but it is not
  required for the immediate local validation set.

### Best right-sized model

- Grouping mode: by hardware fit.
- Objective: maximize useful capability/speed tradeoff near the local hardware
  sweet spot.
- Constraints: usable throughput, reliable or explicitly limited confidence,
  declared context floor, no hidden severe cache-quality downgrade.
- Baseline: raw default for story; fair baseline when available.

This is the strongest product recommendation:

```text
calibr does not only tell you what is fastest.
calibr tells you what is right-sized for this machine.
```

## What the report should avoid

- A single "calibr +X%" number without naming the baseline.
- Showing raw default in the table while the chart uses a hidden fair baseline.
- Ranking "lowest VRAM" across unrelated models without a context / quality /
  model-class constraint.
- Treating KV cache quantization as free. The report can expose it as a
  performance/context tradeoff, but it does not measure language-quality loss.
- Treating anecdotal grounding cases as validation. A grounding case explains
  where a strategy came from; validation comes from corpus-wide behavior.
- Collapsing capability class, resource fit, usability, degradation,
  confidence, and status into one linear label. They answer different questions
  and must remain separable even if the UI shows a compact derived
  recommendation.

## Product positioning

The optimizer is the strongest short demo:

```text
raw default fails or performs poorly; calibr finds a measured, usable tradeoff.
```

The local leaderboard is the stronger product direction:

```text
given this hardware and this objective/constraint contract, these are the best
measured model/config candidates.
```

The report should support both without making raw vanilla the center of the
product. Vanilla is a control row. The center is measured candidates under
explicit constraints and objectives.
