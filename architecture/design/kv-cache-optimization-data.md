# KV cache optimization data

This note collects external KV-cache quantization data that informs calibr's
cache-profile policy. It is not a calibr benchmark result and should not be
treated as a universal quality guarantee.

Source:

- Anbeeld, "KV Cache Quantization Benchmarks for Long Context":
  <https://anbeeld.com/articles/kv-cache-quantization-benchmarks-for-long-context>

Important scope notes from the source:

- Main model/hardware setup: Qwen 3.6 27B on RTX 3090-class hardware.
- The `tok/s` column in the source table is prefill throughput, not generation
  throughput.
- Quality is evaluated with PPL and KL divergence against a high-precision KV
  baseline. calibr does not currently run a language-quality harness, so these
  data are used only as prior evidence for sensible KV-cache presets.

## Interpretation for calibr

The useful product distinction is:

- `bf16/f16`: full-quality reference / raw llama.cpp default territory.
- `q8_0/q8_0`: validation or blame-isolation tier, not an automatic practical
  default. It halves KV memory vs bf16 but still has a measurable tail-quality
  gap.
- `q8_0/q6_0`: strong high-end preset when `q6_0` V cache is available.
- `q8_0/q5_1`: high-end fallback if `q6_0` V is unavailable.
- `q6_0/q5_0`: optional headroom tier between q5 and q8 K.
- `q5_0/q5_0`: normal quality preset when supported and when memory allows it.
- `q5_0/q4_1` or `q5_0/q4_0`: memory-constrained presets.
- `q4_0/q4_0`: aggressive memory saving with visible tail-quality risk.
- Turbo/TCQ rows are external/fork-specific and should remain documented
  research/diagnostic inputs unless the selected llama.cpp build exposes them.

For calibr's current llama.cpp builds, the practical policy is therefore:

```text
default safe-ish KV ladder:
  f16/bf16 -> q8_0/q8_0 -> q8_0/q6_0 -> q8_0/q5_1 -> q6_0/q5_0
  -> q5_0/q5_0 -> q5_0/q4_1 -> q5_0/q4_0 -> q4_0/q4_0
```

Actual supported values must still be detected from the user's llama.cpp build.
Quantized V-cache profiles may also require Flash Attention in llama.cpp; when
that happens, `-fa on` is part of the profile being measured and must be
recorded with the result.

## Local grounding: Gemma E4B control matrix

Local diagnostic run:

- Date: 2026-07-01.
- Model: `gemma-4-E4B-it-Q4_K_M.gguf`.
- llama.cpp build: `llama-b9733-bin-win-cuda-13.3-x64`.
- Hardware: RTX 2070 8 GB class.
- Prompt: short fixed raw completion prompt, `n_predict = 256`, fresh
  `llama-server` process per profile.
- Artifacts:
  `data/diagnostics/gemma-e4b-control-20260701-200636/`.

| Row | Profile | Eval t/s | Approx GPU delta | Read |
|---|---|---:|---:|---|
| A | raw `-m` | 53.28 | 5287 MiB | Raw control |
| B | `-c 126208 -ctk f16 -ctv f16` | 53.18 | 5295 MiB | Explicit vanilla is effectively equivalent for eval |
| C | B + `--parallel 1` | 53.76 | 5229 MiB | Parallel change does not materially affect this short single request |
| F | B + `-fa on` | 53.11 | 5272 MiB | Flash Attention itself is not the slowdown |
| G | `-ctk q8_0 -ctv q8_0` | 48.25 | 4784 MiB | Moderate memory saving, moderate eval loss |
| H | G + `-fa on` | 48.72 | 4786 MiB | Similar to auto; q8/q8 is stable here |
| D | `-ctk q8_0 -ctv q5_1 -fa on` | 29.56 | 4031 MiB | Large memory saving, large eval loss |
| E | D + `--parallel 1` | 27.55 | 4046 MiB | Combined profile remains much slower |

Local interpretation:

- Making the vanilla-like profile explicit did not change eval materially.
- `parallel 1` did not improve this short single-request eval path.
- `q8_0/q8_0` saved roughly 0.5 GiB vs f16/f16 with about 9% eval loss.
- `q8_0/q5_1` saved roughly 1.25 GiB vs f16/f16 but lost about 44-48% eval.
- On this GPU/model/build, `q8_0/q5_1` is not a safe automatic default. It is
  a memory-pressure diagnostic or rescue candidate, not a normal winner preset
  unless the objective explicitly favors memory over speed.

## Local grounding: Gemma E4B full K/V cache sweep

Local diagnostic sweep:

