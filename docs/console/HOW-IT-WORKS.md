# How calibr works

calibr is a guided TypeScript CLI around llama.cpp. The user starts `calibr`,
chooses policies in one screen, and receives ranked results plus an HTML
report. The implementation still uses durable intermediate artifacts so runs
can resume and be inspected, but those artifacts are not separate user
journeys.

## Runtime ownership

```text
Ink CLI / guided run
        |
        v
TypeScript policy + workflow
        |
        `-- Node `all` / `report` / exact-result `rerun`
             |-- CUDA support gate and explicit unsupported-backend stop
             |-- hardware/config hydration and llama.cpp setup
             |-- local/catalog discovery, planning, and rotation
             |-- campaign scheduling, lifecycle, HTTP/SSE, and telemetry
             `-- cache/results, policy, reports, and live/result views
```

The CLI expresses one `all` operation and the Node workflow owns it end to end:
setup, discovery, planning, catalog intake/retention, ordered campaign
execution, cache reuse, result persistence, adaptive stops, conditional and
dynamic rescues, failure-action pruning, and report publication. It invokes the
Node per-config coordinator only for rows it actually runs. Guided Run
currently supports NVIDIA CUDA builds. Vulkan, Metal, HIP, SYCL, CPU-only, and
uninspectable builds stop explicitly as unsupported before discovery, planning,
or benchmarking; they never select a second workflow implementation.

The Results screen's `r` action is also Node-owned. It reloads the selected
stored row's exact model path, arguments, and workload construction, creates a
fresh benchmark session, and overwrites that row with fresh measurements. It
does not rediscover, replan, run diagnostic expansion, or publish a report.
It also bypasses campaign eligibility, pruning, and rescue expansion: the
selected stored row runs once even when it was originally a conditional rescue
or a non-baseline optimize-model workload.

Doctor and its redacted JSON export run in Node. On Windows x64, the packaged
native helper opens the system Common Item Dialog and keeps a persistent
Win32/PDH sampler process for process, WDDM, paging, and disk counters.
PowerShell has no runtime responsibility and is not a compatibility or backend
fallback.

Full Windows telemetry is an atomic requirement. If the native helper is
missing, times out, exits, or violates its bounded request/response contract,
the active benchmark stops with `native_telemetry_unavailable`; calibr does not
turn that failure into plausible `-1` samples or an eligible result. The Node
workflow does not inherit legacy bridge environment switches, and helper
failure does not change campaign ownership.

## Guided workflow

1. **Resolve setup**
   - select a local `llama-server` or download a compatible official NVIDIA
     CUDA build; auto-fetch never falls back to Vulkan or CPU;
   - detect hardware;
   - choose a local model folder or catalog scope;
   - apply run count, benchmark scope, cleanup, and polling policies;
   - for targeted `optimize-model` and `compare-models` scopes, also choose a
     recommendation category and explicit eval floor;
   - for `optimize-model` and `compare-models`, target setup defaults to
     `Recommended`: select context capacity while calibr fixes `kv-cache-fill`,
     parallelism `1`, and primary KV `f16`; validation depth is derived as
     `min(32000, context capacity - context reserve - generated tokens)`, and
     minimum observed evidence is `max(1, validation depth - 1024)`;
   - switch target setup to `Custom` to edit validation depth, parallelism, and
     primary KV, and minimum observed tokens independently; KV cache fill
     remains the canonical workload;
   - when a custom model selection contains exactly one context, use it as the
     initial target context while keeping that field editable; when it contains
     multiple contexts, require one selected context or another explicit value;
   - use the configured context reserve and generated-token budget when deriving
     validation depth (512 and 128 tokens by default), scaling below 32,000 for
     smaller contexts; keep the result editable and record a manual override as
     explicit provenance; reject a context that leaves no positive validation
     depth after those two budgets;
   - for every local single-model scope, select one exact GGUF path/variant;
     `all local models` remains an unfiltered folder scope. For
     `compare-models`, select a multi-model scope and an optional
     capability-class filter; local custom scope preserves the applied exact
     GGUF selections when reopened and forwards their paths without reducing
     them to model names.
2. **Acquire models**
   - use existing GGUF files, or download catalog entries one at a time;
   - catalog downloads are interleaved with benchmarking. With `cleanup`,
     calibr-owned downloads are removed after their benchmark so peak disk use
     stays close to one active model; `keep-all` accumulates the selected set;
   - a catalog-backed `optimize-model` run forces `keep-all` for its selected
     model so a canonical launcher remains usable;
   - `compare-models` keeps every screened model through its full validation so
     later stages never depend on a model file that rotation already removed.
3. **Index candidates**
   - scan GGUF files;
   - derive lineage/series/model/variant metadata;
   - sum GGUF tensor shapes for the exact total parameter count and record its
     provenance; validated MoE adapters may also emit a separate active
     parameter estimate;
   - pair sibling multimodal projectors.
