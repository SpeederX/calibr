# Unit tests for the matching engine module.
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\calibr.ps1"

Describe "Get-Median" {
    It "returns the single value for N = 1" {
        Assert-Equal 42 (Get-Median -values @(42))
    }
    It "returns the middle element for odd N" {
        # Sorted: 7, 10, 12 -> middle = 10
        Assert-Equal 10 (Get-Median -values @(12, 7, 10))
    }
    It "returns the lower of two middles for even N (no averaging)" {
        # Sorted: 1, 2, 3, 4 -> lower middle = 2 (not 2.5)
        Assert-Equal 2 (Get-Median -values @(3, 1, 4, 2))
    }
    It "returns null for empty input" {
        Assert-Equal $null (Get-Median -values @())
    }
    It "returns null for null input" {
        Assert-Equal $null (Get-Median -values $null)
    }
    It "filters nulls and computes median over the remainder" {
        # After filtering nulls: 5, 10, 15 -> middle = 10
        Assert-Equal 10 (Get-Median -values @(5, $null, 15, $null, 10))
    }
    It "returns null when every value is null" {
        Assert-Equal $null (Get-Median -values @($null, $null, $null))
    }
    It "handles float values" {
        # Sorted: 1.1, 2.2, 3.3 -> middle = 2.2
        Assert-Equal 2.2 (Get-Median -values @(3.3, 1.1, 2.2))
    }
}

Describe "Update-AdaptiveSpeedSweepState" {
    It "tracks a new peak and stops after two meaningful descending points" {
        $state = $null
        $a = Update-AdaptiveSpeedSweepState -State $state -EvalTps 10 -ConfigId "a"
        $state = $a.state
        $b = Update-AdaptiveSpeedSweepState -State $state -EvalTps 15 -ConfigId "b"
        $state = $b.state
        $c = Update-AdaptiveSpeedSweepState -State $state -EvalTps 13 -ConfigId "c"
        $state = $c.state
        $d = Update-AdaptiveSpeedSweepState -State $state -EvalTps 11 -ConfigId "d"

        Assert-False $a.should_stop
        Assert-Equal "new_peak" $b.relation
        Assert-False $c.should_stop
        Assert-True $d.should_stop
        Assert-Equal 15 $d.state.best_eval_tps
        Assert-Equal "b" $d.state.best_config_id
    }

    It "treats a near tie as noise and resets the descending sequence" {
        $state = (Update-AdaptiveSpeedSweepState -State $null -EvalTps 100 -ConfigId "peak").state
        $state = (Update-AdaptiveSpeedSweepState -State $state -EvalTps 95 -ConfigId "down").state
        $near = Update-AdaptiveSpeedSweepState -State $state -EvalTps 99 -ConfigId "near"

        Assert-Equal "near_peak" $near.relation
        Assert-Equal 0 $near.state.below_peak_count
        $after = Update-AdaptiveSpeedSweepState -State $near.state -EvalTps 94 -ConfigId "down2"
        Assert-False $after.should_stop
    }
}

Describe "Test-KvRescueEligibility" {
    It "enables rescue only for direct capacity failures" {
        Assert-True (Test-KvRescueEligibility -Result @{
            ok = $false
            failure = @{ cause = "load_oom"; phase = "load"; evidence = "OOM"; action = "abandon_heavier" }
        })
        Assert-True (Test-KvRescueEligibility -Result @{
            ok = $false
            failure = @{ cause = "cuda_kv_cache_oom"; phase = "context_init"; evidence = "failed to allocate buffer for kv cache"; action = "reduce_kv_cache_or_context" }
        })
        Assert-False (Test-KvRescueEligibility -Result @{
            ok = $false
            failure = @{ cause = "request_timeout"; phase = "completion"; evidence = "timeout"; action = "skip_larger_targets" }
        })
        Assert-False (Test-KvRescueEligibility -Result @{ ok = $true })
    }
}

