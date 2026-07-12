# calibr metric guide

This document defines what calibr measures, where each value comes from, and
how it should be interpreted. The benchmark target is llama.cpp inference on a
specific machine. HTTP and SSE delivery are measured separately and are not
treated as model throughput.

## Metric schema version

`metric_schema_version` is an internal provenance and staleness marker for
result JSON files. It is not a promise to keep old reports compatible. During
the current pre-user-base phase, a schema bump means older rows should be
treated as historical evidence and re-run before they are used for current UAT,
winner selection, or report claims.

Increment it when a result field is added/removed or when the meaning of a
derived metric changes. Schema v8 means the result can contain normal benchmark
process-memory and storage diagnostics, and the high-VRAM decision flag is
derived from absolute driver-budget headroom rather than a fixed saturation
percentage.

## Two clocks

calibr deliberately keeps two clocks separate:

| Clock | Source | Measures |
|---|---|---|
| Server | llama-server `timings` and `prompt_progress` | Prefill and token generation inside llama.cpp |
| Client | monotonic timestamps around `fetch` and SSE parsing | HTTP setup, stream delivery, and user-observed latency |

Server metrics describe inference. Client metrics describe delivery. A client
timestamp must not be presented as token-generation time.

## Control rows and calibr claims

Every model can have a raw llama.cpp-default control
(`row_role = raw_control`, usually `control_kind = vanilla`). It uses the same
measured request/repeat policy as calibrated configs, but context, parallelism,
KV cache type, mmap behavior, and allocation can differ because llama.cpp is
allowed to choose its defaults. This row is diagnostic: it shows what
llama.cpp did out of the box, not automatically an apples-to-apples throughput
baseline.

Fair controls (`row_role = fair_control`) are allowed only when they declare a
target candidate and matched dimensions:

```text
fair_control_target_id
fair_control_matched_dims
fair_control_reason
```

A matched row without a target remains diagnostic even if older files call it
`vanilla-matched` or `vanilla-adjacent`. Controls and diagnostics are excluded
from winner selection and launcher generation.

Baseline campaigns may contain dynamic rescue rows with
`dynamic_plan_reason`. They are created after the vanilla probe, not during
static plan expansion. If vanilla already loads the model's declared max
context, lower context anchors may be skipped. Additional KV ablations belong to
explicit advanced/exhaustive scopes, not to hidden dynamic baseline expansion.
If vanilla fails with direct capacity evidence, dynamic rescue rows use
`dynamic_plan_reason = vanilla_capacity_rescue` and represent a simple fit
search over lower KV precision and lower context, not a throughput optimization
claim.

When both runs complete:

`uplift_tps = winner_eval_tps - baseline_eval_tps`

`uplift_pct = uplift_tps / baseline_eval_tps * 100`

The report compares a winner with a valid fair control from the same
benchmark session when available, otherwise with the raw control. If the comparison
baseline fails to load or complete and an optimized config succeeds, the
outcome is reported as "calibr made it usable"; no percentage is calculated
from a missing or zero baseline.

## Request sequence

Each measured configuration runs:

1. an optional non-streaming warm-up;
2. a KV-slot reset after a successful warm-up;
3. one full-length streaming request with fixed output length,
   `timings_per_token`, and `return_progress`.

The measured streaming request is the single source for official `prompt_tps`,
`eval_tps`, TTFT, ITL, delivery, and timeline metrics. Final throughput comes
from llama-server's internal `timings`, not client timestamps. The request uses
`ignore_eos`, a fixed seed, and the configured `n_predict`, so every run does
the same amount of decode work.

If the installed llama-server cannot erase the slot after a successful warm-up,
calibr rejects the measurement. With multimodal servers on builds where slot
erase is unsupported, calibr skips the optional warm-up instead.

The isolated streaming-overhead UAT used to validate this consolidation compares
three modes with identical work and an erased KV slot before every measurement:

- **A — non-streaming:** server-clock reference;
- **B — streaming drain:** drains response bytes immediately, then parses SSE
  only after the socket closes;
- **C — streaming production:** runs the same per-event coordinator callback
  used to build the report timeline. Ink does not currently render each token.

