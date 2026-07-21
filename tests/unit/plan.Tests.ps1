# Unit tests for the matching engine module.
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\calibr.ps1"

Describe "Test-CtxAllowedForModel" {
    It "allows any ctx when both caps are 0" {
        Assert-True (Test-CtxAllowedForModel -Ctx 163840 -GlobalCap 0 -PerModelCap 0)
    }
    It "allows ctx equal to the global cap" {
        Assert-True (Test-CtxAllowedForModel -Ctx 262144 -GlobalCap 262144 -PerModelCap 0)
    }
    It "rejects ctx above the global cap" {
        Assert-False (Test-CtxAllowedForModel -Ctx 524288 -GlobalCap 262144 -PerModelCap 0)
    }
    It "rejects ctx above a per-model 128k cap" {
        # The bug case from the user's test: Gemma 4 E2B reports max 128000,
        # so the 131072 candidate must be skipped even though the global cap
        # (262144) allows it.
        Assert-False (Test-CtxAllowedForModel -Ctx 131072 -GlobalCap 262144 -PerModelCap 128000)
    }
    It "allows ctx within both caps" {
        Assert-True (Test-CtxAllowedForModel -Ctx 65536 -GlobalCap 262144 -PerModelCap 128000)
    }
    It "ignores the per-model cap when it is 0 (user-owned model fallback)" {
        Assert-True (Test-CtxAllowedForModel -Ctx 163840 -GlobalCap 262144 -PerModelCap 0)
    }
}

Describe "Planning policy" {
    It "normalizes a context-size CSV once at the boundary" {
        $sizes = @(ConvertTo-ContextSizeList -Value "16384, 32768, nope, 65536")
        Assert-Equal 3 $sizes.Count
        Assert-Equal 16384 $sizes[0]
        Assert-Equal 65536 $sizes[2]
    }

    It "stores preset limits as explicit planner input" {
        $policy = New-PlanningPolicy -MaxContext 131072 -ContextSizes @(16384, 32768)
        Assert-Equal 131072 $policy.max_context
        Assert-Equal 2 $policy.context_sizes.Count
    }

    It "supports asymmetric quality-first KV cache candidates" {
        $standard = Get-ContextCandidateKv -Candidate @{ kv = "q8_0" }
        $compromise = Get-ContextCandidateKv -Candidate @{ kv_k = "q8_0"; kv_v = "q5_1" }
        Assert-Equal "q8_0" $standard.k
        Assert-Equal "q8_0" $standard.v
        Assert-Equal "kv=q8_0" $standard.label
        Assert-Equal "q8_0" $compromise.k
        Assert-Equal "q5_1" $compromise.v
        Assert-Equal "kvk=q8_0_kvv=q5_1" $compromise.label
    }
    It "keeps every default primary context candidate at q8/q8" {
        $default = Get-Content (Join-Path $PSScriptRoot "..\..\config.default.json") -Raw | ConvertFrom-Json
        foreach ($candidate in @($default.context_candidates)) {
            $kv = Get-ContextCandidateKv -Candidate (ConvertTo-Hashtable -obj $candidate)
            Assert-Equal "q8_0" $kv.k
            Assert-Equal "q8_0" $kv.v
        }
        Assert-Equal "q4_0" $default.planning.kv_rescue.kv_k
        Assert-Equal "q4_0" $default.planning.kv_rescue.kv_v
    }

    It "records the compare-models shallow identity without a target workload" {
        $policy = New-PlanningPolicy -BenchmarkScope compare-models `
            -TargetContextTokens 65536 -TargetContextProvenance explicit `
            -TargetParallelism 4 -TargetParallelismProvenance explicit `
            -TargetPrimaryKvProfile f16 -TargetPrimaryKvProfileProvenance explicit
        Assert-Equal 'compare-models' $policy.benchmark_scope
        Assert-Equal 65536 $policy.compare_target.context_tokens
        Assert-Equal 4 $policy.compare_target.parallelism
        Assert-Equal 'f16' $policy.compare_target.primary_kv_profile
        Assert-False $policy.full_placement_curve
    }

    It "applies non-default parallelism and f16 KV after existing candidate args" {
        $item = @{
            row_role = 'candidate'
            extra_args = '--ctx-size 16384 --parallel 1 --cache-type-k q8_0 --cache-type-v q8_0'
        }
        $target = @{
            context_tokens = 65536; context_provenance = 'explicit'
            parallelism = 4; parallelism_provenance = 'explicit'
            primary_kv_profile = 'f16'; primary_kv_profile_provenance = 'explicit'
        }
        [void](Set-CompareModelCandidateContract -Item $item -TargetContract $target `
            -SupportsCacheK $true -SupportsCacheV $true)
        Assert-True $item.extra_args.EndsWith('--ctx-size 65536 --parallel 4 --cache-type-k f16 --cache-type-v f16')
        Assert-Equal 'compare-models' $item.benchmark_scope
        Assert-Equal 4 $item.target_parallelism
        Assert-Equal 'f16' $item.placement_kv_profile
    }
}