4. **Expand run configs**
   - add one raw llama.cpp default control per model, excluded from winner
     selection;
   - for context-primary models, add matched vanilla baselines at the largest
     valid calibrated context: ctx-only, ctx+parallel=1, and
     ctx+parallel=1+KV cache type. These isolate why llama.cpp defaults may be
     faster or slower than calibr's fully controlled profile and provide the
     preferred apples-to-apples uplift reference;
   - every scope keeps an `f16/f16` primary context control. `q8_0/q8_0` is a
     conditional same-config capacity fallback after its linked F16 source
     fails with direct load/KV-allocation evidence; `exhaustive` also measures
     q8_0 as a separate profile without replacing the F16 control. `q4_0/q4_0`
     remains a later conditional capacity fallback;
   - when a preset caps the regular context sweep below the model's declared
     maximum context, keep one max-context anchor if it is allowed by the
     global config cap. This keeps the calibrated profile comparable with
     llama.cpp defaults that may choose the model's full context;
   - for MoE models, estimate expert tensor allocation from GGUF metadata and
     load-probe an initial `--n-cpu-moe` allocation anchor;
   - choose mmap/no-mmap empirically from absolute memory evidence, not from
     model class: if model files plus projector exceed available system RAM
     plus driver-usable dedicated VRAM before load, keep mmap enabled;
     otherwise `--no-mmap` may be tried, and a host-allocation load OOM is
     rescued by retrying the same config with mmap;
   - for dense models, estimate an initial GPU-layer position from GGUF tensor
     storage, then run bounded load-only probes against the detected VRAM
     budget;
   - verify the highest non-spilling layer count and expand a GPU-layer sweep
     around that measured cliff;
   - cap contexts at model metadata and selected policy limits;
   - attach either the baseline profile or an explicit `kv-cache-fill` target
     to every measured config. In dense/context `load-curves` and `exhaustive`,
     replace eligible context baselines with the exact schema-v16
     `capacity-control` request;
   - inspect the selected `llama-server --help`, adapt cache types to the
     values exposed by that build, and omit unsupported optional harness flags;
   - in `optimize-model`, plan the complete baseline allocation curve first;
     after baseline evidence is available, promote one cold KV cache fill target
     for every successful positive-eval non-limited placement and under the
     resolved limited-placement policy for limited placements. A promoted
     target keeps the identical context, placement, and runtime settings as its
     already-measured baseline. The nested resident-context probe is advisory
     rather than a second workload. There is no fixed primary-row count;
   - in the shallow `compare-models` phase, preserve the normal adaptive
     baseline GPU/CPU allocation sweep but force target context, parallelism,
     and primary KV on every candidate. This phase adds no target workload and
     performs no model ranking.

The CLI labels this phase `planning & load calibration`. It reports the
current model and each bounded load probe, including the tested GPU-layer or
`n-cpu-moe` allocation, fit outcome, and observed ready-state VRAM. These are
real llama-server loads rather than in-memory plan expansion, so large model
sets can spend substantial time here before token generation begins.
5. **Benchmark**
   - start llama-server and wait for readiness; canonical diagnostic levels
     with one exact launch signature share one server per ladder repetition,
     while baseline and independently gated rows retain their own lifecycle;
   - after a successful raw vanilla context-primary run, inspect the effective
     context and slot count reported by llama-server. If vanilla already loads
     the model's declared max context, baseline mode skips lower regular
     context anchors and keeps `parallel=1` controls only when vanilla actually
     auto-parallelized above one slot;
   - for every non-multimodal dense/context `load-curves` or `exhaustive`
     capacity that can contain the fixed request, start an independent
     lifecycle and measure the same exact raw 2,048-token prompt plus 128-token
     decode control from an empty slot;
   - accept a capacity control for edge selection only when it succeeds,
     reuses zero prompt tokens, reports exact `prompt_n = 2048` and
     `eval_n = 128`, and carries finite signed
     `cuda_buffer_headroom_mib`;
   - select the highest valid control with non-negative declared CUDA-buffer
     headroom, retain the first valid control beyond that budget, and skip
     larger controls in the same lane. Do not use shared memory,
     `measurement_confidence`, percentages, relative speed, or interpolation
     for this selection;
   - stop the default pass after the fixed shallow controls and publish the
     report. The post-run screen explains their limited coverage;
   - only after explicit long-context depth validation, load the selected edge
     once, erase its slot before the first progressive checkpoint, then extend
     one deterministic raw prefix through the configured checkpoints without
     further slot erases. Request the recorded decode budget, record
     prompt/decode metrics at every checkpoint, and republish the same report;
   - keep this experimental two-phase protocol limited to non-multimodal
     dense/context `load-curves` and `exhaustive`; models paired with an
     `mmproj` are excluded and Linux CUDA user acceptance testing is pending;
   - collect TTFT, TPOT, ITL, delivery, VRAM/RAM, process RAM, disk I/O, power,
     temperature, and utilization from the same measured run;
   - force fresh execution, full telemetry, and the complete planned GPU/CPU
     allocation curve
     for `optimize-model`; minimal polling and adaptive run-config pruning are
     rejected for this scope;
   - for `compare-models`, build the shallow shortlist independently inside
     each capability group from target-aligned baselines at the selected eval
     floor, then run a fresh full target validation for each shortlisted model;
   - integrate sampled GPU-board power over the complete run and retain full
     UTC start/end timestamps plus elapsed duration;
   - repeat and aggregate according to metric policy.
