# calibr metric guide

This document defines what calibr measures, where each value comes from, and
how it should be interpreted. The benchmark target is llama.cpp inference on a
specific machine. HTTP and SSE delivery are measured separately and are not
treated as model throughput.

## Metric schema version

`metric_schema_version` is an internal provenance and staleness marker for
result JSON files. It is not a promise to keep old reports compatible. During
the current pre-user-base phase, a schema bump means older rows should be
treated as historical evidence and re-run before they are used for current
recommendations or report claims.

Increment it when a result field is added/removed or when the meaning of a
derived metric changes. Schema v16 adds the experimental configured
capacity-cost and progressive resident-context modes, their explicit linkage
and segment fields, and declared CUDA-buffer demand/headroom. The initial
protocol applies only to non-multimodal dense/context `load-curves` and
`exhaustive` sweeps. Models paired with an `mmproj` are excluded; Linux CUDA
user acceptance testing is pending.

Schema v15 replaced the former prefill/KV-fill workload pair with one cold
`kv-cache-fill` contract and added the nested
`resident_context_response` advisory measurement. New schema-v15 and v16 rows
are not reconstructed from legacy workload rows.

## Capability and recommendation provenance

GGUF intake records exact integers before converting them for display:

```text
gguf_total_parameter_count
gguf_active_parameter_count
```

Result rows expose:

```text
total_params_b
total_params_source = gguf-tensor-shapes
active_params_b
active_params_source = gguf-gemma4-moe-v1 | null
model_size_bytes
capability_params_b
capability_params_source
```

`gguf_total_parameter_count` is the exact sum of tensor element counts
and is the value used for capability ordering. `total_params_b` and
`capability_params_b` are rounded display forms of that total.
`active_params_b` is emitted only by a validated architecture adapter and
remains a separate compute-topology estimate. It never replaces the exact
total in recommendation ranking. File size, model names, and filenames are not
parameter-count fallbacks.

Capability classes are stable grouping boundaries over the exact total:

| Class | Exact GGUF total |
| --- | ---: |
| `micro` | below 3,000,000,000 |
| `small` | 3,000,000,000 through 6,999,999,999 |
| `medium` | 7,000,000,000 through 13,999,999,999 |
| `large` | 14,000,000,000 through 34,999,999,999 |
| `xlarge` | 35,000,000,000 through 69,999,999,999 |
| `frontier` | 70,000,000,000 or more |
| `unknown` | total or exact provenance unavailable |

The boundary groups models; it does not score or order models inside a class.

Recommendation linkage is explicit:

```text
run_config_id = stable baseline run-config identifier
workload_id   = baseline | kv-cache-fill:<target_tokens>
```

The policy input records category; eval floor, context, parallelism, required
workloads, ranking workload, optional absolute resource constraints, an
optional context floor; and provenance for every value. Eval-floor profiles
reuse the absolute lower boundaries of the decode usability bands:

```text
ultra-fast    eval_tps >= 100 tokens/s
coding-agent  eval_tps >= 40 tokens/s
fast-chat     eval_tps >= 15 tokens/s
chat          eval_tps >= 7 tokens/s
slow          eval_tps >= 3 tokens/s
crawl         eval_tps > 0 tokens/s
```

`unusable` is not an eligible floor profile. Guided Run preselects `chat`
for a new targeted session, but still records the selected profile and absolute
value explicitly in the policy input. Relative fields and units such as
percentages, ratios, fractions, or saturation are invalid winner constraints.
Each required workload declares an absolute `workload_target_tokens` value and
its provenance, plus `minimumObservedTokens` and its provenance.
`workload_prompt_tokens` is the client-constructed, chat-templated prompt size.
Server `prompt_n` is the fail-closed observed depth: missing server evidence or
an observed depth below the explicit minimum cannot satisfy required coverage.

`lowest-memory-usable-chat` additionally constrains eligibility by
`contextFloorTokens` / `contextFloorProvenance`: a run config's context must
be at least this floor (`context_below_floor` otherwise). The floor resolves
from an explicit token count (provenance `manual`), else a named preset
(provenance `preset:<name>`, from `recommendation.context_floor_presets`),
else the configured `recommendation.context_floor_default` resolved against
those same presets. `engine/results/contextFloor.ts` is the single
resolver and the Node campaign writes the resolved pair into
`policy_contract.constraints` at inventory time. When nothing resolves, both
fields are `null` -- this is a valid, unconstrained run, not a missing-input
error: `validateGuidedWinnerConstraints` only
requires provenance when a floor token count is actually present, and other
categories ignore both fields entirely.

Guided target setup offers one of two input modes. `Recommended` maps the
selected context capacity to this explicit contract:

```text
maximumValidationDepthTokens =
  contextCapacityTokens - contextReserveTokens - generatedTokens
validationDepthTokens =
  min(32000, maximumValidationDepthTokens)
workload_id           = kv-cache-fill:<validation_depth_tokens>
parallelism           = 1
primaryKvProfile      = f16
minimumObservedTokens = max(1, validation_depth_tokens - 1024)
```

The default context reserve is 512 tokens and the default generated-token
budget is 128; Guided Run reads their active configured values before deriving
the maximum. Validation depth is therefore 32,000 tokens when it fits and is
scaled down for smaller contexts. All values are absolute token counts or exact
run settings and remain in target provenance. Auto-derived validation and
minimum evidence use `guided-run-recommended`; editing validation depth changes
their provenance to `guided-run-explicit`. The 1024-token difference is the
preset's planned evidence boundary, not an implicit tolerance in the policy.
`Custom` records validation depth, parallelism, primary KV, and minimum observed
tokens independently, while the canonical workload remains `kv-cache-fill`. When
`contextCapacityTokens <= contextReserveTokens + generatedTokens`, no positive
validation depth exists and the targeted run is invalid.

