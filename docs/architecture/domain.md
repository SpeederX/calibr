# Domain glossary

Authoritative vocabulary for code, documentation, and UI.

## Model taxonomy

| Term | Meaning | Example |
|---|---|---|
| **Lineage** | Developer or brand | Qwen, Gemma, Llama |
| **Series** | One generation within a lineage | Qwen3.5, Gemma-4 |
| **Model** | One size/shape within a series | Qwen3.5-9B |
| **Variant** | Quantization or precision of a model | Q4_K_M, BF16 |
| **Run config** | Runtime flags measured for a variant | ctx=65536, KV=f16 |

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

Guided-run depth policy. `baseline` measures the fast baseline path but does not
auto-promote a recommendation. For dense/context sweeps, `load-curves` adds the
experimental configured capacity-cost controls. A progressive resident-context
curve at the selected edge of each evaluated lane is an explicit post-run depth
validation; it is not part of the default shallow pass.
`exhaustive` also keeps the full
baseline speed curve instead of adaptive early-stop. This experimental
capacity protocol does not yet apply to MoE, dense-offload, `optimize-model`,
`compare-models`, or models paired with an `mmproj`; Linux CUDA user acceptance
testing is pending.
`optimize-model` resolves one exact model path/variant and measures the
canonical target workload only for placements promoted after their baseline
evidence is known. `compare-models`
first screens multiple exact model paths with target-aligned baseline rows,
then deeply validates every model that passes the selected eval floor and
compares the resulting frontiers inside capability classes. This is separate
from catalog level: level chooses models, benchmark scope chooses campaign
depth.

### Target setup

The Guided Run input mode used by `optimize-model` and `compare-models`.
`Recommended` asks for context capacity, fixes the workload to `kv-cache-fill`,
parallelism to `1`, and primary KV to `f16`, then derives:

```text
validation depth = min(32000, context capacity - context reserve - generated tokens)
```

The default reserve is 512 tokens and the default generated-token budget is
128; their active configured values take precedence. Recommended derives
minimum observed evidence as `max(1, validation depth - 1024)` tokens. `Custom`
keeps context capacity and validation depth visible and exposes parallelism,
primary KV, and minimum observed tokens as independent inputs; it does not
introduce a second workload kind. When a custom model selection contains
exactly one context, that value seeds the editable target context. Multiple
selected contexts produce an explicit conflict until one capacity is chosen.
Editing the recommended depth records it as an explicit user value. A capacity
at or below reserve plus generated tokens has no valid Recommended validation
depth.

### Validation depth

The requested token depth of the canonical `kv-cache-fill` workload. It is
distinct from context capacity: capacity is the complete llama-server context
window, while validation depth is the prompt depth calibr asks llama-server to
process from an empty slot. `workload_prompt_tokens` records the constructed
chat-templated prompt; server-reported `prompt_n` is the fail-closed observation
used to confirm the target contract's explicit minimum observed depth.

### Limited-placement target policy

The explicit control for whether target workloads also run on a limited
placement. Its values are `off`, `fastest`,
`fastest-with-slower-retry`, and `all`. `off` promotes no limited placement.
`fastest` promotes at most the fastest successful positive-eval limited
placement, and only when it is strictly faster than the best successful
positive-eval non-limited anchor. `fastest-with-slower-retry` starts there and
retries progressively slower limited placements only after the same-config
target workload fails, stopping at that same speed boundary. When no
successful positive-eval non-limited anchor exists, `fastest` selects the
fastest limited placement and the retry chain contains all successful
positive-eval limited placements. `all` promotes every successful
positive-eval limited placement, even when slower than a non-limited anchor.
Retry state is independent per exact model path. The default is `off` for
`exhaustive` and `compare-models`, and `fastest-with-slower-retry` for
`optimize-model`. In `exhaustive`, this control applies to MoE diagnostic
expansion rather than adding generic dense-placement diagnostics.