6. **Rank and report**
   - build candidate bundles using explicit `run_config_id` and
     `workload_id` linkage;
   - for `optimize-model`, reconstruct candidates only from the expected
     inventory session after checking row IDs, model/variant/path, target
     fingerprint, and llama.cpp build;
   - evaluate configuration recommendations or capability-class model decisions
     with the canonical TypeScript policy;
   - for `compare-models`, capture every inventory-backed local candidate
     bundle before the next deep session, persist the campaign inventory and
     explicit Layer 2 input, then compare the union of local frontiers inside
     each capability class;
   - preserve `no-winner` when constraints, target evidence, or full
     run-config coverage are missing;
   - keep resident-context response latency outside eligibility, ranking, and
     launcher selection;
   - render the decision-first dashboard at `results/current/report-v2.html`
     from the canonical rows, config, launchers,
     and precomputed policy decision. V2 embeds only the result rows linked to
     that session or comparison campaign; repeated run and telemetry blocks
     are omitted from the standalone dashboard;
   - generate `results/current/launchers/recommended.bat` or `recommended.sh` only
     when a configuration policy returns a unique winner. Multiple
     Best-balanced alternatives and all capability-class model decisions
     produce no global launcher;
   - persist the same decision in `results/current/recommendation.json` for Ink;
   - during `compare-models`, write each deep model's local decision to a
     stage-specific internal JSON file without publishing an intermediate
     report, launcher, archive, or canonical recommendation; only the final
     capability-class comparison publishes those artifacts;
   - retain raw result JSON, per-run telemetry, and one command/stderr log per
     run config under `log/`;
   - keep one composite `compare-models-*.log` for the whole campaign. The Ink
     campaign view shows compact progress, elapsed time, measured telemetry, and
     an evidence-based ETA when enough completed configs exist; the full raw log
     remains available for diagnosis;
- expose both the benchmark leaderboard and retained run logs under the
  CLI's `results` menu. The report scoreboard groups successful measured
  candidates by exact model and exact comparable workload slice. It shows
  capability-class or hardware-fit controls only when those recorded
  dimensions divide the candidate set. Raw or matched controls, incomplete
  measurements, and failed attempts use separate sections outside candidate
  ordering. Sorting, filtering, and grouping do not change eligibility,
  policy decisions, or the recommendation.

The raw vanilla control receives only the model/support assets plus unavoidable
benchmark harness arguments for localhost networking and temporary state. It
does not receive calibr's base arguments, context size, cache types, GPU-layer
count, MoE CPU/GPU setting, batch/thread tuning, or `--fit off`. It uses the same
prompt, generation length, request policy, warmup policy, and repeat count as
the optimized configs. This is a product-value control against real llama.cpp
defaults, not an isolated single-flag microbenchmark; the report therefore
shows the launch profile before making claims.

Matched vanilla baselines sit between pure vanilla and calibrated configs. They
remain controls and never become launchers. Their sequence deliberately adds
one constraint at a time so a report can explain gaps like "vanilla is faster
because default KV/cache or auto-parallelism is better for this model", instead
of presenting raw vanilla and calibr as if they were identical profiles. When a
matched baseline is available, the report uses it before raw vanilla for the
percentage uplift claim. Result rows also carry a launch profile: requested
context/cache/offload flags plus effective slot context, parallelism, offloaded
layers, buffer sizes, and Flash Attention state parsed from llama-server logs
when available.

Baseline context planning is vanilla-anchored at runtime. The static plan keeps
safe anchors, but the benchmark loop may prune them after the vanilla probe. If
vanilla already loads the declared max context without failure, lower context
anchors are not useful evidence for "can it run?" and are skipped in baseline
mode. Additional KV ablations belong to explicit advanced/exhaustive scopes, not
to hidden dynamic baseline expansion. If vanilla fails with direct capacity
evidence, rescue becomes a fit search:
calibr keeps the simple q8 context anchors and appends q4 fallbacks at the
declared max context and at half context when those profiles are not already in
the plan. This is intentionally not a RAM/VRAM-derived next-step formula; it is
a predictable "try lower KV, then lower context" fallback.

Adaptive offload probes reuse the TypeScript llama-server lifecycle and
hardware sampler. They force `--fit off`, disable warmup and prompt-cache
retention, wait for stable ready-state memory, then stop without inference.
The generated benchmark configs also use `--fit off`, preventing llama.cpp
from silently changing the allocation that planning selected. If the adapter
or required GGUF metadata is unavailable, the Node planner records and uses
the explicit conservative fallback.