The order is mirrored (`A B C C B A`) to reduce thermal drift. The primary
comparisons are B−A (server streaming cost) and C−B (calibr callback cost).
Run it from `cli/` with `npm run uat:stream-overhead -- --payload <file.json>`.

## Model metrics

These values use llama-server's internal clock.

### `server_prefill_ms`

Prompt-processing duration reported as `prompt_ms`.

```text
server_prefill_ms = prompt_ms
```

This is model work, not HTTP overhead. Larger prompts and KV pressure can make
it grow substantially.

### `prompt_tps`

Prompt-processing throughput:

```text
prompt_tps = prompt_n / (prompt_ms / 1000)
```

Higher is better. It measures prefill, not generation.

### `server_ttft_ms`

Time through prompt processing and first-token decode:

```text
server_ttft_ms = prompt_ms + predicted_ms at predicted_n = 1
```

This is available only when the installed llama-server build emits a timing
sample for the first decoded token. calibr leaves it null rather than deriving
it from client delivery timestamps.

### `eval_tps`

Official sustained decode throughput from the measured streaming request:

```text
eval_tps = predicted_n / (predicted_ms / 1000)
```

This is the primary generation-speed metric used by the existing winner
policies. It includes reasoning tokens when the model generates reasoning.

### `tpot_ms`

Average time per output token after the first token:

```text
tpot_ms =
  (last predicted_ms - first-token predicted_ms)
  / (last predicted_n - 1)
```

TPOT avoids mixing first-token startup with steady-state decode.

### `itl_p95_ms`

The 95th percentile of server-side inter-token intervals:

```text
interval = delta predicted_ms / delta predicted_n
itl_p95_ms = p95(intervals)
```

This highlights generation stalls that average `eval_tps` can hide. It is
diagnostic and is not currently part of winner selection.

## Client and delivery metrics

These values use the client clock and include local HTTP/SSE behavior.

### `ttfh_ms`

Time until the HTTP response headers are available:

```text
ttfh_ms = headers received - request start
```

This mainly diagnoses request dispatch and server response setup.

### `stream_open_ms`

Time until the first non-terminal SSE frame:

```text
stream_open_ms = first SSE frame - request start
```

The first frame can contain only `role: assistant` and `content: null`.
Therefore this is not TTFT. Older results store the same concept as `ttfr_ms`.

### `client_ttft_ms`

Time until the client receives the first non-empty reasoning or answer delta:

```text
client_ttft_ms =
  min(first reasoning delta, first answer delta) - request start
```

This measures when generated text becomes observable to the client. Older
results store this concept as `e2e_ttft_ms`.

### `e2e_first_reasoning_ms`

Time until the first non-empty `reasoning_content` delta reaches the client.

### `e2e_first_content_ms`

Time until the first non-empty final-answer `content` delta reaches the client.
Despite the historical prefix, this is not complete end-to-end latency: it is
the start of the useful answer.

### `reasoning_delay_ms`

When both phases are present:

```text
reasoning_delay_ms =
  first answer delta - first reasoning delta
```

It shows how long the model reasons before beginning its answer. It does not
measure reasoning quality.

### `e2e_latency_ms`

Full client-observed duration of the measured streaming request:

```text
e2e_latency_ms = stream completed - request start
```

This includes inference, response serialization, SSE framing, buffering, and
delivery on localhost.

### Delivery gaps

For every pair of consecutive non-empty reasoning or answer deltas:

```text
delivery_gap_ms = current arrival - previous arrival
```

calibr reports median, p95, and maximum gaps. These describe how regularly text
arrives at the client. They are not token latency because one delta can contain
zero, one, or multiple token pieces and several SSE events can arrive in one
network read.

## Diagnostic workload sweeps

Baseline configs remain the only winner-eligible results. Prefill and KV-fill
profiles are diagnostic curves attached to the largest valid context config for
the model. Default targets are context-relative: one small prefill micro target
plus 25/50/75/90% of the selected context for prefill, and the same ratios for
KV-fill. Targets that collide with the context reserve or generated-token
budget are dropped.

### Prefill workload

calibr builds deterministic text, applies llama-server's chat template, and
uses the same server's `/tokenize` endpoint until the formatted prompt is near
the requested token target. The measured streaming request then processes that
prompt from an empty slot.

```text
workload_target_error_tokens =
  workload_prompt_tokens - prefill_target_tokens
```