Describe "Optimize-model planning contract" {
    function _optimizeTarget {
        return [ordered]@{
            context_tokens = 65536; context_provenance = 'guided-run-explicit'
            parallelism = 1; parallelism_provenance = 'guided-run-explicit'
            workload_kind = 'kv-fill'; target_tokens = 60000
            target_tokens_provenance = 'guided-run-explicit'
            minimum_observed_tokens = 59000
            minimum_observed_tokens_provenance = 'guided-run-explicit'
            primary_kv_profile = 'q8_0'
            primary_kv_profile_provenance = 'guided-run-explicit'
        }
    }

    It "keeps construction and observation targets as separate absolute inputs" {
        $policy = New-PlanningPolicy -BenchmarkScope optimize-model `
            -TargetContextTokens 65536 -TargetContextProvenance explicit `
            -TargetParallelism 1 -TargetParallelismProvenance explicit `
            -TargetWorkloadKind kv-fill -TargetTokens 60000 -TargetTokensProvenance explicit `
            -TargetMinimumObservedTokens 59000 -TargetMinimumObservedTokensProvenance explicit `
            -TargetPrimaryKvProfile q8_0 -TargetPrimaryKvProfileProvenance explicit
        Assert-Equal 60000 $policy.optimize_target.target_tokens
        Assert-Equal 59000 $policy.optimize_target.minimum_observed_tokens
        Assert-True $policy.fresh_execution
        Assert-True $policy.full_placement_curve
    }

    It "rejects a target that consumes the configured reserve or generated-token budget" {
        Assert-Throws {
            New-PlanningPolicy -BenchmarkScope optimize-model `
                -TargetContextTokens 65536 -TargetContextProvenance explicit `
                -TargetParallelism 1 -TargetParallelismProvenance explicit `
                -TargetWorkloadKind kv-fill -TargetTokens 64000 -TargetTokensProvenance explicit `
                -TargetMinimumObservedTokens 63000 -TargetMinimumObservedTokensProvenance explicit `
                -TargetPrimaryKvProfile q8_0 -TargetPrimaryKvProfileProvenance explicit `
                -TargetContextReserveTokens 2048 -TargetGeneratedTokens 256
        } 'cannot exceed 63232'
    }

    It "expands one placement into a linked baseline and exact target pair" {
        $meta = @{ path = 'C:\models\m.gguf'; model = 'M'; variant = 'Q4_K_M'; series = 'S' }
        $rows = @(New-OptimizePlacementItems -Meta $meta -Sweep offload -Level middle `
            -ExtraArgs '--ctx-size 65536 --parallel 1 --gpu-layers 24 --cache-type-k q8_0 --cache-type-v q8_0' `
            -Label 'ctx=65536_ngl_24_kv=q8_0' -TargetContract (_optimizeTarget) `
            -PlacementKvProfile q8_0)
        Assert-Equal 2 $rows.Count
        Assert-Equal $rows[0].run_config_id $rows[1].run_config_id
        Assert-Equal 'baseline' $rows[0].workload_id
        Assert-Equal 'kv-fill:60000' $rows[1].workload_id
        Assert-Equal 'kv-fill' $rows[0].target_workload_kind
        Assert-Equal 'optimize-model' $rows[1].benchmark_scope
    }

    It "selects one exact local GGUF path when model names are shared" {
        $q4 = @{ path = 'C:\models\M-Q4_K_M.gguf'; model = 'M'; variant = 'Q4_K_M' }
        $q8 = @{ path = 'C:\models\M-Q8_0.gguf'; model = 'M'; variant = 'Q8_0' }
        Assert-True (Test-PlanModelSelection -Meta $q8 -ModelRegex '^M$' -ExactModelPath $q8.path)
        Assert-False (Test-PlanModelSelection -Meta $q4 -ModelRegex '^M$' -ExactModelPath $q8.path)
    }
}