## llama.cpp argument compatibility

llama.cpp's canonical CLI registry lives in
[`common/arg.cpp`](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp),
but calibr does not identify support from a hard-coded build-number table.
The selected executable is the authority: calibr parses its `--help` output,
records option aliases and the allowed K/V cache types, and validates every
generated launch before starting the server. An unsupported required F16
request fails explicitly; it is not silently substituted with q8_0. Optional
harness flags such as
`--cache-ram`, `--slot-save-path`, and `--no-warmup` are emitted only when the
build exposes them. A missing required sweep flag produces an explicit
compatibility failure instead of a misleading readiness timeout.

This runtime capability contract survives backports and custom builds better
than version inference. Git history for `common/arg.cpp` remains useful for
maintainers when adding aliases or understanding a transition.

Shared-memory growth is retained as probe diagnostics but is not a standalone
fit veto: on WDDM, intentional CPU-offloaded model buffers may appear as
shared GPU memory. The load probe uses observed readiness and dedicated VRAM
against the run budget. llama.cpp's fit result is recorded separately as a
projection and never overrides an observed successful load.

Report classification separates observed memory state from predictive context
risk. Observed state comes from the current run's VRAM, shared memory, RAM,
throughput, spread, and failure evidence. Predictive fields such as
`next_context_step_risk` are emitted only when calibr has comparable context
sweep points for the same model/KV/parallel/offload regime. The context-growth
slope uses `run VRAM + shared allocation`, because dedicated VRAM can flatten
after WDDM starts paging while shared memory carries the extra KV/context
allocation.

Successful probe sets are stored separately under
`state/calibrations/<calibration_id>.json`. Benchmark results carry only the
calibration id, fitted boundary, probe count, and candidate offset; probe
records never enter ranking or winner selection.

Guided planning may reuse a successful calibration when the model, mmproj,
llama.cpp executable, GPU budget, allocation flags, context/KV settings, and
planning policy still match. The cached VRAM baseline must also remain within
the configured tolerance and the record must be younger than
`cache_max_age_hours`; otherwise calibr probes again. Results and reports
identify whether planning used fresh probes or a cached calibration.

For MoE, llama.cpp keeps expert weights from the first `N` layers on CPU.
calibr maps that inverse axis to the same monotonic load-time estimator used
for dense GPU layers, then maps the result back to `--n-cpu-moe`. Unlike dense
offload, this load-fit point is not assumed to be the speed optimum: MoE
throughput can be non-monotonic because runtime routing, CPU expert allocation,
and WDDM shared memory interact after load. The actual benchmark therefore
samples both the verified load-fit anchor and the structural CPU-offload anchor,
plus proportional CPU-offload points and the CPU-heavy tail. Winner selection
remains empirical and can prefer a larger `--n-cpu-moe` than the load-fit
minimum.
MoE benchmark candidates run from the CPU-heaviest surviving placement toward
the GPU-heavier load-fit boundary. The generic dense-offload speed early-stop
does not prune this descending MoE curve; observed load failures already remove
the impossible GPU-heavier side before benchmarking.
When diagnostic workloads are enabled, calibr completes the baseline MoE
sweep first, selects the fastest non-limited anchor, then runs its cold KV cache
fill ladder at the same context and placement. The optional
limited-placement policy can additionally choose limited anchors: `off`,
`fastest`, `fastest-with-slower-retry`, or `all`. `fastest` selects at most one
limited anchor and only when it strictly beats the non-limited anchor. Retry
proceeds to one slower limited placement only after the prior exact-config
target workload fails, and stops at that same speed boundary. With no successful
positive-eval non-limited anchor, the fastest mode selects the fastest limited
placement and retry may walk all successful positive-eval limited placements.
`all` includes every such limited placement, even when slower. Retry state is
independent per exact model path. This policy expands MoE diagnostics in
`exhaustive`; it does not create generic dense-placement diagnostics. It
preserves a directly comparable baseline/context and cold-fill curve without
multiplying every MoE allocation candidate by every level.
Large WDDM shared allocations remain visible for MoE, but are not called
confirmed spill from that counter or from llama.cpp's fit projection: CPU
expert mapping can legitimately appear in shared memory. The 500 MiB shared
floor is a confidence/promotion gate, not proof of OOM; direct paging,
allocation failure, or target-workload evidence is required for a stronger
claim.

Cache reuse belongs to the current benchmark campaign even when the underlying
measurement is older. Reused results retain their original
`measurement_session_*` provenance while their `bench_session_*` fields are
stamped with the campaign that consumed them. A standalone `report` uses its
latest-session view; the Guided `all` workflow instead pins report input to the
exact session ID/start it just produced and validated. `optimize-model` also
uses `selection_mode = guided-inventory` and accepts only the exact inventory
session, even when another result has a later timestamp.