This is a target-promotion and confidence control, not an OOM or spill
classifier. A missing shared counter, shared-memory growth at or above the
configured material floor, or existing limited confidence prevents a placement
from being affirmatively non-limited for this decision. Conditional Q4 rescue
also remains limited. None of those conditions alone establishes that the
placement is unsafe, paged, or failed.

### Optimize model

The recommendation-complete Guided Run scope for one exact model path/variant
and one explicit target contract. The contract contains context, parallelism,
KV cache fill target tokens, minimum observed tokens, primary KV profile,
recommendation category, eval floor, and provenance. Every run config
first receives baseline measurement. The complete planned GPU/CPU allocation
curve remains baseline-complete; the target phase then promotes every successful
positive-eval non-limited placement, plus any limited placements selected by
the limited-placement target policy. Each promoted placement retains its
already-measured baseline/context and receives one cold `kv-cache-fill` target
row at identical context, placement, and runtime settings. The nested
resident-context probe is advisory and is not a second required workload.
Execution is fresh and uses full telemetry; there is deliberately no fixed row
count promise. An observed baseline whose target workload is deliberately not
promoted remains in the full-curve inventory, while its target row is
`not-applicable` and the baseline-only group is omitted from winner
reconstruction. Missing work for a promoted target is still incomplete
coverage.

### Compare models

The experimental multi-model Guided Run scope for one explicit target contract.
Its shallow phase keeps the normal adaptive baseline GPU/CPU allocation sweep
but fixes context, parallelism, and primary KV profile to the target. A model advances
to its capability group's shortlist when at least one successful candidate
baseline meets the selected absolute eval floor. The shallow phase does not rank
survivors or produce a recommendation.

Every survivor then receives a fresh `optimize-model` curve. Those complete
per-model frontiers are grouped by capability class and compared by the
`best-balanced-model` policy. The default output contains every observed class;
an optional class filter limits which groups are evaluated without changing the
grouping rule.

Once supplied with complete policy input, the Layer 2 policy evaluates each
capability class independently: incomplete evidence in one group does not
invalidate decisions in another group. Guided `compare-models` has a stricter
campaign publication boundary. Incomplete shallow capability or exact-model
identity evidence, or any failed or uncapturable deep curve, stops the whole
campaign before it publishes Layer 2 input or a partial class decision.

### Run

One measured repetition of one run config under one llama-server load. A
configured capacity-cost control owns an independent load and starts from an
empty slot. A progressive resident-context repetition loads the selected edge
once, erases the slot before its first checkpoint, then retains that slot and
prefix cache through the remaining checkpoints. Cache reuse is lane-atomic: a
complete stored curve may be reused, but any missing checkpoint reruns the
complete curve in one new lifecycle.

### Runtime failure

A structured unsuccessful attempt with a phase, cause, recovery action, and
normalized evidence. `native_telemetry_unavailable` means the mandatory native
Windows process/WDDM/system sampler was missing or stopped satisfying its
request/response contract. Its action is `abort_benchmark`: the attempt is not
a measured result, cannot satisfy workload coverage, and cannot be winner
eligible. It is an observer/runtime failure, not memory-pressure or model-fit
evidence.

### Workload profile

The input load applied to a run config: `baseline` or `kv-cache-fill`.
`workload_mode` separates the experimental diagnostic roles
`capacity-control` and `resident-context` from an ordinary target row. A KV
cache fill row carries an explicit token target in `workload_target_tokens`.
The profile, mode, and target are part of config identity so cache/resume never
mixes different loads. A workload row is evidence for a baseline launch
payload, not an independent launcher.

For non-multimodal dense/context `load-curves` and `exhaustive`, the capacity
control uses an exact raw 2,048-token prompt and exactly 128 decode tokens at
every configured context whose usable budget can contain both. Models paired
with an `mmproj` are outside this initial protocol. The control starts from an
empty slot and must report zero reused prompt tokens, `prompt_n = 2048`,
`eval_n = 128`, and finite declared CUDA-buffer headroom to become a valid edge
control.