Describe "Update-OptimizeKvRescueEligibility" {
    It "keeps one placement rescue source and activates it from a target KV allocation failure" {
        $eligibility = @{}
        $sources = @{ cfg = 'primary-baseline' }
        $baseline = [pscustomobject]@{
            benchmark_scope = 'optimize-model'; conditional_kind = $null
            run_config_id = 'cfg'; id = 'primary-baseline'; workload_kind = 'baseline'
        }
        $target = [pscustomobject]@{
            benchmark_scope = 'optimize-model'; conditional_kind = $null
            run_config_id = 'cfg'; id = 'primary-target'; workload_kind = 'kv-fill'
        }

        Update-OptimizeKvRescueEligibility -Item $baseline -Result @{ ok = $true } `
            -ConditionalEligibility $eligibility -PrimarySourceIds $sources | Out-Null
        Assert-False $eligibility['primary-baseline']
        Update-OptimizeKvRescueEligibility -Item $target -Result @{
            ok = $false
            failure = @{ cause = 'cuda_kv_cache_oom'; phase = 'context_init'; evidence = 'OOM'; action = 'reduce_kv_cache_or_context' }
        } -ConditionalEligibility $eligibility -PrimarySourceIds $sources | Out-Null
        Assert-True $eligibility['primary-baseline']
    }
}

Describe "Optimize-model session inventory" {
    function _inventoryRows {
        $common = @{
            benchmark_scope = 'optimize-model'; model = 'M'; variant = 'Q4_K_M'
            model_path = 'C:\models\m.gguf'; sweep = 'offload'; placement_kv_profile = 'q8_0'
            extra_args = '--ctx-size 65536 --parallel 1 --gpu-layers 24 --cache-type-k q8_0 --cache-type-v q8_0'
            target_context_tokens = 65536; target_context_provenance = 'guided-run-explicit'
            target_parallelism = 1; target_parallelism_provenance = 'guided-run-explicit'
            target_workload_kind = 'kv-fill'; target_tokens = 60000
            target_tokens_provenance = 'guided-run-explicit'
            target_minimum_observed_tokens = 59000
            target_minimum_observed_tokens_provenance = 'guided-run-explicit'
            target_primary_kv_profile = 'q8_0'
            target_primary_kv_profile_provenance = 'guided-run-explicit'
            conditional_kind = $null; conditional_source_id = $null
        }
        return @(
            [pscustomobject]($common + @{ id = 'base'; run_config_id = 'cfg'; workload_id = 'baseline'; workload_kind = 'baseline' }),
            [pscustomobject]($common + @{ id = 'target'; run_config_id = 'cfg'; workload_id = 'kv-fill:60000'; workload_kind = 'kv-fill' })
        )
    }

    It "records complete pair coverage and builds a same-session winner input" {
        $oldData = $script:CALIBR_DATA_DIR
        $oldResults = $script:CALIBR_RESULTS_DIR
        $oldInventory = $script:CALIBR_OPTIMIZE_MODEL_INVENTORY
        $oldCategory = $script:RecommendationCategory
        $oldFloor = $script:EvalFloorProfile
        $oldSession = $script:BENCH_SESSION_ID
        $oldStarted = $script:BENCH_SESSION_STARTED_AT
        $oldLlamaVersion = $script:LLAMA_SERVER_VERSION
        $tmp = Join-Path ([IO.Path]::GetTempPath()) "calibr-optimize-inventory-$([Guid]::NewGuid().ToString('N'))"
        try {
            $script:CALIBR_DATA_DIR = $tmp
            $script:CALIBR_RESULTS_DIR = Join-Path $tmp 'results'
            $script:CALIBR_OPTIMIZE_MODEL_INVENTORY = Join-Path $tmp 'optimize-model-inventory.json'
            New-Item -ItemType Directory -Path $script:CALIBR_RESULTS_DIR -Force | Out-Null
            $script:RecommendationCategory = 'right-sized'
            $script:EvalFloorProfile = 'chat'
            $script:BENCH_SESSION_ID = 'session-1'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-14T10:00:00.000Z'
            $script:LLAMA_SERVER_VERSION = 'b9999'
            # Invoke-Bench converts plan.json rows to hashtables before
            # initializing the inventory; keep this test on the same shape.
            $rows = ConvertTo-Hashtable -obj ((@(_inventoryRows) | ConvertTo-Json -Depth 10) | ConvertFrom-Json)
            Assert-True ($rows[0] -is [hashtable])
            Initialize-OptimizeModelInventory -Items $rows | Out-Null
            foreach ($id in @('base', 'target')) {
                $workloadId = if ($id -eq 'base') { 'baseline' } else { 'kv-fill:60000' }
                $result = [pscustomobject][ordered]@{
                    id = $id; run_config_id = 'cfg'; workload_id = $workloadId
                    model = 'M'; variant = 'Q4_K_M'; ok = $true; eval_tps = 10
                    model_path = 'C:\models\m.gguf'
                    gguf_total_parameter_count = 12000000000
                    gguf_total_parameter_count_source = 'gguf-tensor-shapes'
                    bench_session_id = 'session-1'
                    bench_session_started_at = '2026-07-14T10:00:00.000Z'
                    llama_server_version = 'b9999'
                }
                $item = @($rows | Where-Object { $_.id -eq $id })[0]
                $result = Add-OptimizeModelContractToResult -Item $item -Result $result
                $result | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 (Join-Path $script:CALIBR_RESULTS_DIR "$id.json")
                Set-OptimizeModelInventoryStatus -Id $id -Status observed
            }
            $saved = Get-Content $script:CALIBR_OPTIMIZE_MODEL_INVENTORY -Raw | ConvertFrom-Json
            Assert-Equal 2 $saved.summary.observed
            Assert-Equal 'kv-fill:60000' $saved.policy_contract.constraints.rankingWorkloadId
            Assert-Equal 59000 $saved.policy_contract.constraints.requiredWorkloads[0].minimumObservedTokens
            # Neither -ContextFloor nor -ContextFloorTokens was set (both
            # default to "unset" in calibr.ps1), so this resolves
            # config.recommendation.context_floor_default ("medium" ->
            # 16384 in the shipped config.default.json) through the real TS
            # bridge -- an end-to-end proof, not a mock.
            Assert-Equal 16384 $saved.policy_contract.constraints.contextFloorTokens
            Assert-Equal 'preset:medium' $saved.policy_contract.constraints.contextFloorProvenance
            $input = Get-OptimizeModelGuidedWinnerPolicyInput -ExpectedBenchSessionId 'session-1'
            Assert-Equal 1 $input.candidates.Count
            Assert-Equal 'cfg' $input.candidates[0].runConfigId
            Assert-Equal 'right-sized' $input.category
            Assert-Equal $saved.target_fingerprint $input.candidates[0].baseline.target_fingerprint
            Assert-Equal 'b9999' $saved.llama_server_version

            Set-OptimizeModelInventoryStatus -Id target -Status skipped -Reason 'propagated placement stop'
            $partial = Get-OptimizeModelGuidedWinnerPolicyInput -ExpectedBenchSessionId 'session-1'
            Assert-Equal 'observed' $partial.candidates[0].inventoryStatusByWorkload.baseline
            Assert-Equal 'skipped' $partial.candidates[0].inventoryStatusByWorkload.'kv-fill:60000'
            Assert-Equal $null $partial.candidates[0].workloads.'kv-fill:60000'
            Set-OptimizeModelInventoryStatus -Id target -Status observed

            $targetPath = Join-Path $script:CALIBR_RESULTS_DIR 'target.json'
            $targetJson = Get-Content $targetPath -Raw
            Remove-Item -LiteralPath $targetPath -Force
            $missing = Get-OptimizeModelGuidedWinnerPolicyInput -ExpectedBenchSessionId 'session-1'
            Assert-Equal 'missing' $missing.candidates[0].inventoryStatusByWorkload.'kv-fill:60000'
            Assert-Equal $null $missing.candidates[0].workloads.'kv-fill:60000'
            $targetJson | Out-File -Encoding utf8 $targetPath

            $tampered = Get-Content $targetPath -Raw | ConvertFrom-Json
            $tampered.target_tokens = 59999
            $tampered | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $targetPath
            Assert-Throws {
                Get-OptimizeModelGuidedWinnerPolicyInput -ExpectedBenchSessionId 'session-1' | Out-Null
            } 'target fingerprint'
        } finally {
            $script:CALIBR_DATA_DIR = $oldData
            $script:CALIBR_RESULTS_DIR = $oldResults
            $script:CALIBR_OPTIMIZE_MODEL_INVENTORY = $oldInventory
            $script:RecommendationCategory = $oldCategory
            $script:EvalFloorProfile = $oldFloor
            $script:BENCH_SESSION_ID = $oldSession
            $script:BENCH_SESSION_STARTED_AT = $oldStarted
            $script:LLAMA_SERVER_VERSION = $oldLlamaVersion
            $script:OPTIMIZE_MODEL_INVENTORY = $null
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "resolves an explicit -ContextFloor preset or -ContextFloorTokens override, and rejects supplying both" {
        $oldData = $script:CALIBR_DATA_DIR
        $oldInventory = $script:CALIBR_OPTIMIZE_MODEL_INVENTORY
        $oldCategory = $script:RecommendationCategory
        $oldFloor = $script:EvalFloorProfile
        $oldSession = $script:BENCH_SESSION_ID
        $oldStarted = $script:BENCH_SESSION_STARTED_AT
        $oldContextFloor = $script:ContextFloor
        $oldContextFloorTokens = $script:ContextFloorTokens
        $tmp = Join-Path ([IO.Path]::GetTempPath()) "calibr-optimize-inventory-floor-$([Guid]::NewGuid().ToString('N'))"
        try {
            $script:CALIBR_DATA_DIR = $tmp
            $script:CALIBR_OPTIMIZE_MODEL_INVENTORY = Join-Path $tmp 'optimize-model-inventory.json'
            New-Item -ItemType Directory -Path $tmp -Force | Out-Null
            $script:RecommendationCategory = 'lowest-memory-usable-chat'
            $script:EvalFloorProfile = 'chat'
            $script:BENCH_SESSION_ID = 'session-floor'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-25T10:00:00.000Z'
            $rows = ConvertTo-Hashtable -obj ((@(_inventoryRows) | ConvertTo-Json -Depth 10) | ConvertFrom-Json)

            $script:ContextFloor = 'high'
            $script:ContextFloorTokens = 0
            Initialize-OptimizeModelInventory -Items $rows | Out-Null
            $saved = Get-Content $script:CALIBR_OPTIMIZE_MODEL_INVENTORY -Raw | ConvertFrom-Json
            Assert-Equal 32768 $saved.policy_contract.constraints.contextFloorTokens
            Assert-Equal 'preset:high' $saved.policy_contract.constraints.contextFloorProvenance

            $script:ContextFloor = ''
            $script:ContextFloorTokens = 24576
            Initialize-OptimizeModelInventory -Items $rows | Out-Null
            $saved = Get-Content $script:CALIBR_OPTIMIZE_MODEL_INVENTORY -Raw | ConvertFrom-Json
            Assert-Equal 24576 $saved.policy_contract.constraints.contextFloorTokens
            Assert-Equal 'manual' $saved.policy_contract.constraints.contextFloorProvenance

            $script:ContextFloor = 'high'
            $script:ContextFloorTokens = 24576
            Assert-Throws {
                Initialize-OptimizeModelInventory -Items $rows | Out-Null
            } 'not both'
        } finally {
            $script:CALIBR_DATA_DIR = $oldData
            $script:CALIBR_OPTIMIZE_MODEL_INVENTORY = $oldInventory
            $script:RecommendationCategory = $oldCategory
            $script:EvalFloorProfile = $oldFloor
            $script:BENCH_SESSION_ID = $oldSession
            $script:BENCH_SESSION_STARTED_AT = $oldStarted
            $script:ContextFloor = $oldContextFloor
            $script:ContextFloorTokens = $oldContextFloorTokens
            $script:OPTIMIZE_MODEL_INVENTORY = $null
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
Describe "Eval floor profiles" {
    It "maps every selectable usability band to its absolute lower boundary" {
        Assert-Equal 0 (Get-EvalFloorProfileTps -Profile 'crawl')
        Assert-Equal 3 (Get-EvalFloorProfileTps -Profile 'slow')
        Assert-Equal 7 (Get-EvalFloorProfileTps -Profile 'chat')
        Assert-Equal 15 (Get-EvalFloorProfileTps -Profile 'fast-chat')
        Assert-Equal 40 (Get-EvalFloorProfileTps -Profile 'coding-agent')
        Assert-Equal 100 (Get-EvalFloorProfileTps -Profile 'ultra-fast')
        Assert-Throws { Get-EvalFloorProfileTps -Profile 'unusable' | Out-Null } 'Unknown eval floor profile'
    }
}
Describe "Dynamic vanilla-anchored bench planning" {
    It "preserves a compare-models target candidate below vanilla max context" {
        $compare = [pscustomobject]@{
            benchmark_scope = 'compare-models'
            extra_args = '--ctx-size 65536 --parallel 4'
        }
        $regular = [pscustomobject]@{
            benchmark_scope = $null
            extra_args = '--ctx-size 65536'
        }

        Assert-False (Test-CanSkipLowerContextCandidate -Item $compare -ModelMaxContext 131072)
        Assert-True (Test-CanSkipLowerContextCandidate -Item $regular -ModelMaxContext 131072)
    }

    It "builds q5_1 max-context comparisons with flash-attn on" {
        $source = [pscustomobject]@{
            id = "M_Q__ctx_262144_kv_q8_0"
            model = "M"; variant = "Q"; series = "S"; level = "low"; sweep = "context"
            model_path = "x.gguf"; mmproj_path = $null
            reasoning_mode = $null; template_note = $null
            gguf_context_length = 262144; gguf_architecture = "x"
            extra_args = "--ctx-size 262144 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn auto --parallel 1"
            label = "M Q @ ctx=262144_kv=q8_0"
            workload_kind = "baseline"; control_kind = $null
            prefill_target_tokens = 0; kv_fill_target_tokens = 0
        }

        $item = Copy-PlanItemForDynamicContext -Source $source -ContextSize 262144 -KvType "q5_1" -Reason "test"

        Assert-Equal "M_Q__ctx_262144_kv_q5_1" $item.id
        Assert-Equal $item.id $item.run_config_id
        Assert-Equal "baseline" $item.workload_id
        Assert-Equal "M Q @ ctx=262144_kv=q5_1" $item.label
        Assert-True ($item.extra_args -match "--ctx-size 262144")
        Assert-True ($item.extra_args -match "--cache-type-k q5_1")
        Assert-True ($item.extra_args -match "--cache-type-v q5_1")
        Assert-True ($item.extra_args -match "--flash-attn on")
        Assert-True ($item.extra_args -match "--parallel 1")
        Assert-Equal "test" $item.dynamic_plan_reason
    }

    It "increments dynamic model status for hashtables and objects" {
        $filtered = [System.Collections.ArrayList]::new()
        $known = @{}
        $item = [pscustomobject]@{
            id = "dyn"
            model_path = "x.gguf"
        }

        $hashStatus = @{ "x.gguf" = @{ needed = 1 } }
        Assert-True (Add-DynamicPlanItem -Filtered $filtered -ModelStatus $hashStatus -KnownIds $known -Item $item)
        Assert-Equal 2 $hashStatus["x.gguf"]["needed"]

        $filtered = [System.Collections.ArrayList]::new()
        $known = @{}
        $objectStatus = @{ "x.gguf" = [pscustomobject]@{ needed = 1 } }
        Assert-True (Add-DynamicPlanItem -Filtered $filtered -ModelStatus $objectStatus -KnownIds $known -Item $item)
        Assert-Equal 2 $objectStatus["x.gguf"].needed
    }

    It "does not throw when dynamic model status is null-like" {
        Assert-False (Increment-ModelStatusNeeded -Status $null)
        Assert-False (Increment-ModelStatusNeeded -Status @($null))
    }

    It "updates all mutable model-status fields through safe helpers" {
        $hash = @{ skip = 0; done = 0; ok = 0; fail = 0; rotated = $false }
        Assert-True (Increment-ModelStatusField -Status $hash -Name "skip")
        Assert-True (Increment-ModelStatusField -Status $hash -Name "done")
        Assert-True (Increment-ModelStatusField -Status $hash -Name "ok")
        Assert-True (Increment-ModelStatusField -Status $hash -Name "fail")
        Assert-True (Set-ModelStatusField -Status $hash -Name "rotated" -Value $true)
        Assert-Equal 1 $hash.skip
        Assert-Equal 1 $hash.done
        Assert-Equal 1 $hash.ok
        Assert-Equal 1 $hash.fail
        Assert-True $hash.rotated

        $object = [pscustomobject]@{ skip = 0; done = 0; ok = 0; fail = 0; rotated = $false }
        Assert-True (Increment-ModelStatusField -Status $object -Name "skip")
        Assert-True (Set-ModelStatusField -Status $object -Name "rotated" -Value $true)
        Assert-Equal 1 $object.skip
        Assert-True $object.rotated
    }
}

Describe "Resolve-TsBenchRunnerScript" {
    # Path resolution itself is now Resolve-CalibrTsDispatcher's job (see
    # tests/unit/bridge.Tests.ps1); this function's remaining, still-tested
    # contract is just the CALIBR_TS_BENCH opt-out.
    It "honors CALIBR_TS_BENCH=0 as an opt-out" {
        $oldFlag = $env:CALIBR_TS_BENCH
        try {
            $env:CALIBR_TS_BENCH = "0"
            Assert-Equal "" (Resolve-TsBenchRunnerScript)
        } finally {
            $env:CALIBR_TS_BENCH = $oldFlag
        }
    }

    It "delegates the complete HTTP sequence in one TypeScript call" {
        $benchSource = Get-Content (Join-Path $PSScriptRoot "..\..\engine\bench.ps1") -Raw
        Assert-True ($benchSource -match 'warmupMaxTokens\s*=\s*8') "TS sequence should own warmup"
        Assert-False ($benchSource -match 'latencyMaxTokens') "TS sequence should not create a short second request"
        Assert-True ($benchSource -match 'slotId\s*=\s*0') "TS sequence should reset the measured slot"
        Assert-True ($benchSource -match '--slot-save-path') "llama-server should enable slot erase"
        Assert-True ($benchSource -match 'Invoke-TsBenchRequest[\s\S]*-Warmup:\(\[bool\]\$cfg\.bench\.warmup') "PowerShell should invoke one sequence"
        Assert-Equal 1 ([regex]::Matches($benchSource, '\$resp\s*=\s*Invoke-TsBenchRequest').Count) "PowerShell should invoke the TS sequence once"
        Assert-True ($benchSource -match '\$resp\.latency_total_request_ms') "PowerShell should map sequence latency"
    }
}

Describe "TypeScript repeated-run coordinator" {
    $benchSource = Get-Content (Join-Path $PSScriptRoot "..\..\engine\bench.ps1") -Raw

    It "owns the N-run path on CUDA and preserves the PowerShell fallback" {
        Assert-True ($benchSource -match 'function Resolve-TsBenchCoordinatorScript') "coordinator resolver missing"
        Assert-True ($benchSource -match 'function Invoke-TsBenchCoordinator') "coordinator launcher missing"
        Assert-True ($benchSource -match 'Start-TsBridgeProcess -Op "bench\.coordinate"') "coordinator bridge op missing"
        Assert-True ($benchSource -match "gpu_backend_hint -ne 'cuda'") "non-CUDA fallback gate missing"
        Assert-True ($benchSource -match '\$coordinated = Invoke-TsBenchCoordinator') "coordinator should run before PowerShell loop"
        Assert-True ($benchSource -match 'for \(\$i = 0; \$i -lt \$N; \$i\+\+\)') "PowerShell fallback loop should remain"
    }
}

Describe "TypeScript result-core bridge calls" {
    # Path resolution itself (env override -> cli/dist -> sibling dist) is
    # now Resolve-CalibrTsDispatcher's job and is covered by
    # tests/unit/bridge.Tests.ps1. These functions only need to prove they
    # (a) still honor their own area kill-switch and (b) still delegate to
    # the bridge under the "result.<action>" op names the dispatcher expects.
    It "honors CALIBR_TS_RESULT_CORE=0 as an opt-out" {
        $oldFlag = $env:CALIBR_TS_RESULT_CORE
        try {
            $env:CALIBR_TS_RESULT_CORE = "0"
            Assert-Equal $null (Invoke-TsAggregateBenchResult -item $null -cfg $null -runs $null)
            Assert-Equal $null (Invoke-TsFinalizeBenchRun -run $null -stderr "" -cfg $null)
        } finally {
            $env:CALIBR_TS_RESULT_CORE = $oldFlag
        }
    }

    It "delegates stderr parsing and per-run finalization to TypeScript" {
        $benchSource = Get-Content (Join-Path $PSScriptRoot "..\..\engine\bench.ps1") -Raw
        Assert-True ($benchSource -match 'function Invoke-TsFinalizeBenchRun') "TS run finalizer launcher missing"
        Assert-True ($benchSource -match 'Invoke-TsBridge -Op "result\.finalize-run"') "finalize-run bridge op missing"
        Assert-True ($benchSource -match '\$tsFinalizedRun = Invoke-TsFinalizeBenchRun') "run should be finalized through TypeScript"
        Assert-True ($benchSource -match 'if \(\$null -ne \$tsFinalizedRun\)') "PowerShell fallback should remain"
    }

}

Describe "TypeScript server lifecycle" {
    $benchSource = Get-Content (Join-Path $PSScriptRoot "..\..\engine\bench.ps1") -Raw

    It "honors the CALIBR_TS_LIFECYCLE opt-out" {
        # Path resolution itself is now Resolve-CalibrTsDispatcher's job (see
        # tests/unit/bridge.Tests.ps1).
        $oldFlag = $env:CALIBR_TS_LIFECYCLE
        try {
            $env:CALIBR_TS_LIFECYCLE = "0"
            Assert-Equal "" (Resolve-TsServerLifecycleScript)
        } finally {
            $env:CALIBR_TS_LIFECYCLE = $oldFlag
        }
    }

    It "owns server start/readiness/stop while preserving the PowerShell fallback" {
        Assert-True ($benchSource -match 'function Start-TsServerLifecycle') "TS lifecycle launcher missing"
        Assert-True ($benchSource -match 'function Stop-TsServerLifecycle') "TS lifecycle stop missing"
        Assert-True ($benchSource -match 'Start-TsBridgeProcess -Op "server\.lifecycle"') "lifecycle bridge op missing"
        Assert-True ($benchSource -match '\$serverPid = \[int\]\$lifecycle\.server_pid') "real llama-server PID should be used"
        Assert-True ($benchSource -match 'Get-TsServerLifecycleStatus') "PowerShell adapter should consume lifecycle status"
        Assert-True ($benchSource -match '\$psi = New-Object System\.Diagnostics\.ProcessStartInfo') "direct PowerShell spawn fallback should remain"
        Assert-True ($benchSource -match 'CALIBR_TS_LIFECYCLE') "lifecycle opt-out should remain available"
    }
}

Describe "Background bench polling" {
    $benchSource = Get-Content (Join-Path $PSScriptRoot "..\..\engine\bench.ps1") -Raw

    It "keeps the poller best-effort and wired around the synchronous bench POST" {
        Assert-True ($benchSource -match 'function Start-BenchMetricPoller') "Start-BenchMetricPoller missing"
        Assert-True ($benchSource -match 'function Stop-BenchMetricPoller') "Stop-BenchMetricPoller missing"
        Assert-True ($benchSource -match 'function Resolve-TsMetricsPollerScript') "TS metrics poller resolver missing"
        Assert-True ($benchSource -match 'function Start-TsBenchMetricPoller') "TS metrics poller launcher missing"
        Assert-True ($benchSource -match 'Start-TsBridgeProcess -Op "bench\.metrics-poll"') "TS metrics poller bridge op should be wired"
        Assert-True ($benchSource -match '\$tsPoller = Start-TsBenchMetricPoller') "Start-BenchMetricPoller should try TS first"
        Assert-True ($benchSource -match '\$inferencePoller = if \(-not \$MinimalPolling\)') "poller should honor -MinimalPolling"
        Assert-True ($benchSource -match 'finally \{\s*\$pollSamples = @\(Stop-BenchMetricPoller') "poller should stop in a finally block"
        Assert-True ($benchSource -match '\$Poller\.process\.Kill\(\)') "Stop-BenchMetricPoller should terminate TS process pollers"
        Assert-True ($benchSource -match 'process_vram_mib') "process-attributed VRAM sample missing"
        Assert-True ($benchSource -match '\[int\]\$IntervalMs = 150') "POST poller should sample fast runs at 150 ms"
        Assert-True ($benchSource -match 'nvidia-smi 2>\$null') "process VRAM should fall back to parsing standard nvidia-smi output"
        Assert-True ($benchSource -match 'llama-server') "nvidia-smi fallback should only accept llama-server rows"
    }
}

Describe "New-AggregatedBenchResult" {
    # Minimal fixtures: planning item + config + N per-run hashtables.
    # The aggregator is pure, so we hand-roll exactly what Invoke-OneBenchRun
    # would produce on a synthetic context-sweep config.
    function _item {
        return @{
            id = "qwen3.5-9b-q4km__ctx16384_q8"
            run_config_id = "qwen3.5-9b-q4km__ctx16384_q8"
            workload_id = "prefill:8192"
            label = "Qwen3.5-9B Q4_K_M @ ctx=16384 / kv=q8_0"
            model = "Qwen3.5-9B"; variant = "Q4_K_M"; series = "Qwen3.5"; sweep = "context"; level = "high"
            workload_kind = "prefill"; prefill_target_tokens = 8192; kv_fill_target_tokens = 0
            conditional_kind = "kv_rescue"; conditional_source_id = "primary-config"
            model_path = "C:\models\Qwen3.5-9B-Q4_K_M.gguf"
            mmproj_path = $null
            extra_args = "--ctx-size 16384 --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0"
        }
    }
    function _cfg {
        return @{
            hardware = @{ vram_total_mib = 8192 }
            wddm_detection = @{
                shared_delta_confirm_mib  = 500
            }
        }
    }
    function _run([int]$i, [int]$vramPeak, [int]$sharedPeak, [double]$promptTps, [double]$evalTps) {
        return @{
            run_index       = $i
            timestamp       = "2026-05-16T10:00:0$i"
            vram_before_mib = 1200
            vram_peak_mib   = $vramPeak
            vram_baseline_mib = 1200
            vram_baseline_pct = 0.1465
            vram_total_peak_mib = $vramPeak
            vram_process_peak_mib = $vramPeak - 1200
            vram_external_peak_mib = 1200
            shared_peak_mib = $sharedPeak
            load_sec        = 6.5
            ready           = $true
            ok              = $true
            error           = $null
            prompt_n        = 80
            prompt_tps      = $promptTps
            eval_n          = 128
            eval_tps        = $evalTps
            cpu_model_mib   = 0
            cuda_model_mib  = 5200
            kv_cache_mib    = 1024
            compute_cuda_mib = 360
            compute_host_mib = 80
            layers_offloaded = "33/33"
            fit_status      = "success"
            # Extended metrics (defaults make the aggregator happy even
            # when a test doesn't care about these dimensions)
            ttft_sec             = 0.2
            prompt_ms            = 200.0
            ttfr_ms              = 120.0
            e2e_ttft_ms          = 180.0
            total_request_ms     = 3200.0
            latency_total_request_ms = 420.0
            gpu_power_peak_w     = 140.0
            gpu_temp_peak_c      = 65
            gpu_util_avg_pct     = 80
            ram_baseline_mib     = 12000
            ram_used_peak_mib    = 600
            disk_read_peak_mb_s  = 350.0
        }
    }

    It "takes the median of the varying metrics across N=3 runs" {
        $runs = @(
            (_run 0 7000 30  410.0  40.0),
            (_run 1 7200 50  430.0  42.0),   # median sample
            (_run 2 7100 40  420.0  41.0)
        )
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        # Sorted vram_peak: 7000, 7100, 7200 -> 7100
        Assert-Equal 7100  $r.vram_peak_mib
        # Sorted shared_peak: 30, 40, 50 -> 40
        Assert-Equal 40    $r.shared_peak_mib
        # Sorted prompt_tps: 410, 420, 430 -> 420
        Assert-Equal 420.0 $r.prompt_tps
        # Sorted eval_tps: 40, 41, 42 -> 41
        Assert-Equal 41.0  $r.eval_tps
    }
    It "preserves identity fields from `$item and deterministic fields from runs[0]" {
        $runs = @((_run 0 7000 30 410.0 40.0), (_run 1 7200 50 430.0 42.0), (_run 2 7100 40 420.0 41.0))
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal "qwen3.5-9b-q4km__ctx16384_q8" $r.id
        Assert-Equal "Qwen3.5-9B" $r.model
        Assert-Equal "context" $r.sweep
        Assert-Equal "high" $r.level
        Assert-Equal "prefill" $r.workload_kind
        Assert-Equal "qwen3.5-9b-q4km__ctx16384_q8" $r.run_config_id
        Assert-Equal "prefill:8192" $r.workload_id
        Assert-Equal 8192 $r.prefill_target_tokens
        Assert-Equal 0 $r.kv_fill_target_tokens
        Assert-Equal "kv_rescue" $r.conditional_kind
        Assert-Equal "primary-config" $r.conditional_source_id
        Assert-Equal 13 $r.metric_schema_version
        Assert-Equal 80 $r.prompt_n          # runs[0]
        Assert-Equal 128 $r.eval_n           # runs[0]
        Assert-Equal "33/33" $r.layers_offloaded
        Assert-Equal "success" $r.fit_status
        Assert-Equal "llama.cpp" $r.fit_status_source
        Assert-Equal "projected_fit_observed_success" $r.fit_observation_delta
        Assert-Equal 5200 $r.cuda_model_mib  # buffer fields are deterministic
    }
    It "recomputes WDDM diagnostics from median vram and shared peaks" {
        # Median shared_peak = 40 -> below 500 mib confirm threshold
        $runs = @((_run 0 7000 30 410.0 40.0), (_run 1 7200 50 430.0 42.0), (_run 2 7100 40 420.0 41.0))
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal 0.867 $r.wddm_vram_saturation
        Assert-False $r.wddm_flag_shared_pos
    }
    It "flags material WDDM shared allocation without classifying failure" {
        # Median shared_peak = 800 > 500 -> wddm_flag_shared_pos true
        $runs = @((_run 0 7000 600 410.0 40.0), (_run 1 7200 800 430.0 42.0), (_run 2 7100 1000 420.0 41.0))
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal 800 $r.shared_peak_mib
        Assert-True $r.wddm_flag_shared_pos
    }
    It "preserves unavailable shared telemetry as null in the PowerShell fallback" {
        $runs = @((_run 0 7000 0 410.0 40.0), (_run 1 7200 0 430.0 42.0), (_run 2 7100 0 420.0 41.0))
        foreach ($run in $runs) { $run.shared_peak_mib = $null }
        $oldFlag = $env:CALIBR_TS_RESULT_CORE
        try {
            $env:CALIBR_TS_RESULT_CORE = "0"
            $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
            Assert-Equal $null $r.shared_peak_mib
            Assert-False $r.wddm_flag_shared_pos
        } finally {
            $env:CALIBR_TS_RESULT_CORE = $oldFlag
        }
    }
    It "keeps fit projection unknown when llama.cpp does not report fit lines" {
        $safe = _run 0 7000 40 410.0 40.0
        $safe.fit_status = "unknown"
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs @($safe)
        Assert-Equal "unknown" $r.fit_status
        Assert-Equal "not-observed" $r.fit_status_source

        $spill = _run 0 7000 800 410.0 40.0
        $spill.fit_status = "unknown"
        $r2 = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs @($spill)
        Assert-Equal "unknown" $r2.fit_status
        Assert-Equal "not-observed" $r2.fit_status_source
    }
    It "carries the full per-run array in `runs` for audit" {
        $runs = @((_run 0 7000 30 410.0 40.0), (_run 1 7200 50 430.0 42.0), (_run 2 7100 40 420.0 41.0))
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal 3 $r.runs.Count
        Assert-Equal 7000 $r.runs[0].vram_peak_mib
        Assert-Equal 7200 $r.runs[1].vram_peak_mib
        Assert-Equal 7100 $r.runs[2].vram_peak_mib
    }
    It "derives first/repeat eval stats without dropping the first run" {
        $runs = @(
            (_run 0 7000 30 410.0 46.0),
            (_run 1 7200 50 430.0 64.0),
            (_run 2 7100 40 420.0 55.0)
        )
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal 3    $r.run_count
        Assert-Equal 55.0 $r.eval_tps          # median still includes every run
        Assert-Equal 46.0 $r.first_eval_tps
        Assert-Equal 55.0 $r.repeat_eval_tps   # lower median of 55,64
        Assert-Equal 46.0 $r.eval_min_tps
        Assert-Equal 64.0 $r.eval_max_tps
        Assert-Equal 32.7 $r.eval_spread_pct
    }
    It "handles N=1 (median is the single value; runs array has length one)" {
        $runs = @((_run 0 5500 100 380.0 35.0))
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal 5500  $r.vram_peak_mib
        Assert-Equal 100   $r.shared_peak_mib
        Assert-Equal 380.0 $r.prompt_tps
        Assert-Equal 35.0  $r.eval_tps
        Assert-Equal 1 $r.runs.Count
        Assert-Equal 1 $r.run_count
        Assert-Equal 35.0 $r.first_eval_tps
        Assert-Equal $null $r.repeat_eval_tps
        Assert-Equal 0.0 $r.eval_spread_pct
    }
    It "aggregates extended metrics (median for ttft/util, max for power/temp/ram/disk)" {
        # Hand-build runs with distinct values per dimension so the
        # aggregation rule (median vs max) is observable.
        $r1 = _run 0 7000 30 410.0 40.0
        $r1.ttft_sec            = 0.20
        $r1.prompt_ms           = 200.0
        $r1.ttfr_ms             = 100.0
        $r1.e2e_ttft_ms         = 180.0
        $r1.total_request_ms    = 3000.0
        $r1.latency_total_request_ms = 360.0
        $r1.gpu_util_avg_pct    = 60
        $r1.gpu_power_peak_w    = 130.0
        $r1.gpu_temp_peak_c     = 60
        $r1.ram_used_peak_mib   = 500
        $r1.disk_read_peak_mb_s = 200.0
        $r2 = _run 1 7200 50 430.0 42.0
        $r2.ttft_sec            = 0.30   # median
        $r2.prompt_ms           = 300.0  # median
        $r2.ttfr_ms             = 120.0  # median
        $r2.e2e_ttft_ms         = 240.0  # median
        $r2.total_request_ms    = 3200.0 # median
        $r2.latency_total_request_ms = 420.0 # median
        $r2.gpu_util_avg_pct    = 75      # median
        $r2.gpu_power_peak_w    = 180.0  # max
        $r2.gpu_temp_peak_c     = 72     # max
        $r2.ram_used_peak_mib   = 900    # max
        $r2.disk_read_peak_mb_s = 500.0  # max
        $r3 = _run 2 7100 40 420.0 41.0
        $r3.ttft_sec            = 0.40
        $r3.prompt_ms           = 400.0
        $r3.ttfr_ms             = 140.0
        $r3.e2e_ttft_ms         = 280.0
        $r3.total_request_ms    = 3400.0
        $r3.latency_total_request_ms = 460.0
        $r3.gpu_util_avg_pct    = 90
        $r3.gpu_power_peak_w    = 150.0
        $r3.gpu_temp_peak_c     = 65
        $r3.ram_used_peak_mib   = 700
        $r3.disk_read_peak_mb_s = 300.0
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs @($r1, $r2, $r3)
        Assert-Equal 0.3   $r.ttft_sec               "ttft median"
        Assert-Equal 300.0 $r.prompt_ms              "prompt ms median"
        Assert-Equal 120.0 $r.ttfr_ms                "ttfr median"
        Assert-Equal 240.0 $r.e2e_ttft_ms            "e2e ttft median"
        Assert-Equal 3200.0 $r.total_request_ms      "request ms median"
        Assert-Equal 420.0 $r.latency_total_request_ms "latency request ms median"
        Assert-Equal 75    $r.gpu_util_avg_pct        "util median"
        Assert-Equal 180.0 $r.gpu_power_peak_w        "power max"
        Assert-Equal 72    $r.gpu_temp_peak_c         "temp max"
        Assert-Equal 900   $r.ram_used_peak_mib       "ram max"
        Assert-Equal 500.0 $r.disk_read_peak_mb_s     "disk max"
    }
    It "aggregates VRAM baseline and process-attribution fields" {
        $runs = @(
            (_run 0 7000 30 410.0 40.0),
            (_run 1 7200 50 430.0 42.0),
            (_run 2 7100 40 420.0 41.0)
        )
        $r = New-AggregatedBenchResult -item (_item) -cfg (_cfg) -runs $runs
        Assert-Equal 1200   $r.vram_baseline_mib      "baseline MiB"
        Assert-Equal 0.1465 $r.vram_baseline_pct      "baseline pct"
        Assert-Equal 7100   $r.vram_total_peak_mib    "total peak median"
        Assert-Equal 5900   $r.vram_process_peak_mib  "process peak median"
        Assert-Equal 1200   $r.vram_external_peak_mib "external peak median"
    }
}