Diagnostic benchmark scopes (`baseline`, `load-curves`, and `exhaustive`) do
not request a canonical recommendation. Their report contract is:

```text
status = not-evaluated
reason = recommendation_not_requested
category = null
constraintErrors = []
```

This is distinct from `no-winner`: no policy failed, because no recommendation
policy was evaluated. Targeted configuration policies emit one global decision:

```text
status = winner | no-winner
reason = winner_selected | invalid_constraints | no_eligible_candidate
       | incomplete_candidate_coverage | ambiguous_top_candidates
       | incomplete_balanced_evidence | ambiguous_balanced_tradeoff
constraintErrors[]
candidates[].eligible
candidates[].ineligibilityReasons[]
```

The multi-model policy emits one decision per capability class instead of a
global launcher decision:

```text
category = best-balanced-model
grouping = capability-class
status = evaluated | invalid
reason = capability_groups_evaluated | invalid_constraints
constraints = the explicit target constraints and provenance defined above
constraintErrors[]
capabilityClassFilter = capability class[] | null
availableCapabilityClasses[]
groups[].capabilityClass
groups[].status = winner | no-winner
groups[].reason = winner_model_selected | ambiguous_model_tradeoff
                | invalid_constraints | incomplete_candidate_coverage
                | incomplete_balanced_evidence | target_identity_mismatch
                | capability_unavailable | no_eligible_candidate
                | no_candidates
groups[].candidateCount
groups[].modelCount
groups[].winnerModel = model label | null
groups[].winnerVariant = exact variant | null
groups[].winnerModelPath = exact model path | null
groups[].winnerExactModelId = exact model identity | null
groups[].primaryKvIdentities[]
groups[].targetKvIdentities[]
groups[].modelFrontiers[].exactModelId
groups[].modelFrontiers[].model
groups[].modelFrontiers[].variant
groups[].modelFrontiers[].modelPath
groups[].modelFrontiers[].capabilityClass
groups[].modelFrontiers[].capabilityTotalParams
groups[].modelFrontiers[].capabilitySource
groups[].modelFrontiers[].evidenceIssues[]
groups[].modelFrontiers[].candidateCount
groups[].modelFrontiers[].localDecision
groups[].modelFrontiers[].primaryKvIdentities[]
groups[].modelFrontiers[].targetKvIdentities[]
groups[].modelFrontiers[].frontier[]
groups[].evaluatedCandidates[]
groups[].frontier[]
```

`modelFrontiers[].evidenceIssues[]` contains only
`exact_model_identity_missing`, `exact_model_identity_mismatch`, or
`capability_metadata_inconsistent`. These issues make that capability group
`no-winner / incomplete_balanced_evidence`; they are not inferred from model
labels.

With complete input, the policy evaluates capability groups independently, so
one group's `no-winner` does not invalidate another group's result. Guided
`compare-models` does not use this as partial-campaign recovery: incomplete
shallow capability or exact-identity evidence, or any failed or uncapturable
deep stage, prevents final Layer 2 input and decision publication.

All categories require every structurally eligible run config to carry every
required target workload. Anchor-only diagnostics do not satisfy full
run-config coverage. Missing coverage returns `no-winner`; failed workloads
propagate as evidence and cannot disappear during aggregation.

For `right-sized`, exact total GGUF parameters define cross-model capability
order. KV profile and target eval break run-config ties only within the same
model. Equal exact totals across different models return
`ambiguous_top_candidates` rather than applying a cross-model quality proxy.
Guided `optimize-model` preselects `best-balanced-config` and may be changed to
`right-sized`, but it accepts one exact model, so only the within-model
tie-breaks are reachable there. Guided `compare-models` uses
`best-balanced-model`; it does not expose cross-model `right-sized`.

`best-balanced-config` is experimental and conservative. After target
eligibility and absolute constraints are applied, it compares exact observed
target-row axes:

| Axis | Direction | Source |
|---|---|---|
| Target eval | maximize | `eval_tps` |
| Target preparation | minimize | `prompt_ms` from the cold `kv-cache-fill` row |
| Attributable VRAM | minimize | `vram_process_peak_mib`, else `max(0, vram_total_peak_mib - vram_baseline_mib)` |
| System RAM | minimize | `ram_used_peak_mib` |
| Shared class | minimize | `below-material-shared` below 500 MiB; `shared-allocated` from 500 through 1023 MiB; `pressure-evidence` at 1024 MiB or above |

One candidate Pareto-dominates another only when it is no worse on every axis
and strictly better on at least one. There are no weights, percentage bands,
epsilon comparisons, or autonomous headroom vetoes. Exactly one non-dominated
candidate produces `winner_selected`. Multiple frontier members produce
`no-winner / ambiguous_balanced_tradeoff`; `balancedFrontier[]` retains their
absolute axes and pairwise tradeoffs, and no launcher is emitted. Missing an
axis, mixing models/targets, or mismatching baseline and target identity yields
`no-winner / incomplete_balanced_evidence`.

`best-balanced-model` first evaluates `best-balanced-config` independently
for every exact model path/variant. Inside each capability class it takes the
union of those local frontiers and applies the same exact axes and dominance
rule. A class emits `winner_model_selected` only when its final frontier belongs
to one model; otherwise `ambiguous_model_tradeoff` retains the measured model
alternatives. The policy never uses exact parameter totals to rank models inside
the class. Incomplete run-config coverage or balanced evidence blocks the class,
different primary KV identities return `target_identity_mismatch`, and any
eligible f16/bf16 or q8 point in the class suppresses Q4 rescue points. An
optional capability-class filter changes only which groups are evaluated.