The progressive curve uses configured absolute checkpoints, bounded and
deduplicated against the selected edge's usable token budget. Its first
checkpoint starts from an empty slot. Later checkpoints extend the same raw
token prefix in the same resident slot. Each checkpoint records the starting
depth, observed cache reuse, newly processed prompt tokens, segment
`prompt_ms`, cumulative prompt time, and decode metrics.
`workload_eval_target_tokens` records the checkpoint's requested decode
budget, which is fixed at exactly 128 for this experimental protocol.

`prefill` and `kv-fill` are legacy workload kinds. They remain readable as
historical evidence but are not converted into `kv-cache-fill`, do not satisfy
its required coverage, and must not be ranked or compared as though the
workloads were equivalent.

### Configured capacity-cost

The measured prompt and decode cost of the same fixed control under different
configured context capacities. The control changes only the server's
configured capacity while keeping the exact 2,048-token raw prompt and
128-token decode envelope fixed.

Controls are grouped by `capacity_sweep_id`. The selected edge is the highest
valid control with signed `cuda_buffer_headroom_mib >= 0`. calibr also keeps
the first valid control with negative headroom as observed beyond-budget
evidence and skips larger controls in the same lane. The selection uses no
shared-memory field, percentage threshold, interpolation, or
`measurement_confidence` label. It is a diagnostic choice, not winner
eligibility or a launcher recommendation.

`capacity_relation` records `within-observed-budget`,
`beyond-observed-budget`, `unknown`, or `failed`.
`capacity_selection_kind` records `lower-control`, `selected-edge`,
`first-beyond-budget`, or `not-selected`. Resident checkpoints inherit
`within-observed-budget` from their selected edge.

### Resident-context curve

One progressive KV-cache construction curve measured at the selected
configured-capacity edge. `capacity_selected_source_id` links every checkpoint
to that control. `workload_start_tokens` records the prior requested
checkpoint, `workload_reused_tokens` records server cache reuse, and
`workload_observed_tokens` records prompt tokens processed for the current
segment. `workload_cumulative_prompt_ms` sums the observed segment
`prompt_ms` values from the first checkpoint through the current row.

This curve answers how prompt and decode behavior changes while one prefix
becomes resident. It does not estimate a cold request at each depth and does
not interpolate an unmeasured cliff.

### Resident-context response latency

An advisory measurement nested inside a successful KV cache fill level. After
the cold request leaves its context resident in the slot, calibr appends a short
question and generates 8 tokens. `response_latency_ms` is the client-clock time
from submitting that follow-up to the first visible output SSE delta.

This answers how long a new interaction takes to begin when the measured
context is already resident. It is not sustained generation speed. The probe's
cache-reuse counts and incremental prompt timing explain the latency, but its
8-token eval rate is intentionally not used for ranking or performance claims.

### Row role

Result-row purpose. `candidate` rows are calibr-generated configs eligible for
recommendations and launcher winners. `raw_control` is the untouched llama.cpp
default control. `fair_control` is a declared comparison baseline for a specific
claim/profile. A `fair_control` must declare `fair_control_target_id` and the
matched comparison dimensions; matched rows without that target are diagnostics.
`diagnostic` rows are probes, ablations, cold KV cache fill stress rows, or
historical workload/control rows. Historical `prefill`/`kv-fill` rows retain their
historical names. Controls and diagnostics explain claims but are not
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

### Recommendation evaluation

`baseline`, `load-curves`, and `exhaustive` are diagnostic benchmark scopes.
They publish measured rows and reports with
`not-evaluated / recommendation_not_requested`, a null category, and no
constraint errors. This is not a `no-winner`: no recommendation policy was
requested. `optimize-model` and `compare-models` are the targeted scopes that
request recommendation evaluation.

### Winner

The selected outcome for an explicit recommendation category and constraint
set. Configuration categories can select at most one global run config and
launcher. `best-balanced-model` instead emits one independent decision per
capability class: a class can name one winning model or retain multiple measured
model alternatives. The current contract does not collapse class decisions into a global model or
launcher.

A candidate bundle is joined only through explicit identifiers:

- `run_config_id` identifies the baseline run config;
- `workload_id` identifies a comparable target measurement as
  `baseline` or `kv-cache-fill:<target_tokens>`.