The Ink `results` menu also exposes `regenerate report`. This operation applies
the current bundled template to the result, configuration, and policy snapshot
already embedded in `results/current/report-v2.html`. It does not select a
different session, recalculate the recommendation, modify its launcher, start
llama-server, or rerun a benchmark.

The diagnostic report keeps aggregate fields for every retained historical
row, but it does not embed every raw sample from every run. Only the selected
report session retains compact run timelines; those timelines keep the
relevant cold-fill and latency phases, project the display fields, and downsample to
at most 240 regularly spaced samples plus the final sample. Result JSON files
remain complete. Report V2 omits run and telemetry blocks entirely.

Context candidates may define K and V cache types independently. The legacy
single `kv` field remains shorthand for a symmetric pair. The canonical
policy assigns the pair to its most conservative quality bucket and orders
`f16/bf16` before `q8`, with `q4` eligible only as a verified rescue within
the same model.
Winner eligibility resolves `conditional_source_id` globally against a unique
baseline ID and requires identical model, exact total parameters, model path,
context, parallelism, GPU-layer setting, and `n-cpu-moe` setting when
present. An observed `load_oom`/`cuda_kv_cache_oom` on either the primary
baseline or its identity-matched target row authorizes the lower-quality
rescue. A successful eligible f16/bf16 or q8 primary suppresses Q4 from
Best-balanced selection.

## Why internal stages still exist

The stage modules are useful implementation boundaries:

| Internal module | Responsibility | Durable output |
|---|---|---|
| Node discovery | inspect model files and normalize metadata | `state/catalog.json` |
| Node planner | expand models into candidate run configs | `state/plan.json` |
| Node campaign + coordinator | schedule, execute, and measure configs | `results/runs/*.json` |
| Node publisher + result policy | build the report and persist the canonical decision | `results/current/report-v2.html`, `results/current/recommendation.json`; one recommended launcher only for a unique configuration winner |

These boundaries provide resume, cache, auditability, and focused tests. They
do not imply that users should manually run four commands.

## Benchmark request

Metric schema v16 separates two diagnostic questions for non-multimodal
dense/context `load-curves` and `exhaustive`. Models paired with an `mmproj`
remain outside this initial protocol.

Configured capacity-cost asks how the same small workload behaves when only the
configured server context changes. Every context whose usable budget can
contain the request receives an independent llama-server lifecycle, an empty
slot, an exact raw 2,048-token prompt, and exactly 128 decode tokens. Direct
raw tokens remove chat-template and token-target approximation from this
control.

An edge control is valid only when the request succeeds, cache reuse is zero,
`prompt_n` equals 2,048, `eval_n` equals 128, and declared CUDA-buffer
headroom is finite. calibr chooses the highest valid control with
`cuda_buffer_headroom_mib >= 0`, retains the first valid negative-headroom
control, and skips larger capacity controls in that lane. This selection does
not consume WDDM shared memory,
`measurement_confidence`, percentages, relative throughput, or interpolation.

The optional resident-context curve then asks how one prefix behaves as it grows
at that selected edge. The CLI offers this as an explicit post-report action
because it can take substantially longer than the shallow controls. The
follow-up reuses eligible shallow evidence and republishes the same canonical
report; one llama-server lifecycle owns the complete curve:

```text
server ready at selected edge
  -> optional warm-up
  -> KV erase
  -> first raw-prefix checkpoint + recorded decode budget
  -> extend the same resident prefix + recorded decode budget
  -> repeat through the bounded checkpoint list
```

The first checkpoint starts cold. Every later checkpoint uses the same slot and
literal raw-token prefix without an erase. Each row records the previous
checkpoint, observed cache reuse, newly processed prompt tokens, segment
`prompt_ms`, cumulative prompt time, and the recorded decode metrics.
A complete stored curve may be reused as one lane. If even one checkpoint is
missing from cache, calibr reruns the complete lane in one new lifecycle; it
never combines cached and fresh checkpoint segments.
Every row also retains the lifecycle's pre-load resource baseline and
model-ready shared-memory sample. Reused rows record `load_ms = null` rather
than inventing a zero load or rebasing memory after the model is resident.

Schema-v16 rows identify this provenance with `workload_mode`,
`configured_context_tokens`, `capacity_sweep_id`,
`capacity_selected_source_id`, `capacity_relation`,
`capacity_selection_kind`, and `workload_eval_target_tokens`. Progressive rows
add `workload_start_tokens`, `workload_reused_tokens`,
`workload_observed_tokens`, and `workload_cumulative_prompt_ms`.

The raw stream succeeds only after an explicit llama.cpp completion marker and
final non-progress timings prove exact prompt coverage
(`cache_n + prompt_n = submitted prompt tokens`) and the exact 128-token decode.
A clean but partial EOF fails closed.

