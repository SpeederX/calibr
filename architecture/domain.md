# Domain glossary

Authoritative vocabulary for code, documentation, and UI.

## Model taxonomy

| Term | Meaning | Example |
|---|---|---|
| **Lineage** | Developer or brand | Qwen, Gemma, Llama |
| **Series** | One generation within a lineage | Qwen3.5, Gemma-4 |
| **Model** | One size/shape within a series | Qwen3.5-9B |
| **Variant** | Quantization or precision of a model | Q4_K_M, BF16 |
| **Run config** | Runtime flags measured for a variant | ctx=65536, KV=q8_0 |

Use `model`, `series`, and `variant` in data. `family` and `quant` are legacy
aliases only.

## Benchmark vocabulary

### Guided run

The primary product workflow: setup, source selection, scope/policies,
benchmark execution, ranking, and report generation as one user journey.

### Internal stage

A resumable implementation boundary inside guided run. Discovery, planning,
benchmarking, and report generation are stages, not separate product flows.

### Sweep

The dimension varied for a model:

- **context** — context size and KV-cache precision;
- **moe-cpu** — number of MoE expert/FFN layers assigned to CPU;
- **offload** — number of model layers offloaded to the GPU.

#### Sweep aliases and internal routing

Use these names for new user-facing/domain text:

- **context-only** — context size and KV-cache precision on a model expected
  to fit with full GPU offload;
- **context-only-partial-offload** — a context-primary model that still needs
  a small empirical offload check because vanilla/default behavior or measured
  memory pressure suggests full GPU offload may not be the fastest usable point;
- **moe-cpu** — number of MoE expert/FFN layers assigned to CPU;
- **offload-dense** — number of dense model layers offloaded to the GPU when
  full offload is not expected to fit.

Legacy result JSONs and some code paths may still store `context` and
`offload`; treat them as aliases for `context-only` and `offload-dense`.

### Level

Curated model scope: `low`, `middle`, `high`, or `ultra`. Level chooses which
models to consider; sweep chooses how each model is measured.

### Benchmark scope

Guided-run depth policy. `baseline` measures winner-eligible baseline configs.
`load-curves` adds prefill/KV-fill diagnostic profiles. `exhaustive` also keeps
the full speed curve instead of adaptive early-stop. This is separate from
catalog level: level chooses models, benchmark scope chooses campaign depth.

### Run

One measured execution of one run config. Current measured runs use one
full-length streaming request after optional warm-up and KV reset.

### Workload profile

The input load applied to a run config: `baseline`, `prefill`, or `kv-fill`.
Prefill and KV-fill profiles carry explicit token targets. The profile and its
targets are part of config identity so cache/resume never mixes different
loads. Diagnostic profiles are not winner-eligible.

Diagnostic load curves are adaptive to the anchor context: one small micro
prefill target establishes the short-prompt baseline, then prefill and KV-fill
use context ratios such as 25/50/75/90%. Tiny fixed targets must not be
presented as evidence for high-context behavior.

### Row role

Result-row purpose. `candidate` rows are calibr-generated configs eligible for
recommendations and launcher winners. `raw_control` is the untouched llama.cpp
default control. `fair_control` is a declared comparison baseline for a specific
claim/profile. A `fair_control` must declare `fair_control_target_id` and the
matched comparison dimensions; matched rows without that target are diagnostics.
`diagnostic` rows are probes, ablations, prefill/KV-fill stress rows, or legacy
adjacent controls. Controls and diagnostics explain claims but are not
winner-eligible.

### Launch profile

The pair of requested runtime flags and effective values observed from
llama-server logs. Examples: requested context/cache/GPU layers versus effective
slot context, `n_parallel`, slots, offloaded layers, buffers, and Flash
Attention state. Vanilla controls use llama.cpp defaults, so their throughput is
not directly comparable to calibrated configs until the launch profile is shown.

### Control run

A non-winner row used for comparison. `vanilla` is the raw llama.cpp-default
control (`row_role = raw_control`). A matched/fair control constrains llama.cpp
to a declared comparison profile (`row_role = fair_control`) and must record
`fair_control_target_id`, `fair_control_matched_dims`, and a reason. Additional
matched rows used only to attribute a speed gap to context, parallelism,
KV-cache precision, or remaining runtime flags are diagnostics
(`row_role = diagnostic`). Older result files may contain `vanilla-adjacent` or
untargeted `vanilla-matched`; treat them as diagnostic unless a report explicitly
promotes them to a fair comparison baseline. Controls are never launcher
winners.

### Winner