Filename, label, or positional inference is forbidden. Historical `prefill` and
`kv-fill` rows remain readable at the raw storage boundary, but current Ink and
report surfaces exclude them and they cannot satisfy the new workload contract.

Winner eligibility requires successful baseline and required target workload
measurements, the selected absolute eval floor, exact context and parallelism,
and complete measurement coverage across every structurally eligible run
config. Missing, failed, invalid, or below-floor target evidence propagates
to the candidate. If any eligible run config lacks its required workload,
selection returns `no-winner / incomplete_candidate_coverage`.
A required workload carries an absolute `workload_target_tokens` value with
provenance plus an explicit `minimumObservedTokens` constraint.
`workload_prompt_tokens` records what calibr constructed, while server-reported
`prompt_n` confirms the measured cold prompt depth. Missing evidence or a
`prompt_n` below that minimum fails closed; calibr does not infer coverage from
the planned prompt alone.
Winner constraints are absolute and reject percentage, ratio, fraction, and
saturation fields or units.

Recommendation categories are:

- `fastest-usable-eval`;
- `right-sized` (experimental);
- `best-balanced-config` (experimental and conservative);
- `best-long-context`;
- `lowest-memory-usable-chat`;
- `experimental-frontier` (diagnostic, never a launcher);
- `best-balanced-model` (experimental, capability-class grouped).

New Guided `optimize-model` sessions preselect `best-balanced-config`; users
may switch to `fastest-usable-eval`, `right-sized`, `best-long-context`, or
`lowest-memory-usable-chat`. Guided `compare-models` uses
`best-balanced-model`. `experimental-frontier` remains a result-policy
taxonomy but is not offered by the current UI: `optimize-model` sessions are
constrained to exactly one `model_path`/variant, so its cross-candidate
capability ranking would be a no-op there.

`crawl`, `slow`, `chat`, `fast-chat`, `coding-agent`, and
`ultra-fast` are eval-floor profiles, not categories. They reuse the
corresponding decode-usability lower boundaries: `crawl` requires
`eval_tps > 0`; the others require at least 3, 7, 15, 40, and 100 eval
tokens/s respectively. `unusable` is not an eligible floor. Guided Run
preselects `chat` for new targeted sessions and records that explicit choice
in the policy input.

### Context floor

A configurable minimum context-token threshold for `lowest-memory-usable-chat` eligibility. Configured via `recommendation.context_floor_presets` (low=8192, medium=16384, high=32768) and `context_floor_default` in `config/config.default.json`. The resolved value and its provenance (`preset:<name>` or `manual`) travel in the policy input. A run config with context below the resolved floor is ineligible (`context_below_floor`).

Resolution rule, in order: an explicit manual token count (provenance `manual`) beats a named preset (provenance `preset:<name>`) beats the configured `context_floor_default` resolved against the same presets, which beats no floor at all. `engine/results/contextFloor.ts` is the single resolver of `context_floor_presets` / `context_floor_default`. An unresolved floor is a valid, floor-free run, not an error, unless the caller explicitly requested a preset or token count that failed to resolve.

For capability ordering, `total_params_b` is derived from GGUF tensor
shapes and must carry `total_params_source`. MoE
`active_params_b` is a separate architecture-adapter estimate with its own
provenance; it does not replace total parameters in winner ranking.
For `right-sized`, KV profile and target eval resolve run-config ties only
inside the same model. Different models with equal exact total parameters are
`ambiguous_top_candidates`, so no cross-model quality proxy is invented.
Because Guided `optimize-model` accepts one exact model, its `right-sized`
choice reaches only those within-model tie-breaks. Guided Run does not expose a
cross-model `right-sized` comparison mode.

Capability classes use the exact GGUF tensor-shape total, including all MoE
weights:

| Class | Exact total parameters |
| --- | ---: |
| `micro` | below 3 billion |
| `small` | at least 3 and below 7 billion |
| `medium` | at least 7 and below 14 billion |
| `large` | at least 14 and below 35 billion |
| `xlarge` | at least 35 and below 70 billion |
| `frontier` | at least 70 billion |
| `unknown` | exact total or provenance unavailable |