Describe "Get-FailureReason" {
    It "returns \$null when the result succeeded" {
        $r = Get-FailureReason -result @{ ok = $true }
        Assert-Equal $null $r
    }
    It "returns 'unsupported_architecture' when llama.cpp didn't recognize the model" {
        $r = Get-FailureReason -result @{ ok = $false; unsupported_architecture = "qwen-new"; shared_peak_mib = 0; ready = $false }
        Assert-Equal "unsupported_architecture" $r
    }
    It "does not turn a not_fit projection into a runtime OOM" {
        $r = Get-FailureReason -result @{ ok = $false; fit_status = "not_fit"; shared_peak_mib = 12000; ready = $false; unsupported_architecture = $null }
        Assert-Equal "load_process_exit" $r
    }
    It "returns 'cuda_kv_cache_oom' for CUDA KV cache allocation failures" {
        $errorText = "server did not become ready (exited)`nfailed to initialize the context: failed to allocate buffer for kv cache"
        $r = Get-FailureReason -result @{ ok = $false; error = $errorText; fit_status = "unknown"; shared_peak_mib = 0; ready = $false; unsupported_architecture = $null }
        Assert-Equal "cuda_kv_cache_oom" $r
    }
    It "does not infer overflow from shared allocation alone" {
        $r = Get-FailureReason -result @{ ok = $false; fit_status = "unknown"; shared_peak_mib = 900; ready = $true; unsupported_architecture = $null } -sharedConfirmMib 500
        Assert-Equal "unknown" $r
    }
    It "returns 'load_process_exit' when ready was false with low shared_peak" {
        $r = Get-FailureReason -result @{ ok = $false; fit_status = "success"; shared_peak_mib = 50; ready = $false; unsupported_architecture = $null } -sharedConfirmMib 500
        Assert-Equal "load_process_exit" $r
    }
    It "returns 'unknown' as the catch-all when ok is false but no signal fired" {
        $r = Get-FailureReason -result @{ ok = $false; fit_status = "success"; shared_peak_mib = 50; ready = $true; unsupported_architecture = $null } -sharedConfirmMib 500
        Assert-Equal "unknown" $r
    }
}