`prompt_ms`, `prompt_tps`, memory, utilization, and latency therefore describe
one long-prompt prefill followed by normal generation.

### KV-fill workload

calibr prepares the same token-targeted prefix, submits it to the selected slot
with prompt caching enabled, then sends the measured streaming request with the
same prefix plus a short suffix.

```text
kv_fill_cached_tokens = measured request timings.cache_n
```

This field is the confirmation signal: it reports how much of the prepared
prefix llama-server actually reused. `kv_fill_ms` is the unscored preparation
request; official throughput and latency still come from the following measured
stream.

Targets are bounded by:

```text
target <= context size - context reserve - generated tokens
```

The reserve covers chat-template overhead and the measured suffix.

### Adaptive speed-sweep fields

Ordered offload and MoE sweeps can stop after passing their measured throughput
peak. The result that updates the adaptive state records:

```text
speed_sweep_relation         = first | new_peak | near_peak | below_peak
speed_sweep_best_eval_tps    = best median eval throughput seen in the sweep
speed_sweep_below_peak_count = consecutive confirmed descending points
speed_sweep_stop_triggered   = whether this result stopped the remaining sweep
```

The configured defaults treat a result within 2% of the peak as a near tie and
stop after two consecutive descending points. An adaptive stop marks unmeasured
remaining configs as skipped work, not failures; rows already measured retain
their normal winner eligibility. Full-curve mode disables the stop.

## Launch profile fields

These fields explain what was requested and what llama-server actually loaded.
They are provenance, not ranking metrics.

| Field | Formula/source | Use |
|---|---|---|
| `requested_context_size` | `--ctx-size` from the planned args | Shows calibr's requested context; null/default for vanilla controls. |
| `effective_context_size` | first `new slot, n_ctx = N` log line | Shows actual context per slot chosen by llama-server. |
| `requested_cache_type_k`, `requested_cache_type_v` | `--cache-type-k/v` from the planned args | Shows requested KV precision; null/default for vanilla controls. |
| `requested_gpu_layers` | `--gpu-layers` / `-ngl` from planned args | Shows requested GPU offload. |
| `layers_offloaded` | `offloaded X/Y layers` from llama-server logs | Shows actual offload reported by llama.cpp. |
| `effective_parallel_slots`, `effective_n_parallel` | `n_slots` / `n_parallel` log lines | Explains vanilla/default runs that auto-parallelize differently from calibr's measured profile. |
| `flash_attention_state` | Flash Attention scheduler log line, when present | Explains cache profiles that are syntactically accepted but fail because the backend disables Flash Attention. |

### Conditional KV-rescue provenance

`conditional_kind = kv_rescue` identifies a conditional capacity probe;
`conditional_source_id` points to its primary config. The rescue keeps the same
context target, offload, and runtime profile while changing only the K/V cache
types. It runs only after the primary exhausts retries with direct `load_oom` or
`cuda_kv_cache_oom` evidence. A successful rescue means the requested context
fits with an explicit cache-quality compromise; it is not the primary/default
profile.

## Timeline phases

New telemetry points use these phases:

| Phase | Meaning |
|---|---|
| `kv_fill` | Unscored cached-prefix preparation before the measured stream |
| `latency_prompt` | Prompt processing or stream setup before generated text |
| `latency_reasoning` | A non-empty reasoning delta was received |
| `latency_answer` | A non-empty final-answer delta was received |

Legacy results can contain `latency_eval`; the report continues to display
them.

Timeline generation speed is computed from cumulative server timings:

```text
server_tps = delta predicted_n / (delta predicted_ms / 1000)
```

The timeline tooltip can also show the client-side delivery gap for the same
received delta. This makes server stalls distinguishable from batched delivery.

## Memory and utilization

### `vram_baseline_mib`

Dedicated VRAM already used before the benchmark configuration starts.

### `vram_peak_mib`

Peak system dedicated VRAM observed during the run. Under Windows WDDM this is
a system-level reading, not reliable per-process attribution.

### VRAM run

Baseline-adjusted dedicated VRAM:

```text
VRAM run = system VRAM peak - pre-run VRAM baseline
```

### `shared_peak_mib`