The class is a grouping boundary, not a score. Exact parameter totals do not
order models within one class, and `unknown` cannot produce a model winner.

For `best-balanced-config`, target-eligible candidates form an exact Pareto
frontier over target eval, target preparation time, attributable VRAM, system
RAM, and the fixed-threshold shared-growth class. There is no weighted score,
percentage tolerance, or autonomous headroom veto. One frontier member is the
winner. Multiple non-dominated members are measured alternatives and return
`no-winner / ambiguous_balanced_tradeoff`, with no launcher. Missing axes or a
baseline/target identity mismatch return
`no-winner / incomplete_balanced_evidence`.

For `best-long-context`, eligible candidates are ranked by their validated run-config context in tokens. The ranking axis is context capacity, not speed or capability. Ties on exact equal context across different models return `ambiguous_top_candidates`; equal context within the same model breaks on the higher measured target eval. The category ignores capability class and every balanced-resource axis.

For `lowest-memory-usable-chat`, eligible candidates form an exact Pareto frontier over three memory axes: attributable VRAM, `ram_used_peak_mib`, and shared-allocation class. No weights or epsilon. Measured eval is not an objective axis and not a tie-break — speed is a constraint only via the eval floor. A singleton frontier is the winner; multiple non-dominated members return `no-winner / ambiguous_memory_tradeoff`. Run-config context must be at least the resolved context floor. The claim annotates `model_storage` and `paging_state` so disk-backed winners are stated, not hidden.

For `experimental-frontier`, the policy identifies the largest-capability configuration that technically runs, measured by exact total GGUF parameters among successful baseline rows. Target workload coverage is not required — anchor evidence is enough. `crawl` decode (>0 eval t/s) is accepted; `unusable` (0 t/s) is ineligible. The category returns `frontier-observed`, not `winner` or `no-winner`, and never emits a launcher. The frontier candidate is visible in the decision but cannot produce `winner_selected`. The claim is diagnostic: it states the configuration runs technically, not that it is recommended for use.

A lower-quality KV rescue is winner-eligible only when
`conditional_source_id` resolves globally to one higher-quality primary
baseline and either that baseline or its identity-matched required target row
failed with direct load/KV-allocation OOM evidence. Source and rescue must
match model, exact total parameters, model path, context,
parallelism, GPU-layer setting, and `n-cpu-moe` setting when present.
Missing or ambiguous linkage, a
primary without direct capacity failure, or any run-config mismatch keeps the
rescue ineligible. An eligible f16/bf16 or q8 primary suppresses Q4 in
Best-balanced selection.

For `best-balanced-model`, each exact model first contributes its local
`best-balanced-config` frontier. The policy then constructs the same exact
Pareto frontier over the union of those local frontiers inside each capability
class. A class names `winnerModel` only when every member of the cross-model
frontier belongs to that model; otherwise it returns
`no-winner / ambiguous_model_tradeoff` and preserves all alternatives. Missing
run-config coverage or balanced evidence in any included model blocks the class.
Primary KV identities must match across compared frontiers, and an eligible
f16/bf16 or q8 point anywhere in the class suppresses Q4 rescue points for that
class. No weighted score, exact-parameter tie-break, or global class priority is
applied.

This group isolation is a policy property, not partial-campaign recovery. The
Guided orchestration invokes the policy only after every shortlisted exact
model has a captured deep session.

### Target fingerprint

SHA-256 identity of the canonical `optimize-model` target contract, including
model path/variant, category, eval floor, context, parallelism, workload,
minimum observation, primary KV profile, the limited-placement policy, the
shared-growth confidence threshold, and their provenance. The session inventory
and every result row carry this value. Recommendation reconstruction also
matches row IDs, run/workload IDs, model identity, benchmark session, and
llama.cpp build so stale or mixed evidence cannot satisfy coverage.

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

### Shared allocation