The erased first checkpoint may use the normal request retry budget. Later
checkpoints never retry a failed request on their retained slot: the server may
already have committed partial prompt work, which would make a retry measure
only the residual segment. The current checkpoint therefore fails closed and
higher checkpoints are skipped. If the process exits after the curve begins,
calibr likewise does not insert a newly loaded server midway.

The configured absolute checkpoints default to 2,048, 32,768, 65,536, 131,072,
and 262,144 tokens. calibr bounds and deduplicates them against the selected
edge's usable token budget, then includes the largest valid target. See
[METRICS.md](../reference/METRICS.md).

On Windows, the WDDM sampler keeps both the existing baseline-adjusted shared
memory growth and raw system totals before server start, at server readiness,
and at whole-run/request peaks. The raw totals make pre-existing and
model-ready shared usage inspectable; they remain provenance only because the
counter is system-wide and includes other applications.

Separately, the coordinator parses llama-server's per-device CUDA allocation
contract. It sums model, KV, compute, and optional recurrent-state buffers
across participating devices. `cuda_buffer_headroom_mib` is the minimum signed
per-device free-minus-demand value. Both demand and headroom remain `null` when
a participating device lacks its free, model, KV, or compute line. This log
contract supplies the experimental capacity edge; WDDM shared memory does not.

Schema-v16 capacity controls and progressive checkpoints use raw token arrays,
so `workload_prompt_tokens` equals `workload_target_tokens` and
`workload_target_error_tokens` is zero. `workload_observed_tokens` retains
llama-server `prompt_n`; `workload_reused_tokens` retains `cache_n`.

Targeted scopes retain the cold schema-v15-style `kv-cache-fill` workload
without a `workload_mode`. For those rows, `workload_prompt_tokens` records the
chat-templated prompt calibr constructed. Required coverage still fails closed
when `prompt_n` is missing or below the explicit `minimumObservedTokens`.
Their immediate 8-token `resident_context_response` request remains advisory
and never changes eligibility, ranking, recommendation, or the generated
launcher.

The optional warm-up remains non-streaming. Its local HTTP transport uses the
benchmark's configured request deadline as the authoritative deadline, without
a shorter independent response-header cutoff. Both cold fill and resident
probe use the streaming SSE path.

On Windows x64, the Node coordinator keeps one packaged native sampler process
alive and sends explicit, serialized `system` and `process` requests. The helper
uses Win32 APIs for PID-scoped memory and I/O, and locale-safe PDH resolution
for process virtual bytes, paging, disk, and WDDM shared-memory totals.
Responses must echo the requested PID and kind, keep unrelated fields at `-1`,
and stay within bounded JSON-line limits. A missing, timed-out, crashed, or
malformed helper is permanently disabled for that CLI process and the
benchmark aborts with the structured cause `native_telemetry_unavailable`.
There is no alternate sampler. `nvidia-smi` remains the GPU device/process
source. Making the native provider mandatory changes neither metric names,
units, clocks, workload construction, nor workflow ownership.

Recommendation evidence is stricter than a diagnostic anchor. Every run config
that remains structurally eligible under the selected target must have the
required cold KV cache fill measurement at the requested depth. An anchor-only
curve or an advisory resident-context probe cannot establish that coverage; the
policy returns `no-winner` with
`incomplete_candidate_coverage` instead of treating an unmeasured run config
as inferior.

Guided run exposes this as `benchmark scope`. `baseline` keeps the fast path.
For dense/context sweeps, `baseline + load curves` maps to the fixed
configured capacity controls and one selected-edge resident curve per
evaluated lane.
`exhaustive` uses the same two-phase context protocol and preserves the
complete baseline GPU/CPU allocation curve instead of stopping after the
measured speed peak starts descending. It still does not run a selected
recommendation target on every run config. These three diagnostic scopes
publish measurements and reports with
`not-evaluated / recommendation_not_requested`; they do not ask the user for a
recommendation category or eval floor and do not turn the absence of a target
contract into `invalid_constraints`.

`optimize-model` is the recommendation-complete scope. It selects one exact
model path/variant and one explicit KV cache fill target, then measures the
complete planned GPU/CPU allocation curve as baselines before target promotion. Every
successful positive-eval non-limited placement receives one cold target row;
optional limited placements follow the selected policy. The already-measured
baseline/context row and its target row keep one exact run config. `off` is the
default for `exhaustive` and `compare-models`;
`optimize-model` defaults to `fastest-with-slower-retry`. Missing shared
telemetry, material shared growth, existing limited confidence, and conditional
Q4 rescue prevent a placement from being treated as affirmatively non-limited.
The target carries one absolute token depth and one explicit minimum observed
depth, confirmed by server `prompt_n`.
The run is fresh and requires full telemetry because the policy consumes
target-row RAM, VRAM, shared allocation, cold prompt time, and generation
metrics. `state/optimize-model-inventory.json` schema 3 records row status, session/build
provenance, and the target fingerprint used to reject stale or mixed evidence.
An intentionally unpromoted placement, including an unused slower retry, keeps
its observed baseline but marks its target row `not-applicable`; that
baseline-only group is omitted from winner reconstruction. A promoted target
left planned, skipped, or missing still blocks a recommendation as incomplete
coverage.