Growth in shared GPU memory above its pre-run baseline. The controlling setting
is `wddm_detection.shared_delta_confirm_mib`, which defaults to 500 MiB. Values
at or below the floor are treated as background/counter noise. Crossing the
floor establishes meaningful shared allocation, not confirmed spill by itself.
For `moe-cpu` configs, shared allocation can be intentional CPU expert mapping;
it remains diagnostic and does not by itself make the row `stretch` or
`spill-confirmed`. Stronger pressure claims require paging/storage evidence,
memory failure, measured degradation on the applicable sweep surface, or very
low usability.

### `vram_available_for_run_mib`, `vram_pressure_ratio`, and headroom

`vram_available_for_run_mib` is the descriptive run budget after subtracting
the pre-run baseline. `vram_pressure_ratio` shows how much of that session-local
run budget the benchmark consumed:

```text
vram_available_for_run_mib = vram_budget_mib - vram_baseline_mib
vram_pressure_ratio = VRAM run / vram_available_for_run_mib
```

Budget source priority is:

```text
vram_budget_mib = NVIDIA FB Memory Total - FB Memory Reserved
                  or detected physical VRAM when the driver field is unavailable
```

`vram_budget_source` records the provenance:

```text
nvidia_fb_reserved      = driver total minus driver-reserved framebuffer
physical_total_fallback = detected physical VRAM because driver-usable data was unavailable
configured              = explicit configured/runtime budget
```

The ratio is descriptive. It tells how much of the configured run budget was
used, but it is not proof of spill and does not by itself make a run `stretch`.
Observed shared-memory growth and throughput behavior carry the stronger spill
claim.

`vram_run_headroom_mib` is the signed remaining driver/runtime budget after the
observed total VRAM peak:

```text
vram_run_headroom_mib = vram_budget_mib - observed total VRAM peak
```

A negative value means the run exceeded the configured/driver usable budget.
Resource-fit decisions use this absolute MiB headroom plus observed
shared-memory/degradation evidence, not a universal percentage threshold.

`vram_flag_low_headroom` is the display/watchlist flag for rows whose observed
total VRAM peak leaves only a small absolute MiB headroom inside the canonical
VRAM budget. It is intentionally not based on a fixed `peak / total` percentage.
`wddm_vram_saturation` can still be shown as a descriptive ratio, but it is not
the decision rule.

Current resource-fit headroom bands are derived from the canonical VRAM budget:

```text
loaded_headroom_threshold_mib      = round(vram_budget_mib / 8)
comfortable_headroom_threshold_mib = loaded_headroom_threshold_mib * 2
light_headroom_threshold_mib       = loaded_headroom_threshold_mib * 4

examples:
  4096 MiB  -> loaded 512 MiB
  8192 MiB  -> loaded 1024 MiB
  16384 MiB -> loaded 2048 MiB
  24576 MiB -> loaded 3072 MiB
  49152 MiB -> loaded 6144 MiB
  98304 MiB -> loaded 12288 MiB
```

### `decode_usability`, `response_usability`, and `usability`

`decode_usability` is the absolute decode-speed band derived from `eval_tps`.
`response_usability` is derived from the best available first-response /
prefill-latency proxy (`e2e_ttft_ms`, `client_ttft_ms`, `ttfr_ms`,
`server_prefill_ms`, or `prompt_ms`). Top-level `usability` follows
`decode_usability`; response latency remains a separate interactivity signal so
long-context rows are not globally demoted merely because prefill is large.

Decode thresholds:

```text
ultra-fast    >= 100 eval tokens/s
coding-agent  >= 40 and < 100 eval tokens/s
fast-chat     >= 15 and < 40 eval tokens/s
chat          >= 7  and < 15 eval tokens/s
slow          >= 3  and < 7 eval tokens/s
crawl         >  0  and < 3 eval tokens/s
unusable      no practical measured response
```

Initial response thresholds:

```text
instant     <= 1 s
responsive  <= 3 s
waiting     <= 10 s
background  <= 30 s
blocked     > 30 s
```

Rows without latency data get `response_usability = unknown`; calibr does not
invent a response-latency estimate. Normal winner eligibility rejects
`crawl`/`unusable` decode bands unless a future explicit experimental mode asks
for frontier curiosities.

### `measurement_confidence`