GPU-addressable system memory above the pre-run baseline. On supported
Windows/NVIDIA Guided Run setups this is WDDM shared memory. Doctor's AMD/Linux
diagnostic adapters can expose GTT, but that does not imply Guided Run backend
support.

### Saturation

`VRAM peak / installed VRAM`. High saturation is a risk signal, not direct
proof of spill. It is kept as a display/diagnostic ratio, not as a classifier
threshold.

### Headroom

Signed remaining driver/runtime VRAM budget after the observed total peak:

```text
vram_run_headroom_mib = vram_budget_mib - observed_total_vram_peak_mib
```

Schema v13 keeps this absolute MiB value and its budget provenance. It does not
derive a universal low-headroom flag or resource-fit band from it. Headroom is
evidence and never an autonomous failure, safety, or winner veto; a target may
apply it only through an explicit absolute resource constraint.

Schema v16 also records declared CUDA-buffer demand and headroom from
llama-server logs. For every CUDA device with declared buffers, demand is the
sum of model, KV, compute, and optional recurrent-state buffers. A device is
complete only when its pre-load free value and model, KV, and compute buffers
are present. `cuda_buffer_demand_mib` sums demand across complete devices;
`cuda_buffer_headroom_mib` is the minimum signed per-device free-minus-demand
value. Both are `null` when any participating device is incomplete.

The experimental configured capacity-cost policy uses this declared signed
headroom to select its diagnostic edge. This narrow use does not change
winner eligibility, resource-fit classification, or the interpretation of
observed WDDM/shared memory.

### VRAM budget

Canonical dedicated-VRAM budget used for planning and run-pressure reporting.
On NVIDIA, this is the driver-reported usable framebuffer memory:

```text
vram_budget_mib = FB Memory Total - FB Memory Reserved
```

When that driver field is unavailable, calibr falls back to detected physical
VRAM and records the fallback in `vram_budget_source`. The budget is not proof
of a successful target workload. Observed execution, correlated degradation,
paging/allocation evidence, and failures define the narrower claim scope;
shared allocation alone does not.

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
- **vram-pressure** — legacy value. Schema v13 does not infer pressure from a
  universal headroom band.
- **shared-allocated** — shared memory grew above the configured significance
  threshold without corroborating pressure evidence.
- **spill-risk** — a dense baseline reached the approved 1024 MiB superficial
  risk floor while target-workload validation is missing. This is a warning,
  not a confirmed spill claim or winner veto.
- **spill-confirmed** — legacy value. Schema v13 does not infer it from a
  relative throughput-loss percentage.
- **mixed-expected** — MoE, CPU expert, or partial-offload run where host/RAM
  participation is part of the intended strategy. This is a residency topology,
  not a pressure claim. High WDDM shared memory on these rows is diagnostic
  until paging/storage evidence or MoE-curve degradation proves a stronger
  claim.
- **mixed-pressure** — legacy value from earlier result files. New runs should
  not emit it from shared memory alone; use storage/paging diagnostics for disk
  pressure and MoE-surface degradation for MoE pressure.
- **memory-failed** — load or execution failed with a memory-related cause.

A baseline-only shared allocation is evidence with shallow claim scope. It
emits `shared-allocated` at the material floor, but does not independently emit
failure, spill-confirmed, unsafe, or `stretch`; direct paging, allocation, or
target-workload failure evidence is required for stronger interpretations.

### Resource fit

How much the run config loads this machine, independent of model size and
speed. The raw numeric anchor is retained:

```text
vram_run_headroom_mib = vram_budget_mib - observed_total_vram_peak_mib
```

Schema v13 emits `resource_fit = unknown` because no cross-hardware absolute
headroom bands have been calibrated. `light-fit`, `comfortable`, `loaded`,
`max-usage`, and `stretch` remain legacy/reserved values for older rows and
future validated contracts. Neither shared allocation, a negative or small
headroom value, nor a VRAM ratio assigns one of those labels by itself.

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

KV residence is separate from model storage and execution allocation.

