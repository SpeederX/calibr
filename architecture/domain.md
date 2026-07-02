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

One measured execution of one run config. In metric schema v5, a run uses one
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
claim/profile. `diagnostic` rows are probes, ablations, prefill/KV-fill stress
rows, or legacy adjacent controls. Controls and diagnostics explain claims but
are not winner-eligible.

### Launch profile

The pair of requested runtime flags and effective values observed from
llama-server logs. Examples: requested context/cache/GPU layers versus effective
slot context, `n_parallel`, slots, offloaded layers, buffers, and Flash
Attention state. Vanilla controls use llama.cpp defaults, so their throughput is
not directly comparable to calibrated configs until the launch profile is shown.

### Control run

A non-winner row used for comparison. `vanilla` is the raw llama.cpp-default
control (`row_role = raw_control`). A matched/fair control constrains llama.cpp
to a declared comparison profile (`row_role = fair_control`). Additional
matched rows used only to attribute a speed gap to context, parallelism,
KV-cache precision, or remaining runtime flags are diagnostics
(`row_role = diagnostic`). Older result files may contain `vanilla-adjacent`;
treat it as diagnostic unless a report explicitly promotes it to a fair
comparison baseline. Controls are never launcher winners.

### Winner

The run config selected for a model under the active policy. Balanced policy
prefers configs without confirmed spill, then compares speed and tie-breakers.
Speed policy chooses raw decode throughput.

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
proof of spill.

### Headroom

`installed VRAM - VRAM peak`.

### VRAM safety budget

Planning heuristic based on installed VRAM, configured safety percentage, and
estimated non-weight overhead. It narrows candidate configs; measured fit and
spill determine actual safety.

### VRAM available for run

`VRAM safety budget - VRAM baseline`. This is the budget calibr uses when
classifying whether a measured run is close to the practical VRAM wall. The
initial pressure threshold is 90% of this value.

### Residency

Memory-regime classification derived from measured VRAM run usage, shared
memory growth, failure state, and workload/offload type. It is not a raw
hardware counter.

Current states:

- **vram-only** — dense/context-only run stayed within dedicated VRAM, below
  the pressure threshold.
- **vram-pressure** — dense/context-only run stayed within dedicated VRAM but
  used at least 90% of `VRAM available for run`.
- **shared-allocated** — shared memory grew above the configured significance
  threshold, but correlated throughput degradation was not confirmed.
- **spill-risk** — shared memory grew above threshold and KV-fill validation is
  missing, so high-context spill is a warning, not a confirmed claim.
- **spill-confirmed** — shared growth and KV-fill throughput degradation are
  correlated across the estimated cliff.
- **mixed-expected** — MoE, CPU expert, or partial-offload run where RAM/shared
  memory is part of the intended strategy.
- **mixed-pressure** — mixed/offload run close to the VRAM run budget.
- **memory-failed** — load or execution failed with a memory-related cause.

### Resource fit

How much the run config loads this machine, independent of model size and
speed:

`light-fit`, `comfortable`, `loaded`, `max-usage`, `stretch`.

The initial numeric anchor uses `VRAM run / VRAM available for run`:

- `< 25%`: `light-fit`
- `25-40%`: `comfortable`
- `40-80%`: `loaded`
- `80-95%`: `max-usage`
- `>= 95%`: `stretch`

Shared-memory pressure can raise the bucket. MoE and explicit offload are
classified as mixed residency first, then resource fit is interpreted as a
mixed CPU/GPU regime rather than dense spill by default.

### Usability

Whether the measured decode speed is practical for the intended use:

- `usable`: `eval_tps >= 7`
- `slow`: `3 <= eval_tps < 7`
- `crawl`: `0 < eval_tps < 3`
- `unusable`: no practical measured response

### Recommendation

Derived verdict from status, usability, degradation, resource fit and
confidence. `right-sized` is a recommendation, not a raw resource-fit bucket.

## Timing vocabulary

### Server clock

llama-server timing fields. Used for prefill, decode throughput, TPOT, ITL, and
server TTFT.

### Client clock

calibr timestamps around HTTP and SSE delivery. Used for headers, stream open,
first delivered reasoning/content, delivery gaps, and end-to-end latency.

Never present a client delivery interval as model generation throughput.