Confidence describes claim scope, not the raw metric value:

```text
reliable = complete row with no major spread/limitation detected
noisy    = complete row, but eval spread > 15% or suspicious degradation
limited  = useful row with constrained claim scope
partial  = incomplete evidence; not winner-eligible
failed   = no measured result for ranking
```

Normal winner eligibility accepts `reliable` and `noisy`. `limited` can win
only as an explicitly marked fallback when no normal eligible candidate exists
for the model/objective. `partial` and `failed` never become normal winners.

KV pressure is also part of winner eligibility:

```text
kv_pressure in [paging-correlated, expected-oom, allocation-failed]
  -> not winner-eligible

kv_pressure = ram-pressure
  -> still eligible, but loses a safety near-tie to kv_pressure = low
```

This keeps successful-but-pressured rows visible in diagnostics while preventing
known paging-correlated, expected-OOM, or allocation-failed states from becoming
launcher winners.

### `context_growth_mib_per_1k`

Measured memory growth per 1k context tokens, derived only when calibr has at
least three comparable context-sweep points for the same model, variant,
K/V-cache profile, parallelism, and offload/MoE regime:

```text
context_growth_mib_per_1k =
  delta(VRAM run + shared_peak_mib) / delta(context_tokens / 1024)
```

The field is `null` when the current benchmark scope did not collect enough
comparable points. calibr does not infer this value from similar models for
normal report claims.

### `next_context_step_risk`

Predictive field derived from measured context growth, current dedicated VRAM
headroom, and the next available context point in the same measured profile:

```text
next_context_step_cost_mib =
  context_growth_mib_per_1k * next_context_delta / 1024

next_context_step_risk = imminent
  when next_context_step_cost_mib - next_context_step_headroom_mib
       exceeds the shared-memory significance threshold
```

Values are `ok`, `imminent`, `unknown`, or `not-applicable`.

- `ok`: the measured next context step is not predicted to create significant
  shared-memory pressure.
- `imminent`: the measured next context step is predicted to cross the
  significant shared-memory threshold.
- `unknown`: the slope or next context point is unavailable; it is not a hidden
  estimate.
- `not-applicable`: the run is already at the model's declared maximum context,
  so there is no next context step to predict.

### Memory state and degradation fields

`memory_state` describes the observed/predictive context-memory condition and
`memory_state_reason` records the evidence used for the row:

```text
dedicated                    = allocation remained in dedicated VRAM
saturated                    = dedicated VRAM has low absolute headroom
shared_allocated             = shared allocation exists without correlated degradation
spill_risk                   = corroborated shared pressure without a confirmed cliff
spill_correlated_degradation = shared pressure and KV-fill degradation correlate
moe_shared_ambiguous         = CPU expert mapping and GPU spill are not separable
```

`estimated_cliff_tokens` is available only when comparable clean context points
support an allocation slope. `cliff_degradation_pct` compares measured KV-fill
throughput beyond that estimate with the clean pre-cliff trend:

```text
cliff_degradation_pct = max(0, (expected_eval - measured_eval) / expected_eval) * 100
```

The emitted `degradation` band is `unknown`, `none` (<15%), `mild` (15-<30%),
`severe` (30-<50%), or `critical` (>=50%). It describes relative collapse from
the local clean trend, not absolute usability. `context_growth_confidence` is
`measured` or `unavailable`; `context_growth_source` states which comparable
profile supplied the slope. The next-step cost, headroom, risk, and reason fields
carry the corresponding prediction provenance.

### `mmap_mode`

How calibr loaded the model with respect to llama.cpp mmap behavior:

```text
mmap-disabled         = calibr requested --no-mmap
mmap-default          = calibr left llama.cpp mmap enabled/default before load
mmap-forced-after-oom = --no-mmap failed at load with host allocation OOM,
                         then calibr retried the same config with mmap
not-measured          = legacy/external result without provenance
```

`mmap_mode` is provenance, not a speed metric. It changes how RAM and disk
metrics should be interpreted. With mmap enabled, model pages can remain
file-backed and be faulted in on demand. With `--no-mmap`, llama.cpp tries to
allocate host memory eagerly; huge models can fail at load even when they would
generate slowly with mmap.

Planning chooses mmap directly only when:

```text
nommap_required_mib > ram_available_before_load_mib + vram_driver_usable_mib
```

Otherwise calibr can try `--no-mmap`; if the observed load error is a host
allocation OOM, it retries with mmap and records the rescue fields below.

### `nommap_required_mib` and `ram_available_before_load_mib`

Inputs used for mmap planning:

```text
nommap_required_mib = model_total_size_mib + mmproj_size_mib
ram_available_before_load_mib = available system RAM before planning/load
vram_driver_usable_mib = driver-reported usable dedicated VRAM budget
```

These are absolute MiB values, not percentages. The pre-load comparison is a coarse guard for whether a no-mmap attempt is plausible; the observed load result remains the source of truth.

### `mmap_rescue_reason` and `mmap_rescue_alloc_bytes`

Set when calibr rescues a `--no-mmap` load failure by retrying with mmap.
`mmap_rescue_reason = host_allocation_failed` means llama.cpp failed during
load while allocating host memory. `mmap_rescue_alloc_bytes` stores the largest
allocation size parsed from llama-server stderr when available.

### `ram_used_peak_mib`

Peak reduction in available system RAM:

```text
RAM delta = available RAM baseline - minimum available RAM
```

This is system pressure, not per-process attribution. It can include the OS,
browser, file cache, and other applications active during the benchmark.

### Process RAM and process disk I/O

Schema v7 adds per-`llama-server` process telemetry:

```text
process_working_set_peak_mib       = peak physical RAM resident in llama-server
process_private_bytes_peak_mib     = peak private/committed process memory
process_virtual_bytes_peak_mib     = peak virtual address space
process_disk_read_bytes_delta      = bytes read by llama-server during the run
process_disk_read_peak_mb_s        = peak process-level disk read rate
process_page_faults_delta          = process page-fault counter delta
process_page_faults_peak_per_sec   = peak process page-fault rate
system_page_reads_peak_per_sec     = peak system Page Reads/sec counter
system_pages_input_peak_per_sec    = peak system Pages Input/sec counter
pagefile_usage_peak_pct            = peak total pagefile usage percent
```

Timeline points can also include:

```text
process_working_set_mib
process_private_bytes_mib
process_virtual_bytes_mib
process_disk_read_bytes
process_disk_read_mb_s
process_page_faults
process_page_faults_per_sec
system_page_reads_per_sec
system_pages_input_per_sec
pagefile_usage_pct
```

These fields are numeric telemetry, not recommendation labels. Interpretation
depends on `mmap_mode` and on whether the signal is process-level or
system-level:

- with `mmap-disabled`, working set/private bytes are closer to eager
  host-memory load;
- with `mmap-default` or `mmap-forced-after-oom`, low working set does not mean
  the model is small; pages can remain file-backed and be faulted in on demand;
- high process disk reads during load are expected for large models, while high
  process disk reads during eval indicate runtime storage involvement;
- `process_page_faults_*` is a process counter. On Windows it includes soft and
  hard faults, so it is not by itself proof of disk paging;
- `system_page_reads_*` and `system_pages_input_*` are system-wide hard-fault
  disk-read signals. They are closer to physical paging evidence, but they are
  not process-specific;
- `pagefile_usage_peak_pct` is system pagefile pressure, not model residency.

`process_virtual_bytes_peak_mib` and
`process_virtual_headroom_gap_mib` are mmap/file-backed diagnostics only. They
must not be used as proof that runtime paging happened.

### Model storage and paging diagnostics

Schema v10 replaces the earlier `storage_residency` / `storage_pressure`
prototype labels with two smaller fields derived from normal benchmark
telemetry:

```text
mmap_mode     = mmap-default | mmap-disabled | mmap-forced-after-oom | not-measured
model_storage = not-measured | memory-model | file-backed-model
paging_state  = not-measured | not-observed | load-read | runtime-read
process_virtual_headroom_gap_mib = process_virtual_bytes_peak_mib - process_working_set_peak_mib
```

`model_storage` answers how model files are backed:

- `memory-model`: mmap disabled; model files were loaded through eager host
  allocation;
- `file-backed-model`: mmap/file-backed model files; this is not a negative
  label;
- `not-measured`: mmap provenance or required process telemetry is missing.