Describe "Resolve-RetryExhaustedChoice" {
    It "skips safely when there is no failure object" {
        $orig = $script:NonInteractive
        try {
            $script:NonInteractive = $false
            $choice = Resolve-RetryExhaustedChoice -item @{ label = "x" } -failure $null
            Assert-Equal "skip" $choice
        } finally {
            $script:NonInteractive = $orig
        }
    }

    It "skips exhausted failures in non-interactive mode" {
        $orig = $script:NonInteractive
        try {
            $script:NonInteractive = $true
            $failure = [pscustomobject]@{ retry_exhausted = $true; evidence = "timeout" }
            $choice = Resolve-RetryExhaustedChoice -item @{ label = "x" } -failure $failure
            Assert-Equal "skip" $choice
        } finally {
            $script:NonInteractive = $orig
        }
    }
}

Describe "Select-PlanForBench" {
    It "returns empty when the plan is empty" {
        $r = @(Select-PlanForBench -plan @())
        Assert-Equal 0 $r.Count
    }
    It "returns the single matching entry when no filters are set" {
        $plan = @(@{ model = "Qwen3.5-9B"; level = "high"; id = "T001" })
        $r = @(Select-PlanForBench -plan $plan)
        Assert-Equal 1 $r.Count
        Assert-Equal "Qwen3.5-9B" $r[0].model
    }
    It "applies ModelFilter as a regex match" {
        $plan = @(
            @{ model = "Qwen3.5-9B"; level = "high" }
            @{ model = "Gemma-4-E2B"; level = "low" }
        )
        $r = @(Select-PlanForBench -plan $plan -ModelFilter "Qwen")
        Assert-Equal 1 $r.Count
        Assert-Equal "Qwen3.5-9B" $r[0].model
    }
    It "applies ModelPathFilter as an exact variant selection" {
        $plan = @(
            @{ model = "Qwen3.5-2B"; model_path = "C:\models\Qwen3.5-2B-Q4.gguf"; level = "middle" }
            @{ model = "Qwen3.5-2B"; model_path = "C:\models\Qwen3.5-2B-BF16.gguf"; level = "middle" }
        )
        $r = @(Select-PlanForBench -plan $plan -ModelPathFilter "C:\models\Qwen3.5-2B-BF16.gguf")
        Assert-Equal 1 $r.Count
        Assert-Equal "C:\models\Qwen3.5-2B-BF16.gguf" $r[0].model_path
    }
    It "applies LevelFilter on the model's hardware level" {
        $plan = @(
            @{ model = "Qwen3.5-9B"; level = "high" }
            @{ model = "Gemma-4-E2B"; level = "low" }
        )
        $r = @(Select-PlanForBench -plan $plan -LevelFilter "low")
        Assert-Equal 1 $r.Count
        Assert-Equal "Gemma-4-E2B" $r[0].model
    }
    It "does not return a nested array when the caller wraps the output" {
        $plan = @(
            @{ model = "Qwen3.5-9B"; level = "high"; label = "a" }
            @{ model = "Qwen3.5-4B"; level = "middle"; label = "b" }
        )
        $r = @(Select-PlanForBench -plan $plan -ModelFilter "Qwen3\.5")
        Assert-Equal 2 $r.Count
        Assert-Equal "a" $r[0].label
        Assert-Equal "b" $r[1].label
    }
    It "drops phantom \$null entries from the input (regression: empty-plan ContainsKey crash)" {
        # When $plan is empty in PowerShell, `$plan | Where-Object` actually
        # pipes one $null item through; @() then wraps it to a 1-element
        # array, which downstream then crashed Invoke-Bench's rotation
        # context build with `ContainsKey($null)`. The leading `$_ -and`
        # in Select-PlanForBench filters those nulls back out.
        $r = @(Select-PlanForBench -plan @($null))
        Assert-Equal 0 $r.Count
    }

    It "can restrict selection to explicit dynamic diagnostic ids" {
        $plan = @(
            @{ model = "M"; level = "middle"; id = "base_a"; label = "base a" }
            @{ model = "M"; level = "middle"; id = "diag_a"; label = "diag a" }
            @{ model = "M"; level = "middle"; id = "diag_b"; label = "diag b" }
        )
        $r = @(Select-PlanForBench -plan $plan -IncludeIds @("diag_b", "diag_a"))
        Assert-Equal 2 $r.Count
        Assert-Equal "diag_a" $r[0].id
        Assert-Equal "diag_b" $r[1].id
    }
}