Historical `prefill` and `kv-fill` rows remain readable at the raw storage
boundary. They are excluded from the current Ink and report surfaces, are not
rewritten as `kv-cache-fill`, do not satisfy current target coverage, and
are never compared with new rows as if their timings had the same meaning.

`compare-models` is a Guided multi-stage orchestration rather than one Node
workflow call. It first runs a target-aligned shallow `all` campaign. Every
exact model path/variant that reaches the selected eval floor is shortlisted
inside its capability group, then receives a fresh deep `all` campaign in
`optimize-model` mode. The CLI captures each deep session and its local
decision into explicit multi-session policy input, then invokes `report` for
the final capability-class decisions. The Layer 2 policy evaluates those
classes independently and never produces a global launcher.

Guided `compare-models` publishes that input and decision only after the
complete shortlisted campaign is captured. Incomplete shallow capability or
exact-identity evidence, a failed deep workflow, or an unlinked deep session
stops the whole campaign; it does not publish unaffected classes as a partial
Layer 2 result. Group isolation therefore applies to complete policy input, not
to recovery from an interrupted Guided campaign.

When a llama-server build cannot perform an erase required between planned
levels, calibr cannot claim a cold multi-level curve. It fails the affected
measurement explicitly instead of silently carrying resident state into the
next level.

## Memory and fit

Supported Guided Run execution uses NVIDIA CUDA. Windows/NVIDIA uses
system-level dedicated VRAM plus WDDM shared-memory deltas; NVIDIA/Linux
generally fails cleanly on OOM. Doctor can also observe Linux/AMD GTT via
`radeontop`, but that diagnostic capability does not constitute Guided
Run backend support. Per-process VRAM is not claimed when the platform cannot
attribute it reliably.

System RAM pressure and process residency are separate. `ram_used_peak_mib`
describes whole-machine available-RAM movement; process working set/private
bytes and process disk-read counters describe the `llama-server` PID and must
be interpreted with `mmap_mode`.

