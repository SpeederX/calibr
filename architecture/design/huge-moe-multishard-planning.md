# Huge MoE and multi-shard planning

Some frontier MoE GGUFs are split across multiple shards and rely on a large
amount of CPU/host memory even when many tensors are routed through CUDA. For
these models, `--no-mmap` can turn a load that succeeds with llama.cpp defaults
into a hard host allocation failure.

Observed example:

- model: `gpt-oss-120b-mxfp4-00001-of-00003.gguf`;
- vanilla llama.cpp load succeeds at the default effective context;
- `ctx=4096`, `--gpu-layers 99`, `--n-cpu-moe 36`, `q8_0/q8_0`, mmap enabled
  also reaches ready state;
- the same family with `--no-mmap` can request a CUDA_Host buffer of roughly
  61 GiB and fail before the server becomes ready.

## Policy

For MoE models whose GGUF path matches a multi-shard name such as
`*-00001-of-00003.gguf`, the planner removes `--no-mmap` from the default
benchmark base args for both load calibration and planned benchmark rows.

This policy is intentionally narrow:

- ordinary dense and single-file models keep the project default;
- the emitted run config still records the effective args, so reports remain
  auditable;
- vanilla remains a capacity probe, not a comparable optimized workload;
- `--gpu-layers 99` is not globally disabled, because it can be valid at lower
  context or with mmap enabled.

If a forced-GPU profile fails with direct fit or allocation evidence, the
runtime can abandon heavier targets or try a simpler rescue target. If llama.cpp
crashes with a `GGML_ASSERT`, the failure is classified as `engine_assert` and
only that exact profile is abandoned; it is not treated as OOM or spill
evidence.