- Date: 2026-07-01.
- Model: `gemma-4-E4B-it-Q4_K_M.gguf`.
- llama.cpp build: `llama-b9733-bin-win-cuda-13.3-x64`.
- Fixed profile: `ctx=126208`, `parallel=1`, `flash-attn=on`.
- Cache types tested: `f16`, `bf16`, `q8_0`, `q5_1`, `q5_0`, `q4_1`,
  `q4_0`.
- Unsupported by this build: `f8`, `q6_0`.
- Full matrix:
  `data/diagnostics/gemma-e4b-kv-sweep-20260701-201735/analysis.md`.

Key local result:

- Symmetric K/V profiles were the fast path on this build/GPU:
  `f16/f16`, `bf16/bf16`, `q8_0/q8_0`, and `q4_0/q4_0`.
- Most mixed K/V profiles clustered around ~30 eval tokens/s regardless of
  memory footprint.
- `q8_0/q8_0` saved about 0.45 GiB vs `f16/f16` with about 13% eval loss.
- `q4_0/q4_0` saved about 0.95 GiB vs `f16/f16` with about 12% eval loss in
  this single-run sweep, but calibr does not measure the language-quality cost.
- Mixed profiles such as `q8_0/q5_1` saved more memory but dropped to roughly
  the same slow mixed-profile path, so they should be rescue/diagnostic
  candidates until repeated on more models/builds.

Operational consequence: do not assume asymmetric K/V is faster or cheaper in
wall-clock terms just because it is more memory-efficient. On this setup, mixed
profiles appear to fall off a kernel/performance fast path.

Follow-up repeat check:

- Artifacts:
  `data/diagnostics/gemma-e4b-kv-key-repeat-20260701-203358/`.
- Repeated rows: `f16/f16`, `bf16/bf16`, `q8_0/q8_0`, `q4_0/q4_0`,
  `q8_0/q5_1`.
- Repetitions: 3 fresh processes per row.

| Profile | Median eval t/s | Eval range | Median GPU delta |
|---|---:|---:|---:|
| `f16/f16` | 54.37 | 53.33-54.37 | 5239 MiB |
| `bf16/bf16` | 51.92 | 50.99-51.92 | 5691 MiB |
| `q8_0/q8_0` | 50.18 | 48.19-50.18 | 4760 MiB |
| `q4_0/q4_0` | 49.92 | 48.83-49.92 | 4254 MiB |
| `q8_0/q5_1` | 30.34 | 29.53-30.34 | 4043 MiB |

The repeat confirms the qualitative result: symmetric quantization profiles
stay near the fast path, while `q8_0/q5_1` remains much slower despite saving
additional memory.

## Preset ladder summarized from the source

| K / V cache | % of bf16 KV | 99.9% precision | calibr read |
|---|---:|---:|---|
| `bf16 / bf16` | 100.0 | 100.00% | Full-quality reference |
| `q8_0 / q8_0` | 53.1 | 94.62% | Validation / blame-isolation tier |
| `q8_0 / q6_0` | 46.9 | 94.33% | Recommended high-end preset when available |
| `q8_0 / q5_1` | 45.3 | 94.21% | Fallback if `q6_0` V is unavailable |
| `q8_0 / q5_0` | 43.8 | 93.69% | Narrow-fit high-end fallback |
| `q6_0 / q5_0` | 37.5 | 93.29% | Optional headroom tier between q5 and q8 K |
| `q5_0 / q5_0` | 34.4 | 93.16% | Normal quality preset |
| `q5_0 / q4_1` | 32.8 | 92.65% | Best default if VRAM-constrained |
| `q5_0 / q4_0` | 31.3 | 91.39% | If `q5_0/q4_1` narrowly misses the fit |
| `q4_0 / q4_0` | 28.1 | 88.87% | Memory saving with visible precision loss |

## Detailed table copied for local analysis

This table is the detailed Q5_K_S 64k-style comparison currently used as a
working reference while calibr develops its own policy. Rows that are not
supported by stock llama.cpp builds must not be offered as executable presets.