`best-long-context` ranks eligible candidates by their validated run-config context in tokens (the baseline's constraint-checked context, matched across baseline and every required workload row). Eligibility is the same as `fastest-usable-eval` (candidate role, baseline+target coverage, eval floor, context/parallelism match, q4 rescue). Ties on exact equal context across different models return `ambiguous_top_candidates`; equal context within the same model breaks on the higher measured target eval tokens/s.

`lowest-memory-usable-chat` minimizes memory via an exact Pareto frontier over three observed target-row axes: attributable VRAM (`vram_process_peak_mib`, else `max(0, vram_total_peak_mib - vram_baseline_mib)`), `ram_used_peak_mib`, and the shared-allocation class. No weights, no epsilon. Measured eval is not an objective axis and not a tie-break. A singleton frontier produces `winner_selected`; multiple non-dominated alternatives return `no-winner / ambiguous_memory_tradeoff`. Eligibility requires run-config context at least the resolved context floor (`context_below_floor` otherwise) and the same baseline+target coverage and eval floor as `fastest-usable-eval`. The context floor is configurable via `recommendation.context_floor_presets` (low=8192, medium=16384, high=32768) with `context_floor_default = "medium"`. The resolved value and provenance (`preset:<name>` or `manual`) travel in the policy input as `contextFloorTokens` and `contextFloorProvenance`. Missing memory axes return `memory_metric_missing:<axis>`.

`experimental-frontier` maximizes exact total GGUF parameters among rows with a successful measured baseline run. Target workload coverage is not required. `crawl` decode (>0 eval t/s) is accepted; `unusable` (0 t/s) returns `baseline_eval_unusable`. The category returns status `frontier-observed` with reason `frontier_observed` and `winner: null` — it never produces `winner_selected` or a launcher. The frontier candidate is visible in `candidates` sorted by capability descending. The claim is diagnostic: the configuration runs technically, not that it is recommended for use.

Balanced baseline/target identity requires the same present model path, KV
identity, GPU-layer setting, and `n-cpu-moe` setting. The policy also
requires one model and target scope across the compared candidates.

A persisted configuration decision carries `session.bench_session_id` and
`session.bench_session_started_at`. A standalone `report` command selects the
latest measured session. The single-workflow Guided `all` path first restricts
report input to the exact session ID/start produced and validated by that
workflow; this pinning does not claim inventory-backed recommendation
selection. With `selection_mode = guided-inventory`, the report instead accepts
only the exact inventory session ID/start, even if an unrelated result has a
later timestamp.

A `best-balanced-model` decision deliberately spans several deep benchmark
sessions. It is selected through the exact rows embedded in its inventory-backed
candidate bundles, not through a latest-session fallback. Ink verifies row ID,
run/workload ID, model, variant, path, benchmark session ID/start, target
fingerprint, llama.cpp build, and every policy-relevant measured value before it
accepts the persisted decision. The report selects the same linked row IDs.
Consumer-side rejection reasons include
`recommendation_session_provenance_missing`,
`latest_session_provenance_missing`, `recommendation_session_mismatch`, and
`recommendation_candidate_provenance_mismatch`.

`optimize-model` also writes `state/optimize-model-inventory.json` (schema 3).
It records the exact row inventory and status, policy contract, target
fingerprint, benchmark session ID/start, and llama.cpp build. Every result row
is stamped with `target_fingerprint`. Candidate reconstruction requires exact
inventory/result IDs, `run_config_id`, `workload_id`, model, variant, model
path, session, target fingerprint, and build linkage; stale or mixed rows are
not silently admitted. Each `result_path` is relative to the results root and
uses `runs/<id>.json`. Earlier inventory schemas remain compatibility input
only; they do not authorize historical `prefill`/`kv-fill` rows as current target
evidence. A target row for a placement that was not promoted, or for a slower
retry that was no longer needed, is `not-applicable`; its observed baseline
remains in the full-curve inventory but the baseline-only group is not a winner
candidate. By contrast, `planned`, `skipped`, or missing evidence for a
promoted target remains an incomplete-coverage result.

`compare-models` also writes `results/decisions/layer2-campaign-inventory.json` and
`results/decisions/layer2-policy-input.json`. The first records the shallow session and every
linked deep session; the second is the explicit policy input passed to
`report`. Neither artifact authorizes latest-session reconstruction.

`fit_status` is only llama.cpp's fit-params projection:
`success`, `not_fit`, or `unknown`.
`fit_status_source` records `llama.cpp` or `not-observed`.
It is never rewritten into a measured failure class.
`fit_observation_delta` compares that projection with the actual load/run,
for example `projected_not_fit_but_observed_success`; observed execution
remains authoritative.

## Two clocks

calibr deliberately keeps two clocks separate:

| Clock | Source | Measures |
|---|---|---|
| Server | llama-server `timings` and `prompt_progress` | Cold prompt processing and token generation inside llama.cpp |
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

Schema v16 uses a two-phase diagnostic sequence for non-multimodal
dense/context `load-curves` and `exhaustive` sweeps. A model paired with an
`mmproj` is outside this initial protocol.

The configured capacity-cost phase gives each eligible configured context an
independent llama-server lifecycle and empty slot. It sends an exact raw
2,048-token prompt through the completion endpoint, without chat-template
construction, then requests exactly 128 decode tokens. A valid control must
satisfy every condition:

```text
ok = true
workload_mode = capacity-control
workload_target_tokens = 2048
workload_reused_tokens = 0
prompt_n = 2048
eval_n = 128
configured_context_tokens is finite and positive
cuda_buffer_headroom_mib is finite
```

Controls run in ascending configured-context order. calibr selects the highest
valid control with `cuda_buffer_headroom_mib >= 0` and retains the first valid
control with negative headroom. It skips larger configured contexts in that
`capacity_sweep_id` lane after the beyond-budget observation. Shared memory,
`measurement_confidence`, relative performance, percentage thresholds, and
interpolation do not participate in edge selection.

The resident-context phase is explicit. The default configured-capacity pass
stops after classifying the shallow 2,048-prompt-token and 128-decode-token
controls. If the user requests long-context depth validation, calibr loads the
selected edge of each evaluated lane once and republishes the same report with
the new rows. It builds one
deterministic raw-token master prefix, erases the slot before the first
checkpoint, and sends ascending literal prefixes through the same slot. Later
checkpoints do not erase the slot, so llama-server can reuse the resident
prefix. Every checkpoint requests exactly 128 decode tokens, recorded as
`workload_eval_target_tokens`, and records segment prompt
timing plus cumulative prompt time. A failed checkpoint stops higher
checkpoints; calibr does not reload midway and mix lifecycle provenance.

A raw request is successful only when an explicit llama.cpp completion marker
is observed and final non-progress timings prove both:

```text
cache_n + prompt_n = submitted raw prompt tokens
predicted_n = workload_eval_target_tokens = 128
```

A clean partial EOF is a failed request. The erased first checkpoint may retry.
A later checkpoint does not retry on the retained slot because the failed
request may already have committed prompt work; retrying would understate the
segment and cumulative prompt cost.
A stored resident curve is reusable only as a complete lane. If any checkpoint
is missing from cache, calibr reruns every checkpoint in that lane through one
new lifecycle instead of combining stored and fresh segments.

```text
selected capacity control
  -> server ready
  -> optional warm-up
  -> KV erase
  -> first raw-prefix checkpoint + recorded decode budget
  -> extend the same resident prefix + recorded decode budget
  -> repeat through the bounded checkpoint list
```

Configured checkpoints are absolute token counts. calibr keeps the values that
fit the selected context's usable budget, deduplicates them, and appends the
largest valid target when it is not already present.

Targeted `optimize-model` and `compare-models` validation retains the schema-v15
cold `kv-cache-fill` contract. That request starts from an erased slot, uses the
explicit target and normal configured output length, and can run the nested
8-token `resident_context_response` probe. The nested probe remains advisory;
its eval throughput is not a ranking metric or a sustained-generation claim.

Every streaming request uses `timings_per_token`, `return_progress`,
deterministic sampling, and continuous server-sent event (SSE) draining.
Server-reported timings remain the official throughput source; client callback
time is not substituted for model time. If llama-server cannot erase a slot
where the active protocol requires a cold start, calibr rejects the affected
measurement.

## Model metrics

These values use llama-server's internal clock.

### `prompt_n`

Prompt tokens llama-server reports processing in the measured request. For a
schema-v16 capacity control, it must equal the exact 2,048-token raw prompt.
For a resident-context checkpoint, it describes prompt tokens processed for
that segment rather than the full resident depth; the same value is stored in
`workload_observed_tokens`.

For a cold target `kv-cache-fill`, `prompt_n` remains the observed KV cache
fill depth and the fail-closed coverage signal:

```text
observed depth is sufficient when prompt_n >= minimumObservedTokens
```

`workload_prompt_tokens` remains the prompt size constructed by calibr before
submission. It helps diagnose token-construction error but cannot replace a
missing server `prompt_n`.

### `prompt_ms`

Prompt-processing duration reported by llama-server:

```text
prompt_ms = timings.prompt_ms
```

This is model work, not HTTP overhead. For a capacity control or cold target it
measures construction from an empty slot. For a resident-context checkpoint it
measures only the newly processed segment after cache reuse.
`workload_cumulative_prompt_ms` sums those resident segment durations through
the current checkpoint. `server_prefill_ms` remains readable for historical
rows, but the schema-v15 target and Best-balanced preparation axis use
`prompt_ms` without a legacy fallback.

### `prompt_tps`

Prompt-processing throughput:

```text
prompt_tps = prompt_n / (prompt_ms / 1000)
```

Higher is better. A capacity-control value describes the fixed cold control.
A resident-context value describes the current incremental segment. It
measures KV cache construction, not output generation.

### `server_ttft_ms`

Time through prompt processing and first-token decode:

```text
server_ttft_ms = prompt_ms + predicted_ms at predicted_n = 1
```

This is available only when the installed llama-server build emits a timing
sample for the first decoded token. calibr leaves it null rather than deriving
it from client delivery timestamps. Decode timing samples and final
`prompt_ms` come only from non-`prompt_progress` frames in the measured
request. `prompt_progress` remains useful live telemetry, but cannot supply
official TTFT, TPOT, ITL, or cold prompt timing because llama-server can attach
the preceding request's timing state to those frames.

### `eval_n`

Output tokens reported by llama-server for the measured request:

```text
eval_n = timings.predicted_n
```

This count includes reasoning tokens when the model emits them. Capacity
controls require exactly 128. Resident-context checkpoints must match their
recorded `workload_eval_target_tokens`.

### `eval_ms`

Server time spent generating those output tokens:

```text
eval_ms = timings.predicted_ms
```

It excludes the preceding `prompt_ms`.

### `eval_tps`

Official sustained decode throughput from the measured streaming request:

```text
eval_tps = eval_n / (eval_ms / 1000)
```

This is the primary generation-speed metric used by winner policies. The
schema-v16 capacity control uses 128 output tokens; progressive checkpoints
record their requested decode budget. The separate nested 8-token
resident-context probe remains advisory.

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

### `resident_context_response`

Advisory object nested in a successful cold `kv-cache-fill` row:

```text
resident_context_response = {
  ok,
  output_tokens: 8,
  reused_tokens,
  recomputed_prefix_tokens,
  suffix_tokens,
  prompt_tokens,
  prompt_ms,
  prompt_tps,
  response_latency_ms,
  total_request_ms,
  error
}
```

The request runs immediately after the cold request, before slot erase.
`output_tokens` is the fixed requested output budget, not a statement that an
8-token eval rate is reliable. `ok` records request success and `error` retains
the failure evidence when it is false.

Cache/prompt fields come only from the resident request's final llama.cpp
timings and the cold request's final observed `prompt_n`:

```text
reused_tokens             = resident timings.cache_n
prompt_tokens             = resident timings.prompt_n
recomputed_prefix_tokens  =
  max(0, cold prompt_n - reused_tokens)
suffix_tokens             =
  max(0, reused_tokens + prompt_tokens - cold prompt_n)
prompt_ms                 = resident timings.prompt_ms
prompt_tps                = resident timings.prompt_per_second
```

Here `prompt_tokens` means tokens not served from cache and actually processed
by llama.cpp in the resident request. If a required timing input is missing or
non-finite, the dependent value is `null`; calibr does not estimate it from the
constructed prompt.

`response_latency_ms` is the client-clock interval from submitting the
resident request until the first non-empty reasoning or answer SSE delta.
`total_request_ms` ends when that fixed 8-token stream closes; it is not the
completion time of a generic answer. These values answer how long a follow-up
takes to begin with context already resident and expose the probe envelope.
They do not enter winner eligibility, Pareto axes, ranking, recommendation
text, or launcher selection.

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

## KV cache fill workloads

The baseline row remains the launch payload; a `kv-cache-fill` row is linked
measurement evidence and is not an independent launcher. A baseline candidate
becomes policy-eligible only when every required linked target workload is
present and successful across the complete run-config surface.

Schema-v16 diagnostic rows use two explicit `workload_mode` values:

```text
capacity-control = fixed cold control for one configured context
resident-context = progressive checkpoint at the selected edge
```

Capacity controls use direct raw token arrays. They do not use a chat template
or approximate token construction, so:

```text
workload_target_tokens = 2048
workload_prompt_tokens = 2048
workload_target_error_tokens = 0
workload_eval_target_tokens = 128
workload_start_tokens = 0
```

`configured_context_tokens` records the server capacity being tested.
`capacity_sweep_id` groups controls that share exact model, variant,
placement, and KV profile. `capacity_relation` records
`within-observed-budget`, `beyond-observed-budget`, `unknown`, or `failed`.
After measurement,
`capacity_selection_kind` is one of `lower-control`, `selected-edge`,
`first-beyond-budget`, or `not-selected`.
`capacity_selected_source_id` links every classified control and progressive
checkpoint to the selected edge row. Progressive checkpoints record
`capacity_relation = within-observed-budget`.

Resident checkpoints use one shared raw-token master prefix. Their fields are:

```text
workload_start_tokens          = previous requested checkpoint depth
workload_reused_tokens         = timings.cache_n
workload_observed_tokens       = timings.prompt_n
workload_cumulative_prompt_ms  =
  sum(prompt_ms from the first resident checkpoint through this checkpoint)
```

`workload_reused_tokens` is observed cache reuse, not assumed reuse from the
planned start depth. `workload_observed_tokens` is work processed in the
current request, not total resident depth. When any source timing is missing,
the dependent field is `null`; calibr does not reconstruct it from target
tokens.

The initial absolute checkpoint list is 2,048, 32,768, 65,536, 131,072, and
262,144 tokens. calibr retains configured values within:

```text
workload_target_tokens
  <= configured context - context reserve - generated tokens
```

It deduplicates the list and includes the largest valid target. The first
checkpoint starts cold. Later checkpoints extend the same resident prefix and
therefore report incremental prompt cost. They are not cold-fill estimates at
their absolute depths.

A schema-v15-style cold target without `workload_mode` still uses deterministic
chat-templated text. `workload_prompt_tokens` and
`workload_target_error_tokens` describe that client-side construction. The row
is confirmed only by server `prompt_n`; missing or insufficient observed depth
cannot satisfy required target coverage. Its optional nested
`resident_context_response` remains separate from the schema-v16 progressive
curve.

`optimize-model` accepts one exact model path/variant and one explicit
`kv-cache-fill` target. It measures the complete baseline allocation curve
first, then promotes one target row for every successful positive-eval
non-limited placement and for limited placements selected by policy. Baseline
and target use the same context, placement, and runtime settings. The complete
baseline surface is executed fresh with full telemetry and without adaptive
run-config pruning.

Historical workload kinds `prefill` and `kv-fill` remain readable only for
historical result files. They used different request/cache states. calibr does
not convert them to `kv-cache-fill`, use them for current required coverage,
or place them in a comparable ranking slice.

### Adaptive speed-sweep fields

Ordered dense offload sweeps can stop after passing their measured throughput
peak. MoE allocation candidates run CPU-heavy to GPU-heavy and are not
abandoned by this generic speed rule; their candidate surface is reduced only
by calibrated load-failure evidence. The result that updates the adaptive
state records:

```text
speed_sweep_relation         = first | new_peak | near_peak | below_peak
speed_sweep_best_eval_tps    = best median eval throughput seen in the sweep
speed_sweep_below_peak_count = consecutive confirmed descending points
speed_sweep_stop_triggered   = whether this result stopped the remaining sweep
```

For dense offload, the configured defaults treat a result within 2% of the peak
as a near tie and stop after two consecutive descending points. An adaptive
stop marks unmeasured remaining configs as skipped work, not failures; it can
still make target coverage incomplete and therefore prevent a recommendation.
Full-curve mode disables the stop.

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

### Declared CUDA buffer provenance

Schema v16 parses per-device pre-load free memory and declared buffer sizes
from llama-server stderr:

```text
device_demand_mib =
  model_buffer_mib
  + kv_buffer_mib
  + compute_buffer_mib
  + optional_rs_buffer_mib

cuda_buffer_demand_mib =
  sum(device_demand_mib across participating CUDA devices)

cuda_buffer_headroom_mib =
  min(device_free_mib - device_demand_mib)
```

A participating device is complete only when llama-server emits its pre-load
free-memory line and its model, KV, and compute buffer lines. The
recurrent-state (RS) buffer is included when llama-server emits it and is
otherwise zero. If any participating device is incomplete, both aggregate
fields are `null`.

`cuda_buffer_headroom_mib` is signed. Schema-v16 capacity edge selection uses
the exact boundary `>= 0` for the experimental diagnostic protocol. It does not
use `shared_peak_mib`, `measurement_confidence`, percentages, or interpolated
capacity. Outside that protocol, declared CUDA-buffer headroom is provenance
and does not autonomously change winner eligibility or launcher selection.

### Conditional KV-rescue provenance

`conditional_kind = kv_rescue` identifies a conditional capacity probe.
F16/F16 is the primary control in every scope. `q8_0/q8_0` may appear only as
the linked same-config capacity fallback, except in `exhaustive`, where it is a
separate additional profile and never substitutes for the F16 row.
`conditional_source_id` points to exactly one primary baseline `id` across the
policy input. Either that primary baseline or its identity-matched required
target row must carry direct `load_oom` or `cuda_kv_cache_oom` evidence. Rescue
and source must match model, exact total GGUF parameters, model path, context,
parallelism, and requested GPU layers;
requested `n-cpu-moe` setting must also match when that axis is present;
the source KV profile must rank above the rescue profile. Ambiguous, missing,
unlinked, differently placed, or lower-quality sources do not authorize a
rescue winner. If an eligible f16/bf16 or q8 primary remains available,
Best-balanced excludes Q4. A successful authorized rescue means the requested
context fits with an explicit cache-quality compromise; it is not the
primary/default profile.

## Timeline phases

New telemetry points use these phases:

| Phase | Meaning |
|---|---|
| `cache_reset` | KV slot erase before a cold measurement |
| `kv_cache_fill` | Cold prompt processing in the main measured request |
| `generation` | Main-request output generation before a typed output delta |
| `generation_reasoning` | A non-empty main-request reasoning delta was received |
| `generation_answer` | A non-empty main-request final-answer delta was received |
| `resident_context_response` | Advisory 8-token follow-up against the still-resident context |

Within a canonical row, streamed `event_kind` values are `stream_open`,
`prompt_progress`, `reasoning`, and `answer`. Historical telemetry can retain
`event_kind = prefill`; it is not emitted for schema-v15 rows.

Legacy results can contain `kv_fill`, `throughput`, `latency_prompt`,
`latency_eval`, `latency_reasoning`, and `latency_answer`; the report continues
to display them without reinterpreting them as schema-v15 phases.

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
below the floor are treated as background/counter noise. Reaching or crossing the
floor establishes meaningful shared allocation, not confirmed spill by itself.
When the shared-memory counter is unavailable, the metric is `null`; this is
unknown evidence, not zero allocation. A numeric `0` is retained only when the
counter was observed and no positive delta occurred. Recommendation policies
that require shared evidence cannot treat `null` as the favorable shared class.
For target promotion it is therefore limited, not affirmatively non-limited.
For `moe-cpu` configs, shared allocation can be intentional CPU expert mapping;
it remains diagnostic and does not by itself make the row `stretch` or
`spill-confirmed`. Stronger pressure claims require direct paging,
allocation-failure, or target-workload failure evidence.

For limited-placement target promotion, the same 500 MiB floor is a confidence
gate: a successful baseline at or above it is treated as limited and is not
promoted by the default `off` policy. A row whose existing
`measurement_confidence` is `limited` is also limited for promotion;
conditional Q4 rescue remains conditional and limited. This is intentionally
narrower than an OOM, spill, paging, or safety conclusion. A target workload may
still succeed; the optional policy records that observed result rather than
inferring it from shared memory alone.

The policy values are exact. `off` promotes no limited placement. `fastest`
promotes at most the fastest successful positive-eval limited placement, only
when it is strictly faster than the best successful positive-eval non-limited
baseline. `fastest-with-slower-retry` uses the same boundary and tests one
limited placement at a time until its same-config cold KV cache fill target
succeeds. If no such non-limited baseline exists, `fastest` selects the fastest
limited placement and the retry chain contains every successful positive-eval
limited placement. `all` promotes every successful positive-eval limited
placement, including placements slower than the non-limited anchor. In a
multi-model exhaustive MoE campaign, retry state is independent per exact model
path. These modes do not add generic dense-placement diagnostics to
`exhaustive`.

### Absolute shared-memory provenance

Schema v14 additionally preserves the raw WDDM counter totals that surround the
baseline-adjusted value:

- `shared_baseline_mib` is the system total immediately before llama-server
  starts.
- `shared_model_ready_mib` is the final valid system-total sample retained from
  model loading when the server becomes ready, before benchmark requests begin.
- `shared_total_peak_mib` is the highest raw system total observed during the
  entire run.
- `shared_request_peak_mib` is the highest raw system total observed after
  readiness, including warm-up, prefix fill, and the measured request.

All values are MiB from Windows `GPU Adapter Memory(*)\Shared Usage`, summed
across adapters. They are system-level provenance: other applications can
contribute, and an unavailable counter emits `null`. They do not alter
`shared_peak_mib`, selection, confidence, safety, spill, or winner policy.
For each measured run:

```text
shared_peak_mib =
  max(0, shared_total_peak_mib - shared_baseline_mib)
```

This formula applies when both the baseline and at least one later shared-memory
sample were observed. Without post-baseline coverage, `shared_peak_mib` remains
`null` rather than inferring zero from the baseline alone.

For one canonical diagnostic ladder repetition, every level shares one
llama-server lifecycle. All of those rows retain the same pre-load
`vram_baseline_mib`, `ram_baseline_mib`, and `shared_baseline_mib`, and the same
`shared_model_ready_mib`. Level-specific peaks are still sampled independently
and their deltas use that lifecycle baseline. A reused row emits
`load_ms = null`; it is neither a second load nor a zero-duration load.

Repeated-run result rows independently aggregate each field with the same
median convention used by the other run metrics.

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
Schema v13 records that value but does not convert it into a universal
low-headroom flag or resource-fit band. `resource_fit` is therefore `unknown`
for new rows. `light-fit`, `comfortable`, `loaded`, `max-usage`, and
`stretch` remain readable legacy/reserved values, not currently emitted
classifications. An explicit winner target may still compare
`vram_run_headroom_mib` through an absolute MiB constraint with provenance.

`wddm_vram_saturation` remains a descriptive display ratio. It is not a
decision rule.

### `decode_usability`, `response_usability`, and `usability`

`decode_usability` is the absolute decode-speed band derived from `eval_tps`.
`response_usability` is derived from the best available first-response signal
(`client_ttft_ms` or `prompt_ms`, with historical aliases still readable).
Top-level `usability` follows `decode_usability`; response latency remains a
separate interactivity signal so long-context rows are not globally demoted
merely because cold prompt processing is long.
`resident_context_response.response_latency_ms` is reported separately as
advisory resident-context evidence and does not alter either usability label.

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
invent a response-latency estimate. These bands are diagnostic row labels. The
canonical winner uses the explicit absolute eval floor from its constraint set,
not a second eligibility rule derived from these labels. The selectable
eval-floor profiles reuse the decode-band lower boundaries; `crawl` preserves
the band's exclusive `eval_tps > 0` boundary, and `unusable` remains
diagnostic only.

### `measurement_confidence`

Confidence describes claim scope, not the raw metric value:

```text
reliable = complete row with no explicit claim-scope limitation
unclassified = repeated-run dispersion exists but has no calibrated interpretation
noisy    = legacy value; new rows do not infer it from a percentage threshold
limited  = useful row with constrained claim scope
partial  = incomplete evidence; not winner-eligible
failed   = no measured result for ranking
```

`measurement_confidence` remains a diagnostic claim-scope label. It does not
create a per-model fallback winner and is not a second canonical eligibility
gate. A failed or missing required workload is already ineligible because the
policy requires a successful linked measurement; that fact is independent of
the confidence label.

KV-pressure values likewise remain evidence. `ram-pressure`,
`paging-correlated`, and `expected-oom` do not autonomously veto or demote a
successful candidate. `allocation-failed` describes a failed measurement,
which cannot satisfy a required successful workload.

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
saturated                    = legacy value; not inferred from headroom in schema v14
shared_allocated             = material shared allocation without corroborating pressure
spill_risk                   = dense baseline reached 1024 MiB shared; target validation missing
spill_correlated_degradation = legacy value; not inferred from relative loss in schema v14
moe_shared_ambiguous         = CPU expert mapping and GPU spill are not separable
```

`estimated_cliff_tokens` is available only when comparable clean context points
support an allocation slope. `cliff_degradation_pct` is retained for historical
KV-fill rows, where it compared eval throughput beyond that estimate with the
clean pre-cliff trend:

```text
cliff_degradation_pct = max(0, (expected_eval - measured_eval) / expected_eval) * 100
```

`cliff_degradation_pct` and `eval_spread_pct` are descriptive percentages with
their measured local provenance. Schema v13 does not turn either percentage
into a degradation band, residency state, confidence demotion, or row
recommendation; new rows emit `degradation = unknown`. The other degradation
values remain readable for older result files. `context_growth_confidence` is
`measured` or `unavailable`; `context_growth_source` states which comparable
profile supplied the slope. The next-step cost, headroom, risk, and reason
fields carry the corresponding prediction provenance. Schema-v15 cold
`kv-cache-fill` rows do not enter the historical cliff-degradation derivation
and are not reinterpreted as historical `kv-fill` evidence.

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
- `runtime-read`: disk read during cold prompt processing or generation;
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
kv_eval_drop_pct        = descriptive eval drop versus same-config local baseline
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
gpu-kv + no material shared pressure                         -> gpu-kv
gpu-kv + material shared + direct request paging             -> gpu-cpu-kv
gpu-kv + shared >= 1024 MiB                                  -> gpu-cpu-kv
cpu-kv + low pressure                                        -> cpu-kv
cpu-kv + absolute RAM pressure                               -> cpu-kv
cpu-kv + direct request paging evidence                      -> cpu-disk-kv
allocation failure                                           -> null
```

`kv_pressure` is interpretive and uses local evidence:

```text
low               = no KV-specific pressure signal
ram-pressure      = GPU-KV absolute shared-floor/request evidence or CPU-KV RAM pressure
paging-correlated = CPU-KV + direct request page/disk-read evidence
expected-oom      = legacy value; schema v14 does not infer it from shared/drop
allocation-failed = GPU or host allocation failure
not-measured      = pressure telemetry missing
```

Per-row pressure interpretation:

```text
low               = clean KV state
ram-pressure      = observed pressure evidence
paging-correlated = direct request-phase paging evidence for CPU-KV
expected-oom      = legacy projected capacity label
allocation-failed = failed measurement
not-measured      = pressure evidence unavailable
```

These labels are row assessment and evidence; they are not a second winner
policy. The canonical recommendation evaluates the explicit category,
constraints, complete target workloads, and optional absolute resource
constraints. Shared memory or headroom never vetoes a winner autonomously.

Current diagnostic constants:

```text
shared memory material floor = 500 MiB
GPU-KV shared pressure       = material shared plus direct request page/disk reads,
                               or shared >= 1024 MiB
request Page Reads/sec floor = 128
request Pages Input/sec floor = 512
RAM headroom pressure floor  = 2048 MiB
```

These fields do not replace `model_storage`, `paging_state`, or
`shared_memory_class`. They combine those source signals with KV configuration
and direct allocation/failure evidence. `kv_eval_drop_pct` remains visible but
does not select any pressure label.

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

Schema-v16 declared CUDA-buffer fields and resident checkpoint fields use the
same lower-middle median:

```text
cuda_buffer_demand_mib
cuda_buffer_headroom_mib
workload_start_tokens
workload_reused_tokens
workload_observed_tokens
workload_cumulative_prompt_ms
```

Capacity-control edge evidence is stricter than ordinary aggregation. Every
successful repetition must independently report `prompt_n = 2048`,
`eval_n = 128`, `workload_reused_tokens = 0`, and finite declared CUDA-buffer
headroom. If any repetition violates one of those requirements, the affected
aggregate field is `null`; a lower-middle median cannot hide a mixed-invalid
gate or make it eligible for phase-two edge selection.

Item-level provenance such as `workload_mode`,
`workload_eval_target_tokens`, `configured_context_tokens`,
`capacity_sweep_id`, `capacity_selected_source_id`, `capacity_relation`, and
`capacity_selection_kind` is copied unchanged into the aggregate row.

Each repetition retains its own `resident_context_response`. The aggregate
object takes numeric medians from successful resident probes only. It keeps
`output_tokens = 8`; when no resident probe succeeds, its numeric fields are
`null`.

Aggregate `resident_context_response.ok` is true only when every requested
resident probe succeeded. If one or more fail, `ok` is false and `error`
summarizes the count plus the first cause, while medians from any successful
probes remain available. A resident failure never changes the enclosing cold
row's `ok`, retry policy, eligibility, or ranking.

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
                  readiness | warmup | workload_prepare | kv_cache_fill |
                  kv_fill (legacy) |
                  completion | persistence | telemetry | unknown
cause           = model_missing | unsupported_architecture |
                  unsupported_argument | incompatible_cache_profile |
                  engine_assert | cuda_kv_cache_oom | load_oom |
                  load_process_exit | readiness_timeout | request_timeout |
                  transport_error | invalid_completion | user_cancelled |
                  engine_unavailable | native_telemetry_unavailable |
                  persistence_error | unknown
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
For a canonical `kv-cache-fill` target, an exhausted request timeout or
transport error uses phase `kv_cache_fill` and action `skip_larger_targets`.
The current target remains failed and deeper targets are not attempted; it is
not downgraded to the baseline-only `skip_config_continue` action. Historical
cached-prefix rows retain the legacy `kv_fill` phase label.

Canonical retries reuse the retained llama-server process only when the
measured request is cold/erased. A resident-context checkpoint after the first
does not retry even while that process remains alive, because the failed
request may have mutated the retained slot. If the process exits after the
repetition has already entered the ladder, retrying on a newly loaded process
would also mix lifecycle provenance. The current failure therefore becomes
`action = skip_larger_targets`; before any successful level exists, the first
level may instead restart the process and use the normal retry budget.

`native_telemetry_unavailable` uses phase `telemetry`, action
`abort_benchmark`, and `retryable = false`. It means the mandatory packaged
Windows sampler was missing, timed out, exited, or returned an invalid
response. The affected attempt is not eligible and cannot satisfy required
workload coverage; calibr does not replace the missing sample with zeros,
unavailable-value sentinels, or a second provider. This runtime failure changes
no telemetry field names, units, sampling clocks, aggregation formulas, or
workload construction.

## Compatibility

Metric schema version 16 adds the experimental `capacity-control` and
`resident-context` workload modes. A schema-v16 diagnostic row is comparable
only when its `capacity_sweep_id`, workload mode, configured context, target,
decode envelope, model/variant, placement, and KV profile match the intended
slice. `capacity_relation` and `capacity_selection_kind` preserve classification
and selection provenance. Capacity controls and resident checkpoints are not
interchangeable: the former measure a fixed cold request under configured
capacity, while the latter measure incremental work along one retained prefix.

Metric schema version 15 defines cold `kv-cache-fill` rows, normalized
`prompt_n`/`prompt_ms`/`prompt_tps` and `eval_n`/`eval_ms`/`eval_tps`, and the
nested `resident_context_response` advisory object. It deliberately does not
convert the former workload pair:

| Legacy value or field | Compatibility meaning |
|---|---|
| `workload_kind = prefill` | Historical cold long-prompt workload; not current target evidence |
| `workload_kind = kv-fill` | Historical prepared-prefix/cache-reuse workload; not current target evidence |
| `prefill_target_tokens`, `kv_fill_target_tokens` | Historical per-kind targets; never inferred as `workload_target_tokens` |
| `kv_fill_ms`, `kv_fill_cached_tokens` | Historical preparation/reuse fields; not aliases for cold `prompt_ms` or `resident_context_response` |
| `server_prefill_ms` | Historical prompt-duration field; readable, but no fallback for the schema-v15 Best-balanced preparation axis |

These rows can still be displayed in historical reports, but they remain in
separate comparison slices and cannot satisfy a new required workload.

Metric schema version 14 adds the absolute WDDM shared-memory provenance fields
while preserving the meaning of `shared_peak_mib`. Version 13 adds explicit
run/workload linkage, exact capability provenance, and the canonical
configuration and capability-group decision contracts. It removes the derived
`vram_flag_low_headroom`; numeric headroom remains, and uncalibrated
`resource_fit` is `unknown`. Version 12 adds KV residence/pressure
diagnostics. Version 11 adds page-fault/page-read telemetry for paging
analysis: process page faults, system page reads/pages input, and pagefile
usage. Version 10 replaced the prototype `storage_residency` /
`storage_pressure` labels with `model_storage` and the simplified
`paging_state` taxonomy. Version 9 added the previous prototype paging state.
Version 8 added normal benchmark storage diagnostics and introduced the now
legacy `vram_flag_low_headroom`.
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