Describe "Compare-models exact local path selection" {
    It "parses absolute JSON paths without treating commas or spaces as delimiters" {
        $root = [IO.Path]::GetPathRoot($PSScriptRoot)
        $first = Join-Path (Join-Path $root 'models') 'A, one.gguf'
        $second = Join-Path (Join-Path $root 'models') 'B two.gguf'
        $json = ConvertTo-Json -Compress -InputObject @($first, $second)
        $paths = @(ConvertFrom-ModelPathsJson -Value $json)
        Assert-Equal 2 $paths.Count
        Assert-Equal ([IO.Path]::GetFullPath($first)) $paths[0]
        Assert-Equal ([IO.Path]::GetFullPath($second)) $paths[1]
    }

    It "deduplicates exact paths with the host path comparison semantics" {
        $root = [IO.Path]::GetPathRoot($PSScriptRoot)
        $path = Join-Path (Join-Path $root 'models') 'M.gguf'
        $duplicate = if ([IO.Path]::DirectorySeparatorChar -eq '\') { $path.ToUpperInvariant() } else { $path }
        $json = ConvertTo-Json -Compress -InputObject @($path, $duplicate)
        $paths = @(ConvertFrom-ModelPathsJson -Value $json)
        Assert-Equal 1 $paths.Count
    }

    It "selects only the requested exact files when model names are shared" {
        $root = [IO.Path]::GetPathRoot($PSScriptRoot)
        $q4Path = Join-Path (Join-Path $root 'models') 'M-Q4_K_M.gguf'
        $q8Path = Join-Path (Join-Path $root 'models') 'M-Q8_0.gguf'
        $bf16Path = Join-Path (Join-Path $root 'models') 'M-BF16.gguf'
        $selected = @($q4Path, $q8Path)
        Assert-True (Test-PlanModelSelection -Meta @{ path = $q4Path; model = 'M' } -ExactModelPaths $selected)
        Assert-True (Test-PlanModelSelection -Meta @{ path = $q8Path; model = 'M' } -ExactModelPaths $selected)
        Assert-False (Test-PlanModelSelection -Meta @{ path = $bf16Path; model = 'M' } -ExactModelPaths $selected)
    }

    It "rejects malformed, relative, empty, and mixed exact-path inputs" {
        Assert-Throws { ConvertFrom-ModelPathsJson -Value '"C:\models\M.gguf"' } 'JSON array'
        Assert-Throws { ConvertFrom-ModelPathsJson -Value '[]' } 'at least one'
        Assert-Throws { ConvertFrom-ModelPathsJson -Value '["relative.gguf"]' } 'absolute paths'
        Assert-Throws { ConvertFrom-ModelPathsJson -Value '[1]' } 'non-empty strings'
        Assert-Throws {
            Resolve-PlanExactModelPaths -ExactModelPath 'C:\models\M.gguf' -ExactModelPathsJson '["C:\\models\\N.gguf"]'
        } 'cannot be used together'
    }
}
Describe "Adaptive offload adapter" {
    It "honors the explicit TypeScript calibration opt-out" {
        $old = $env:CALIBR_TS_OFFLOAD_CALIBRATION
        try {
            $env:CALIBR_TS_OFFLOAD_CALIBRATION = '0'
            Assert-Equal $null (Resolve-TsOffloadCalibrationScript)
        } finally {
            if ($null -eq $old) {
                Remove-Item Env:\CALIBR_TS_OFFLOAD_CALIBRATION -ErrorAction SilentlyContinue
            } else {
                $env:CALIBR_TS_OFFLOAD_CALIBRATION = $old
            }
        }
    }

    It "preserves a quoted base argument as one token" {
        $args = @(ConvertTo-OffloadArgumentList '--flash-attn auto --path "C:\model files\x"')
        Assert-Equal 4 $args.Count
        Assert-Equal "C:\model files\x" $args[3]
    }

    It "keeps a documented conservative raw-engine fallback" {
        $layers = @(Get-FallbackOffloadLayers)
        Assert-Equal 5 $layers.Count
        Assert-Equal 20 $layers[0]
        Assert-Equal 36 $layers[4]
    }

    It "persists probe records outside benchmark results" {
        $old = $script:CALIBR_CALIBRATIONS_DIR
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-probe-" + [guid]::NewGuid().ToString("N"))
        try {
            New-Item -ItemType Directory -Path $tmp -Force | Out-Null
            $script:CALIBR_CALIBRATIONS_DIR = $tmp
            Save-OffloadCalibration -CalibrationId "abc123" `
                -Result @{ calibrated = $true; probes = @(@{ requested_layers = 20 }) } `
                -Meta @{ path = "model.gguf"; size_mib = 5000 } `
                -Config @{ llama_server_exe = "llama-server"; hardware = @{ gpu_name = "GPU"; vram_total_mib = 8192; vram_budget_mib = 8006; vram_budget_source = "nvidia_fb_reserved" } } `
                -BaseArgs "--parallel 1" -ContextSize 16384 -KvType "q8_0"
            $record = Get-Content (Join-Path $tmp "abc123.json") -Raw | ConvertFrom-Json
            Assert-Equal "abc123" $record.calibration_id
            Assert-Equal 20 $record.result.probes[0].requested_layers
        } finally {
            $script:CALIBR_CALIBRATIONS_DIR = $old
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "reuses a fresh calibration only when the VRAM baseline still matches" {
        $old = $script:CALIBR_CALIBRATIONS_DIR
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-cache-" + [guid]::NewGuid().ToString("N"))
        try {
            New-Item -ItemType Directory -Path $tmp -Force | Out-Null
            $script:CALIBR_CALIBRATIONS_DIR = $tmp
            $cfg = @{ planning = @{ offload_planning = @{
                cache_max_age_hours = 24
                cache_baseline_tolerance_mib = 128
            } } }
            Save-OffloadCalibration -CalibrationId "cached" `
                -Result @{ calibrated = $true; baseline_vram_mib = 500; verified_fit_layers = 28 } `
                -Meta @{ path = "model.gguf"; size_mib = 5000 } `
                -Config @{ llama_server_exe = "llama-server"; hardware = @{ gpu_name = "GPU"; vram_total_mib = 8192; vram_budget_mib = 8006; vram_budget_source = "nvidia_fb_reserved" } } `
                -BaseArgs "--parallel 1" -ContextSize 16384 -KvType "q8_0"

            $hit = Get-CachedOffloadCalibration -CalibrationId "cached" -Config $cfg -CurrentBaselineMib 520
            $miss = Get-CachedOffloadCalibration -CalibrationId "cached" -Config $cfg -CurrentBaselineMib 900
            Assert-True $hit.cache_hit
            Assert-Equal 28 $hit.verified_fit_layers
            Assert-Equal $null $miss
        } finally {
            $script:CALIBR_CALIBRATIONS_DIR = $old
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Adaptive MoE adapter" {
    It "honors the explicit TypeScript MoE calibration opt-out" {
        $old = $env:CALIBR_TS_MOE_CALIBRATION
        try {
            $env:CALIBR_TS_MOE_CALIBRATION = '0'
            Assert-Equal $null (Resolve-TsMoeCalibrationScript)
        } finally {
            if ($null -eq $old) {
                Remove-Item Env:\CALIBR_TS_MOE_CALIBRATION -ErrorAction SilentlyContinue
            } else {
                $env:CALIBR_TS_MOE_CALIBRATION = $old
            }
        }
    }

    It "keeps a conservative raw-engine fallback" {
        $values = @(Get-FallbackMoeCpuLayers)
        Assert-Equal 5 $values.Count
        Assert-Equal 28 $values[0]
        Assert-Equal 36 $values[4]
    }
}

Describe "Plan workload identity" {
    function _meta {
        return @{
            path = "C:\models\model.gguf"
            model = "Model"
            variant = "Q4_K_M"
            series = "Series"
        }
    }

    It "keeps baseline ids compatible" {
        $item = New-PlanItem -meta (_meta) -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 16384" -label "ctx=16384_kv=q8_0" -idx 1
        Assert-Equal "Model_Q4_K_M__ctx_16384_kv_q8_0" $item.id
        Assert-Equal $item.id $item.run_config_id
        Assert-Equal "baseline" $item.workload_id
        Assert-Equal "baseline" $item.workload_kind
        Assert-Equal "candidate" $item.row_role
    }

    It "marks a vanilla llama.cpp control without tuning arguments" {
        $item = New-PlanItem -meta (_meta) -sweep "context" -level "middle" `
            -extraArgs "" -label "vanilla_llama_cpp" -idx 1 -ControlKind "vanilla"
        Assert-Equal "vanilla" $item.control_kind
        Assert-Equal "raw_control" $item.row_role
        Assert-Equal "" $item.extra_args
    }

    It "marks matched vanilla baselines with a declared target as fair controls" {
        $item = New-PlanItem -meta (_meta) -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 131072 --parallel 1" -label "llama_cpp_matched_ctx=131072_parallel1" `
            -idx 1 -ControlKind "vanilla-matched" `
            -FairControlTargetId "Model_Q4_K_M__ctx_131072_kv_q8_0" `
            -FairControlMatchedDims @('ctx', 'parallel') `
            -FairControlReason "anchor context plus single-slot parallelism"
        Assert-Equal "vanilla-matched" $item.control_kind
        Assert-Equal "fair_control" $item.row_role
        Assert-Equal "--ctx-size 131072 --parallel 1" $item.extra_args
        Assert-Equal "Model_Q4_K_M__ctx_131072_kv_q8_0" $item.fair_control_target_id
        Assert-Equal 2 $item.fair_control_matched_dims.Count
        Assert-Equal "ctx" $item.fair_control_matched_dims[0]
    }

    It "demotes matched vanilla baselines without a declared target to diagnostic" {
        $item = New-PlanItem -meta (_meta) -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 131072 --parallel 1" -label "llama_cpp_matched_ctx=131072_parallel1" `
            -idx 1 -ControlKind "vanilla-matched"
        Assert-Equal "vanilla-matched" $item.control_kind
        Assert-Equal "diagnostic" $item.row_role
    }

    It "links a conditional KV rescue to its same-context primary config" {
        $meta = @{
            path = "C:\models\x.gguf"; model = "X"; variant = "Q4_K_M"; series = "x"
            reasoning_mode = "off"; template_note = $null
            gguf_context_length = 131072; gguf_architecture = "x"
        }
        $primary = New-PlanItem -meta $meta -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 131072 --cache-type-k q8_0 --cache-type-v q5_1" `
            -label "ctx=131072_kvk=q8_0_kvv=q5_1" -idx 1
        $rescue = New-PlanItem -meta $meta -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 131072 --cache-type-k q4_0 --cache-type-v q4_0" `
            -label "ctx=131072_kv=q4_0_rescue" -idx 2 `
            -ConditionalKind "kv_rescue" -ConditionalSourceId $primary.id

        Assert-Equal "kv_rescue" $rescue.conditional_kind
        Assert-Equal $primary.id $rescue.conditional_source_id
        Assert-True ($rescue.extra_args -match '--ctx-size 131072')
    }

    It "makes prefill and KV-fill targets part of config identity" {
        $prefill = New-PlanItem -meta (_meta) -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 65536" -label "ctx=65536_kv=q8_0" -idx 1 `
            -WorkloadKind "prefill" -PrefillTokens 32768
        $kvFill = New-PlanItem -meta (_meta) -sweep "context" -level "middle" `
            -extraArgs "--ctx-size 65536" -label "ctx=65536_kv=q8_0" -idx 1 `
            -WorkloadKind "kv-fill" -KvFillTokens 49152

        Assert-False ($prefill.id -eq $kvFill.id)
        Assert-Equal $prefill.run_config_id $kvFill.run_config_id
        Assert-Equal "prefill:32768" $prefill.workload_id
        Assert-Equal "kv-fill:49152" $kvFill.workload_id
        Assert-True ($prefill.id -match "prefill_32768")
        Assert-True ($kvFill.id -match "kvfill_49152")
        Assert-True ($prefill.label -match "prefill=32768")
        Assert-True ($kvFill.label -match "kvfill=49152")
    }

    It "records adaptive calibration provenance" {
        $calibration = @{
            calibrated = $true
            predicted_fit_layers = 27
            verified_fit_layers = 26
            first_spill_layers = 27
            probe_count = 3
        }
        $item = New-PlanItem -meta (_meta) -sweep "offload" -level "middle" `
            -extraArgs "--gpu-layers 27 --fit off" -label "ngl_27" -idx 1 `
            -Calibration $calibration -CalibrationId "abc123" -FitOffset 1

        Assert-Equal "adaptive-offload" $item.planning_mode
        Assert-Equal "abc123" $item.calibration_id
        Assert-Equal 26 $item.verified_fit_layers
        Assert-Equal 1 $item.fit_offset
    }

    It "records adaptive MoE calibration in n-cpu-moe terms" {
        $calibration = @{
            calibrated = $true
            planning_mode = "adaptive-moe"
            predicted_n_cpu_moe = 24
            verified_n_cpu_moe = 25
            first_spill_n_cpu_moe = 24
            probe_count = 4
        }
        $item = New-PlanItem -meta (_meta) -sweep "moe-cpu" -level "high" `
            -extraArgs "--n-cpu-moe 25 --fit off" -label "ncpumoe_25" -idx 1 `
            -Calibration $calibration -CalibrationId "moe123" -FitOffset 0
        Assert-Equal "adaptive-moe" $item.planning_mode
        Assert-Equal 25 $item.verified_n_cpu_moe
        Assert-Equal 24 $item.first_spill_n_cpu_moe
    }
}

Describe "Workload profile expansion" {
    It "drops targets that would collide with generation reserve" {
        $cfg = @{
            bench = @{ n_predict = 128 }
            planning = @{
                workload_sweeps = @{
                    prefill_micro_tokens = @(512)
                    prefill_ratios = @(0.25, 0.9, 0.99)
                    kv_fill_ratios = @(0.25, 0.9, 0.99)
                    context_reserve_tokens = 512
                }
            }
        }
        $profiles = @(Get-WorkloadProfilesForContext -ContextSize 16384 -Config $cfg -Mode "all")
        Assert-Equal 5 $profiles.Count
        Assert-Equal 512 $profiles[0].prefill_tokens
        Assert-Equal 4096 $profiles[1].prefill_tokens
        Assert-Equal 14745 $profiles[2].prefill_tokens
        Assert-Equal 4096 $profiles[3].kv_fill_tokens
        Assert-Equal 14745 $profiles[4].kv_fill_tokens
    }
}

Exit-WithResults