The run config selected for a model under the active policy. Only
`row_role = candidate` baseline rows are winner-eligible. Controls,
diagnostics, prefill rows, and KV-fill rows can explain a result but cannot
replace the selected launcher config.

Normal winner eligibility requires:

- successful measured row;
- practical decode usability (`slow` or better; not `crawl` / `unusable`);
- measurement confidence `reliable` or `noisy`.

Rows with `measurement_confidence = limited` can win only as an explicit
fallback when no normal eligible candidate exists for the model/objective.
`partial` and `failed` rows never become normal winners. Speed, safety,
efficiency, and overall policies rank only after these eligibility gates.

### Backend

The llama.cpp compute backend: CUDA, Vulkan, HIP/ROCm, SYCL, Metal, or CPU.

## Memory vocabulary

### VRAM baseline

System dedicated VRAM already used before the run.

### VRAM peak

Highest system dedicated VRAM observed during the run. On Windows/WDDM this is
system-level, not reliably attributable to llama-server alone.

### Run VRAM

`VRAM peak - VRAM baseline`, an estimate of the benchmark's dedicated-memory
increment.

### Shared spill

GPU-addressable system memory above the pre-run baseline. On Windows this is
WDDM shared memory; on supported AMD/Linux setups it is GTT.

### Saturation

`VRAM peak / installed VRAM`. High saturation is a risk signal, not direct
proof of spill. It is kept as a display/diagnostic ratio, not as a classifier
threshold.

### Headroom

Signed remaining driver/runtime VRAM budget after the observed total peak:

```text
vram_run_headroom_mib = vram_budget_mib - observed_total_vram_peak_mib
```

`vram_flag_low_headroom` is the boolean alert derived from this absolute
headroom band. It replaces the old fixed-percentage high-VRAM flag; do not use
a universal saturation percentage to classify fit.

### VRAM budget

Canonical dedicated-VRAM budget used for planning and run-pressure reporting.
On NVIDIA, this is the driver-reported usable framebuffer memory:

```text
vram_budget_mib = FB Memory Total - FB Memory Reserved
```

When that driver field is unavailable, calibr falls back to detected physical
VRAM and records the fallback in `vram_budget_source`. The budget is not proof
that a measured run is safe; measured fit, shared memory, degradation, and
failure state determine actual safety.

### VRAM available for run

`VRAM budget - VRAM baseline`. This is the budget calibr uses when
reporting how much of the configured run budget was consumed. This ratio is a
descriptive pressure signal, not proof of spill and not a universal hardware
boundary.

### Context growth slope

Measured memory growth per 1k context tokens for comparable context-sweep
points:

```text
context_growth_mib_per_1k =
  delta(run dedicated VRAM + shared allocation) / delta(context_tokens / 1024)
```

It is only valid when the points use the same model, variant, KV-cache profile,
parallelism, and offload/MoE regime. It may be used to predict whether the next
context step is likely to hit the wall. If no comparable sweep exists, the
predictive fields are unavailable; calibr must not infer them from a similar
model.

### Residency

Memory-regime classification derived from measured VRAM run usage, shared
memory growth, failure state, and workload/offload type. It is not a raw
hardware counter.

Current states:

- **vram-only** — dense/context-only run stayed within dedicated VRAM, without
  significant shared allocation.
- **vram-pressure** — dense/context-only run stayed within dedicated VRAM but
  consumed a high share of the available VRAM run budget.
- **shared-allocated** — shared memory grew above the configured significance
  threshold, but correlated throughput degradation was not confirmed.
- **spill-risk** — shared memory grew above threshold and KV-fill validation is
  missing, so high-context spill is a warning, not a confirmed claim.
- **spill-confirmed** — shared growth and KV-fill throughput degradation are
  correlated across the estimated cliff.
- **mixed-expected** — MoE, CPU expert, or partial-offload run where host/RAM
  participation is part of the intended strategy. This is a residency topology,
  not a pressure claim. High WDDM shared memory on these rows is diagnostic
  until paging/storage evidence or MoE-curve degradation proves a stronger
  claim.
- **mixed-pressure** — legacy value from earlier result files. New runs should
  not emit it from shared memory alone; use storage/paging diagnostics for disk
  pressure and MoE-surface degradation for MoE pressure.
- **memory-failed** — load or execution failed with a memory-related cause.

### Resource fit

How much the run config loads this machine, independent of model size and
speed:

`light-fit`, `comfortable`, `loaded`, `max-usage`, `stretch`.

The numeric anchor uses absolute VRAM headroom against the session's canonical
driver/runtime budget, not a universal percentage:

```text
vram_run_headroom_mib = vram_budget_mib - observed_total_vram_peak_mib
```

Initial tiered bands:

| `vram_budget_mib` | light-fit headroom | comfortable headroom | loaded headroom | max-usage headroom |
|---:|---:|---:|---:|---:|
| <= 4096 | >= 2048 MiB | >= 1024 MiB | >= 512 MiB | >= 0 MiB |
| <= 8192 | >= 4096 MiB | >= 2048 MiB | >= 1024 MiB | >= 0 MiB |
| <= 16384 | >= 6144 MiB | >= 4096 MiB | >= 2048 MiB | >= 0 MiB |
| <= 24576 | >= 12288 MiB | >= 8192 MiB | >= 4096 MiB | >= 0 MiB |
| > 24576 | >= 24576 MiB | >= 16384 MiB | >= 8192 MiB | >= 0 MiB |

`stretch` is evidence-based rather than ratio-only. For dense/context-only
runs, shared-memory pressure or spill-risk/spill-confirmed residency can raise
the bucket to `stretch`. A high VRAM ratio alone describes a heavily loaded
run, not confirmed spill.

Shared-memory pressure can raise the bucket. MoE and explicit offload are
classified as mixed residency first, then resource fit is interpreted as a
mixed CPU/GPU regime rather than dense spill by default. Mixed shared pressure
does not automatically become `stretch` without additional paging, degradation,
failure, or usability evidence.

Observed and predictive claims are separate:

- observed/present claims use counters from the run: VRAM, shared memory, RAM,
  throughput, spread, and failures;
- predictive/future claims such as next-step risk or estimated cliff require a
  measured context-growth slope from comparable points, or remain unknown.
  If the run is already at the model's declared maximum context, next-step risk
  is `not-applicable` rather than `ok` or `unknown`.

### mmap mode

llama.cpp loading mode provenance for model files:

- **mmap-disabled** - calibr requested `--no-mmap`; model data is loaded eagerly into
  host memory, which gives cleaner RAM attribution for models that fit.
- **mmap-default** - calibr left llama.cpp mmap enabled/default before load because model files
  plus projector exceeded available system RAM plus driver-usable dedicated
  VRAM before load, or the base/control profile did not request `--no-mmap`.
- **mmap-forced-after-oom** - calibr tried `--no-mmap`, observed a load-time
  host-allocation OOM, then retried the same config with mmap.
- **not-measured** - legacy or external result without mmap provenance.

mmap mode is not a performance metric. It defines how RAM, process residency,
and disk-I/O telemetry should be interpreted. A `--no-mmap` failure is not a
frontier-model fit claim unless the claim is specifically about no-mmap loading.

### System RAM pressure

`ram_used_peak_mib` is the peak reduction in available system RAM relative to
the pre-run baseline. It describes pressure on the whole machine and can include
other applications, OS cache, and driver behavior.

### Process RAM residency

Per-process RAM telemetry is attributed to the `llama-server` PID:

- `process_working_set_peak_mib`: physical RAM resident in the process;
- `process_private_bytes_peak_mib`: private/committed process memory;
- `process_virtual_bytes_peak_mib`: virtual address space;
- `process_disk_read_bytes_delta`: process disk-read bytes during the run;
- `process_disk_read_peak_mb_s`: peak process disk-read rate.

These are observed counters, not fit labels. With `mmap`, a model can have a
low working set because pages remain file-backed; with `no-mmap`, host memory
is allocated eagerly and process RAM is closer to the loaded model footprint.

### Storage diagnostics

Storage diagnostics are derived, non-winner-gating fields. They explain how to
read process memory and disk telemetry; they do not decide usability by
themselves.

- **mmap_mode**:
  - `mmap-default` - llama.cpp default mmap/file-backed loading;
  - `mmap-disabled` - `--no-mmap`, eager host allocation;
  - `mmap-forced-after-oom` - no-mmap load failed with host allocation OOM and
    the row was retried with mmap;
  - `not-measured` - mmap provenance is missing.
- **model_storage**:
  - `memory-model` - model files were loaded eagerly rather than file-backed;
  - `file-backed-model` - model files are mmap/file-backed;
  - `not-measured` - missing telemetry or failed row.
- **paging_state**:
  - `not-observed` - no material disk-read signal observed;
  - `load-read` - disk read observed during load/setup only;
  - `runtime-read` - disk read observed during request/runtime work;
  - `not-measured` - insufficient disk/phase telemetry.

`model_storage` and `paging_state` are diagnostic context. A file-backed model
with `runtime-read` and good decode/response usability remains usable. Storage
must not become a universal negative rule across SATA SSD, NVMe, HDD, and
unified-memory systems.