| Cache | Size vs bf16 | Mean KLD | Mean precision | 99.9% KLD | 99.9% precision | Tok/s |
|---|---:|---:|---:|---:|---:|---:|
| `bf16` | 100.0% | 0.000375 | 100.00% | 0.023258 | 100.00% | 850.81 |
| `q8_0` | 53.1% | 0.002328 | 99.80% | 0.078709 | 94.61% | 851.11 |
| `q8_0-q6_0` | 46.9% | 0.002499 | 99.79% | 0.081616 | 94.33% | 848.78 |
| `q8_0-q5_1` | 45.3% | 0.002529 | 99.78% | 0.082880 | 94.21% | 828.63 |
| `q8_0-q5_0` | 43.8% | 0.002656 | 99.77% | 0.088486 | 93.69% | 847.33 |
| `q8_0-q4_1` | 42.2% | 0.003080 | 99.73% | 0.099080 | 92.70% | 786.54 |
| `q8_0-q4_0` | 40.6% | 0.003316 | 99.71% | 0.104680 | 92.18% | 849.37 |
| `q6_0` | 40.6% | 0.002614 | 99.78% | 0.090800 | 93.47% | 845.96 |
| `q8_0-turbo4` | 39.5% | 0.003561 | 99.68% | 0.103041 | 92.33% | 838.90 |
| `q6_0-q5_1` | 39.1% | 0.002781 | 99.76% | 0.090447 | 93.50% | 846.24 |
| `q5_1` | 37.5% | 0.002911 | 99.75% | 0.098354 | 92.77% | 841.65 |
| `q6_0-q5_0` | 37.5% | 0.002820 | 99.76% | 0.092682 | 93.29% | 846.86 |
| `q8_0-turbo3_tcq` | 36.7% | 0.005090 | 99.53% | 0.149387 | 88.15% | 817.57 |
| `q6_0-q4_1` | 35.9% | 0.003312 | 99.71% | 0.104582 | 92.19% | 848.42 |
| `q5_0` | 34.4% | 0.003206 | 99.72% | 0.099073 | 92.70% | 849.79 |
| `q5_1-q4_1` | 34.4% | 0.003380 | 99.70% | 0.095011 | 93.08% | 846.27 |
| `q6_0-q4_0` | 34.4% | 0.003288 | 99.71% | 0.111566 | 91.55% | 848.24 |
| `q6_0-turbo4` | 33.2% | 0.003748 | 99.66% | 0.107377 | 91.93% | 837.77 |
| `q5_0-q4_1` | 32.8% | 0.003471 | 99.69% | 0.099618 | 92.65% | 847.59 |
| `q5_1-q4_0` | 32.8% | 0.003626 | 99.68% | 0.108649 | 91.82% | 846.91 |
| `q4_1` | 31.3% | 0.004476 | 99.59% | 0.141813 | 88.82% | 854.33 |
| `q5_0-q4_0` | 31.3% | 0.003581 | 99.68% | 0.113332 | 91.39% | 847.64 |
| `q6_0-turbo3_tcq` | 30.5% | 0.005379 | 99.50% | 0.154680 | 87.68% | 819.23 |
| `q5_0-turbo4` | 30.1% | 0.003812 | 99.66% | 0.112249 | 91.49% | 837.52 |
| `q5_1-turbo3_tcq` | 28.9% | 0.005594 | 99.48% | 0.144591 | 88.57% | 816.05 |
| `q4_0` | 28.1% | 0.004711 | 99.57% | 0.130419 | 89.84% | 855.08 |
| `q5_0-turbo3_tcq` | 27.3% | 0.005471 | 99.49% | 0.158514 | 87.35% | 815.80 |
| `q5_0-turbo3` | 27.0% | 0.007097 | 99.33% | 0.192428 | 84.44% | 837.90 |
| `q4_1-turbo3_tcq` | 25.8% | 0.006184 | 99.42% | 0.174831 | 85.94% | 816.95 |
| `turbo4` | 25.8% | 0.004760 | 99.55% | 0.138370 | 89.13% | 705.32 |
| `q4_0-turbo3_tcq` | 24.2% | 0.006269 | 99.41% | 0.186572 | 84.93% | 821.89 |
| `q4_0-turbo3` | 23.8% | 0.008235 | 99.22% | 0.222154 | 81.96% | 839.29 |
| `q4_0-turbo2_tcq` | 21.1% | 0.015168 | 98.53% | 0.395244 | 68.94% | 826.07 |
| `turbo3_tcq` | 20.3% | 0.007978 | 99.24% | 0.227104 | 81.56% | 795.20 |
| `turbo3` | 19.5% | 0.011181 | 98.93% | 0.296060 | 76.12% | 836.75 |
| `turbo3_tcq-turbo2_tcq` | 17.2% | 0.016386 | 98.41% | 0.437043 | 66.11% | 796.16 |
| `turbo3-turbo2` | 16.4% | 0.023985 | 97.67% | 0.605087 | 55.89% | 831.88 |
| `turbo2_tcq` | 14.1% | 0.023073 | 97.76% | 0.632401 | 54.38% | 807.25 |
| `turbo2` | 13.3% | 0.036230 | 96.48% | 0.903576 | 41.47% | 842.29 |