`paging_state` answers where disk reads were observed:

- `not-observed`: no material disk-read signal in available telemetry;
- `load-read`: disk read around load/setup, without request-phase evidence;
- `runtime-read`: disk read during request work such as prefill/eval/KV-fill;
- `not-measured`: disk counters or phase attribution are missing.

These fields are diagnostic. They do not by themselves make a winner claim and
do not mark a model as unusable. A file-backed model with runtime reads and good
decode/response usability remains usable. Storage only affects recommendation
wording when paired with crawl/blocked usability, failure, unstable runs, or a
future validated storage-degradation rule.

Current diagnostic read thresholds are intentionally simple drilldown hints:

```text
large virtual/working-set gap >= 32768 MiB
process disk read peak        >= 128 MB/s
system disk read peak         >= 512 MB/s
process disk read delta       >= 1 GiB
slow mmap load                >= 30000 ms
```

The thresholds identify obvious storage involvement. They are not proof that
storage caused a performance drop.

### KV residence and pressure diagnostics

Schema v12 adds KV-specific residence and pressure fields:

```text
kv_configured_residence = gpu-kv | cpu-kv
kv_effective_residence  = gpu-kv | gpu-cpu-kv | cpu-kv | cpu-disk-kv | null
kv_pressure             = low | ram-pressure | paging-correlated | expected-oom | allocation-failed | not-measured
kv_eval_drop_pct        = eval drop versus same-config local baseline
kv_allocation_failure_domain = gpu | host | unknown | null
```

`kv_configured_residence` is derived from launch args and current CUDA default
semantics:

```text
-nkvo / --no-kv-offload present -> cpu-kv
otherwise                       -> gpu-kv
```

`kv_effective_residence` is derived from observed pressure:

```text
gpu-kv + no corroborated shared pressure -> gpu-kv
gpu-kv + shared pressure plus headroom/drop/request evidence -> gpu-cpu-kv
cpu-kv + low pressure                   -> cpu-kv
cpu-kv + RAM/pagefile pressure          -> cpu-disk-kv
```

`kv_pressure` is interpretive and uses local evidence:

```text
low               = no KV-specific pressure signal
ram-pressure      = corroborated shared/RAM pressure without correlated failure/degradation
paging-correlated = CPU-KV + request page/disk read + eval drop >= 15%
expected-oom      = GPU-KV + corroborated shared pressure + eval drop >= 15%
allocation-failed = GPU or host allocation failure
not-measured      = pressure telemetry or local anchor missing
```

Winner policy interpretation:

```text
low               = clean KV state
ram-pressure      = eligible, but lower priority than low inside the 5% safety near-tie band
paging-correlated = not winner-eligible
expected-oom      = not winner-eligible
allocation-failed = not winner-eligible; row is failed/unusable, not stretch
not-measured      = handled by the normal confidence/usability gates
```

In the safety-balanced profile, after the normal safety and eval near-tie checks,
calibr prefers better KV cache quality, then cleaner KV pressure, then larger
context, then lower shared/VRAM use. This lets a MoE run sacrifice a small amount
of speed to retreat from shared/KV pressure when the result is otherwise a
near-tie.

Current diagnostic constants:

```text
shared memory material floor = 500 MiB
shared-only pressure rule    = requires low VRAM headroom, request page/disk reads, shared >= 1024 MiB, or allocation evidence; eval drop alone is not enough
KV eval drop threshold       = 15%
request Page Reads/sec floor = 128
request Pages Input/sec floor = 512
RAM headroom pressure floor  = 2048 MiB
private-working-set gap floor = 4096 MiB
```

These fields do not replace `model_storage`, `paging_state`, or
`shared_memory_class`. They combine those source signals with KV configuration
and local performance/failure evidence.

### CPU/GPU utilization

Arithmetic mean of the hardware samples collected during the run. Power,
temperature, RAM growth, and disk throughput are retained as peaks.

### `run_duration_ms`

Wall-clock duration from the start of a llama-server run through process
shutdown. Each run stores full UTC `run_started_at` and `run_ended_at`
timestamps, so durations remain correct when a benchmark crosses midnight.
The aggregate config value is the sum across repetitions; the median is also
stored as `run_duration_median_ms`.

### `gpu_energy_wh`