Describe "Invoke-RotationCheck" {
    # Each It manipulates script vars matching CLI-level cleanup flags and
    # $script:CALIBR_DOWNLOADS (so the manifest lookup hits a per-test temp
    # file). Saved here, restored after.
    $script:_origKeep      = $script:KeepDownloads
    $script:_origRetention = $script:DownloadRetention
    $script:_origDlPath    = $script:CALIBR_DOWNLOADS

    function _modelStatus {
        param([int]$needed, [int]$ok, [int]$fail = 0, [int]$skip = 0, [string]$mmproj = "")
        $done = $ok + $fail + $skip
        $mp = if ($mmproj) { $mmproj } else { $null }
        return @{
            needed     = $needed
            ok         = $ok
            fail       = $fail
            skip       = $skip
            done       = $done
            modelName  = "TestModel"
            mmprojPath = $mp
            rotated    = $false
        }
    }
    function _item {
        param([string]$path, [string]$mmproj = "")
        return @{
            model_path  = $path
            mmproj_path = if ($mmproj) { $mmproj } else { $null }
            model       = "TestModel"
            label       = "test"
        }
    }
    function _newTempGguf {
        param([string]$base = "test")
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-rot-test-{0}-{1}.gguf" -f $base, ([guid]::NewGuid()))
        Set-Content -LiteralPath $tmp -Value "binary" -NoNewline
        return $tmp
    }
    function _useFreshManifest {
        param([string[]]$tracked = @())
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-rot-manifest-{0}.json" -f ([guid]::NewGuid()))
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
        $script:CALIBR_DOWNLOADS = $tmp
        $script:DownloadRetention = "cleanup"
        foreach ($p in $tracked) {
            Add-DownloadManifestEntry -CatalogId "s" -Model "M" -ModelPath $p
        }
        return $tmp
    }

    It "is a no-op when the item's model_path is not in modelStatus" {
        $script:KeepDownloads = $false
        $tmp = _useFreshManifest @()
        $item = _item "C:\not-tracked.gguf"
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus @{} -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 0 $r
        Assert-Equal 0 $k
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "is a no-op when done < needed (more configs still to run)" {
        $script:KeepDownloads = $false
        $tmp = _useFreshManifest @()
        $mp = "C:\partial.gguf"
        $modelStatus = @{ $mp = (_modelStatus -needed 3 -ok 1) }
        $item = _item $mp
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 0 $r
        Assert-Equal 0 $k
        Assert-False $modelStatus[$mp].rotated
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "is idempotent on a second call (rotated flag already set)" {
        $script:KeepDownloads = $true   # quickest path to setting rotated=true without deleting a real file
        $tmp = _useFreshManifest @()
        $mp = "C:\idem.gguf"
        $modelStatus = @{ $mp = (_modelStatus -needed 2 -ok 2) }
        $item = _item $mp
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $k
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $k  "second call must not increment kept again"
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "keeps the file when -KeepDownloads is set, even with a clean run" {
        $script:KeepDownloads = $true
        $gguf = _newTempGguf "keep-flag"
        $tmp = _useFreshManifest @($gguf)
        $modelStatus = @{ $gguf = (_modelStatus -needed 1 -ok 1) }
        $item = _item $gguf
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 0 $r
        Assert-Equal 1 $k
        Assert-True (Test-Path $gguf)
        if (Test-Path $gguf) { Remove-Item $gguf -Force }
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "maps -KeepDownloads to keep-all but otherwise honors DownloadRetention" {
        $script:KeepDownloads = $false
        $script:DownloadRetention = "keep-top-3"
        Assert-Equal "keep-top-3" (Get-DownloadRetentionPolicy)

        $script:KeepDownloads = $true
        $script:DownloadRetention = "cleanup"
        Assert-Equal "keep-all" (Get-DownloadRetentionPolicy)
    }
    It "keeps every download when keep-top has no complete canonical target decision" {
        $script:_downloadRetentionCandidates = @{
            "C:\models\a.gguf" = @{ modelPath = "C:\models\a.gguf" }
            "C:\models\b.gguf" = @{ modelPath = "C:\models\b.gguf" }
        }
        $keep = Get-TopRetainedDownloadPaths -TopN 1
        Assert-Equal 2 $keep.Count
        Assert-True $keep.ContainsKey("C:\models\a.gguf")
        Assert-True $keep.ContainsKey("C:\models\b.gguf")
        $script:_downloadRetentionCandidates = @{}
    }

    It "keeps the file when it is not in the manifest (user-owned)" {
        $script:KeepDownloads = $false
        $gguf = _newTempGguf "user-owned"
        $tmp = _useFreshManifest @()   # nothing tracked
        $modelStatus = @{ $gguf = (_modelStatus -needed 1 -ok 1) }
        $item = _item $gguf
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 0 $r
        Assert-Equal 1 $k
        Assert-True (Test-Path $gguf)
        if (Test-Path $gguf) { Remove-Item $gguf -Force }
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "deletes the file even when some configs failed (simple-rotation policy)" {
        # Per the simple-rotation policy: bench has finished for this model
        # (done == needed), the file is calibr-downloaded, KeepDownloads is
        # off -> delete. Failure is irrelevant: the per-config result JSONs
        # are persisted separately and are the actual debug evidence; the
        # .gguf itself has no diagnostic value beyond the bench. Keeping it
        # would waste disk for a file that's never going to be benched again
        # without an explicit user action.
        $script:KeepDownloads = $false
        $gguf = _newTempGguf "had-failure"
        $tmp = _useFreshManifest @($gguf)
        $modelStatus = @{ $gguf = (_modelStatus -needed 3 -ok 2 -fail 1) }
        $item = _item $gguf
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $r
        Assert-Equal 0 $k
        Assert-False (Test-Path $gguf)  "rotation must clean up regardless of fail count"
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "deletes the file even when configs were skipped via abandonment" {
        # Same policy: the model abandonment path (unsupported_arch, or the
        # sweep-aware vram_overflow abandon) leaves skip > 0 on the modelStatus.
        # We still delete: keeping the file 'just in case the user updates
        # llama.cpp / buys more VRAM' would accumulate dead files forever.
        # If the user wants to bench it again, they can re-fetch in seconds.
        $script:KeepDownloads = $false
        $gguf = _newTempGguf "had-skip"
        $tmp = _useFreshManifest @($gguf)
        $modelStatus = @{ $gguf = (_modelStatus -needed 3 -ok 1 -skip 2) }
        $item = _item $gguf
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $r
        Assert-Equal 0 $k
        Assert-False (Test-Path $gguf)
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "deletes the .gguf when everything is clean and the file is calibr-managed" {
        $script:KeepDownloads = $false
        $gguf = _newTempGguf "clean-delete"
        $tmp = _useFreshManifest @($gguf)
        $modelStatus = @{ $gguf = (_modelStatus -needed 1 -ok 1) }
        $item = _item $gguf
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $r
        Assert-Equal 0 $k
        Assert-False (Test-Path $gguf)  "clean rotation should have removed the .gguf"
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "deletes mmproj alongside .gguf when no other model in filtered references it" {
        $script:KeepDownloads = $false
        $gguf   = _newTempGguf "with-mmproj-gguf"
        $mmproj = _newTempGguf "with-mmproj-mmproj"
        $tmp = _useFreshManifest @($gguf)
        $modelStatus = @{ $gguf = (_modelStatus -needed 1 -ok 1 -mmproj $mmproj) }
        $item = _item $gguf $mmproj
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $r
        Assert-False (Test-Path $gguf)
        Assert-False (Test-Path $mmproj)
        if (Test-Path $tmp) { Remove-Item $tmp -Force }
    }

    It "preserves mmproj when another not-yet-rotated model in filtered shares it" {
        $script:KeepDownloads = $false
        $gguf    = _newTempGguf "shared-a"
        $sibling = _newTempGguf "shared-b"
        $mmproj  = _newTempGguf "shared-mmproj"
        $tmp = _useFreshManifest @($gguf, $sibling)
        $modelStatus = @{
            $gguf    = (_modelStatus -needed 1 -ok 1 -mmproj $mmproj)
            $sibling = @{ needed=2; ok=1; fail=0; skip=0; done=1; modelName="Sibling"; mmprojPath=$mmproj; rotated=$false }
        }
        $item        = _item $gguf    $mmproj
        $siblingItem = _item $sibling $mmproj
        $r = 0; $k = 0
        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered @($item, $siblingItem) -rotatedRef ([ref]$r) -keptRef ([ref]$k)
        Assert-Equal 1 $r
        Assert-False (Test-Path $gguf)   "first model's .gguf should be deleted"
        Assert-True  (Test-Path $mmproj) "shared mmproj must survive while sibling still needs it"
        if (Test-Path $sibling) { Remove-Item $sibling -Force }
        if (Test-Path $mmproj)  { Remove-Item $mmproj  -Force }
        if (Test-Path $tmp)     { Remove-Item $tmp     -Force }
    }

    $script:KeepDownloads      = $script:_origKeep
    $script:DownloadRetention  = $script:_origRetention
    $script:CALIBR_DOWNLOADS   = $script:_origDlPath
}

Describe "Invoke-OneBench model-file pre-flight" {
    function _missingItem {
        return @{
            id = "preflight_missing_test"
            run_config_id = "preflight_missing_test"
            workload_id = "baseline"
            label = "Preflight Missing @ test"
            model = "PreflightModel"; variant = "Q4_K_M"; series = "Preflight"; sweep = "offload"; level = "ultra"
            model_path = (Join-Path ([System.IO.Path]::GetTempPath()) "calibr-does-not-exist-xyz.gguf")
            mmproj_path = $null
            extra_args = "--ctx-size 2048 --gpu-layers 99"
            conditional_kind = "kv_rescue"
            conditional_source_id = "preflight_primary"
        }
    }
    function _cfg2 {
        return @{
            llama_server_exe = "llama-server"
            hardware = @{ vram_total_mib = 8192 }
            wddm_detection = @{ shared_delta_confirm_mib = 500 }
            bench = @{ runs_per_config = 1 }
        }
    }

    It "fails fast with failure_reason 'model_missing' when the .gguf is absent" {
        $item = _missingItem
        $jsonFile = Join-Path $CALIBR_RESULTS_DIR "$($item.id).json"
        if (Test-Path $jsonFile) { Remove-Item -LiteralPath $jsonFile -Force }
        $r = Invoke-OneBench -item $item -cfg (_cfg2)
        Assert-False $r.ok "should not be ok"
        Assert-Equal 'model_missing' $r.failure_reason
        Assert-Equal 13 $r.metric_schema_version
        Assert-Equal 'preflight_missing_test' $r.run_config_id
        Assert-Equal 'baseline' $r.workload_id
        Assert-Equal 'kv_rescue' $r.conditional_kind
        Assert-Equal 'preflight_primary' $r.conditional_source_id
        Assert-False $r.ready "should report not-ready"
    }

    It "does not persist a results JSON for a missing model (so re-download retries)" {
        $item = _missingItem
        $jsonFile = Join-Path $CALIBR_RESULTS_DIR "$($item.id).json"
        Set-Content -LiteralPath $jsonFile -Value '{"stale":true}' -Encoding utf8   # pretend a stale result exists
        Invoke-OneBench -item $item -cfg (_cfg2) | Out-Null
        Assert-False (Test-Path $jsonFile) "stale results JSON should have been removed"
    }
}

Exit-WithResults