### KV residence and pressure

KV residence is separate from model storage and execution placement.

- **kv_configured_residence**:
  - `gpu-kv` - the run is configured for GPU KV cache. This is the default CUDA
    path unless disabled by `-nkvo` / `--no-kv-offload`;
  - `cpu-kv` - the run is configured for CPU/RAM KV cache because `-nkvo`
    disabled KV offload.
- **kv_effective_residence**:
  - `gpu-kv` - configured GPU-KV stayed effectively GPU-only;
  - `gpu-cpu-kv` - GPU-KV showed material WDDM/shared-memory pressure;
  - `cpu-kv` - configured CPU-KV stayed effectively RAM-only;
  - `cpu-disk-kv` - CPU-KV reached RAM/pagefile pressure.
- **kv_pressure**:
  - `low` - no KV-specific pressure signal observed;
  - `ram-pressure` - KV residence is under memory pressure, but without the
    full paging-correlated or allocation-failed condition;
  - `paging-correlated` - CPU-KV plus request disk/page-read signal plus eval
    drop versus a local anchor;
  - `expected-oom` - GPU-KV is already in shared/pressure territory and context
    growth is likely to end in allocation failure;
  - `allocation-failed` - GPU or host allocation failed while allocating
    context/KV memory;
  - `not-measured` - pressure telemetry or local anchor is missing.

The residence axes have no `unknown` value. Normal calibr CUDA rows should emit
one configured value and, when telemetry is sufficient, one effective value.
Unsupported/legacy rows should omit the residence field rather than inventing a
fallback label.

`-nkvo` is a strategy lever, not a universal improvement. It can avoid GPU KV
allocation/shared-memory failures, but it can also move high-context pressure
into system RAM and pagefile behavior.

For launcher/winner policy, `ram-pressure` is still rankable but loses a
safety near-tie to `low`; `paging-correlated`, `expected-oom`, and
`allocation-failed` are not winner-eligible. Allocation failures are failed /
unusable rows, not `stretch`.

### Usability

Whether the measured decode speed is practical for the intended use. Top-level
`usability` follows `decode_usability`; first-response latency is tracked as
`response_usability` and interpreted separately.

- `ultra-fast`: `eval_tps >= 100`
- `coding-agent`: `40 <= eval_tps < 100`
- `fast-chat`: `15 <= eval_tps < 40`
- `chat`: `7 <= eval_tps < 15`
- `slow`: `3 <= eval_tps < 7`
- `crawl`: `0 < eval_tps < 3`
- `unusable`: no practical measured response

`response_usability` bands are:

- `instant`: first-response / prefill proxy <= 1 s
- `responsive`: <= 3 s
- `waiting`: <= 10 s
- `background`: <= 30 s
- `blocked`: > 30 s
- `unknown`: legacy or external row without a latency signal

### Degradation

Relative loss from the clean, comparable pre-cliff throughput trend. It is
separate from absolute `usability`: a row can remain fast in absolute terms
while degrading sharply relative to its local baseline.

- `unknown`: no comparable cliff measurement exists
- `none`: less than 15% loss
- `mild`: 15% to less than 30% loss
- `severe`: 30% to less than 50% loss
- `critical`: at least 50% loss

### Recommendation

Derived verdict from status, usability, degradation, resource fit and
confidence. `right-sized` is a recommendation, not a raw resource-fit bucket.

Current recommendation labels:

- `failed`
- `unusable`
- `experimental`
- `stretch-compromise`
- `edge-candidate`
- `max-usage-candidate`
- `right-sized-candidate`
- `balanced-efficient-candidate`
- `efficient-candidate`

### Measurement confidence

Claim eligibility and winner fallback state:

- `reliable`: complete measured row, no major spread or limitation detected.
- `noisy`: complete row, but repeated-run spread is high or degradation is
  suspicious away from the resource edge.
- `limited`: useful measured row with constrained claim scope, such as rescue
  mode, spill-risk, shared-allocated, or aggressive KV compromise.
- `partial`: some evidence exists, but the benchmark did not produce a normal
  measured result.
- `failed`: no measured result can be ranked.

Confidence changes claim wording and winner eligibility. It does not change the
raw metric values.

## Timing vocabulary

### Server clock

llama-server timing fields. Used for prefill, decode throughput, TPOT, ITL, and
server TTFT.

### Client clock

calibr timestamps around HTTP and SSE delivery. Used for headers, stream open,
first delivered reasoning/content, delivery gaps, and end-to-end latency.

Never present a client delivery interval as model generation throughput.