Approximate GPU-board energy derived by integrating sampled `nvidia-smi` power
over elapsed time with the trapezoidal rule:

```text
energy_Wh = sum(((power[i-1] + power[i]) / 2) * delta_hours)
```

The last observed power value is extended to the recorded run end. This is an
estimate at the sampling frequency, not a wall-socket measurement. Config
energy is summed across repetitions; the report sums configs in the selected
session to show campaign energy.

## Aggregation across runs

Typical varying metrics use the median, not the maximum. For three runs:

```text
61, 64, 90 -> 64
```

With an even number of samples calibr uses the lower middle value. This keeps a
single optimistic spike from winning. Risk metrics such as peak power,
temperature, RAM growth, and disk throughput use the maximum.

### `eval_spread_pct`

Relative decode variability across the repeated runs of one config:

```text
eval_spread_pct = (eval_max_tps - eval_min_tps) / median(eval_tps) * 100
```

Single-run configs store `0.0`; the value is measured, never estimated. The
report claim noise gate consumes this spread before turning a delta into an
improvement/regression claim:

```text
combined_noise_band_pct = max(candidate eval_spread_pct,
                              baseline eval_spread_pct,
                              5%)
```

When `abs(delta_pct) <= combined_noise_band_pct`, the report states parity
within noise instead of an improvement/regression. Declared dimensions such as
context and K/V profile are configuration facts and do not pass through this
measurement-noise gate.

## Structured runtime failures

Failed attempts can carry a `failure` object:

```text
phase           = preflight | compatibility | spawn | load | context_init |
                  readiness | warmup | workload_prepare | kv_fill |
                  completion | persistence | unknown
cause           = model_missing | unsupported_architecture |
                  unsupported_argument | incompatible_cache_profile |
                  engine_assert | cuda_kv_cache_oom | load_oom |
                  load_process_exit | readiness_timeout | request_timeout |
                  transport_error | invalid_completion | user_cancelled |
                  engine_unavailable | persistence_error | unknown
action          = retry_same_config | skip_config_continue |
                  skip_larger_targets | abandon_profile | abandon_heavier |
                  abandon_model | reduce_kv_cache_or_context |
                  abort_benchmark
retryable       = whether the same config may be attempted again
attempts        = measured attempt count
retry_exhausted = whether the configured retry budget was consumed
evidence        = concise normalized source message
```

An `engine_assert` is a compatibility/profile failure, not OOM evidence.
Ambiguous exits, readiness timeouts, transport errors, and invalid completions
are not interpreted as capacity failures merely because the run did not finish.

## Compatibility

Metric schema version 12 adds KV residence/pressure diagnostics. Version 11 adds page-fault/page-read telemetry for paging
analysis: process page faults, system page reads/pages input, and pagefile
usage. Version 10 replaced the prototype `storage_residency` /
`storage_pressure` labels with `model_storage` and the simplified
`paging_state` taxonomy. Version 9 added the previous prototype paging state.
Version 8 added normal benchmark storage diagnostics and replaced the old
fixed-percentage high-VRAM decision flag with `vram_flag_low_headroom`.
Version 7 adds process RAM and process disk-I/O telemetry. Version 6 adds driver-derived VRAM budget and memory-policy fields.
Version 5 adds full run timestamps, duration, and integrated GPU energy.
Version 4 makes one full streaming request the common source for throughput and
latency. Version 3 introduced the server/client clock split.
Legacy aliases remain:

| Legacy field | Current meaning |
|---|---|
| `ttfr_ms` | `stream_open_ms` |
| `e2e_ttft_ms` | `client_ttft_ms` |
| `latency_total_request_ms` | `total_request_ms` for v4 runs |
| `rolling_tps` | Legacy SSE event frequency; shown only for old telemetry |

Support for `timings_per_token` and `return_progress` depends on the installed
llama-server build. Missing server fields remain null; calibr does not replace
them with client-clock estimates.

## Sources

- [llama-server documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
- [llama-server request and timing implementation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/server-context.cpp)
- [llama-server Web UI generation statistics](https://github.com/ggml-org/llama.cpp/blob/master/tools/ui/src/lib/components/app/chat/ChatMessages/ChatMessageStatistics/ChatMessageStatistics.svelte)