- **kv_configured_residence**:
  - `gpu-kv` - the run is configured for GPU KV cache. This is the default CUDA
    path unless disabled by `-nkvo` / `--no-kv-offload`;
  - `cpu-kv` - the run is configured for CPU/RAM KV cache because `-nkvo`
    disabled KV offload.
- **kv_effective_residence**:
  - `gpu-kv` - configured GPU-KV stayed effectively GPU-only;
  - `gpu-cpu-kv` - GPU-KV showed material WDDM/shared-memory pressure;
  - `cpu-kv` - configured CPU-KV stayed effectively RAM-only;
  - `cpu-disk-kv` - CPU-KV has direct request-phase paging evidence.
- **kv_pressure**:
  - `low` - no KV-specific pressure signal observed;
  - `ram-pressure` - KV residence is under memory pressure, but without the
    full paging-correlated or allocation-failed condition;
  - `paging-correlated` - CPU-KV plus direct request-phase disk/page-read
    evidence;
  - `expected-oom` - legacy projected-capacity value. Schema v13 does not infer
    it from a relative eval loss or shared allocation;
  - `allocation-failed` - GPU or host allocation failed while allocating
    context/KV memory;
  - `not-measured` - pressure telemetry is missing.

The residence axes have no `unknown` value. Normal calibr CUDA rows should emit
one configured value and, when telemetry is sufficient, one effective value.
Unsupported/legacy rows should omit the residence field rather than inventing a
fallback label.

`-nkvo` is a strategy lever, not a universal improvement. It can avoid GPU KV
allocation/shared-memory failures, but it can also move high-context pressure
into system RAM and pagefile behavior. RAM pressure alone remains `cpu-kv`;
only observed request-phase paging supports `cpu-disk-kv`.

These values are row evidence, not an alternate launcher policy. Shared
allocation, headroom, `ram-pressure`, `paging-correlated`, or `expected-oom`
do not autonomously veto a successful candidate. An observed allocation
failure remains a failed measurement and therefore cannot satisfy a required
successful workload.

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

- `instant`: first-response latency <= 1 s
- `responsive`: <= 3 s
- `waiting`: <= 10 s
- `background`: <= 30 s
- `blocked`: > 30 s
- `unknown`: legacy or external row without a latency signal

### Degradation

`cliff_degradation_pct` is the descriptive relative loss from a clean,
comparable pre-cliff throughput trend. Schema v13 does not convert that
percentage into a residency state, confidence demotion, row recommendation, or
winner rule. New rows emit `degradation = unknown`; `none`, `mild`, `severe`,
and `critical` remain legacy values for reading older result files.

### Row assessment

The existing result field `recommendation` is a diagnostic assessment of one
row from status, absolute usability, resource fit, and confidence. It is not
the global recommendation and is never winner-gating. Relative percentages do
not select this label.

Current row-assessment labels:

- `failed`
- `unusable`
- `experimental`
- `stretch-compromise` (legacy)
- `edge-candidate`
- `max-usage-candidate`
- `right-sized-candidate`
- `balanced-efficient-candidate`
- `efficient-candidate`

### Measurement confidence

Per-row claim scope:

- `reliable`: complete measured row with no explicit claim-scope limitation.
- `unclassified`: repeated-run dispersion was observed, but no approved
  absolute rule interprets it.
- `noisy`: legacy value; new rows do not infer it from a percentage threshold.
- `limited`: useful measured row with constrained claim scope, such as rescue
  mode, spill-risk, shared-allocated, or aggressive KV compromise.
- `partial`: some evidence exists, but the benchmark did not produce a normal
  measured result.
- `failed`: no measured result can be ranked.

Confidence changes row-assessment wording. Global winner eligibility comes
from the explicit category, constraints, workload coverage, and candidate
decision; confidence does not silently replace those inputs.

## Timing vocabulary

### Server clock

llama-server timing fields. Used for cold prompt processing, decode throughput,
TPOT, ITL, and server TTFT.

### Client clock

calibr timestamps around HTTP and SSE delivery. Used for headers, stream open,
first delivered reasoning/content, resident-context response latency, delivery
gaps, and end-to-end latency.

Never present a client delivery interval as model generation throughput.
