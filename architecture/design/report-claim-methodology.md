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

Initial size bands:

- `micro`: about 0-2B parameters;
- `small`: about 3-4B parameters;
- `medium`: about 7-9B parameters;
- `large`: about 12-14B parameters;
- `xlarge`: about 20-35B parameters;
- `frontier`: about 70B+ parameters.

MoE models should display both total and active parameters when known. The
capability class is normally based on total model scale unless the catalog
provides a better override. Example: `Gemma 26B-A4B` can be shown as
`xlarge, active ~4B`.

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

## Resource fit, usability, confidence, and status

Hardware fit must not collapse every report concern into one linear label.
calibr tracks separate concepts and can derive user-facing recommendations from
their intersection.

### Resource fit

Resource fit describes how the run config loads the machine. It is a position
relative to the hardware's local sweet spot, not a model size label.

```text
light-fit -> comfortable -> right-sized -> max-use -> stretch
```

- `light-fit`: runs easily and leaves substantial resources unused.
- `comfortable`: runs well with healthy headroom.
- `right-sized`: best local compromise between capability, speed, stability,
  and resource use.
- `max-use`: uses most of the machine but remains stable and explainable.
- `stretch`: runs with strong compromises such as low headroom, RAM/shared
  pressure, aggressive KV cache, or likely degradation under load.

`right-sized` is the most important product bucket:

```text
best right-sized model = best usable candidate near the hardware sweet spot
```

### Usability band

Usability is not resource fit. It describes whether the measured speed is
practical for the intended use.

Initial bands can be simple and adjustable:

- `usable`: eval throughput is comfortably above the interactive floor;
- `slow`: usable only with patience or batch/offline expectations;
- `crawl`: technically responds, but mostly useful as a frontier/curiosity
  result;
- `unusable`: does not provide a practical response or cannot complete the
  benchmark.

The numeric thresholds are policy values, not laws. A starting point for local
chat could be:

```text
usable >= 7 eval tokens/s
slow    >= 3 and < 7 eval tokens/s
crawl   >  0 and < 3 eval tokens/s
```

Other modes can use different thresholds. For example, offline batch use may
accept lower eval throughput than interactive chat.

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

Confidence should affect claim wording and winner eligibility. It should not be
encoded as a resource-fit bucket.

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

Examples:

```text
right-sized + usable + reliable -> recommended
max-use + usable + reliable     -> dedicate-machine
stretch + slow + limited        -> compromise
stretch + crawl + limited       -> experimental
failed                          -> unusable / no result
```

This is a projection for the UI, not the underlying taxonomy.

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

Open point: evaluate models estimated to be unusable, stretch, or beyond
stretch on small hardware. Example grounding case: GPT-OSS 120B on an 8 GB
VRAM / 24 GB RAM machine. The goal is to determine whether calibr can improve
load stability or speed, and to identify whether the bottleneck is GPU, CPU,
RAM, shared memory, mmap paging, or storage. This should include SSD / OS page
cache behavior, strategies to improve storage-bound execution, and comparison
between SATA SSD, NVMe, and the OS primary disk when possible. These runs are
frontier diagnostics, not normal recommendation candidates.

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
- Collapsing capability class, resource fit, usability, confidence, and status
  into one linear label. They answer different questions and must remain
  separable even if the UI shows a compact derived recommendation.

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