The recommendation category and constraints are separate inputs. Selectable
eval-floor profiles reuse the decode-usability boundaries: `crawl > 0`,
`slow >= 3`, `chat >= 7`, `fast-chat >= 15`, `coding-agent >= 40`,
and `ultra-fast >= 100` eval tokens/s. `unusable` is not an eligible floor.
Guided Run preselects `chat` for a new targeted session and records it
explicitly. New `optimize-model` sessions also preselect experimental
`best-balanced-config`; users can switch the category before launch. Guided
Run's wizard offers the six categories with a meaningful current scope:
`optimize-model` cycles `best-balanced-config`, `fastest-usable-eval`,
`right-sized`, `best-long-context`, and `lowest-memory-usable-chat`;
`compare-models` uses `best-balanced-model`. `experimental-frontier` is
retained as a result-policy taxonomy but is not offered by the current UI.
An `optimize-model` session resolves to exactly one `model_path`/variant, so
every candidate shares one capability value: its "maximize total GGUF
parameters" objective would be a no-op there and, unlike `right-sized`, it has
no secondary tie-break axis (`winner` is always `null` by policy design; see
`winnerPolicy.ts`'s `CATEGORY_DEFINITIONS.experimental-frontier.claim_gate`).
`fastest-usable-eval` ranks target-eligible candidates by
measured target eval. Experimental
`right-sized` first maximizes capability using total GGUF parameters, then
prefers the better KV profile and measured target eval only between run configs
of the same model. If different models have the same exact total parameter
count, the policy returns `ambiguous_top_candidates` instead of applying those
tie-breaks across models. Experimental `best-balanced-config` first applies the
same target eligibility and absolute constraints, then constructs an exact
Pareto frontier over five target-row axes: maximize eval tokens/s; minimize
the canonical cold-fill `prompt_ms`; minimize attributable VRAM; minimize
`ram_used_peak_mib`; and minimize the shared-allocation class (`<500 MiB`,
`500..1023 MiB`, or `>=1024 MiB`). It has no weights, percentage tolerance,
epsilon, or autonomous headroom veto. A singleton frontier is the winner.
Multiple non-dominated alternatives return
`no-winner / ambiguous_balanced_tradeoff`, remain visible with their absolute
tradeoffs, and generate no launcher. Missing axes or mismatched baseline/target
identity return `no-winner / incomplete_balanced_evidence`.

The Guided `optimize-model` scope accepts one exact model, so its
`right-sized` option uses only the within-model KV and target-eval tie-breaks.
The cross-model capability ordering implemented by that policy is not exposed
as a Guided comparison mode in the current product. `compare-models` instead uses
`best-balanced-model`.

Experimental `best-balanced-model` groups by exact GGUF total-parameter class.
For each exact model path/variant it first keeps the local
`best-balanced-config` frontier, then applies the same Pareto rule to their
union inside the class. One model wins a class only when it owns every final
frontier point; otherwise the report exposes the measured model alternatives.
Exact parameter totals do not rank models within a class. Incomplete local
coverage blocks the class, primary KV identities must agree, and an eligible
f16/bf16 or q8 point suppresses Q4 rescue across that class. The optional class
filter limits output groups but does not replace class grouping. The contract deliberately
emits no global model winner or launcher across classes.

Experimental `best-long-context` ranks target-eligible candidates by their validated run-config context in tokens. Eligibility is the same as `fastest-usable-eval`. Ties on equal context across different models return `ambiguous_top_candidates`; equal context within the same model breaks on the higher measured target eval.

Experimental `lowest-memory-usable-chat` minimizes memory via an exact Pareto frontier over three axes: attributable VRAM, `ram_used_peak_mib`, and shared-allocation class. Eval is a constraint only, not an objective or tie-break. Run-config context must be at least the resolved context floor: an explicit token value, else a named preset, else the configured `recommendation.context_floor_default` resolved against `recommendation.context_floor_presets` (low=8192, medium=16384, high=32768), else no floor at all. `engine/results/contextFloor.ts` is the single resolver. An unresolved floor is a valid, floor-free run -- it is never invented. A singleton frontier wins; multiple non-dominated alternatives return `no-winner / ambiguous_memory_tradeoff`.

Guided Run's wizard surfaces this as a "context floor" row, visible only when the selected category is `lowest-memory-usable-chat` (`GuidedRunView.tsx`, indented under the recommendation/eval-floor rows). It cycles the preset names returned by `contextFloor.ts`'s `contextFloorPresetNames()` (never a hardcoded `low`/`medium`/`high`) plus a `manual` option; landing on `manual` opens the shared `TargetNumberInputView` for an explicit token count rather than a second numeric editor. The row starts on `contextFloorDefaultPresetName()`'s result. `guidedRunReducer.ts`'s `ContextFloorSelection` is a preset-XOR-manual discriminated union (mirroring `LlamaDecisionLike`), so a conflicting preset-plus-manual state is unrepresentable. The selection persists as `session.contextFloorSelection`, the same `onSessionChange` path every sibling wizard field uses.

`experimental-frontier` is a diagnostic category that identifies the largest-capability configuration that technically runs. It accepts `crawl` decode, does not require target workload coverage, and returns `frontier-observed` — never `winner_selected` or a launcher. The claim states the configuration runs technically, not that it is recommended.

VRAM headroom remains evidence and never vetoes a candidate by itself.
Baseline shared-memory growth is allocation evidence; a dense baseline at or
above 1024 MiB receives only a superficial spill-risk warning. Neither state is
autonomous proof of spill, failure, or unsafety. Target-workload behavior,
direct paging, allocation failure, and workload failure carry the stronger
interpretation.

## Configuration

`config/config.default.json` contains the committed schema and complete defaults.
Gitignored `config/config.json` stores only explicit local overrides. At runtime the
engine deep-merges local values over the defaults; CLI and guided-session
choices override the merged view without being persisted. Unsetting a local
key removes that override and restores the default.

The capacity control is fixed at an exact 2,048-token raw prompt and 128 decode
tokens; it is not a configuration knob.
`planning.workload_sweeps.resident_context_checkpoints_tokens` defines the
configurable absolute progressive checkpoint list.
`context_reserve_tokens` bounds each resident target. The measured capacity
protocol fixes decode at 128 tokens. Existing
`kv_cache_fill_micro_tokens` and `kv_cache_fill_ratios` remain available to
workload policies outside the initial dense/context capacity slice. The nested
target-workload resident response remains fixed at 8 output tokens and is not a
ranking knob.

## Main files

```text
console/                Ink CLI screens, entrypoint, and console API
engine/                 Node Guided Run, planning, benchmarks, results, and diagnostics
adapters/process/       Node process boundary
adapters/system/        system opener boundary
adapters/windows/       Windows metrics and dialog adapters
adapters/windows/native/ source for the separate Win32 metrics and dialog executables
config/                 bundled defaults, catalog, presets, and local override location
templates/reports/      modular source and generated template for the current report
scripts/build/          report-template generation and verification
state/                  durable catalog, plan, calibration, and inventory artifacts
cache/                  reusable local cache
results/                run rows, decisions, current reports, and launchers
log/                    action trace plus retained command and stderr logs
```

The Report V2 source is type-checked separately and bundled with esbuild into
one offline HTML template. CSS, JavaScript, and the report-sized brand assets
are inlined, so opening the generated report does not require a local server or
cross-origin file access. The generated template is checked in for the
npm package; edit the modular source, not the generated bundle.

The report exposes per-model diagnostics and, for targeted scopes, a canonical
session recommendation and its linked measured rows. Report layout does not
define ranking or launcher behavior.
