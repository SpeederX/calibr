# This file is dot-sourced by calibr.ps1. Keep functions script-local aware;
# command dispatch stays in the root entrypoint.

# ============================================================================
# WDDM SHARED-GPU MEMORY POLLER (Windows only)
# ============================================================================
function Get-SharedGPUMemoryMib {
    # GPU-addressable system memory. Windows exposes WDDM "Shared Usage";
    # Linux/AMD exposes the comparable GTT counter through radeontop. The
    # baseline-subtracted delta is allocation evidence, not proof of spill or
    # failure on its own. Returns MiB, or -1 when no source is available.
    if ($script:IsWin) {
        try {
            $c = Get-Counter "\GPU Adapter Memory(*)\Shared Usage" -ErrorAction SilentlyContinue -MaxSamples 1
            if ($c) {
                $total = ($c.CounterSamples | Measure-Object -Property CookedValue -Sum).Sum
                return [int]($total / 1MB)
            }
        } catch { }
        return -1
    }
    # Linux/AMD: GTT used (MiB) from the radeontop stream (Start-LinuxGpuMonitor).
    if ($script:_rtFile -and (Test-Path $script:_rtFile)) {
        try {
            $line = Get-Content -LiteralPath $script:_rtFile -Tail 4 -ErrorAction SilentlyContinue |
                    Select-String -Pattern '\bgtt\b' | Select-Object -Last 1
            if ($line -and $line.Line -match 'gtt\s+[\d.]+%\s+([\d.]+)mb') {
                return [int][double]$Matches[1]
            }
        } catch { }
    }
    return -1  # unavailable
}

# ============================================================================
# SUBCOMMAND: bench
# ============================================================================
function Get-Median {
    # Median of a numeric collection. Pure: no I/O, no globals. Tested in
    # tests/unit/bench.Tests.ps1.
    #
    # - Odd N: middle element after sort.
    # - Even N: lower of the two middle elements (no averaging). The metrics
    #   this is used on (vram_peak_mib, shared_peak_mib) are integer-valued;
    #   an averaged median would introduce non-integer values that mislead
    #   a reader scanning the report.
    # - N = 1: the single element.
    # - Empty / all-null input: $null.
    # - Nulls are filtered before sorting so callers don't have to pre-filter.
    param($values)
    if ($null -eq $values) { return $null }
    $nums = @($values | Where-Object { $null -ne $_ } | ForEach-Object { [double]$_ })
    if ($nums.Count -eq 0) { return $null }
    $sorted = $nums | Sort-Object
    return $sorted[[int]([math]::Floor(($sorted.Count - 1) / 2))]
}

function Resolve-FitStatus {
    # Preserve llama.cpp's fit projection as evidence only. A successful
    # measured run is authoritative, and shared allocation cannot infer a fit
    # result or a runtime failure on its own.
    param(
        [string]$Status,
        [bool]$Ok,
        [int]$SharedPeakMib,
        [int]$SharedConfirmMib = 500
    )
    if ($Status -eq "success" -or $Status -eq "not_fit") { return $Status }
    return "unknown"
}

function Get-FitObservationDelta {
    param([string]$Status, [bool]$Ok)
    if (-not $Ok) { return "not_comparable" }
    if ($Status -eq "success") { return "projected_fit_observed_success" }
    if ($Status -eq "not_fit") { return "projected_not_fit_but_observed_success" }
    return "not_comparable"
}

function Get-BenchArgValue {
    param([string]$Args, [string[]]$Names)
    if (-not $Args) { return $null }
    foreach ($name in $Names) {
        $escaped = [regex]::Escape($name)
        $m = [regex]::Match($Args, "(?:^|\s)$escaped\s+([^\s]+)")
        if ($m.Success) { return [string]$m.Groups[1].Value }
    }
    return $null
}

function Get-BenchArgInt {
    param([string]$Args, [string[]]$Names)
    $value = Get-BenchArgValue -Args $Args -Names $Names
    if (-not $value) { return $null }
    $parsed = 0
    if ([int]::TryParse($value, [ref]$parsed)) { return $parsed }
    return $null
}

function Get-BenchRowRole {
    param($Item)
    $fairTarget = if ($Item -and $Item.fair_control_target_id) { [string]$Item.fair_control_target_id } else { "" }
    if ($Item -and ($Item.PSObject.Properties.Name -contains 'row_role') -and $Item.row_role) {
        # A row is a fair_control only when it declares which candidate profile
        # it compares against; legacy matched rows predate the target field and
        # fall back to diagnostic.
        if ([string]$Item.row_role -eq 'fair_control' -and -not $fairTarget) { return "diagnostic" }
        return [string]$Item.row_role
    }
    $controlKind = if ($Item -and $Item.control_kind) { [string]$Item.control_kind } else { "" }
    $workloadKind = if ($Item -and $Item.workload_kind) { [string]$Item.workload_kind } else { "baseline" }
    if ($controlKind -eq "vanilla") { return "raw_control" }
    if ($controlKind -eq "vanilla-matched") {
        if ($fairTarget) { return "fair_control" }
        return "diagnostic"
    }
    if ($controlKind -eq "vanilla-adjacent") { return "diagnostic" }
    if ($controlKind) { return "diagnostic" }
    if ($workloadKind -and $workloadKind -ne "baseline") { return "diagnostic" }
    return "candidate"
}

function Update-AdaptiveSpeedSweepState {
    # Ordered offload/MoE sweeps normally rise toward a throughput peak and
    # then decline. Keep enough post-peak evidence to confirm the direction,
    # but avoid spending hours tracing a tail the default product does not
    # need. The optional full-curve policy bypasses the caller's pruning.
    param(
        [hashtable]$State,
        [double]$EvalTps,
        [string]$ConfigId,
        [double]$DeclineTolerancePct = 0.02,
        [int]$DescendingPointsToStop = 2
    )

    if ($null -eq $State) {
        $State = @{
            best_eval_tps = $null
            best_config_id = $null
            below_peak_count = 0
            observations = @()
        }
    }
    $tolerance = [math]::Max([double]0.0, [math]::Min([double]0.5, $DeclineTolerancePct))
    $required = [math]::Max(1, $DescendingPointsToStop)
    $previousBest = if ($null -ne $State.best_eval_tps) { [double]$State.best_eval_tps } else { $null }
    $relation = 'first'

    if ($null -eq $previousBest -or $EvalTps -gt $previousBest) {
        $State.best_eval_tps = $EvalTps
        $State.best_config_id = $ConfigId
        $State.below_peak_count = 0
        $relation = if ($null -eq $previousBest) { 'first' } else { 'new_peak' }
    } else {
        $declineBoundary = $previousBest * (1.0 - $tolerance)
        if ($EvalTps -lt $declineBoundary) {
            $State.below_peak_count = [int]$State.below_peak_count + 1
            $relation = 'below_peak'
        } else {
            # A near tie is inside the noise band and breaks a descending
            # sequence; it must not consume one of the two confirmation points.
            $State.below_peak_count = 0
            $relation = 'near_peak'
        }
    }
    $State.observations += [ordered]@{
        config_id = $ConfigId
        eval_tps = $EvalTps
        relation = $relation
    }
    return [pscustomobject]@{
        state = $State
        should_stop = ([int]$State.below_peak_count -ge $required)
        relation = $relation
    }
}

function Test-KvRescueEligibility {
    param($Result)
    if ($null -eq $Result -or $Result.ok) { return $false }
    $failure = Get-RuntimeFailureFromResult -result $Result
    return ($failure -and ($failure.cause -eq 'load_oom' -or $failure.cause -eq 'cuda_kv_cache_oom'))
}

function Update-OptimizeKvRescueEligibility {
    param(
        $Item,
        $Result,
        [hashtable]$ConditionalEligibility,
        [hashtable]$PrimarySourceIds
    )
    if ($Item.benchmark_scope -ne 'optimize-model' -or $Item.conditional_kind) { return $false }
    $runConfigId = [string]$Item.run_config_id
    $workloadKind = if ($Item.workload_kind) { [string]$Item.workload_kind } else { 'baseline' }
    $sourceId = if ($workloadKind -eq 'baseline') {
        [string]$Item.id
    } elseif ($PrimarySourceIds.ContainsKey($runConfigId)) {
        [string]$PrimarySourceIds[$runConfigId]
    } else {
        ''
    }
    if (-not $sourceId) { return $false }
    $alreadyEligible = $ConditionalEligibility.ContainsKey($sourceId) -and [bool]$ConditionalEligibility[$sourceId]
    $ConditionalEligibility[$sourceId] = ($alreadyEligible -or (Test-KvRescueEligibility -Result $Result))
    return $true
}

function Resolve-TsResultCoreScript {
    if ($env:CALIBR_TS_RESULT_CORE -eq '0') { return "" }
    if ($env:CALIBR_TS_RESULT_CORE_SCRIPT -and (Test-Path -LiteralPath $env:CALIBR_TS_RESULT_CORE_SCRIPT)) {
        return $env:CALIBR_TS_RESULT_CORE_SCRIPT
    }
    $candidates = @(
        (Join-Path $script:CALIBR_ROOT "cli\dist\engine\results\resultCoreCli.js"),
        (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\results\resultCoreCli.js")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return ""
}

function Invoke-TsAggregateBenchResult {
    param($item, $cfg, $runs)
    $script = Resolve-TsResultCoreScript
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $payload = [ordered]@{
        action  = "aggregate"
        item    = $item
        cfg     = $cfg
        runs    = @($runs)
        session = @{
            bench_session_id         = if ($script:BENCH_SESSION_ID)         { $script:BENCH_SESSION_ID }         else { 'unknown' }
            bench_session_started_at = if ($script:BENCH_SESSION_STARTED_AT) { $script:BENCH_SESSION_STARTED_AT } else { '' }
            llama_server_version     = if ($script:LLAMA_SERVER_VERSION)     { $script:LLAMA_SERVER_VERSION }     else { 'unknown' }
        }
    } | ConvertTo-Json -Compress -Depth 20
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-ts-result-core-{0}.json" -f ([Guid]::NewGuid().ToString("N")))
    try {
        [System.IO.File]::WriteAllText($payloadPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
        $out = & $node $script --json-file $payloadPath
        $text = (@($out) -join "`n").Trim()
        if (-not $text) { return $null }
        $resp = $text | ConvertFrom-Json
        if ($resp.ok -and $null -ne $resp.result) { return $resp.result }
        return $null
    } catch {
        return $null
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-TsFinalizeBenchRun {
    param($run, [string]$stderr, $cfg)
    $script = Resolve-TsResultCoreScript
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $payload = [ordered]@{
        action = "finalize-run"
        run    = $run
        stderr = $stderr
        cfg    = $cfg
    } | ConvertTo-Json -Compress -Depth 20
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-ts-finalize-run-{0}.json" -f ([Guid]::NewGuid().ToString("N")))
    try {
        [System.IO.File]::WriteAllText($payloadPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
        $out = & $node $script --json-file $payloadPath
        $text = (@($out) -join "`n").Trim()
        if (-not $text) { return $null }
        $resp = $text | ConvertFrom-Json
        if ($resp.ok -and $null -ne $resp.result) { return $resp.result }
        return $null
    } catch {
        return $null
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
}

function New-AggregatedBenchResult {
    # Combine N per-run hashtables (from Invoke-OneBenchRun) plus the
    # planning $item metadata into a single top-level successful result.
    # Varying metrics carry the median over runs; deterministic metrics
    # carry the value from runs[0]. WDDM-derived flags are recomputed
    # from the medians so the top-level reflects median behavior, not
    # run-by-run noise. Pure: no I/O, no globals. Tested in
    # tests/unit/bench.Tests.ps1. See spec/n-run-median.md.
    param($item, $cfg, $runs)

    $tsResult = Invoke-TsAggregateBenchResult -item $item -cfg $cfg -runs $runs
    if ($null -ne $tsResult) { return $tsResult }

    $first = $runs[0]
    $vramTotal = if ($null -ne $cfg.hardware.vram_total_mib) { [int]$cfg.hardware.vram_total_mib } else { 0 }
    $confirmThresh = if ($null -ne $cfg.wddm_detection.shared_delta_confirm_mib) { [int]$cfg.wddm_detection.shared_delta_confirm_mib } else { 500 }

    $vramPeakMed   = [int](Get-Median -values @($runs | ForEach-Object { $_.vram_peak_mib }))
    $vramTotalPeakMed = [int](Get-Median -values @($runs | ForEach-Object { if ($null -ne $_.vram_total_peak_mib) { $_.vram_total_peak_mib } else { $_.vram_peak_mib } }))
    $vramProcessPeakMed = Get-Median -values @($runs | ForEach-Object { $_.vram_process_peak_mib })
    $vramExternalPeakMed = Get-Median -values @($runs | ForEach-Object { $_.vram_external_peak_mib })
    $vramBaselineMed = Get-Median -values @($runs | ForEach-Object { if ($null -ne $_.vram_baseline_mib) { $_.vram_baseline_mib } else { $_.vram_before_mib } })
    $vramBaselinePctMed = Get-Median -values @($runs | ForEach-Object { $_.vram_baseline_pct })
    $sharedPeakRaw = Get-Median -values @($runs | ForEach-Object { $_.shared_peak_mib })
    $sharedPeakMed = if ($null -ne $sharedPeakRaw) { [int]$sharedPeakRaw } else { $null }
    $promptTpsMed  = [math]::Round((Get-Median -values @($runs | ForEach-Object { $_.prompt_tps })), 2)
    $evalTpsMed    = [math]::Round((Get-Median -values @($runs | ForEach-Object { $_.eval_tps })),   2)
    $evalSamples    = @($runs | ForEach-Object { $_.eval_tps } | Where-Object { $null -ne $_ } | ForEach-Object { [double]$_ })
    $firstEvalRaw   = if ($evalSamples.Count -gt 0) { $evalSamples[0] } else { $null }
    $repeatEvalRaw  = if ($evalSamples.Count -gt 1) { Get-Median -values @($evalSamples | Select-Object -Skip 1) } else { $null }
    $evalMinRaw     = if ($evalSamples.Count -gt 0) { ($evalSamples | Measure-Object -Minimum).Minimum } else { $null }
    $evalMaxRaw     = if ($evalSamples.Count -gt 0) { ($evalSamples | Measure-Object -Maximum).Maximum } else { $null }
    $evalSpreadPct  = if ($evalSamples.Count -gt 1 -and $evalTpsMed -gt 0) { [math]::Round((($evalMaxRaw - $evalMinRaw) / $evalTpsMed) * 100, 1) } else { 0.0 }

    # Extended-metric medians/aggregates. ttft and util are median over runs;
    # power, temp, ram are max-over-runs (peaks are what matter for thermal
    # / pressure analysis, not the typical reading).
    $ttftMed       = [math]::Round((Get-Median -values @($runs | ForEach-Object { $_.ttft_sec })),         3)
    $promptMsRaw   = Get-Median -values @($runs | ForEach-Object { $_.prompt_ms })
    $ttfrMsRaw     = Get-Median -values @($runs | ForEach-Object { $_.ttfr_ms })
    $e2eTtftMsRaw  = Get-Median -values @($runs | ForEach-Object { $_.e2e_ttft_ms })
    $ttfhMsRaw     = Get-Median -values @($runs | ForEach-Object { $_.ttfh_ms })
    $streamOpenRaw = Get-Median -values @($runs | ForEach-Object { $_.stream_open_ms })
    $clientTtftRaw = Get-Median -values @($runs | ForEach-Object { $_.client_ttft_ms })
    $firstReasonRaw = Get-Median -values @($runs | ForEach-Object { $_.e2e_first_reasoning_ms })
    $firstContentRaw = Get-Median -values @($runs | ForEach-Object { $_.e2e_first_content_ms })
    $reasoningDelayRaw = Get-Median -values @($runs | ForEach-Object { $_.reasoning_delay_ms })
    $e2eLatencyRaw = Get-Median -values @($runs | ForEach-Object { $_.e2e_latency_ms })
    $serverPrefillRaw = Get-Median -values @($runs | ForEach-Object { $_.server_prefill_ms })
    $serverTtftRaw = Get-Median -values @($runs | ForEach-Object { $_.server_ttft_ms })
    $tpotRaw = Get-Median -values @($runs | ForEach-Object { $_.tpot_ms })
    $itlP95Raw = Get-Median -values @($runs | ForEach-Object { $_.itl_p95_ms })
    $deliveryMedianRaw = Get-Median -values @($runs | ForEach-Object { $_.delivery_gap_median_ms })
    $deliveryP95Raw = Get-Median -values @($runs | ForEach-Object { $_.delivery_gap_p95_ms })
    $deliveryMaxRaw = Get-Median -values @($runs | ForEach-Object { $_.delivery_gap_max_ms })
    $workloadPrepareRaw = Get-Median -values @($runs | ForEach-Object { $_.workload_prepare_ms })
    $workloadPromptRaw = Get-Median -values @($runs | ForEach-Object { $_.workload_prompt_tokens })
    $workloadErrorRaw = Get-Median -values @($runs | ForEach-Object { $_.workload_target_error_tokens })
    $kvFillMsRaw = Get-Median -values @($runs | ForEach-Object { $_.kv_fill_ms })
    $kvFillCachedRaw = Get-Median -values @($runs | ForEach-Object { $_.kv_fill_cached_tokens })
    $totalReqRaw   = Get-Median -values @($runs | ForEach-Object { $_.total_request_ms })
    $latReqRaw     = Get-Median -values @($runs | ForEach-Object { $_.latency_total_request_ms })
    $utilAvgMed    = [int](Get-Median   -values @($runs | ForEach-Object { $_.gpu_util_avg_pct }))
    $powerPeakMax  = [math]::Round((@($runs | ForEach-Object { $_.gpu_power_peak_w }) | Measure-Object -Maximum).Maximum, 1)
    $tempPeakMax   = [int]((@($runs | ForEach-Object { $_.gpu_temp_peak_c })  | Measure-Object -Maximum).Maximum)
    $ramPeakMax    = [int]((@($runs | ForEach-Object { $_.ram_used_peak_mib }) | Measure-Object -Maximum).Maximum)
    $diskPeakMax   = [math]::Round((@($runs | ForEach-Object { $_.disk_read_peak_mb_s }) | Measure-Object -Maximum).Maximum, 1)
    $processWorkingSetPeakMed = Get-Median -values @($runs | ForEach-Object { $_.process_working_set_peak_mib })
    $processPrivateBytesPeakMed = Get-Median -values @($runs | ForEach-Object { $_.process_private_bytes_peak_mib })
    $processVirtualBytesPeakMed = Get-Median -values @($runs | ForEach-Object { $_.process_virtual_bytes_peak_mib })
    $processDiskReadDeltaMax = (@($runs | ForEach-Object { $_.process_disk_read_bytes_delta } | Where-Object { $null -ne $_ }) | Measure-Object -Maximum).Maximum
    $processDiskReadPeakMax = (@($runs | ForEach-Object { $_.process_disk_read_peak_mb_s } | Where-Object { $null -ne $_ }) | Measure-Object -Maximum).Maximum

    $satRatio = if ($vramTotal -gt 0) { [math]::Round($vramPeakMed / $vramTotal, 3) } else { 0 }
    $flagSharedPos = ($sharedPeakMed -ge $confirmThresh)

    $result = [ordered]@{
        # The portable PowerShell fallback does not yet emit sampled energy.
        # CUDA runs use the TypeScript coordinator and metric schema v13.
        metric_schema_version = 13
        id              = $item.id
        run_config_id   = $item.run_config_id
        workload_id     = $item.workload_id
        label           = $item.label
        model           = $item.model
        variant         = $item.variant
        series          = $item.series
        level           = $item.level
        sweep           = $item.sweep
        workload_kind   = if ($item.workload_kind) { $item.workload_kind } else { 'baseline' }
        control_kind    = $item.control_kind
        row_role        = Get-BenchRowRole -Item $item
        fair_control_target_id = $item.fair_control_target_id
        fair_control_matched_dims = $item.fair_control_matched_dims
        fair_control_reason = $item.fair_control_reason
        prefill_target_tokens = if ($item.prefill_target_tokens) { [int]$item.prefill_target_tokens } else { 0 }
        kv_fill_target_tokens = if ($item.kv_fill_target_tokens) { [int]$item.kv_fill_target_tokens } else { 0 }
        conditional_kind = $item.conditional_kind
        conditional_source_id = $item.conditional_source_id
        reasoning_mode  = $item.reasoning_mode
        template_note   = $item.template_note
        model_size_bytes = $item.model_size_bytes
        gguf_context_length = $item.gguf_context_length
        gguf_architecture = $item.gguf_architecture
        gguf_total_parameter_count = $item.gguf_total_parameter_count
        gguf_total_parameter_count_source = $item.gguf_total_parameter_count_source
        gguf_active_parameter_count = $item.gguf_active_parameter_count
        gguf_active_parameter_count_source = $item.gguf_active_parameter_count_source
        planning_mode   = $item.planning_mode
        calibration_id  = $item.calibration_id
        predicted_fit_layers = $item.predicted_fit_layers
        verified_fit_layers = $item.verified_fit_layers
        first_spill_layers = $item.first_spill_layers
        probe_count     = $item.probe_count
        fit_offset      = $item.fit_offset
        calibration_cache_hit = $item.calibration_cache_hit
        calibration_cache_age_hours = $item.calibration_cache_age_hours
        predicted_n_cpu_moe = $item.predicted_n_cpu_moe
        verified_n_cpu_moe = $item.verified_n_cpu_moe
        first_spill_n_cpu_moe = $item.first_spill_n_cpu_moe
        dynamic_plan_reason = $item.dynamic_plan_reason
        timestamp       = $first.timestamp
        model_path      = $item.model_path
        mmproj_path     = $item.mmproj_path
        extra_args      = $item.extra_args
        mmap_mode       = $item.mmap_mode
        mmap_policy_reason = $item.mmap_policy_reason
        nommap_required_mib = $item.nommap_required_mib
        ram_available_before_load_mib = $item.ram_available_before_load_mib
        mmap_rescue_reason = $item.mmap_rescue_reason
        mmap_rescue_alloc_bytes = $item.mmap_rescue_alloc_bytes
        mmap_original_extra_args = $item.mmap_original_extra_args
        requested_context_size = Get-BenchArgInt -Args $item.extra_args -Names @('--ctx-size', '-c')
        requested_cache_type_k = Get-BenchArgValue -Args $item.extra_args -Names @('--cache-type-k', '-ctk')
        requested_cache_type_v = Get-BenchArgValue -Args $item.extra_args -Names @('--cache-type-v', '-ctv')
        requested_gpu_layers = Get-BenchArgInt -Args $item.extra_args -Names @('--gpu-layers', '-ngl')
        requested_n_cpu_moe = Get-BenchArgInt -Args $item.extra_args -Names @('--n-cpu-moe', '-ncmoe')
        requested_parallel = Get-BenchArgInt -Args $item.extra_args -Names @('--parallel', '-np')

        # Deterministic / first-run fields
        vram_before_mib  = $first.vram_before_mib
        vram_baseline_mib = if ($null -ne $vramBaselineMed) { [int]$vramBaselineMed } else { $null }
        vram_baseline_pct = if ($null -ne $vramBaselinePctMed) { [math]::Round([double]$vramBaselinePctMed, 4) } else { $null }
        load_sec         = $first.load_sec
        ready            = $first.ready
        prompt_n         = $first.prompt_n
        eval_n           = $first.eval_n
        cpu_model_mib    = $first.cpu_model_mib
        cuda_model_mib   = $first.cuda_model_mib
        kv_cache_mib     = $first.kv_cache_mib
        compute_cuda_mib = $first.compute_cuda_mib
        compute_host_mib = $first.compute_host_mib
        layers_offloaded = $first.layers_offloaded
        effective_context_size = $first.effective_context_size
        effective_parallel_slots = $first.effective_parallel_slots
        effective_n_parallel = $first.effective_n_parallel
        flash_attention_state = $first.flash_attention_state
        fit_status       = Resolve-FitStatus -Status $first.fit_status -Ok $true -SharedPeakMib $sharedPeakMed -SharedConfirmMib $confirmThresh
        fit_status_source = if ($first.fit_status -eq 'success' -or $first.fit_status -eq 'not_fit') { 'llama.cpp' } else { 'not-observed' }
        fit_observation_delta = Get-FitObservationDelta -Status $first.fit_status -Ok $true

        # Median over runs for varying metrics
        vram_peak_mib    = $vramPeakMed
        vram_total_peak_mib = $vramTotalPeakMed
        vram_process_peak_mib = if ($null -ne $vramProcessPeakMed) { [int]$vramProcessPeakMed } else { $null }
        vram_external_peak_mib = if ($null -ne $vramExternalPeakMed) { [int]$vramExternalPeakMed } else { $null }
        shared_peak_mib  = $sharedPeakMed
        prompt_tps       = $promptTpsMed
        eval_tps         = $evalTpsMed
        run_count        = $runs.Count
        first_eval_tps   = if ($null -ne $firstEvalRaw)  { [math]::Round($firstEvalRaw, 2) } else { $null }
        repeat_eval_tps  = if ($null -ne $repeatEvalRaw) { [math]::Round($repeatEvalRaw, 2) } else { $null }
        eval_min_tps     = if ($null -ne $evalMinRaw)    { [math]::Round($evalMinRaw, 2) } else { $null }
        eval_max_tps     = if ($null -ne $evalMaxRaw)    { [math]::Round($evalMaxRaw, 2) } else { $null }
        eval_spread_pct  = $evalSpreadPct

        # Extended metrics: medians for ttft/util (typical), maxes for
        # power/temp/ram/disk (peaks are what matter).
        ttft_sec             = $ttftMed
        prompt_ms            = if ($null -ne $promptMsRaw)  { [math]::Round($promptMsRaw, 2) } else { $null }
        ttfr_ms              = if ($null -ne $ttfrMsRaw)    { [math]::Round($ttfrMsRaw, 2) } else { $null }
        e2e_ttft_ms          = if ($null -ne $e2eTtftMsRaw) { [math]::Round($e2eTtftMsRaw, 2) } else { $null }
        ttfh_ms              = if ($null -ne $ttfhMsRaw) { [math]::Round($ttfhMsRaw, 2) } else { $null }
        stream_open_ms       = if ($null -ne $streamOpenRaw) { [math]::Round($streamOpenRaw, 2) } elseif ($null -ne $ttfrMsRaw) { [math]::Round($ttfrMsRaw, 2) } else { $null }
        client_ttft_ms       = if ($null -ne $clientTtftRaw) { [math]::Round($clientTtftRaw, 2) } elseif ($null -ne $e2eTtftMsRaw) { [math]::Round($e2eTtftMsRaw, 2) } else { $null }
        e2e_first_reasoning_ms = if ($null -ne $firstReasonRaw) { [math]::Round($firstReasonRaw, 2) } else { $null }
        e2e_first_content_ms = if ($null -ne $firstContentRaw) { [math]::Round($firstContentRaw, 2) } else { $null }
        reasoning_delay_ms   = if ($null -ne $reasoningDelayRaw) { [math]::Round($reasoningDelayRaw, 2) } else { $null }
        e2e_latency_ms       = if ($null -ne $e2eLatencyRaw) { [math]::Round($e2eLatencyRaw, 2) } elseif ($null -ne $latReqRaw) { [math]::Round($latReqRaw, 2) } else { $null }
        server_prefill_ms    = if ($null -ne $serverPrefillRaw) { [math]::Round($serverPrefillRaw, 2) } elseif ($null -ne $promptMsRaw) { [math]::Round($promptMsRaw, 2) } else { $null }
        server_ttft_ms       = if ($null -ne $serverTtftRaw) { [math]::Round($serverTtftRaw, 2) } else { $null }
        tpot_ms              = if ($null -ne $tpotRaw) { [math]::Round($tpotRaw, 3) } else { $null }
        itl_p95_ms           = if ($null -ne $itlP95Raw) { [math]::Round($itlP95Raw, 3) } else { $null }
        delivery_gap_median_ms = if ($null -ne $deliveryMedianRaw) { [math]::Round($deliveryMedianRaw, 2) } else { $null }
        delivery_gap_p95_ms  = if ($null -ne $deliveryP95Raw) { [math]::Round($deliveryP95Raw, 2) } else { $null }
        delivery_gap_max_ms  = if ($null -ne $deliveryMaxRaw) { [math]::Round($deliveryMaxRaw, 2) } else { $null }
        workload_prepare_ms  = if ($null -ne $workloadPrepareRaw) { [math]::Round($workloadPrepareRaw, 2) } else { $null }
        workload_prompt_tokens = if ($null -ne $workloadPromptRaw) { [int]$workloadPromptRaw } else { $null }
        workload_target_error_tokens = if ($null -ne $workloadErrorRaw) { [int]$workloadErrorRaw } else { $null }
        kv_fill_ms            = if ($null -ne $kvFillMsRaw) { [math]::Round($kvFillMsRaw, 2) } else { $null }
        kv_fill_cached_tokens = if ($null -ne $kvFillCachedRaw) { [int]$kvFillCachedRaw } else { $null }
        total_request_ms     = if ($null -ne $totalReqRaw)  { [math]::Round($totalReqRaw, 2) } else { $null }
        latency_total_request_ms = if ($null -ne $latReqRaw) { [math]::Round($latReqRaw, 2) } else { $null }
        gpu_util_avg_pct     = $utilAvgMed
        gpu_power_peak_w     = $powerPeakMax
        gpu_temp_peak_c      = $tempPeakMax
        ram_baseline_mib     = $first.ram_baseline_mib
        ram_used_peak_mib    = $ramPeakMax
        disk_read_peak_mb_s  = $diskPeakMax
        process_working_set_peak_mib = if ($null -ne $processWorkingSetPeakMed) { [int]$processWorkingSetPeakMed } else { $null }
        process_private_bytes_peak_mib = if ($null -ne $processPrivateBytesPeakMed) { [int]$processPrivateBytesPeakMed } else { $null }
        process_virtual_bytes_peak_mib = if ($null -ne $processVirtualBytesPeakMed) { [int]$processVirtualBytesPeakMed } else { $null }
        process_disk_read_bytes_delta = if ($null -ne $processDiskReadDeltaMax) { [int64]$processDiskReadDeltaMax } else { $null }
        process_disk_read_peak_mb_s = if ($null -ne $processDiskReadPeakMax) { [math]::Round([double]$processDiskReadPeakMax, 1) } else { $null }

        # WDDM-derived recomputed from the medians (not the raw runs)
        wddm_vram_saturation = $satRatio
        wddm_flag_shared_pos = $flagSharedPos

        ok    = $true
        error = $null

        # Session + llama-server identity (added v0.1.6). Stamped on every
        # result so the report can filter by "latest session" / "latest per
        # llama version" and the cache can re-run failures recorded against
        # an older llama-server build. Defaults to "unknown" if a caller
        # invoked the aggregator without Initialize-BenchSession (test
        # fixtures, etc.).
        bench_session_id         = if ($script:BENCH_SESSION_ID)         { $script:BENCH_SESSION_ID }         else { 'unknown' }
        bench_session_started_at = if ($script:BENCH_SESSION_STARTED_AT) { $script:BENCH_SESSION_STARTED_AT } else { '' }
        llama_server_version     = if ($script:LLAMA_SERVER_VERSION)     { $script:LLAMA_SERVER_VERSION }     else { 'unknown' }
        llama_server_exe         = if ($cfg.llama_server_exe)            { $cfg.llama_server_exe }            else { '' }

        # Raw per-run records for audit (full schema-of-record for variance work)
        runs  = @($runs)
    }
    return $result
}

function Get-GpuSnapshot {
    # Single nvidia-smi call that returns memory.used + power.draw +
    # temperature.gpu + utilization.gpu in one CSV row, so the polling loop
    # pays one process spawn per tick instead of four. Returns a hashtable
    # with sensible fallbacks if any field comes back as 'N/A' (some Quadro
    # / Tesla SKUs don't report power.draw, for instance).
    $line = ""
    try {
        $line = (nvidia-smi --query-gpu=memory.used,power.draw,temperature.gpu,utilization.gpu --format=csv,noheader,nounits) -replace '\s',''
    } catch { }
    # No nvidia-smi (e.g. AMD/Linux): fall back to sysfs (temperature only).
    if (-not $line -and -not $script:IsWin) { return Get-GpuSnapshotLinux }
    $parts = if ($line) { $line -split ',' } else { @('0','0','0','0') }
    return @{
        mem_mib  = if ($parts[0] -match '^\d') { [int]$parts[0] }      else { 0 }
        power_w  = if ($parts[1] -match '^\d') { [double]$parts[1] }    else { 0 }
        temp_c   = if ($parts[2] -match '^\d') { [int]$parts[2] }      else { 0 }
        util_pct = if ($parts[3] -match '^\d') { [int]$parts[3] }      else { 0 }
    }
}

function Get-GpuProcessMemoryMib {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return -1 }
    try {
        $lines = @(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits 2>$null)
        $total = 0
        $seen = $false
        foreach ($line in $lines) {
            $parts = @($line -split ',' | ForEach-Object { $_.Trim() })
            if ($parts.Count -lt 3) { continue }
            $pidText = $parts[0]
            $memText = $parts[2]
            if ($pidText -notmatch '^\d+$' -or [int]$pidText -ne $ProcessId) { continue }
            if ($memText -match '(\d+)') {
                $total += [int]$Matches[1]
                $seen = $true
            }
        }
        if ($seen) { return $total }
    } catch {
    }
    try {
        $lines = @(nvidia-smi 2>$null)
        $total = 0
        $seen = $false
        foreach ($line in $lines) {
            if ($line -notmatch "(?<!\d)$ProcessId(?!\d)") { continue }
            if ($line -notmatch 'llama-server') { continue }
            if ($line -match '(\d+)\s*MiB') {
                $total += [int]$Matches[1]
                $seen = $true
            }
        }
        if ($seen) { return $total }
        return -1
    } catch {
        return -1
    }
}

function Start-BenchMetricPoller {
    param(
        [int]$ProcessId,
        [int]$IntervalMs = 150
    )
    $tsPoller = Start-TsBenchMetricPoller -ProcessId $ProcessId -IntervalMs $IntervalMs
    if ($tsPoller) { return $tsPoller }

    $path = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bench-poll-{0}.jsonl" -f ([Guid]::NewGuid().ToString("N")))
    try {
        $job = Start-Job -ArgumentList $ProcessId, $IntervalMs, $path, $script:IsWin -ScriptBlock {
            param($targetPid, $intervalMs, $outPath, $isWin)
            function _num($v) {
                if ($null -eq $v) { return 0 }
                $s = ([string]$v).Trim()
                if ($s -match '^-?[\d.]+') { return [double]$Matches[0] }
                return 0
            }
            function _ramAvailMib {
                if ($isWin) {
                    try {
                        $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
                        return [int]($os.FreePhysicalMemory / 1024)
                    } catch { return -1 }
                }
                try {
                    $line = Select-String -Path /proc/meminfo -Pattern '^MemAvailable:\s+(\d+)\s*kB' -ErrorAction SilentlyContinue | Select-Object -First 1
                    if ($line) { return [int]([int64]$line.Matches[0].Groups[1].Value / 1024) }
                } catch { }
                return -1
            }
            while ($true) {
                $mem = 0; $power = 0.0; $temp = 0; $util = -1; $procMem = -1; $shared = -1
                try {
                    $line = (nvidia-smi --query-gpu=memory.used,power.draw,temperature.gpu,utilization.gpu --format=csv,noheader,nounits) -replace '\s',''
                    $parts = if ($line) { $line -split ',' } else { @() }
                    if ($parts.Count -ge 4) {
                        $mem = [int](_num $parts[0])
                        $power = [double](_num $parts[1])
                        $temp = [int](_num $parts[2])
                        $util = [int](_num $parts[3])
                    }
                } catch { }
                try {
                    $lines = @(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits 2>$null)
                    $sum = 0; $seen = $false
                    foreach ($line in $lines) {
                        $parts = @($line -split ',' | ForEach-Object { $_.Trim() })
                        if ($parts.Count -lt 3) { continue }
                        if ($parts[0] -match '^\d+$' -and [int]$parts[0] -eq $targetPid -and $parts[2] -match '(\d+)') {
                            $sum += [int]$Matches[1]
                            $seen = $true
                        }
                    }
                    if ($seen) { $procMem = $sum }
                } catch { }
                if ($procMem -lt 0) {
                    try {
                        $lines = @(nvidia-smi 2>$null)
                        $sum = 0; $seen = $false
                        foreach ($line in $lines) {
                            if ($line -notmatch "(?<!\d)$targetPid(?!\d)") { continue }
                            if ($line -notmatch 'llama-server') { continue }
                            if ($line -match '(\d+)\s*MiB') {
                                $sum += [int]$Matches[1]
                                $seen = $true
                            }
                        }
                        if ($seen) { $procMem = $sum }
                    } catch { }
                }
                if ($isWin) {
                    try {
                        $c = Get-Counter "\GPU Adapter Memory(*)\Shared Usage" -ErrorAction SilentlyContinue -MaxSamples 1
                        if ($c) {
                            $total = ($c.CounterSamples | Measure-Object -Property CookedValue -Sum).Sum
                            $shared = [int]($total / 1MB)
                        }
                    } catch { }
                }
                $procWs = -1; $procPrivate = -1; $procVirtual = -1
                try {
                    $proc = [System.Diagnostics.Process]::GetProcessById($targetPid)
                    $procWs = [int]($proc.WorkingSet64 / 1MB)
                    $procPrivate = [int]($proc.PrivateMemorySize64 / 1MB)
                    $procVirtual = [int]($proc.VirtualMemorySize64 / 1MB)
                    $proc.Dispose()
                } catch { }
                $diskReadMbS = 0.0
                if ($isWin) {
                    try {
                        $dc = Get-Counter "\PhysicalDisk(_Total)\Disk Read Bytes/sec" -ErrorAction SilentlyContinue -MaxSamples 1
                        if ($dc) { $diskReadMbS = [math]::Round([double]$dc.CounterSamples[0].CookedValue / 1MB, 2) }
                    } catch { }
                }
                $sample = [ordered]@{
                    at = (Get-Date).ToUniversalTime().ToString('o')
                    gpu_mem_mib = $mem
                    gpu_power_w = $power
                    gpu_temp_c = $temp
                    gpu_util_pct = $util
                    process_vram_mib = $procMem
                    shared_mib = $shared
                    ram_avail_mib = (_ramAvailMib)
                    process_working_set_mib = $procWs
                    process_private_bytes_mib = $procPrivate
                    process_virtual_bytes_mib = $procVirtual
                    process_disk_read_bytes = -1
                    process_disk_read_mb_s = -1
                    disk_read_mb_s = $diskReadMbS
                }
                try {
                    [System.IO.File]::AppendAllText($outPath, (($sample | ConvertTo-Json -Compress) + "`n"), [System.Text.Encoding]::UTF8)
                } catch { }
                Start-Sleep -Milliseconds $intervalMs
            }
        }
        return @{ job = $job; path = $path }
    } catch {
        return $null
    }
}

function Stop-BenchMetricPoller {
    param($Poller)
    if (-not $Poller) { return @() }
    try {
        if ($Poller.process) {
            try {
                if (-not $Poller.process.HasExited) {
                    $Poller.process.Kill()
                    $Poller.process.WaitForExit(500) | Out-Null
                }
            } catch { }
            try { $Poller.process.Dispose() } catch { }
        } elseif ($Poller.job) {
            Stop-Job -Job $Poller.job -ErrorAction SilentlyContinue | Out-Null
            Receive-Job -Job $Poller.job -ErrorAction SilentlyContinue | Out-Null
            Remove-Job -Job $Poller.job -Force -ErrorAction SilentlyContinue | Out-Null
        }
    } catch { }
    $samples = @()
    try {
        if ($Poller.path -and (Test-Path -LiteralPath $Poller.path)) {
            foreach ($line in (Get-Content -LiteralPath $Poller.path -ErrorAction SilentlyContinue)) {
                if (-not $line) { continue }
                try { $samples += ($line | ConvertFrom-Json) } catch { }
            }
            Remove-Item -LiteralPath $Poller.path -Force -ErrorAction SilentlyContinue
        }
    } catch { }
    return @($samples)
}

function Get-AvailableMemoryMib {
    # System-wide free RAM in MiB. We use CIM/WMI rather than Get-Counter
    # because perf-counter NAMES are localized on non-English Windows
    # (Italian: '\Memoria\MByte disponibili' vs the English '\Memory\Available
    # MBytes'), and Get-Counter rejects the English name on a localized
    # system. Win32_OperatingSystem.FreePhysicalMemory is in kilobytes and
    # language-independent.
    if ($script:IsMac) {
        return Get-MacAvailableMemoryMib
    }
    if (-not $script:IsWin) {
        try {
            $m = Select-String -Path /proc/meminfo -Pattern '^MemAvailable:\s+(\d+)\s*kB' -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($m) { return [int]([int64]$m.Matches[0].Groups[1].Value / 1024) }   # KB -> MiB
        } catch { }
        return -1
    }
    try {
        $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
        return [int]($os.FreePhysicalMemory / 1024)   # KB -> MiB
    } catch { return -1 }
}

# Disk-read state cached between polls because the raw-byte counter is
# monotonic; we compute a rate from two consecutive samples.
$script:_lastDiskReadBytes  = [int64]0
$script:_lastDiskReadAt     = [datetime]::MinValue

function Get-DiskReadBytesPerSec {
    # Total physical-disk read throughput. Same localization story as RAM:
    # the perf-counter path '\PhysicalDisk(_Total)\Disk Read Bytes/sec' is
    # translated on Italian Windows. We use the CIM PerfFormattedData class
    # first (DiskReadBytesPersec is an English property name regardless of
    # OS locale); if that fails we compute a rate from two raw-byte samples.
    if (-not $script:IsWin) {
        # /sys/block lists whole devices only (no partitions, so no
        # double-counting). stat field index 2 (0-based) is sectors read;
        # one sector = 512 bytes. Rate computed from two samples like Windows.
        try {
            $totalSectors = [int64]0
            foreach ($blk in (Get-ChildItem /sys/block -ErrorAction SilentlyContinue)) {
                if ($blk.Name -match '^(loop|ram|zram|dm-|sr|fd)') { continue }
                $statPath = Join-Path $blk.FullName 'stat'
                if (-not (Test-Path $statPath)) { continue }
                $stat = @(((Get-Content $statPath -ErrorAction SilentlyContinue) -split '\s+') | Where-Object { $_ -ne '' })
                if ($stat.Count -ge 3) { $totalSectors += [int64]$stat[2] }
            }
            $nowBytes = $totalSectors * 512
            $nowAt    = Get-Date
            $rate = 0
            if ($script:_lastDiskReadAt -ne [datetime]::MinValue) {
                $dt = ($nowAt - $script:_lastDiskReadAt).TotalSeconds
                if ($dt -gt 0) {
                    $rate = [int64](($nowBytes - $script:_lastDiskReadBytes) / $dt)
                    if ($rate -lt 0) { $rate = 0 }
                }
            }
            $script:_lastDiskReadBytes = $nowBytes
            $script:_lastDiskReadAt    = $nowAt
            return $rate
        } catch { return 0 }
    }
    try {
        $perf = Get-CimInstance -ClassName Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction Stop
        if ($perf -and $null -ne $perf.DiskReadBytesPersec) {
            return [int64]$perf.DiskReadBytesPersec
        }
    } catch { }
    try {
        $raw = Get-CimInstance -ClassName Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction Stop
        if (-not $raw) { return 0 }
        $nowBytes = [int64]$raw.DiskReadBytesPersec
        $nowAt    = Get-Date
        $rate = 0
        if ($script:_lastDiskReadAt -ne [datetime]::MinValue) {
            $dt = ($nowAt - $script:_lastDiskReadAt).TotalSeconds
            if ($dt -gt 0) {
                $rate = [int64](($nowBytes - $script:_lastDiskReadBytes) / $dt)
                if ($rate -lt 0) { $rate = 0 }
            }
        }
        $script:_lastDiskReadBytes = $nowBytes
        $script:_lastDiskReadAt    = $nowAt
        return $rate
    } catch { return 0 }
}

function Invoke-TsBenchRequest {
    # Hand the complete HTTP sequence to TypeScript in one subprocess:
    # optional warmup, KV reset, then one measured streaming request. The
    # request's final server timings and per-token events feed every metric.
    param(
        [int]$Port,
        [string]$Prompt,
        [int]$MaxTokens,
        [switch]$ReasoningOff,
        [switch]$Warmup,
        [ValidateSet("baseline", "prefill", "kv-fill")]
        [string]$WorkloadKind = "baseline",
        [int]$PrefillTargetTokens = 0,
        [int]$KvFillTargetTokens = 0
    )
    $node   = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $script = $env:CALIBR_TS_BENCH_SCRIPT
    $payload = [ordered]@{
        baseUrl      = "http://127.0.0.1:$Port"
        prompt       = $Prompt
        maxTokens    = $MaxTokens
        warmup       = [bool]$Warmup
        warmupMaxTokens = 8
        slotId       = 0
        seed         = 42
        reasoningOff = [bool]$ReasoningOff
        timeoutMs    = 900000
        workloadKind = $WorkloadKind
        prefillTargetTokens = $PrefillTargetTokens
        kvFillTargetTokens = $KvFillTargetTokens
    } | ConvertTo-Json -Compress -Depth 5
    # Use a UTF-8 temp file instead of stdin. Windows PowerShell can pipe
    # native-process stdin as UTF-16, which made Node read invalid JSON.
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-ts-bench-{0}.json" -f ([Guid]::NewGuid().ToString("N")))
    try {
        [System.IO.File]::WriteAllText($payloadPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
        $out  = & $node $script --json-file $payloadPath
        $text = (@($out) -join "`n").Trim()
        if (-not $text) { return [pscustomobject]@{ ok = $false; error = 'ts bench runner produced no output' } }
        try { return ($text | ConvertFrom-Json) }
        catch { return [pscustomobject]@{ ok = $false; error = "ts bench runner returned non-JSON: $($text.Substring(0, [Math]::Min(200, $text.Length)))" } }
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
}

function Resolve-TsBenchRunnerScript {
    # CLI runs inject CALIBR_TS_BENCH_SCRIPT directly. For local standalone
    # repo runs (`.\calibr.ps1 bench/all`), fall back to cli/dist so latency
    # measurements still work after `npm run build`. For packaged npm installs,
    # calibr.ps1 lives in package/engine while dist lives in package/dist.
    if ($env:CALIBR_TS_BENCH -eq '0') { return "" }
    if ($env:CALIBR_TS_BENCH_SCRIPT -and (Test-Path -LiteralPath $env:CALIBR_TS_BENCH_SCRIPT)) {
        return $env:CALIBR_TS_BENCH_SCRIPT
    }
    $candidates = @(
        (Join-Path $script:CALIBR_ROOT "cli\dist\engine\bench\benchRunnerCli.js"),
        (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\bench\benchRunnerCli.js")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return ""
}

function Resolve-TsBenchCoordinatorScript {
    if ($env:CALIBR_TS_COORDINATOR -eq '0') { return "" }
    if ($env:CALIBR_TS_COORDINATOR_SCRIPT -and (Test-Path -LiteralPath $env:CALIBR_TS_COORDINATOR_SCRIPT)) {
        return $env:CALIBR_TS_COORDINATOR_SCRIPT
    }
    $candidates = @(
        (Join-Path $script:CALIBR_ROOT "cli\dist\engine\bench\benchCoordinatorCli.js"),
        (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\bench\benchCoordinatorCli.js")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return ""
}

function Invoke-TsBenchCoordinator {
    param($item, $cfg, [int]$RunCount, [string]$logFile)
    # The current TS metric provider has parity for NVIDIA/CUDA. Keep the full
    # PowerShell coordinator on AMD/Metal/CPU until their native providers land.
    if ([string]$cfg.hardware.gpu_backend_hint -ne 'cuda') { return $null }
    $script = Resolve-TsBenchCoordinatorScript
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $root = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-ts-coordinator-{0}" -f ([Guid]::NewGuid().ToString("N")))
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    $payloadPath = Join-Path $root "payload.json"
    $resultPath = Join-Path $root "result.json"
    $eventPath = Join-Path $root "events.log"
    $payload = [ordered]@{
        item = $item
        cfg = $cfg
        runs = $RunCount
        minimalPolling = [bool]$MinimalPolling
        parentPid = $PID
        eventFile = $eventPath
        logFile = $logFile
        session = @{
            bench_session_id         = if ($script:BENCH_SESSION_ID)         { $script:BENCH_SESSION_ID }         else { 'unknown' }
            bench_session_started_at = if ($script:BENCH_SESSION_STARTED_AT) { $script:BENCH_SESSION_STARTED_AT } else { '' }
            llama_server_version     = if ($script:LLAMA_SERVER_VERSION)     { $script:LLAMA_SERVER_VERSION }     else { 'unknown' }
        }
    } | ConvertTo-Json -Compress -Depth 30
    $p = $null
    try {
        [System.IO.File]::WriteAllText($payloadPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $node
        $psi.Arguments = "{0} --json-file {1} --result-file {2}" -f (ConvertTo-ProcessArgument $script), (ConvertTo-ProcessArgument $payloadPath), (ConvertTo-ProcessArgument $resultPath)
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        if (-not $p) { return $null }
        $shown = 0
        while (-not $p.HasExited) {
            Start-Sleep -Milliseconds 100
            if (Test-Path -LiteralPath $eventPath) {
                $lines = @(Get-Content -LiteralPath $eventPath -ErrorAction SilentlyContinue)
                while ($shown -lt $lines.Count) {
                    Write-Host $lines[$shown]
                    $shown++
                }
            }
        }
        if (Test-Path -LiteralPath $eventPath) {
            $lines = @(Get-Content -LiteralPath $eventPath -ErrorAction SilentlyContinue)
            while ($shown -lt $lines.Count) {
                Write-Host $lines[$shown]
                $shown++
            }
        }
        if (-not (Test-Path -LiteralPath $resultPath)) { return $null }
        return (Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json)
    } catch {
        return $null
    } finally {
        if ($p -and -not $p.HasExited) {
            if ($IsWindows -or $env:OS -eq 'Windows_NT') {
                try { & taskkill /PID $p.Id /T /F | Out-Null } catch { }
            }
            try { if (-not $p.HasExited) { $p.Kill() } } catch { }
        }
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Resolve-TsMetricsPollerScript {
    if ($env:CALIBR_TS_METRICS -eq '0') { return "" }
    if ($env:CALIBR_TS_METRICS_SCRIPT -and (Test-Path -LiteralPath $env:CALIBR_TS_METRICS_SCRIPT)) {
        return $env:CALIBR_TS_METRICS_SCRIPT
    }
    $candidates = @(
        (Join-Path $script:CALIBR_ROOT "cli\dist\engine\bench\metricsPollerCli.js"),
        (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\bench\metricsPollerCli.js")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return ""
}

function Resolve-TsServerLifecycleScript {
    if ($env:CALIBR_TS_LIFECYCLE -eq '0') { return "" }
    if ($env:CALIBR_TS_LIFECYCLE_SCRIPT -and (Test-Path -LiteralPath $env:CALIBR_TS_LIFECYCLE_SCRIPT)) {
        return $env:CALIBR_TS_LIFECYCLE_SCRIPT
    }
    $candidates = @(
        (Join-Path $script:CALIBR_ROOT "cli\dist\engine\bench\serverLifecycleCli.js"),
        (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\bench\serverLifecycleCli.js")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return ""
}

function ConvertTo-ProcessArgument {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    return '"' + ($Value -replace '\\', '\\' -replace '"', '\"') + '"'
}

function Get-TsServerLifecycleStatus {
    param($Lifecycle)
    if (-not $Lifecycle -or -not (Test-Path -LiteralPath $Lifecycle.status_file)) { return $null }
    try {
        return (Get-Content -LiteralPath $Lifecycle.status_file -Raw -ErrorAction Stop | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Start-TsServerLifecycle {
    param(
        [string]$Executable,
        [string[]]$Arguments,
        [string]$BaseUrl,
        [int]$TimeoutMs
    )
    $script = Resolve-TsServerLifecycleScript
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $id = [Guid]::NewGuid().ToString("N")
    $root = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-lifecycle-{0}" -f $id)
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    $payloadPath = Join-Path $root "payload.json"
    $statusPath = Join-Path $root "status.json"
    $stopPath = Join-Path $root "stop"
    $stdoutPath = Join-Path $root "server.stdout.log"
    $stderrPath = Join-Path $root "server.stderr.log"
    $payload = [ordered]@{
        executable = $Executable
        args = @($Arguments)
        baseUrl = $BaseUrl
        timeoutMs = $TimeoutMs
        pollIntervalMs = 250
        statusFile = $statusPath
        stopFile = $stopPath
        stdoutFile = $stdoutPath
        stderrFile = $stderrPath
        parentPid = $PID
    } | ConvertTo-Json -Compress -Depth 10
    try {
        [System.IO.File]::WriteAllText($payloadPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $node
        $psi.Arguments = "{0} --json-file {1}" -f (ConvertTo-ProcessArgument $script), (ConvertTo-ProcessArgument $payloadPath)
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        if (-not $p) { throw "could not start TS lifecycle supervisor" }
        $stdoutTask = $p.StandardOutput.ReadToEndAsync()
        $stderrTask = $p.StandardError.ReadToEndAsync()
        $deadline = (Get-Date).AddSeconds(5)
        $status = $null
        while ((Get-Date) -lt $deadline -and -not $p.HasExited) {
            Start-Sleep -Milliseconds 25
            $status = Get-TsServerLifecycleStatus -Lifecycle @{ status_file = $statusPath }
            if ($status -and $status.serverPid) { break }
            if ($status -and $status.state -eq 'error') { break }
        }
        if (-not $status -or -not $status.serverPid) {
            try { if (-not $p.HasExited) { $p.Kill() } } catch { }
            throw "TS lifecycle supervisor did not publish a server PID"
        }
        return @{
            process = $p
            server_pid = [int]$status.serverPid
            status_file = $statusPath
            stop_file = $stopPath
            stdout_file = $stdoutPath
            stderr_file = $stderrPath
            payload_file = $payloadPath
            root = $root
            stdout_task = $stdoutTask
            stderr_task = $stderrTask
            kind = 'ts'
        }
    } catch {
        try { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        return $null
    }
}

function Stop-TsServerLifecycle {
    param($Lifecycle)
    if (-not $Lifecycle) { return "" }
    try {
        [System.IO.File]::WriteAllText($Lifecycle.stop_file, "stop", (New-Object System.Text.UTF8Encoding($false)))
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline -and -not $Lifecycle.process.HasExited) {
            Start-Sleep -Milliseconds 50
        }
        if (-not $Lifecycle.process.HasExited) {
            try { $Lifecycle.process.Kill() } catch { }
        }
        Start-Sleep -Milliseconds 100
        if (Test-Path -LiteralPath $Lifecycle.stderr_file) {
            return (Get-Content -LiteralPath $Lifecycle.stderr_file -Raw -ErrorAction SilentlyContinue)
        }
        return ""
    } finally {
        try { Remove-Item -LiteralPath $Lifecycle.root -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}

function Start-TsBenchMetricPoller {
    param(
        [int]$ProcessId,
        [int]$IntervalMs = 150
    )
    $script = Resolve-TsMetricsPollerScript
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $path = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bench-poll-{0}.jsonl" -f ([Guid]::NewGuid().ToString("N")))
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $node
        $psi.Arguments = "{0} --pid {1} --interval-ms {2} --out-file {3}" -f (ConvertTo-ProcessArgument $script), $ProcessId, $IntervalMs, (ConvertTo-ProcessArgument $path)
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        if (-not $p) { return $null }
        Start-Sleep -Milliseconds 40
        if ($p.HasExited) {
            try { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue } catch { }
            return $null
        }
        return @{ process = $p; path = $path; kind = 'ts' }
    } catch {
        try { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue } catch { }
        return $null
    }
}

function Invoke-OneBenchRun {
    # Execute one warmup-then-bench cycle for $item: spawn llama-server,
    # wait for ready, optional warmup, bench, parse stderr, tear down.
    # Returns a per-run hashtable (measurements + parsed-stderr fields).
    # No caching, no top-level identity fields, no JSON write. Appends to
    # $logFile so a multi-run session has a single log with run delimiters.
    param($item, $cfg, [int]$runIndex, [string]$logFile)

    Get-Process llama-server -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400

    Start-LinuxGpuMonitor   # stream radeontop for live VRAM/util (no-op off Linux / no radeontop)

    $exe   = $cfg.llama_server_exe
    $port  = [int]$cfg.bench.port
    $nPred = [int]$cfg.bench.n_predict
    $prompt= $cfg.bench.prompt

    $argStr = "-m `"$($item.model_path)`""
    if ($item.mmproj_path) { $argStr += " --mmproj `"$($item.mmproj_path)`"" }
    $slotSavePath = Join-Path (Split-Path $logFile -Parent) "slots"
    New-Item -ItemType Directory -Path $slotSavePath -Force | Out-Null
    $argStr += " $($item.extra_args) --port $port --host 127.0.0.1 --no-warmup --cache-ram 128 --slot-save-path `"$slotSavePath`""
    $serverArgs = @("-m", [string]$item.model_path)
    if ($item.mmproj_path) { $serverArgs += @("--mmproj", [string]$item.mmproj_path) }
    $serverArgs += @([string]$item.extra_args -split '\s+' | Where-Object { $_ })
    $serverArgs += @(
        "--port", [string]$port, "--host", "127.0.0.1", "--no-warmup",
        "--cache-ram", "128", "--slot-save-path", $slotSavePath
    )

    $gpuBaseline = Get-GpuSnapshot
    $vramBefore = $gpuBaseline.mem_mib
    $vramTotal = if ($null -ne $cfg.hardware.vram_total_mib) { [int]$cfg.hardware.vram_total_mib } else { 0 }
    $vramBaselinePct = if ($vramTotal -gt 0) { [math]::Round($vramBefore / $vramTotal, 4) } else { $null }
    $sharedBaseline = if ($cfg.wddm_detection.enable_shared_mem_counter) { Get-SharedGPUMemoryMib } else { 0 }
    if ($sharedBaseline -lt 0) { $sharedBaseline = 0 }
    $ramBaseline = Get-AvailableMemoryMib   # MiB free before load
    "===== RUN $runIndex =====" | Out-File -Encoding utf8 -Append $logFile
    "[CMD] $exe $argStr" | Out-File -Encoding utf8 -Append $logFile
    "[VRAM before: $vramBefore MiB; shared baseline: $sharedBaseline MiB; RAM avail: $ramBaseline MiB]" | Out-File -Encoding utf8 -Append $logFile

    $loadStart = Get-Date
    $lifecycle = Start-TsServerLifecycle `
        -Executable $exe `
        -Arguments $serverArgs `
        -BaseUrl "http://127.0.0.1:$port" `
        -TimeoutMs ([int]$cfg.bench.wait_sec_ready * 1000)
    if ($lifecycle) {
        $p = $lifecycle.process
        $serverPid = [int]$lifecycle.server_pid
        $outTask = $null
        $errTask = $null
    } else {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $exe
        $psi.Arguments = $argStr
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError  = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow  = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        $serverPid = $p.Id
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
    }

    # Phase marker: CLI uses these to drive the per-run flow widget. Grep-
    # stable single-word state name. See RunView's PHASE_RE / RUN_PHASES.
    Write-Host "[phase] loading_model"

    $deadline = (Get-Date).AddSeconds([int]$cfg.bench.wait_sec_ready)
    $ready = $false
    $peakVram = $vramBefore
    $vramTrack = @{ process_peak = -1; external_peak = -1 }
    $peakShared = 0
    $peakPower = 0.0
    $peakTemp = 0
    $utilSum = 0
    $utilCount = 0
    $minRam = $ramBaseline       # min available => peak used
    $peakDiskRead = 0            # bytes/sec, load phase only
    $trackProcessVram = {
        param([int]$totalVramNow)
        $procVram = Get-GpuProcessMemoryMib -ProcessId $serverPid
        if ($procVram -ge 0) {
            if ($procVram -gt $vramTrack.process_peak) { $vramTrack.process_peak = $procVram }
            $external = [Math]::Max(0, $totalVramNow - $procVram)
            if ($external -gt $vramTrack.external_peak) { $vramTrack.external_peak = $external }
        }
    }
    $wc = if ($lifecycle) { $null } else { New-Object System.Net.WebClient }
    while ((Get-Date) -lt $deadline -and -not $p.HasExited) {
        Start-Sleep -Milliseconds 500
        if ($MinimalPolling) {
            # Cheap path: just VRAM + readiness check, no power/temp/util/RAM/disk.
            # Skips the [poll] emit entirely; the CLI's live strip stays blank.
            # Get-GpuSnapshot wraps nvidia-smi in try/catch and falls back to
            # sysfs on Linux, so this never throws when nvidia-smi is absent.
            $vNow = (Get-GpuSnapshot).mem_mib
            if ($vNow -gt $peakVram) { $peakVram = $vNow }
            & $trackProcessVram $vNow
            if ($cfg.wddm_detection.enable_shared_mem_counter) {
                $s = Get-SharedGPUMemoryMib
                if ($s -ge 0) {
                    $delta = $s - $sharedBaseline
                    if ($delta -gt $peakShared) { $peakShared = $delta }
                }
            }
        } else {
            $snap = Get-GpuSnapshot
            if ($snap.mem_mib  -gt $peakVram)  { $peakVram  = $snap.mem_mib }
            & $trackProcessVram $snap.mem_mib
            if ($snap.power_w  -gt $peakPower) { $peakPower = $snap.power_w }
            if ($snap.temp_c   -gt $peakTemp)  { $peakTemp  = $snap.temp_c }
            if ($snap.util_pct -ge 0) { $utilSum += $snap.util_pct; $utilCount++ }
            if ($cfg.wddm_detection.enable_shared_mem_counter) {
                $s = Get-SharedGPUMemoryMib
                if ($s -ge 0) {
                    $delta = $s - $sharedBaseline
                    if ($delta -gt $peakShared) { $peakShared = $delta }
                }
            }
            $ramNow = Get-AvailableMemoryMib
            if ($ramNow -ge 0 -and ($minRam -lt 0 -or $ramNow -lt $minRam)) { $minRam = $ramNow }
            $diskNow = Get-DiskReadBytesPerSec
            if ($diskNow -gt $peakDiskRead) { $peakDiskRead = $diskNow }
            # Live poll marker for the CLI's real-time strip. Structured
            # key=value, grep-stable, filtered from the visible log on the
            # CLI side. Floats formatted with InvariantCulture so the
            # decimal point is always '.' (PowerShell on Italian Windows
            # would otherwise emit '42,14' and the JS parser would
            # Number("42,14") -> NaN -> 0 on the CLI).
            $ramUsedNow = if ($ramBaseline -ge 0 -and $ramNow -ge 0) { $ramBaseline - $ramNow } else { 0 }
            $diskMBNow  = [math]::Round($diskNow / 1MB, 1)
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $powStr  = $snap.power_w.ToString($inv)
            $diskStr = $diskMBNow.ToString($inv)
            Write-Host ("[poll] gpu_mem={0} gpu_pow={1} gpu_temp={2} gpu_util={3} ram_used={4} disk_r={5}" -f $snap.mem_mib, $powStr, $snap.temp_c, $snap.util_pct, $ramUsedNow, $diskStr)
        }
        if ($lifecycle) {
            $lifecycleStatus = Get-TsServerLifecycleStatus -Lifecycle $lifecycle
            if ($lifecycleStatus -and $lifecycleStatus.state -eq 'ready') {
                $ready = $true
                break
            }
            if ($lifecycleStatus -and $lifecycleStatus.state -in @('timeout', 'exited', 'error')) { break }
        } else {
            try {
                $content = $wc.DownloadString("http://127.0.0.1:$port/v1/models")
                if ($content.Length -gt 10) { $ready = $true; break }
            } catch { }
        }
    }
    if ($wc) { $wc.Dispose() }
    $lifecycleStatus = if ($lifecycle) { Get-TsServerLifecycleStatus -Lifecycle $lifecycle } else { $null }
    $loadSec = if ($lifecycleStatus -and $null -ne $lifecycleStatus.loadMs) {
        [math]::Round([double]$lifecycleStatus.loadMs / 1000, 2)
    } else {
        [math]::Round(((Get-Date) - $loadStart).TotalSeconds, 2)
    }

    if ($ready) { Write-Host "[phase] server_ready" }

    $run = [ordered]@{
        run_index       = $runIndex
        timestamp       = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss")
        vram_before_mib = $vramBefore
        vram_peak_mib   = $peakVram
        vram_baseline_mib = $vramBefore
        vram_baseline_pct = $vramBaselinePct
        vram_total_peak_mib = $peakVram
        vram_process_peak_mib = if ($vramTrack.process_peak -ge 0) { $vramTrack.process_peak } else { $null }
        vram_external_peak_mib = if ($vramTrack.external_peak -ge 0) { $vramTrack.external_peak } else { $null }
        shared_peak_mib = $peakShared
        load_sec        = $loadSec
        ready           = $ready
        ok              = $false
        error           = $null
        # Extended metrics (added in v0.1.3). Defaults are sensible
        # null/zero so the schema stays uniform across all runs.
        ttft_sec             = $null   # set after the bench POST returns
        prompt_ms            = $null
        ttfr_ms              = $null
        e2e_ttft_ms          = $null
        ttfh_ms              = $null
        stream_open_ms       = $null
        client_ttft_ms       = $null
        e2e_first_reasoning_ms = $null
        e2e_first_content_ms = $null
        reasoning_delay_ms   = $null
        e2e_latency_ms       = $null
        server_prefill_ms    = $null
        server_ttft_ms       = $null
        tpot_ms              = $null
        itl_p95_ms           = $null
        delivery_gap_median_ms = $null
        delivery_gap_p95_ms  = $null
        delivery_gap_max_ms  = $null
        workload_prepare_ms  = $null
        workload_prompt_tokens = $null
        workload_target_error_tokens = $null
        kv_fill_ms            = $null
        kv_fill_cached_tokens = $null
        total_request_ms     = $null
        latency_total_request_ms = $null
        latency_error        = $null
        gpu_power_peak_w     = [math]::Round($peakPower, 1)
        gpu_temp_peak_c      = $peakTemp
        gpu_util_avg_pct     = if ($utilCount -gt 0) { [int]($utilSum / $utilCount) } else { 0 }
        ram_baseline_mib     = $ramBaseline
        ram_used_peak_mib    = if ($ramBaseline -ge 0 -and $minRam -ge 0) { [int]($ramBaseline - $minRam) } else { 0 }
        disk_read_peak_mb_s  = [math]::Round($peakDiskRead / 1MB, 1)
        process_working_set_peak_mib = $null
        process_private_bytes_peak_mib = $null
        process_virtual_bytes_peak_mib = $null
        process_disk_read_bytes_delta = $null
        process_disk_read_peak_mb_s = $null
    }

    if ($ready) {
        # Use /v1/chat/completions instead of /completion so llama-server
        # applies the chat template baked into the GGUF (Jinja). /completion
        # tokenizes the prompt raw - fine for Llama/Qwen which are forgiving,
        # but Granite ships a structured system prompt and Gemma 4 uses
        # asymmetric turn markers (<|turn> / <turn|>); both never generate
        # anything sensible without the template, and the bench then records
        # "unsupported architecture" / "server didn't become ready" instead
        # of a real measurement. Same `timings` field (prompt_n,
        # prompt_per_second, predicted_n, predicted_per_second, prompt_ms) is
        # returned by llama-server on this endpoint too, so the metric
        # pipeline below is untouched.
        $reqBody = @{
            messages    = @(@{ role = 'user'; content = $prompt })
            max_tokens  = $nPred
            temperature = 0.0
            stream      = $false
            cache_prompt = $false
        }
        if ($item.reasoning_mode -eq "off") { $reqBody["enable_thinking"] = $false }
        $body = $reqBody | ConvertTo-Json -Compress -Depth 5
        Write-Host "[phase] sending_prompt"
        $requestStart = Get-Date
        $inferencePoller = if (-not $MinimalPolling) { Start-BenchMetricPoller -ProcessId $serverPid } else { $null }
        try {
            $tsBenchScript = Resolve-TsBenchRunnerScript
            if ($tsBenchScript) {
                # One Node call owns warmup + reset + the measured streaming
                # request while this poller samples the complete sequence.
                $env:CALIBR_TS_BENCH_SCRIPT = $tsBenchScript
                $resp = Invoke-TsBenchRequest `
                    -Port $port `
                    -Prompt $prompt `
                    -MaxTokens $nPred `
                    -ReasoningOff:($item.reasoning_mode -eq "off") `
                    -Warmup:([bool]$cfg.bench.warmup -and -not [bool]$item.mmproj_path) `
                    -WorkloadKind $(if ($item.workload_kind) { $item.workload_kind } else { 'baseline' }) `
                    -PrefillTargetTokens $(if ($item.prefill_target_tokens) { [int]$item.prefill_target_tokens } else { 0 }) `
                    -KvFillTargetTokens $(if ($item.kv_fill_target_tokens) { [int]$item.kv_fill_target_tokens } else { 0 })
                if (-not $resp.ok) { throw "ts bench runner: $($resp.error)" }
                if ($null -ne $resp.total_request_ms) { $run.total_request_ms = [math]::Round([double]$resp.total_request_ms, 2) }
                if ($null -ne $resp.ttfr_ms) { $run.ttfr_ms = [math]::Round([double]$resp.ttfr_ms, 2) }
                if ($null -ne $resp.e2e_ttft_ms) { $run.e2e_ttft_ms = [math]::Round([double]$resp.e2e_ttft_ms, 2) }
                foreach ($metric in @(
                    'ttfh_ms', 'stream_open_ms', 'client_ttft_ms',
                    'e2e_first_reasoning_ms', 'e2e_first_content_ms', 'reasoning_delay_ms',
                    'e2e_latency_ms', 'server_prefill_ms', 'server_ttft_ms', 'tpot_ms',
                    'itl_p95_ms', 'delivery_gap_median_ms', 'delivery_gap_p95_ms', 'delivery_gap_max_ms',
                    'workload_prepare_ms', 'workload_prompt_tokens', 'workload_target_error_tokens',
                    'kv_fill_ms', 'kv_fill_cached_tokens'
                )) {
                    if ($null -ne $resp.$metric) { $run.$metric = [math]::Round([double]$resp.$metric, 3) }
                }
                if ($null -ne $resp.latency_total_request_ms) {
                    $run.latency_total_request_ms = [math]::Round([double]$resp.latency_total_request_ms, 2)
                }
                if ($resp.latency_error) { $run.latency_error = [string]$resp.latency_error }
            } else {
                if ($item.workload_kind -and $item.workload_kind -ne 'baseline') {
                    throw "workload '$($item.workload_kind)' requires the TypeScript benchmark runner"
                }
                if ($cfg.bench.warmup) {
                    try {
                        $warmupReq = @{
                            messages    = @(@{ role = 'user'; content = $prompt })
                            max_tokens  = 8
                            temperature = 0.0
                            stream      = $false
                            cache_prompt = $true
                        }
                        if ($item.reasoning_mode -eq "off") { $warmupReq["enable_thinking"] = $false }
                        $wBody = $warmupReq | ConvertTo-Json -Compress -Depth 5
                        Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/chat/completions" -Method Post -Body $wBody -ContentType "application/json" -TimeoutSec 300 | Out-Null
                    } catch { }
                }
                $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/chat/completions" -Method Post -Body $body -ContentType "application/json" -TimeoutSec 900
            }
            if ($null -eq $run.total_request_ms) {
                $run.total_request_ms = [math]::Round(((Get-Date) - $requestStart).TotalMilliseconds, 2)
            }
            $run.ok = $true
            if ($resp.timings) {
                $run.prompt_n   = $resp.timings.prompt_n
                $run.prompt_tps = [math]::Round($resp.timings.prompt_per_second, 2)
                if ($null -ne $resp.timings.prompt_ms) { $run.prompt_ms = [math]::Round([double]$resp.timings.prompt_ms, 2) }
                $run.eval_n     = $resp.timings.predicted_n
                # eval_tps guard: when the model emits ~1 token (e.g. it hits
                # EOS immediately on a bare prompt), predicted_ms rounds to 0
                # and llama.cpp returns predicted_per_second = 1000000 - a
                # sentinel, not a real speed. Recording it blows out the report
                # (bar-chart scale, winner pick). Treat <2 tokens or zero time
                # as unmeasured (null) instead.
                $predN  = [int]$resp.timings.predicted_n
                $predMs = if ($null -ne $resp.timings.predicted_ms) { [double]$resp.timings.predicted_ms } else { 0 }
                if ($predN -ge 2 -and $predMs -gt 0) {
                    $run.eval_tps = [math]::Round($resp.timings.predicted_per_second, 2)
                } else {
                    $run.eval_tps = $null   # unmeasured: too few tokens to time
                }
                # Legacy report field: prefer the real streamed time-to-first
                # content when available, otherwise keep the old prompt-ms
                # approximation so older report views remain meaningful.
                $headlineTtft = if ($null -ne $run.server_ttft_ms) { $run.server_ttft_ms } elseif ($null -ne $run.client_ttft_ms) { $run.client_ttft_ms } else { $run.e2e_ttft_ms }
                if ($null -ne $headlineTtft) {
                    $run.ttft_sec = [math]::Round([double]$headlineTtft / 1000, 3)
                } elseif ($null -ne $run.prompt_ms) {
                    $run.ttft_sec = [math]::Round([double]$run.prompt_ms / 1000, 3)
                }
            }
        } catch {
            $run.total_request_ms = [math]::Round(((Get-Date) - $requestStart).TotalMilliseconds, 2)
            $run.error = $_.Exception.Message
        } finally {
            $pollSamples = @(Stop-BenchMetricPoller -Poller $inferencePoller)
            $processDiskReadStart = $null
            $processDiskReadEnd = $null
            foreach ($sample in $pollSamples) {
                $mem = if ($null -ne $sample.gpu_mem_mib) { [int]$sample.gpu_mem_mib } else { 0 }
                if ($mem -gt $run.vram_peak_mib)       { $run.vram_peak_mib = $mem }
                if ($mem -gt $run.vram_total_peak_mib) { $run.vram_total_peak_mib = $mem }

                $procMem = if ($null -ne $sample.process_vram_mib) { [int]$sample.process_vram_mib } else { -1 }
                if ($procMem -ge 0 -and ($null -eq $run.vram_process_peak_mib -or $procMem -gt $run.vram_process_peak_mib)) {
                    $run.vram_process_peak_mib = $procMem
                }
                if ($procMem -ge 0) {
                    $external = [Math]::Max(0, $mem - $procMem)
                    if ($null -eq $run.vram_external_peak_mib -or $external -gt $run.vram_external_peak_mib) {
                        $run.vram_external_peak_mib = $external
                    }
                }

                $pow = if ($null -ne $sample.gpu_power_w) { [double]$sample.gpu_power_w } else { 0.0 }
                if ($pow -gt $run.gpu_power_peak_w) { $run.gpu_power_peak_w = [math]::Round($pow, 1) }
                $tmp = if ($null -ne $sample.gpu_temp_c) { [int]$sample.gpu_temp_c } else { 0 }
                if ($tmp -gt $run.gpu_temp_peak_c) { $run.gpu_temp_peak_c = $tmp }
                $util = if ($null -ne $sample.gpu_util_pct) { [int]$sample.gpu_util_pct } else { -1 }
                if ($util -ge 0) { $utilSum += $util; $utilCount++ }

                $sharedNow = if ($null -ne $sample.shared_mib) { [int]$sample.shared_mib } else { -1 }
                if ($sharedNow -ge 0) {
                    $delta = $sharedNow - $sharedBaseline
                    if ($delta -gt $run.shared_peak_mib) { $run.shared_peak_mib = $delta }
                }
                $ramNow = if ($null -ne $sample.ram_avail_mib) { [int]$sample.ram_avail_mib } else { -1 }
                if ($ramBaseline -ge 0 -and $ramNow -ge 0) {
                    $usedNow = $ramBaseline - $ramNow
                    if ($usedNow -gt $run.ram_used_peak_mib) { $run.ram_used_peak_mib = [int]$usedNow }
                }

                $procWs = if ($null -ne $sample.process_working_set_mib) { [double]$sample.process_working_set_mib } else { -1 }
                if ($procWs -ge 0 -and ($null -eq $run.process_working_set_peak_mib -or $procWs -gt [double]$run.process_working_set_peak_mib)) {
                    $run.process_working_set_peak_mib = [int]$procWs
                }
                $procPrivate = if ($null -ne $sample.process_private_bytes_mib) { [double]$sample.process_private_bytes_mib } else { -1 }
                if ($procPrivate -ge 0 -and ($null -eq $run.process_private_bytes_peak_mib -or $procPrivate -gt [double]$run.process_private_bytes_peak_mib)) {
                    $run.process_private_bytes_peak_mib = [int]$procPrivate
                }
                $procVirtual = if ($null -ne $sample.process_virtual_bytes_mib) { [double]$sample.process_virtual_bytes_mib } else { -1 }
                if ($procVirtual -ge 0 -and ($null -eq $run.process_virtual_bytes_peak_mib -or $procVirtual -gt [double]$run.process_virtual_bytes_peak_mib)) {
                    $run.process_virtual_bytes_peak_mib = [int]$procVirtual
                }
                $procReadBytes = if ($null -ne $sample.process_disk_read_bytes) { [int64]$sample.process_disk_read_bytes } else { -1 }
                if ($procReadBytes -ge 0) {
                    if ($null -eq $processDiskReadStart) { $processDiskReadStart = $procReadBytes }
                    if ($null -eq $processDiskReadEnd -or $procReadBytes -gt $processDiskReadEnd) { $processDiskReadEnd = $procReadBytes }
                    $run.process_disk_read_bytes_delta = [int64][Math]::Max(0, $processDiskReadEnd - $processDiskReadStart)
                }
                $procReadRate = if ($null -ne $sample.process_disk_read_mb_s) { [double]$sample.process_disk_read_mb_s } else { -1 }
                if ($procReadRate -ge 0 -and ($null -eq $run.process_disk_read_peak_mb_s -or $procReadRate -gt [double]$run.process_disk_read_peak_mb_s)) {
                    $run.process_disk_read_peak_mb_s = [math]::Round($procReadRate, 1)
                }
                $diskReadRate = if ($null -ne $sample.disk_read_mb_s) { [double]$sample.disk_read_mb_s } else { -1 }
                if ($diskReadRate -ge 0 -and $diskReadRate -gt [double]$run.disk_read_peak_mb_s) {
                    $run.disk_read_peak_mb_s = [math]::Round($diskReadRate, 1)
                }
            }
            if ($utilCount -gt 0) { $run.gpu_util_avg_pct = [int]($utilSum / $utilCount) }
        }

        # Post-bench snapshot: grabs peaks of GPU/RAM at the moment the model
        # is still resident. The background poller above covers the synchronous
        # POST window; this one-shot remains as a final steady-state sample.
        $snap = Get-GpuSnapshot
        # On Linux the streamed radeontop dump can lag behind on a fast bench;
        # take one accurate one-shot read at this peak moment (the server is
        # still up, so the model is still resident on the GPU).
        $vramSnap = $snap.mem_mib
        $vramFresh = Get-LinuxGpuVramFresh
        if ($vramFresh -ge 0) { $vramSnap = $vramFresh }
        & $trackProcessVram $vramSnap
        if ($vramSnap     -gt $run.vram_peak_mib)        { $run.vram_peak_mib       = $vramSnap }
        if ($vramSnap     -gt $run.vram_total_peak_mib)  { $run.vram_total_peak_mib = $vramSnap }
        if ($vramTrack.process_peak -ge 0)               { $run.vram_process_peak_mib = $vramTrack.process_peak }
        if ($vramTrack.external_peak -ge 0)              { $run.vram_external_peak_mib = $vramTrack.external_peak }
        if ($snap.power_w  -gt $run.gpu_power_peak_w)     { $run.gpu_power_peak_w    = [math]::Round($snap.power_w, 1) }
        if ($snap.temp_c   -gt $run.gpu_temp_peak_c)      { $run.gpu_temp_peak_c     = $snap.temp_c }
        if ($cfg.wddm_detection.enable_shared_mem_counter) {
            $s = Get-SharedGPUMemoryMib
            if ($s -ge 0) {
                $delta = $s - $sharedBaseline
                if ($delta -gt $run.shared_peak_mib) { $run.shared_peak_mib = $delta }
            }
        }
        $ramNow = Get-AvailableMemoryMib
        if ($ramBaseline -ge 0 -and $ramNow -ge 0) {
            $usedNow = $ramBaseline - $ramNow
            if ($usedNow -gt $run.ram_used_peak_mib) { $run.ram_used_peak_mib = [int]$usedNow }
        }
    }

    if ($lifecycle) {
        $err = Stop-TsServerLifecycle -Lifecycle $lifecycle
    } else {
        if (-not $p.HasExited) { try { $p.Kill() } catch { } }
        Start-Sleep -Milliseconds 700
        try { $err = $errTask.GetAwaiter().GetResult() } catch { $err = "" }
    }
    Stop-LinuxGpuMonitor

    "`n===== STDERR (run $runIndex) =====" | Out-File -Encoding utf8 -Append $logFile
    $err | Out-File -Encoding utf8 -Append $logFile

    $tsFinalizedRun = Invoke-TsFinalizeBenchRun -run $run -stderr $err -cfg $cfg
    if ($null -ne $tsFinalizedRun) {
        $run = $tsFinalizedRun
    } else {
        $patterns = @{
            cpu_model_mib    = 'CPU model buffer size\s*=\s*([\d\.]+)'
            cuda_model_mib   = 'CUDA0 model buffer size\s*=\s*([\d\.]+)'
            kv_cache_mib     = 'CUDA0 KV buffer size\s*=\s*([\d\.]+)'
            compute_cuda_mib = 'CUDA0 compute buffer size\s*=\s*([\d\.]+)'
            compute_host_mib = 'CUDA_Host compute buffer size\s*=\s*([\d\.]+)'
            layers_offloaded = 'offloaded (\d+)/(\d+) layers'
            effective_context_size = 'new slot, n_ctx\s*=\s*(\d+)'
            effective_parallel_slots = 'initializing slots, n_slots\s*=\s*(\d+)'
            effective_n_parallel = 'n_parallel\s*(?:is set to auto,\s*using\s*)?n_parallel\s*=\s*(\d+)'
        }
        foreach ($k in $patterns.Keys) {
            $m = [regex]::Match($err, $patterns[$k])
            if ($m.Success) {
                if ($k -eq 'layers_offloaded') { $run[$k] = "$($m.Groups[1].Value)/$($m.Groups[2].Value)" }
                elseif ($k -match '^effective_') { $run[$k] = [int]$m.Groups[1].Value }
                else { $run[$k] = [double]$m.Groups[1].Value }
            }
        }
        if ($err -match 'Flash Attention was auto, set to disabled') { $run.flash_attention_state = 'auto-disabled' }
        elseif ($err -match '(?i)flash attention.*disabled') { $run.flash_attention_state = 'disabled' }
        elseif ($err -match '(?i)flash attention.*enabled') { $run.flash_attention_state = 'enabled' }
        # Trap llama.cpp builds that don't recognize a model's architecture.
        $mArch = [regex]::Match($err, "unknown model architecture: '([^']+)'")
        if ($mArch.Success) { $run.unsupported_architecture = $mArch.Groups[1].Value }
        if ($err -match 'successfully fit params') { $run.fit_status = "success" }
        elseif ($err -match 'failed to fit params') { $run.fit_status = "not_fit" }
        else { $run.fit_status = "unknown" }

        $vramTotal = if ($null -ne $cfg.hardware.vram_total_mib) { [int]$cfg.hardware.vram_total_mib } else { 0 }
        $satRatio = if ($vramTotal -gt 0) { $run.vram_peak_mib / $vramTotal } else { 0 }
        $run.wddm_vram_saturation = [math]::Round($satRatio, 3)
        $confirmThresh = if ($cfg.wddm_detection.shared_delta_confirm_mib) { [int]$cfg.wddm_detection.shared_delta_confirm_mib } else { 500 }
        $run.wddm_flag_shared_pos = ($run.shared_peak_mib -ge $confirmThresh)
        $run.fit_status = Resolve-FitStatus -Status $run.fit_status -Ok $run.ok -SharedPeakMib $run.shared_peak_mib -SharedConfirmMib $confirmThresh
        $run.fit_status_source = if ($run.fit_status -eq 'success' -or $run.fit_status -eq 'not_fit') { 'llama.cpp' } else { 'not-observed' }
        $run.fit_observation_delta = Get-FitObservationDelta -Status $run.fit_status -Ok $run.ok
    }

    Write-Host "[phase] run_complete"
    return $run
}

function Invoke-OneBench {
    # Drive N runs of a single planning $item and persist one result file.
    # Cache check follows spec/n-run-median.md "Cache invalidation": failed
    # results are cached as-is (definitive negative); successful results
    # need a `runs` array of length N to be cache-hits; pre-v1.1.0 success
    # files (no `runs` array) are treated as length-one for `-Runs 1` only.
    # On any single-run failure, writes the existing single-record failure
    # JSON (no `runs` array) and returns immediately; preserves the v1.0.0
    # unsupported_architecture short-circuit.
    param($item, $cfg)

    $jsonFile = Join-Path $CALIBR_RESULTS_DIR "$($item.id).json"
    $logFile  = Join-Path $CALIBR_LOGS_DIR    "$($item.id).log"
    $confirmMibLocal = if ($cfg.wddm_detection -and $null -ne $cfg.wddm_detection.shared_delta_confirm_mib) {
        [int]$cfg.wddm_detection.shared_delta_confirm_mib
    } else { 500 }

    $stampCachedResult = {
        param($cachedResult)
        if (-not ($cachedResult.PSObject.Properties.Name -contains 'measurement_session_id')) {
            $cachedResult | Add-Member -NotePropertyName measurement_session_id -NotePropertyValue $cachedResult.bench_session_id -Force
            $cachedResult | Add-Member -NotePropertyName measurement_session_started_at -NotePropertyValue $cachedResult.bench_session_started_at -Force
        }
        $cachedResult | Add-Member -NotePropertyName bench_session_id -NotePropertyValue $(if ($script:BENCH_SESSION_ID) { $script:BENCH_SESSION_ID } else { 'unknown' }) -Force
        $cachedResult | Add-Member -NotePropertyName bench_session_started_at -NotePropertyValue $(if ($script:BENCH_SESSION_STARTED_AT) { $script:BENCH_SESSION_STARTED_AT } else { '' }) -Force
        if (-not ($cachedResult.PSObject.Properties.Name -contains 'row_role') -or -not $cachedResult.row_role) {
            $cachedResult | Add-Member -NotePropertyName row_role -NotePropertyValue (Get-BenchRowRole -Item $cachedResult) -Force
        }
        $cachedResult | Add-Member -NotePropertyName cache_reused -NotePropertyValue $true -Force
        $cachedResult | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $jsonFile
        return $cachedResult
    }

    # Pre-flight: the model .gguf (and its mmproj, if any) must exist on disk.
    # When a model was rotated/deleted but the catalog/plan still reference it,
    # llama-server just exits with "No such file or directory" and the run
    # surfaces as the opaque "server didn't become ready". Catch it up front and
    # fail with an actionable reason. Not cached (the file may come back via
    # re-download); we re-check on every bench.
    $missingFiles = @()
    if (-not (Test-Path -LiteralPath $item.model_path)) { $missingFiles += $item.model_path }
    if ($item.mmproj_path -and -not (Test-Path -LiteralPath $item.mmproj_path)) { $missingFiles += $item.mmproj_path }
    if ($missingFiles.Count -gt 0) {
        $failResult = [ordered]@{
            metric_schema_version = 13
            id = $item.id; label = $item.label; model = $item.model; variant = $item.variant
            run_config_id = $item.run_config_id; workload_id = $item.workload_id
            series = $item.series; level = $item.level; sweep = $item.sweep
            workload_kind = if ($item.workload_kind) { $item.workload_kind } else { 'baseline' }
            control_kind = $item.control_kind
            row_role = Get-BenchRowRole -Item $item
            fair_control_target_id = $item.fair_control_target_id
            fair_control_matched_dims = $item.fair_control_matched_dims
            fair_control_reason = $item.fair_control_reason
            prefill_target_tokens = if ($item.prefill_target_tokens) { [int]$item.prefill_target_tokens } else { 0 }
            kv_fill_target_tokens = if ($item.kv_fill_target_tokens) { [int]$item.kv_fill_target_tokens } else { 0 }
            conditional_kind = $item.conditional_kind
            conditional_source_id = $item.conditional_source_id
            reasoning_mode = $item.reasoning_mode; template_note = $item.template_note
            model_size_bytes = $item.model_size_bytes
            gguf_context_length = $item.gguf_context_length; gguf_architecture = $item.gguf_architecture
            gguf_total_parameter_count = $item.gguf_total_parameter_count
            gguf_total_parameter_count_source = $item.gguf_total_parameter_count_source
            gguf_active_parameter_count = $item.gguf_active_parameter_count
            gguf_active_parameter_count_source = $item.gguf_active_parameter_count_source
            timestamp = (Get-Date).ToUniversalTime().ToString('o')
            model_path = $item.model_path; mmproj_path = $item.mmproj_path
            extra_args = $item.extra_args
            vram_before_mib = $null; vram_peak_mib = $null; shared_peak_mib = $null
            vram_baseline_mib = $null; vram_baseline_pct = $null
            vram_total_peak_mib = $null; vram_process_peak_mib = $null; vram_external_peak_mib = $null
            load_sec = $null; ready = $false; ok = $false
            error = "model file(s) not found on disk: " + ($missingFiles -join ', ')
            fit_status = "unknown"; fit_status_source = "not-observed"
            fit_observation_delta = "not_comparable"; unsupported_architecture = $null
            failure_reason = 'model_missing'
            failure = [ordered]@{
                phase = 'preflight'; cause = 'model_missing'
                evidence = "model file(s) not found on disk: " + ($missingFiles -join ', ')
                action = 'skip_config_continue'; retryable = $false
                attempts = 1; retry_exhausted = $false
            }
            bench_session_id         = if ($script:BENCH_SESSION_ID)         { $script:BENCH_SESSION_ID }         else { 'unknown' }
            bench_session_started_at = if ($script:BENCH_SESSION_STARTED_AT) { $script:BENCH_SESSION_STARTED_AT } else { '' }
            llama_server_version     = if ($script:LLAMA_SERVER_VERSION)     { $script:LLAMA_SERVER_VERSION }     else { 'unknown' }
            llama_server_exe         = if ($cfg.llama_server_exe)            { $cfg.llama_server_exe }            else { '' }
        }
        # Don't persist a results JSON: this is an environment problem, not a
        # benchmark negative, so a later re-download + bench should just retry.
        if (Test-Path $jsonFile) { Remove-Item -LiteralPath $jsonFile -Force -ErrorAction SilentlyContinue }
        Write-BenchStatusLine -item $item -result $failResult
        return $failResult
    }

    # Resolve N: CLI flag > config > default 3. Minimum 1.
    $N = if ($Runs -gt 0) { $Runs }
         elseif ($null -ne $cfg.bench.runs_per_config) { [int]$cfg.bench.runs_per_config }
         else { 3 }
    if ($N -lt 1) { $N = 1 }

    # Cache check
    $freshOptimizeExecution = ($item.benchmark_scope -eq 'optimize-model')
    if ((Test-Path $jsonFile) -and (-not $Force) -and (-not $freshOptimizeExecution)) {
        $cached = Get-Content $jsonFile -Raw | ConvertFrom-Json
        if (-not $cached.ok) {
            # Cached failure: re-run automatically when the recorded
            # llama_server_version differs from the current build. Otherwise
            # the user gets stuck seeing yesterday's "unsupported_arch" forever
            # even after upgrading llama.cpp. Same-version failures stay
            # cached (definitive negative on the current binary).
            # Pre-v0.1.6 result JSONs lack the field; treat them as 'unknown'
            # so they always differ from a known current version and re-run.
            $cachedVer = if ($cached.PSObject.Properties.Name -contains 'llama_server_version') { [string]$cached.llama_server_version } else { 'unknown' }
            if ($cachedVer -ne $script:LLAMA_SERVER_VERSION) {
                Write-Host ("[{0}] cached failure from llama-server {1}, current is {2} - re-running" -f $item.id, $cachedVer, $script:LLAMA_SERVER_VERSION) -ForegroundColor DarkYellow
            } else {
                Write-Host ("[{0}] cached failure (use -Force to retry)" -f $item.id) -ForegroundColor DarkGray
                return (& $stampCachedResult $cached)
            }
        } else {
            if ($null -ne $cached.runs -and $cached.runs.Count -eq $N) {
                Write-Host ("[{0}] cached N={1} (use -Force to rerun)" -f $item.id, $N) -ForegroundColor DarkGray
                return (& $stampCachedResult $cached)
            }
            if ($null -eq $cached.runs -and $N -eq 1) {
                Write-Host ("[{0}] cached legacy N=1 (use -Force to rerun)" -f $item.id) -ForegroundColor DarkGray
                return (& $stampCachedResult $cached)
            }
            $haveN = if ($null -ne $cached.runs) { $cached.runs.Count } else { 0 }
            Write-Host ("[{0}] cache miss (have N={1}, want N={2}) - re-running" -f $item.id, $haveN, $N) -ForegroundColor DarkGray
        }
    }

    # Fresh log for this bench session
    Set-Content -Encoding utf8 -Path $logFile -Value ""

    $coordinated = Invoke-TsBenchCoordinator -item $item -cfg $cfg -RunCount $N -logFile $logFile
    if ($null -ne $coordinated -and $null -ne $coordinated.result) {
        $result = $coordinated.result
        $result | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $jsonFile
        Write-BenchStatusLine -item $item -result $result
        return $result
    }

    $runs = @()
    for ($i = 0; $i -lt $N; $i++) {
        if ($N -gt 1) {
            Write-Host ("  run {0}/{1}" -f ($i + 1), $N) -ForegroundColor DarkGray
        }
        $maxAttempts = 3
        $attempt = 0
        do {
            $attempt++
            if ($attempt -gt 1) {
                Write-Host ("  retry {0}/{1}" -f $attempt, $maxAttempts) -ForegroundColor DarkYellow
            }
            $r = Invoke-OneBenchRun -item $item -cfg $cfg -runIndex $i -logFile $logFile
            if ($r.ok) { break }
            $attemptFailure = Get-RuntimeFailureFromResult `
                -result $r -item $item -attempt $attempt -maxAttempts $maxAttempts
        } while ($attemptFailure.retryable -and -not $attemptFailure.retry_exhausted)

        if (-not $r.ok) {
            # Single-record failure shape (no `runs` array): definitive
            # negative cached as-is. Preserves the v1.0.0 model-skip path.
            $failResult = [ordered]@{
                metric_schema_version = 13
                id              = $item.id
                run_config_id   = $item.run_config_id
                workload_id     = $item.workload_id
                label           = $item.label
                model           = $item.model
                variant         = $item.variant
                series          = $item.series
                level           = $item.level
                sweep           = $item.sweep
                workload_kind   = if ($item.workload_kind) { $item.workload_kind } else { 'baseline' }
                control_kind    = $item.control_kind
                row_role        = Get-BenchRowRole -Item $item
                fair_control_target_id = $item.fair_control_target_id
                fair_control_matched_dims = $item.fair_control_matched_dims
                fair_control_reason = $item.fair_control_reason
                prefill_target_tokens = if ($item.prefill_target_tokens) { [int]$item.prefill_target_tokens } else { 0 }
                kv_fill_target_tokens = if ($item.kv_fill_target_tokens) { [int]$item.kv_fill_target_tokens } else { 0 }
                conditional_kind = $item.conditional_kind
                conditional_source_id = $item.conditional_source_id
                reasoning_mode  = $item.reasoning_mode
                template_note   = $item.template_note
                model_size_bytes = $item.model_size_bytes
                gguf_context_length = $item.gguf_context_length
                gguf_architecture = $item.gguf_architecture
                gguf_total_parameter_count = $item.gguf_total_parameter_count
                gguf_total_parameter_count_source = $item.gguf_total_parameter_count_source
                gguf_active_parameter_count = $item.gguf_active_parameter_count
                gguf_active_parameter_count_source = $item.gguf_active_parameter_count_source
                timestamp       = $r.timestamp
                model_path      = $item.model_path
                mmproj_path     = $item.mmproj_path
                extra_args      = $item.extra_args
                mmap_mode       = $item.mmap_mode
                mmap_policy_reason = $item.mmap_policy_reason
                nommap_required_mib = $item.nommap_required_mib
                ram_available_before_load_mib = $item.ram_available_before_load_mib
                mmap_rescue_reason = $item.mmap_rescue_reason
                mmap_rescue_alloc_bytes = $item.mmap_rescue_alloc_bytes
                mmap_original_extra_args = $item.mmap_original_extra_args
                vram_before_mib = $r.vram_before_mib
                vram_peak_mib   = $r.vram_peak_mib
                vram_baseline_mib = $r.vram_baseline_mib
                vram_baseline_pct = $r.vram_baseline_pct
                vram_total_peak_mib = $r.vram_total_peak_mib
                vram_process_peak_mib = $r.vram_process_peak_mib
                vram_external_peak_mib = $r.vram_external_peak_mib
                shared_peak_mib = $r.shared_peak_mib
                load_sec        = $r.load_sec
                ready           = $r.ready
                ok              = $false
                error           = $r.error
                cpu_model_mib   = $r.cpu_model_mib
                cuda_model_mib  = $r.cuda_model_mib
                kv_cache_mib    = $r.kv_cache_mib
                compute_cuda_mib = $r.compute_cuda_mib
                compute_host_mib = $r.compute_host_mib
                layers_offloaded = $r.layers_offloaded
                fit_status      = $r.fit_status
                fit_status_source = $r.fit_status_source
                fit_observation_delta = $r.fit_observation_delta
                unsupported_architecture = $r.unsupported_architecture
                wddm_vram_saturation = $r.wddm_vram_saturation
                wddm_flag_shared_pos = $r.wddm_flag_shared_pos
                # Extended metrics carry through to the failure record too
                # so the report can render the same columns uniformly
                # whether ok=true or ok=false.
                ttft_sec             = $r.ttft_sec
                prompt_ms            = $r.prompt_ms
                ttfr_ms              = $r.ttfr_ms
                e2e_ttft_ms          = $r.e2e_ttft_ms
                ttfh_ms              = $r.ttfh_ms
                stream_open_ms       = $r.stream_open_ms
                client_ttft_ms       = $r.client_ttft_ms
                e2e_first_reasoning_ms = $r.e2e_first_reasoning_ms
                e2e_first_content_ms = $r.e2e_first_content_ms
                reasoning_delay_ms   = $r.reasoning_delay_ms
                e2e_latency_ms       = $r.e2e_latency_ms
                server_prefill_ms    = $r.server_prefill_ms
                server_ttft_ms       = $r.server_ttft_ms
                tpot_ms              = $r.tpot_ms
                itl_p95_ms           = $r.itl_p95_ms
                delivery_gap_median_ms = $r.delivery_gap_median_ms
                delivery_gap_p95_ms  = $r.delivery_gap_p95_ms
                delivery_gap_max_ms  = $r.delivery_gap_max_ms
                total_request_ms     = $r.total_request_ms
                latency_total_request_ms = $r.latency_total_request_ms
                latency_error        = $r.latency_error
                gpu_power_peak_w     = $r.gpu_power_peak_w
                gpu_temp_peak_c      = $r.gpu_temp_peak_c
                gpu_util_avg_pct     = $r.gpu_util_avg_pct
                ram_baseline_mib     = $r.ram_baseline_mib
                ram_used_peak_mib    = $r.ram_used_peak_mib
                disk_read_peak_mb_s  = $r.disk_read_peak_mb_s
                process_working_set_peak_mib = $r.process_working_set_peak_mib
                process_private_bytes_peak_mib = $r.process_private_bytes_peak_mib
                process_virtual_bytes_peak_mib = $r.process_virtual_bytes_peak_mib
                process_disk_read_bytes_delta = $r.process_disk_read_bytes_delta
                process_disk_read_peak_mb_s = $r.process_disk_read_peak_mb_s
                # Session + llama-server identity (matches the success record
                # in New-AggregatedBenchResult). Drives the report's
                # latest-session filter and the cache's version-aware retry.
                bench_session_id         = if ($script:BENCH_SESSION_ID)         { $script:BENCH_SESSION_ID }         else { 'unknown' }
                bench_session_started_at = if ($script:BENCH_SESSION_STARTED_AT) { $script:BENCH_SESSION_STARTED_AT } else { '' }
                llama_server_version     = if ($script:LLAMA_SERVER_VERSION)     { $script:LLAMA_SERVER_VERSION }     else { 'unknown' }
                llama_server_exe         = if ($cfg.llama_server_exe)            { $cfg.llama_server_exe }            else { '' }
            }
            $fallbackFailure = Get-RuntimeFailureFromResult `
                -result $failResult -item $item -attempt $attempt -maxAttempts $maxAttempts
            $failResult | Add-Member -NotePropertyName failure -NotePropertyValue $fallbackFailure -Force
            $failResult | Add-Member -NotePropertyName failure_reason -NotePropertyValue (Get-FailureReason -result $failResult -sharedConfirmMib $confirmMibLocal) -Force
            $failResult | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $jsonFile
            Write-BenchStatusLine -item $item -result $failResult
            return $failResult
        }

        $runs += $r
    }

    $aggregated = New-AggregatedBenchResult -item $item -cfg $cfg -runs $runs
    # All N runs succeeded so failure_reason is unset (null). Recording it as
    # null (rather than omitting) keeps every result's schema identical, which
    # simplifies report.template.html's column rendering.
    $aggregated | Add-Member -NotePropertyName failure_reason -NotePropertyValue (Get-FailureReason -result $aggregated -sharedConfirmMib $confirmMibLocal) -Force
    $aggregated | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $jsonFile
    Write-BenchStatusLine -item $item -result $aggregated
    return $aggregated
}

function Write-BenchStatusLine {
    # Print the per-config result line. Identical wording to v1.0.x; the
    # numbers shown are now medians for successful N>1 results. Pure
    # presentation; no return value.
    param($item, $result)
    $tag = if ($result.ok) { "[OK]  " } else { "[FAIL]" }
    $tagColor = if ($result.ok) { 'Green' } else { 'Red' }
    if ($result.ok) {
        $detail = "prompt={0,6}t/s   eval={1,5}t/s   peak={2} MiB" -f $result.prompt_tps, $result.eval_tps, $result.vram_peak_mib
        if ($result.wddm_flag_shared_pos)    { $detail += "   [shared allocation: +$($result.shared_peak_mib) MiB]" }
    } else {
        $failure = Get-RuntimeFailureFromResult -result $result
        if ($failure) {
            $detail = "({0} during {1}: {2}; action={3})" -f `
                $failure.cause, $failure.phase, $failure.evidence, $failure.action
        } else {
            $detail = "($($result.error))"
        }
    }
    $labelPrefix = if ($item.control_kind) { "[CTRL] " } else { "" }
    Write-Host ("{0} {1,-55} {2}" -f $tag, "$labelPrefix$($item.label)", $detail) -ForegroundColor $tagColor
}

function Get-RuntimeFailureFromResult {
    # The TypeScript coordinator is authoritative. This fallback keeps the
    # portable/non-CUDA adapter informative until that path also moves to Node.
    param(
        $result,
        $item = $null,
        [int]$attempt = 1,
        [int]$maxAttempts = 3
    )
    if ($null -eq $result -or $result.ok) { return $null }
    if ($result.failure -and $result.failure.cause) { return $result.failure }

    $errorText = [string]$result.error
    $cause = 'unknown'; $phase = 'completion'; $action = 'retry_same_config'; $retryable = $true
    $exhaustedAction = 'skip_config_continue'
    $workloadKind = if ($item -and $item.workload_kind) {
        [string]$item.workload_kind
    } elseif ($result.workload_kind) {
        [string]$result.workload_kind
    } else { 'baseline' }
    if ($result.failure_reason -eq 'model_missing' -or $errorText -match 'model file\(s\) not found') {
        $cause = 'model_missing'; $phase = 'preflight'; $action = 'skip_config_continue'; $retryable = $false
    } elseif ($result.unsupported_architecture) {
        $cause = 'unsupported_architecture'; $phase = 'compatibility'; $action = 'abandon_model'; $retryable = $false
    } elseif ($errorText -like 'llama.cpp compatibility check failed:*') {
        $cause = 'unsupported_argument'; $phase = 'compatibility'; $action = 'abandon_profile'; $retryable = $false
    } elseif ($errorText -match 'quantized V cache.*requires Flash Attention|cache type.*not supported') {
        $cause = 'incompatible_cache_profile'; $phase = 'load'; $action = 'abandon_profile'; $retryable = $false
    } elseif ($errorText -match 'GGML_ASSERT|ggml assertion|assertion.*failed') {
        $cause = 'engine_assert'; $phase = 'load'; $action = 'abandon_profile'; $retryable = $false
    } elseif ($errorText -match 'failed to initialize the context: failed to allocate buffer for kv cache|failed to allocate buffer for kv cache|cudaMalloc failed: out of memory[\s\S]{0,300}kv cache|kv cache[\s\S]{0,300}cudaMalloc failed') {
        $cause = 'cuda_kv_cache_oom'; $phase = 'context_init'; $action = 'reduce_kv_cache_or_context'; $retryable = $false
    } elseif ($errorText -match 'out of memory|failed to allocate|not enough memory') {
        $cause = 'load_oom'; $phase = 'load'; $action = 'abandon_heavier'; $retryable = $false
    } elseif ($errorText -match 'timed? ?out|operation was aborted|AbortError') {
        $cause = 'request_timeout'; $phase = 'completion'
        $exhaustedAction = if ($workloadKind -eq 'prefill' -or $workloadKind -eq 'kv-fill') { 'skip_larger_targets' } else { 'skip_config_continue' }
    } elseif ($errorText -match 'fetch failed|ECONNRESET|ECONNREFUSED|socket|network') {
        $cause = 'transport_error'; $phase = 'completion'
    } elseif ($result.ready -eq $false) {
        $cause = 'load_process_exit'; $phase = 'load'
    } elseif ($errorText -match 'invalid completion|too few tokens|no readable stream') {
        $cause = 'invalid_completion'; $phase = 'completion'
    }
    $retryExhausted = $retryable -and $attempt -ge $maxAttempts
    if ($retryExhausted) { $action = $exhaustedAction }
    return [pscustomobject]@{
        phase = $phase; cause = $cause; evidence = $(if ($errorText) { $errorText } else { $cause })
        action = $action; retryable = $retryable; attempts = $attempt; retry_exhausted = $retryExhausted
    }
}

function Get-FailureReason {
    param($result, [int]$sharedConfirmMib = 500)
    $failure = Get-RuntimeFailureFromResult -result $result
    if ($failure) { return [string]$failure.cause }
    return $null
}

function Resolve-RetryExhaustedChoice {
    param($item, $failure)
    if ($NonInteractive -or -not $failure -or -not $failure.retry_exhausted) { return 'skip' }
    Write-Host ""
    Write-Host ("Retries exhausted for {0}: {1}" -f $item.label, $failure.evidence) -ForegroundColor Yellow
    while ($true) {
        $rawChoice = $null
        try {
            $rawChoice = Read-Host "[s] skip and continue  [r] retry three more times  [a] abort benchmark"
        } catch {
            return 'skip'
        }
        if ($null -eq $rawChoice) { return 'skip' }
        $choice = ([string]$rawChoice).Trim().ToLowerInvariant()
        if (-not $choice -or $choice -eq 's' -or $choice -eq 'skip') { return 'skip' }
        if ($choice -eq 'r' -or $choice -eq 'retry') { return 'retry' }
        if ($choice -eq 'a' -or $choice -eq 'abort') { return 'abort' }
    }
}

function Select-PlanForBench {
    # Pure filter: applies the same -Model/-ModelPath/-Level/-Id rules Invoke-Bench uses,
    # returns an array (possibly empty). The leading `$_ -and` is load-bearing:
    # PowerShell's `$null | Where-Object` yields one $null item, and @() wraps
    # it to a 1-element array, which would then crash the rotation context
    # build with ContainsKey($null). The same pattern protects against any
    # other malformed plan entry that managed to become $null mid-pipeline.
    param(
        $plan,
        [string]$ModelFilter = "",
        [string]$ModelPathFilter = "",
        [string]$LevelFilter = "",
        [string]$IdFilter = "",
        [string[]]$IncludeIds = @()
    )
    $includeSet = @{}
    foreach ($includeId in @($IncludeIds)) {
        if ($includeId) { $includeSet[[string]$includeId] = $true }
    }
    $hasIncludeFilter = ($includeSet.Count -gt 0)
    $plan | Where-Object {
        $_ -and
        (-not $ModelFilter -or $_.model -match $ModelFilter) -and
        (-not $ModelPathFilter -or (Test-PlanModelSelection -Meta $_ -ExactModelPath $ModelPathFilter)) -and
        (-not $LevelFilter -or $_.level -eq $LevelFilter) -and
        (-not $IdFilter    -or $_.id    -like $IdFilter) -and
        (-not $hasIncludeFilter -or $includeSet.ContainsKey([string]$_.id))
    }
}

function Get-DownloadRetentionPolicy {
    if ($KeepDownloads) { return "keep-all" }
    if ($DownloadRetention) { return $DownloadRetention }
    return "cleanup"
}

function Get-RetentionCandidates {
    if ($null -eq $script:_downloadRetentionCandidates) {
        $script:_downloadRetentionCandidates = @{}
    }
    return $script:_downloadRetentionCandidates
}

function Add-RetentionCandidate {
    param(
        [Parameter(Mandatory)][string]$ModelPath,
        [string]$ModelName = "",
        [string]$MmprojPath = ""
    )
    $candidates = Get-RetentionCandidates
    if (-not $candidates.ContainsKey($ModelPath)) {
        $candidates[$ModelPath] = @{
            modelPath    = $ModelPath
            modelName    = $ModelName
            mmprojPath   = $MmprojPath
            lastDecision = ""
        }
    }
}

function Get-TopRetainedDownloadPaths {
    param([Parameter(Mandatory)][int]$TopN)
    $keep = @{}
    $candidates = Get-RetentionCandidates
    if ($candidates.Count -eq 0) { return $keep }

    # keep-top previously reused the removed per-model/shared-memory shortcut.
    # Until a complete category decision can supply an ordered retention set,
    # deleting any candidate would invent a second winner policy. Keep all and
    # make the temporary behavior explicit.
    foreach ($path in $candidates.Keys) { $keep[[string]$path] = $true }
    if ($candidates.Count -gt $TopN) {
        Write-Host ("[retain] keep-top-{0} deferred: canonical target coverage is incomplete; keeping all {1} downloads" -f $TopN, $candidates.Count) -ForegroundColor DarkYellow
    }
    return $keep
}

function Remove-DownloadedArtifacts {
    param(
        [Parameter(Mandatory)][string]$ModelPath,
        [string]$MmprojPath = "",
        $filtered,
        [hashtable]$modelStatus,
        [ref]$rotatedRef,
        [string]$Reason = ""
    )

    if (Test-Path -LiteralPath $ModelPath) {
        try {
            Remove-Item -LiteralPath $ModelPath -Force -ErrorAction Stop
            $suffix = if ($Reason) { " ($Reason)" } else { "" }
            Write-Host ("[rotate] deleted {0}{1}" -f $ModelPath, $suffix) -ForegroundColor DarkCyan
            Remove-DownloadManifestEntry -ModelPath $ModelPath
            if ($rotatedRef) { $rotatedRef.Value++ }
        } catch {
            Write-Host ("[rotate] FAILED to delete {0}: {1}" -f $ModelPath, $_.Exception.Message) -ForegroundColor Red
            return $false
        }
    }

    if ($MmprojPath) {
        $stillNeeded = $false
        foreach ($other in $filtered) {
            if ($other.model_path -eq $ModelPath) { continue }
            if ($other.mmproj_path -ieq $MmprojPath) {
                $otherSt = $modelStatus[$other.model_path]
                if ($otherSt -and -not (Get-ModelStatusField -Status $otherSt -Name 'rotated' -Default $false)) {
                    $stillNeeded = $true
                    break
                }
            }
        }
        foreach ($candidate in (Get-RetentionCandidates).Values) {
            if ($candidate.modelPath -eq $ModelPath) { continue }
            if ($candidate.mmprojPath -and $candidate.mmprojPath -ieq $MmprojPath -and (Test-Path -LiteralPath $candidate.modelPath)) {
                $stillNeeded = $true
                break
            }
        }
        if (-not $stillNeeded -and (Test-Path -LiteralPath $MmprojPath)) {
            try {
                Remove-Item -LiteralPath $MmprojPath -Force -ErrorAction Stop
                Write-Host ("[rotate] deleted {0} (mmproj)" -f $MmprojPath) -ForegroundColor DarkCyan
            } catch {
                Write-Host ("[rotate] FAILED to delete mmproj {0}: {1}" -f $MmprojPath, $_.Exception.Message) -ForegroundColor Red
            }
        }
    }

    $parentDir = [System.IO.Path]::GetDirectoryName($ModelPath)
    if ($parentDir -and (Test-Path -LiteralPath $parentDir)) {
        try {
            $info = New-Object System.IO.DirectoryInfo($parentDir)
            if ($info.GetFileSystemInfos().Length -eq 0) {
                $info.Delete()
            }
        } catch { }
    }
    return $true
}

function Invoke-TopRetentionPrune {
    param(
        [Parameter(Mandatory)][int]$TopN,
        $filtered,
        [hashtable]$modelStatus,
        [ref]$rotatedRef,
        [ref]$keptRef
    )
    $candidates = Get-RetentionCandidates
    if ($candidates.Count -eq 0) { return }
    $top = Get-TopRetainedDownloadPaths -TopN $TopN
    foreach ($path in @($candidates.Keys)) {
        $entry = $candidates[$path]
        if ($top.ContainsKey($path)) {
            if ($entry.lastDecision -ne "kept") {
                Write-Host ("[rotate] kept {0} (top {1})" -f $path, $TopN) -ForegroundColor DarkGray
                Remove-DownloadManifestEntry -ModelPath $path
                $keptRef.Value++
                $entry.lastDecision = "kept"
            }
            continue
        }
        if (Remove-DownloadedArtifacts -ModelPath $path -MmprojPath $entry.mmprojPath -filtered $filtered -modelStatus $modelStatus -rotatedRef $rotatedRef -Reason "outside top $TopN") {
            $candidates.Remove($path)
        }
    }
}

function Invoke-RotationCheck {
    # Called once per config-iteration in Invoke-Bench. If $item's model_path
    # has reached its expected config count, deletes the .gguf and possibly
    # its mmproj and emits a host line, or keeps and skips silently.
    #
    # Policy is intentionally simple: a file calibr fetched into a temporary
    # location lives only as long as we need it for the bench. Once every
    # config for that model has been accounted for (ok, fail, or skip), we
    # delete the file regardless of outcome. Reasons:
    #   - the per-config result JSONs (and logs) are persisted separately
    #     and are the actual evidence the user might want for debugging;
    #     the .gguf itself has no diagnostic value
    #   - keeping a file that's never going to be benched again wastes disk
    #     for nothing (the original peak-bounded promise of rotation)
    #
    # The only reasons we KEEP are still explicit:
    #   - retention policy says keep-all / keep-top-1 / keep-top-3
    #   - file is not in the download manifest (user-owned; never touched)
    #
    # mmproj is deleted only when no other not-yet-rotated model in $filtered
    # still references it on disk. Avoids breaking a later same-bench config
    # of a sibling variant that happens to share the projector file.
    param(
        $item,
        [hashtable]$modelStatus,
        $filtered,
        [ref]$rotatedRef,
        [ref]$keptRef
    )
    $mp = $item.model_path
    $st = $modelStatus[$mp]
    if (-not $st) { return }
    if ((Get-ModelStatusField -Status $st -Name 'done' -Default 0) -ne (Get-ModelStatusField -Status $st -Name 'needed' -Default 0)) { return }
    if (Get-ModelStatusField -Status $st -Name 'rotated' -Default $false) { return }
    Set-ModelStatusField -Status $st -Name 'rotated' -Value $true | Out-Null

    if (-not (Test-DownloadedByCalibr -Path $mp)) {
        # Silent for user-owned files; printing for every model would spam.
        $keptRef.Value++
        return
    }

    $policy = Get-DownloadRetentionPolicy
    if ($policy -eq "keep-all") {
        Write-Host ("[rotate] kept {0} (keep-all)" -f $mp) -ForegroundColor DarkGray
        Remove-DownloadManifestEntry -ModelPath $mp
        $keptRef.Value++
        return
    }

    if ($policy -eq "keep-top-1" -or $policy -eq "keep-top-3") {
        Add-RetentionCandidate -ModelPath $mp -ModelName $st.modelName -MmprojPath $st.mmprojPath
        $topN = if ($policy -eq "keep-top-1") { 1 } else { 3 }
        Invoke-TopRetentionPrune -TopN $topN -filtered $filtered -modelStatus $modelStatus -rotatedRef $rotatedRef -keptRef $keptRef
        return
    }

    [void](Remove-DownloadedArtifacts -ModelPath $mp -MmprojPath $st.mmprojPath -filtered $filtered -modelStatus $modelStatus -rotatedRef $rotatedRef)
}

function Get-PlanItemContextSize {
    param($Item)
    $args = [string]$Item.extra_args
    if ($args -match '--ctx-size\s+(\d+)') { return [int]$Matches[1] }
    if ($Item.requested_context_size) { return [int]$Item.requested_context_size }
    return 0
}

function Test-CanSkipLowerContextCandidate {
    param($Item, [int]$ModelMaxContext)
    if ([string]$Item.benchmark_scope -eq 'compare-models') { return $false }
    $candidateContext = Get-PlanItemContextSize -Item $Item
    return ($candidateContext -gt 0 -and $candidateContext -lt $ModelMaxContext)
}

function Test-PlanItemCacheType {
    param($Item, [string]$KvType)
    $args = [string]$Item.extra_args
    return (
        $args -match "--cache-type-k\s+$([regex]::Escape($KvType))(\s|$)" -and
        $args -match "--cache-type-v\s+$([regex]::Escape($KvType))(\s|$)"
    )
}

function Set-PlanItemCacheType {
    param([string]$ArgString, [string]$KvType)
    $updated = $ArgString
    if ($updated -match '--cache-type-k\s+\S+') {
        $updated = [regex]::Replace($updated, '--cache-type-k\s+\S+', "--cache-type-k $KvType")
    } else {
        $updated += " --cache-type-k $KvType"
    }
    if ($updated -match '--cache-type-v\s+\S+') {
        $updated = [regex]::Replace($updated, '--cache-type-v\s+\S+', "--cache-type-v $KvType")
    } else {
        $updated += " --cache-type-v $KvType"
    }
    return $updated
}

function Set-PlanItemFlashAttention {
    param([string]$ArgString, [string]$Value)
    if ($ArgString -match '--flash-attn\s+\S+') {
        return [regex]::Replace($ArgString, '--flash-attn\s+\S+', "--flash-attn $Value")
    }
    return "$ArgString --flash-attn $Value"
}

function Copy-PlanItemForDynamicContext {
    param(
        $Source,
        [int]$ContextSize,
        [string]$KvType,
        [string]$Reason
    )
    $clone = [ordered]@{}
    if ($Source -is [System.Collections.IDictionary]) {
        foreach ($key in $Source.Keys) { $clone[$key] = $Source[$key] }
    } else {
        foreach ($property in $Source.PSObject.Properties) { $clone[$property.Name] = $property.Value }
    }
    $args = [string]$clone['extra_args']
    if ($args -match '--ctx-size\s+\d+') {
        $args = [regex]::Replace($args, '--ctx-size\s+\d+', "--ctx-size $ContextSize")
    } else {
        $args = "--ctx-size $ContextSize $args"
    }
    $args = Set-PlanItemCacheType -ArgString $args -KvType $KvType
    if ($KvType -eq 'q5_1') {
        $args = Set-PlanItemFlashAttention -ArgString $args -Value 'on'
    }
    $labelSuffix = "ctx=${ContextSize}_kv=$KvType"
    $sanitizedModel = ($clone['model'] + "_" + $clone['variant']) -replace '[^\w]', '_'
    $sanitizedLabel = $labelSuffix -replace '[^\w]', '_'
    if ($sanitizedModel.Length -gt 40) { $sanitizedModel = $sanitizedModel.Substring(0, 40) }
    if ($sanitizedLabel.Length -gt 80) { $sanitizedLabel = $sanitizedLabel.Substring(0, 80) }
    $clone['id'] = "{0}__{1}" -f $sanitizedModel, $sanitizedLabel
    $clone['run_config_id'] = $clone['id']
    $clone['workload_id'] = 'baseline'
    $clone['label'] = "$($clone['model']) $($clone['variant']) @ $labelSuffix"
    $clone['extra_args'] = $args.Trim()
    $clone['control_kind'] = $null
    $clone['conditional_kind'] = $null
    $clone['conditional_source_id'] = $null
    $clone['workload_kind'] = 'baseline'
    $clone['row_role'] = 'candidate'
    $clone['prefill_target_tokens'] = 0
    $clone['kv_fill_target_tokens'] = 0
    $clone['dynamic_plan_reason'] = $Reason
    return [pscustomobject]$clone
}

function Add-DynamicPlanItem {
    param(
        [System.Collections.ArrayList]$Filtered,
        [hashtable]$ModelStatus,
        [hashtable]$KnownIds,
        $Item
    )
    $id = [string]$Item.id
    if (-not $id -or $KnownIds.ContainsKey($id)) { return $false }
    [void]$Filtered.Add($Item)
    $KnownIds[$id] = $true
    $mp = [string]$Item.model_path
    if ($ModelStatus.ContainsKey($mp)) {
        [void](Increment-ModelStatusNeeded -Status $ModelStatus[$mp])
    }
    return $true
}

function Normalize-ModelStatus {
    param($Status)
    if ($null -eq $Status) { return $null }
    if ($Status -is [array]) {
        if ($Status.Count -eq 0) { return $null }
        return $Status[0]
    }
    return $Status
}

function Get-ModelStatusField {
    param(
        $Status,
        [string]$Name,
        $Default = $null
    )
    $Status = Normalize-ModelStatus -Status $Status
    if ($null -eq $Status) { return $Default }
    if ($Status -is [System.Collections.IDictionary]) {
        if ($Status.ContainsKey($Name)) { return $Status[$Name] }
        return $Default
    }
    $prop = $Status.PSObject.Properties[$Name]
    if ($prop) { return $prop.Value }
    return $Default
}

function Set-ModelStatusField {
    param(
        $Status,
        [string]$Name,
        $Value
    )
    $Status = Normalize-ModelStatus -Status $Status
    if ($null -eq $Status) { return $false }
    if ($Status -is [System.Collections.IDictionary]) {
        $Status[$Name] = $Value
        return $true
    }
    $prop = $Status.PSObject.Properties[$Name]
    if ($prop) {
        $prop.Value = $Value
        return $true
    }
    try {
        $Status | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Increment-ModelStatusNeeded {
    param($Status)
    return (Increment-ModelStatusField -Status $Status -Name 'needed')
}

function Increment-ModelStatusField {
    param(
        $Status,
        [string]$Name
    )
    $current = [int](Get-ModelStatusField -Status $Status -Name $Name -Default 0)
    return (Set-ModelStatusField -Status $Status -Name $Name -Value ($current + 1))
}

function Test-PlanContainsContextKv {
    param(
        $Items,
        [string]$ModelPath,
        [int]$ContextSize,
        [string]$KvType
    )
    foreach ($candidate in @($Items)) {
        if ([string]$candidate.model_path -ne $ModelPath) { continue }
        if ((Get-PlanItemContextSize -Item $candidate) -ne $ContextSize) { continue }
        if (Test-PlanItemCacheType -Item $candidate -KvType $KvType) { return $true }
    }
    return $false
}

function Get-OptimizeModelTargetFingerprint {
    param(
        [Parameter(Mandatory)]$Item,
        [Parameter(Mandatory)][string]$Category,
        [Parameter(Mandatory)][string]$EvalFloorProfile
    )
    $canonical = [ordered]@{
        model_path = [string]$Item.model_path
        variant = [string]$Item.variant
        category = $Category
        eval_floor_profile = $EvalFloorProfile
        context_tokens = [int]$Item.target_context_tokens
        context_provenance = [string]$Item.target_context_provenance
        parallelism = [int]$Item.target_parallelism
        parallelism_provenance = [string]$Item.target_parallelism_provenance
        workload_kind = [string]$Item.target_workload_kind
        target_tokens = [int]$Item.target_tokens
        target_tokens_provenance = [string]$Item.target_tokens_provenance
        minimum_observed_tokens = [int]$Item.target_minimum_observed_tokens
        minimum_observed_tokens_provenance = [string]$Item.target_minimum_observed_tokens_provenance
        primary_kv_profile = [string]$Item.target_primary_kv_profile
        primary_kv_profile_provenance = [string]$Item.target_primary_kv_profile_provenance
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($canonical | ConvertTo-Json -Depth 5 -Compress))
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Get-EvalFloorProfileTps {
    param([Parameter(Mandatory)][string]$Profile)
    switch ($Profile) {
        'crawl' { return 0 }
        'slow' { return 3 }
        'chat' { return 7 }
        'fast-chat' { return 15 }
        'coding-agent' { return 40 }
        'ultra-fast' { return 100 }
        default { throw ("Unknown eval floor profile: {0}" -f $Profile) }
    }
}

function Write-OptimizeModelInventory {
    param($Inventory = $script:OPTIMIZE_MODEL_INVENTORY)
    if (-not $Inventory) { return }
    $counts = [ordered]@{
        planned = 0; observed = 0; failed = 0; skipped = 0; 'not-applicable' = 0
    }
    foreach ($entry in @($Inventory.entries)) {
        $status = [string]$entry.status
        if ($counts.Contains($status)) { $counts[$status] = [int]$counts[$status] + 1 }
    }
    $Inventory.summary = [ordered]@{
        total = @($Inventory.entries).Count
        planned = $counts.planned
        observed = $counts.observed
        failed = $counts.failed
        skipped = $counts.skipped
        not_applicable = $counts['not-applicable']
    }
    $Inventory | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $CALIBR_OPTIMIZE_MODEL_INVENTORY
}

function Initialize-OptimizeModelInventory {
    param([Parameter(Mandatory)]$Items)
    $rows = @($Items)
    if ($rows.Count -eq 0) { throw 'optimize-model inventory cannot be initialized from an empty plan' }
    if (@($rows | Where-Object { $_.benchmark_scope -ne 'optimize-model' }).Count -gt 0) {
        throw 'optimize-model inventory cannot mix rows from another benchmark scope'
    }
    $targets = @($rows | ForEach-Object {
        if ($_.model_path) { "{0}`0{1}" -f [string]$_.model_path, [string]$_.variant }
    } | Where-Object { $_ } | Sort-Object -Unique)
    if ($targets.Count -ne 1) {
        throw ("optimize-model inventory requires exactly one model_path/variant; resolved {0}" -f $targets.Count)
    }
    if (-not $RecommendationCategory -or -not $EvalFloorProfile) {
        throw 'optimize-model requires an explicit recommendation category and eval floor profile'
    }
    $first = $rows[0]
    $fingerprint = Get-OptimizeModelTargetFingerprint -Item $first -Category $RecommendationCategory -EvalFloorProfile $EvalFloorProfile
    foreach ($row in $rows) {
        $rowFingerprint = Get-OptimizeModelTargetFingerprint -Item $row -Category $RecommendationCategory -EvalFloorProfile $EvalFloorProfile
        if ($rowFingerprint -ne $fingerprint) {
            throw 'optimize-model plan rows do not share one canonical target policy'
        }
    }
    $targetWorkloadId = "{0}:{1}" -f ([string]$first.target_workload_kind), ([int]$first.target_tokens)
    foreach ($group in @($rows | Group-Object { [string]$_.run_config_id })) {
        $workloadIds = @($group.Group | ForEach-Object { [string]$_.workload_id } | Sort-Object -Unique)
        if ($group.Count -ne 2 -or $workloadIds.Count -ne 2 -or $workloadIds -notcontains 'baseline' -or $workloadIds -notcontains $targetWorkloadId) {
            throw ("optimize-model placement '{0}' must contain exactly one baseline and one target workload" -f $group.Name)
        }
    }
    $floor = Get-EvalFloorProfileTps -Profile $EvalFloorProfile
    $entries = @($rows | ForEach-Object {
        [ordered]@{
            id = [string]$_.id
            run_config_id = [string]$_.run_config_id
            workload_id = [string]$_.workload_id
            model = [string]$_.model
            variant = [string]$_.variant
            model_path = [string]$_.model_path
            sweep = [string]$_.sweep
            placement_kv_profile = [string]$_.placement_kv_profile
            extra_args = [string]$_.extra_args
            conditional_kind = if ($_.conditional_kind) { [string]$_.conditional_kind } else { $null }
            conditional_source_id = if ($_.conditional_source_id) { [string]$_.conditional_source_id } else { $null }
            status = 'planned'
            status_reason = $null
            result_path = ("results/{0}.json" -f [string]$_.id)
        }
    })
    $script:OPTIMIZE_MODEL_INVENTORY = [ordered]@{
        schema_version = 1
        benchmark_scope = 'optimize-model'
        bench_session_id = [string]$script:BENCH_SESSION_ID
        bench_session_started_at = [string]$script:BENCH_SESSION_STARTED_AT
        llama_server_version = [string]$script:LLAMA_SERVER_VERSION
        target_fingerprint = $fingerprint
        invariants = [ordered]@{
            single_model_path = $true
            same_target_per_placement = $true
            fresh_execution = $true
            full_placement_curve = $true
            q4_rescue_conditional = $true
        }
        policy_contract = [ordered]@{
            category = [string]$RecommendationCategory
            constraints = [ordered]@{
                evalFloorTps = $floor
                evalFloorProfile = [string]$EvalFloorProfile
                evalFloorProvenance = 'maintainer-approved-v1-absolute-constraint'
                contextTokens = [int]$first.target_context_tokens
                contextProvenance = [string]$first.target_context_provenance
                parallelism = [int]$first.target_parallelism
                parallelismProvenance = [string]$first.target_parallelism_provenance
                requiredWorkloads = @([ordered]@{
                    id = $targetWorkloadId
                    kind = [string]$first.target_workload_kind
                    targetTokens = [int]$first.target_tokens
                    provenance = [string]$first.target_tokens_provenance
                    minimumObservedTokens = [int]$first.target_minimum_observed_tokens
                    minimumObservedTokensProvenance = [string]$first.target_minimum_observed_tokens_provenance
                })
                rankingWorkloadId = $targetWorkloadId
                resourceConstraints = @()
            }
        }
        entries = $entries
        summary = $null
    }
    Write-OptimizeModelInventory
    return $script:OPTIMIZE_MODEL_INVENTORY
}

function Set-OptimizeModelInventoryStatus {
    param(
        [Parameter(Mandatory)][string]$Id,
        [ValidateSet('planned', 'observed', 'failed', 'skipped', 'not-applicable')]
        [Parameter(Mandatory)][string]$Status,
        [string]$Reason = ''
    )
    if (-not $script:OPTIMIZE_MODEL_INVENTORY) { return }
    $matches = @($script:OPTIMIZE_MODEL_INVENTORY.entries | Where-Object { [string]$_.id -eq $Id })
    if ($matches.Count -ne 1) { throw ("optimize-model inventory entry '{0}' is missing or duplicated" -f $Id) }
    $matches[0].status = $Status
    $matches[0].status_reason = if ($Reason) { $Reason } else { $null }
    Write-OptimizeModelInventory
}

function Add-OptimizeModelContractToResult {
    param([Parameter(Mandatory)]$Item, [Parameter(Mandatory)]$Result)
    if ($Item.benchmark_scope -ne 'optimize-model') { return $Result }
    foreach ($name in @(
        'benchmark_scope', 'target_context_tokens', 'target_context_provenance',
        'target_parallelism', 'target_parallelism_provenance', 'target_workload_kind', 'target_tokens',
        'target_tokens_provenance', 'target_minimum_observed_tokens',
        'target_minimum_observed_tokens_provenance', 'target_primary_kv_profile',
        'target_primary_kv_profile_provenance', 'placement_kv_profile'
    )) {
        $Result | Add-Member -NotePropertyName $name -NotePropertyValue $Item.$name -Force
    }
    if (-not $script:OPTIMIZE_MODEL_INVENTORY -or -not $script:OPTIMIZE_MODEL_INVENTORY.target_fingerprint) {
        throw 'optimize-model target fingerprint is unavailable while stamping a result'
    }
    $Result | Add-Member -NotePropertyName target_fingerprint `
        -NotePropertyValue ([string]$script:OPTIMIZE_MODEL_INVENTORY.target_fingerprint) -Force
    $resultFile = Join-Path $CALIBR_RESULTS_DIR "$($Item.id).json"
    if (Test-Path -LiteralPath $resultFile) {
        $Result | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $resultFile
    }
    return $Result
}

function Get-OptimizeModelGuidedWinnerPolicyInput {
    param([string]$ExpectedBenchSessionId = [string]$script:BENCH_SESSION_ID)
    if (-not (Test-Path -LiteralPath $CALIBR_OPTIMIZE_MODEL_INVENTORY)) {
        throw 'optimize-model inventory is missing; refusing to evaluate a stale or partial session'
    }
    $inventory = Get-Content -LiteralPath $CALIBR_OPTIMIZE_MODEL_INVENTORY -Raw | ConvertFrom-Json
    if (-not $ExpectedBenchSessionId -or [string]$inventory.bench_session_id -ne $ExpectedBenchSessionId) {
        throw 'optimize-model inventory does not match the active benchmark session'
    }
    $candidates = @()
    foreach ($group in @($inventory.entries | Group-Object run_config_id)) {
        $active = @($group.Group | Where-Object { $_.status -ne 'not-applicable' })
        if ($active.Count -eq 0) { continue }
        $resultByWorkload = @{}
        $inventoryStatusByWorkload = [ordered]@{}
        foreach ($entry in $active) {
            $workloadId = [string]$entry.workload_id
            $entryStatus = [string]$entry.status
            $inventoryStatusByWorkload[$workloadId] = $entryStatus
            if ($entryStatus -notin @('observed', 'failed')) { continue }
            $resultPath = Join-Path $CALIBR_DATA_DIR ([string]$entry.result_path -replace '/', [IO.Path]::DirectorySeparatorChar)
            if (-not (Test-Path -LiteralPath $resultPath)) {
                $inventoryStatusByWorkload[$workloadId] = 'missing'
                continue
            }
            $result = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
            if ([string]$result.bench_session_id -ne $ExpectedBenchSessionId -or
                [string]$result.bench_session_started_at -ne [string]$inventory.bench_session_started_at) {
                throw ("optimize-model result '{0}' does not belong to the inventory session" -f $entry.id)
            }
            foreach ($link in @(
                @{ result = [string]$result.id; inventory = [string]$entry.id; name = 'id' },
                @{ result = [string]$result.run_config_id; inventory = [string]$entry.run_config_id; name = 'run_config_id' },
                @{ result = [string]$result.workload_id; inventory = [string]$entry.workload_id; name = 'workload_id' },
                @{ result = [string]$result.model; inventory = [string]$entry.model; name = 'model' },
                @{ result = [string]$result.variant; inventory = [string]$entry.variant; name = 'variant' },
                @{ result = [string]$result.model_path; inventory = [string]$entry.model_path; name = 'model_path' }
            )) {
                if (-not $link.result -or $link.result -ne $link.inventory) {
                    throw ("optimize-model result '{0}' has mismatched {1}" -f $entry.id, $link.name)
                }
            }
            $resultFingerprint = Get-OptimizeModelTargetFingerprint `
                -Item $result `
                -Category ([string]$inventory.policy_contract.category) `
                -EvalFloorProfile ([string]$inventory.policy_contract.constraints.evalFloorProfile)
            if (-not $result.target_fingerprint -or
                [string]$result.target_fingerprint -ne [string]$inventory.target_fingerprint -or
                $resultFingerprint -ne [string]$inventory.target_fingerprint) {
                throw ("optimize-model result '{0}' does not match the inventory target fingerprint" -f $entry.id)
            }
            if ($inventory.llama_server_version -and
                [string]$result.llama_server_version -ne [string]$inventory.llama_server_version) {
                throw ("optimize-model result '{0}' does not match the inventory llama.cpp build" -f $entry.id)
            }
            $resultByWorkload[$workloadId] = $result
        }
        $expectedWorkloadIds = @('baseline') + @(
            $inventory.policy_contract.constraints.requiredWorkloads | ForEach-Object { [string]$_.id }
        )
        foreach ($expectedWorkloadId in $expectedWorkloadIds) {
            if (-not $inventoryStatusByWorkload.Contains($expectedWorkloadId)) {
                $inventoryStatusByWorkload[$expectedWorkloadId] = 'missing'
            }
        }
        $baseline = if ($resultByWorkload.ContainsKey('baseline')) { $resultByWorkload['baseline'] } else { $null }
        $metadata = if ($baseline) { $baseline } elseif ($resultByWorkload.Count -gt 0) { @($resultByWorkload.Values)[0] } else { $null }
        $workloads = [ordered]@{}
        foreach ($entry in @($active | Where-Object { $_.workload_id -ne 'baseline' })) {
            $wid = [string]$entry.workload_id
            $workloads[$wid] = if ($resultByWorkload.ContainsKey($wid)) { $resultByWorkload[$wid] } else { $null }
        }
        $candidates += [ordered]@{
            runConfigId = [string]$group.Name
            model = if ($metadata) { [string]$metadata.model } else { [string]$active[0].model }
            capabilityTotalParams = if ($metadata) { $metadata.gguf_total_parameter_count } else { $null }
            capabilitySource = if ($metadata) { $metadata.gguf_total_parameter_count_source } else { $null }
            baseline = $baseline
            workloads = $workloads
            inventoryStatusByWorkload = $inventoryStatusByWorkload
        }
    }
    return [ordered]@{
        category = [string]$inventory.policy_contract.category
        constraints = $inventory.policy_contract.constraints
        candidates = $candidates
    }
}

function Invoke-Bench {
    $cfg = Get-Config
    # Reconcile with disk before reading the plan: a model rotated/deleted since
    # the last discover would otherwise be benched against a phantom file.
    $phantoms = Remove-PhantomEntries
    if ($phantoms -gt 0) {
        Write-Host ("[reconcile] dropped {0} model(s) no longer on disk (re-add with get-models)" -f $phantoms) -ForegroundColor DarkYellow
    }
    if (-not (Test-Path $CALIBR_PLAN)) { throw "plan.json missing. Run 'calibr plan'." }
    $planRaw = Get-Content $CALIBR_PLAN -Raw | ConvertFrom-Json
    $plan = ConvertTo-Hashtable -obj $planRaw

    Write-Host "=== bench ===" -ForegroundColor Cyan

    # Cheap early exit: if the plan is empty (typical of an 'all
    # -FetchCatalog' phase 0 on a fresh machine where discover found no
    # pre-existing .gguf), there's nothing to bench and no reason to
    # require llama_server_exe yet. Surface a friendly hint instead of
    # throwing. The later per-sample iterations of the 'all' loop will
    # re-enter this function with a populated plan.
    $planCount = if ($plan) { @($plan).Count } else { 0 }
    if ($planCount -eq 0) {
        Write-Host "Plan is empty. Run 'calibr discover' (with .gguf files in scan_paths) then 'calibr plan' first." -ForegroundColor Yellow
        return
    }

    # Now we actually need llama-server. Validate before the bench loop
    # so the failure points at the real fix ('run init') rather than
    # crashing inside Invoke-OneBench.
    if (-not $cfg.llama_server_exe -or -not (Test-Path $cfg.llama_server_exe)) {
        throw "llama_server_exe missing or invalid. Run 'calibr init' to detect and write it to config.json."
    }

    # Stamp session metadata on every result this bench writes. Idempotent
    # so the catalog workflow keeps one session across all model invocations.
    Initialize-BenchSession -LlamaServerExe $cfg.llama_server_exe
    Write-Host ("bench session {0} . llama-server {1} . started {2}" -f $script:BENCH_SESSION_ID, $script:LLAMA_SERVER_VERSION, $script:BENCH_SESSION_STARTED_AT) -ForegroundColor DarkGray

    # Backend cross-check: detect available llama.cpp backends and warn if the
    # build doesn't match the GPU (e.g. NVIDIA card with a Vulkan-only build).
    $backends = Get-LlamaBackends -exe $cfg.llama_server_exe
    $availList = @($backends.GetEnumerator() | Where-Object { $_.Value } | ForEach-Object { $_.Key } | Sort-Object)
    $availStr = if ($availList.Count -gt 0) { $availList -join ', ' } else { '(none)' }
    Write-Host ("llama.cpp backends available: {0}" -f $availStr) -ForegroundColor DarkGray
    foreach ($w in (Test-BackendHealthy -cfg $cfg -backends $backends)) {
        Write-Host "WARNING: $w" -ForegroundColor Yellow
    }
    $llamaCapabilities = Get-LlamaArgumentCapabilities -Config $cfg
    $supportsQ40Kv = (
        $llamaCapabilities -and
        @($llamaCapabilities.cacheTypesK) -contains 'q4_0' -and
        @($llamaCapabilities.cacheTypesV) -contains 'q4_0'
    )

    $includeIds = @()
    $includeIdsVar = Get-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue
    if ($includeIdsVar) {
        $includeIds = @($includeIdsVar.Value | Where-Object { $_ } | ForEach-Object { [string]$_ })
    }
    if ($includeIds.Count -gt 0) {
        Write-Host ("[bench] scoped to {0} dynamic diagnostic config(s)" -f $includeIds.Count) -ForegroundColor DarkCyan
    }

    $selectedPlan = @(Select-PlanForBench -plan $plan -ModelFilter $Model -ModelPathFilter $ModelPath -LevelFilter $Level -IdFilter $Id -IncludeIds $includeIds)
    $filtered = [System.Collections.ArrayList]::new()
    foreach ($selectedItem in $selectedPlan) { [void]$filtered.Add($selectedItem) }
    Write-Host ("{0} configs to run (filtered from {1})" -f $filtered.Count, $planCount)

    if ($filtered.Count -eq 0) {
        # planCount > 0 here (the planCount == 0 case returned earlier
        # before we even loaded llama-server). The user picked a filter
        # that no config in the plan matches - show the level breakdown so
        # they see WHY the filter missed.
        Write-Host "No configs match the current filter (-Model / -ModelPath / -Level / -Id). Plan has $planCount configs total." -ForegroundColor Yellow
        $byLevel = @{}
        foreach ($p in $plan) {
            if (-not $p) { continue }
            $t = if ($p.level) { $p.level } else { "custom" }
            if (-not $byLevel.ContainsKey($t)) { $byLevel[$t] = @() }
            $byLevel[$t] += $p.model
        }
        foreach ($t in @('low','middle','high','ultra','custom')) {
            if (-not $byLevel.ContainsKey($t)) { continue }
            $modelsInLevel = @($byLevel[$t] | Sort-Object -Unique)
            $count = $byLevel[$t].Count
            $modelStr = if ($modelsInLevel.Count -gt 0) { " (" + ($modelsInLevel -join ', ') + ")" } else { "" }
            Write-Host ("  {0}: {1} config{2}{3}" -f $t, $count, $(if ($count -eq 1) {''} else {'s'}), $modelStr) -ForegroundColor DarkGray
        }
        if ($Level) {
            Write-Host ("Hint: drop '-Level {0}' to bench what's available, or run 'all -FetchCatalog -Preset {0}' to download + bench that level first." -f $Level) -ForegroundColor DarkGray
        }
        return
    }

    if ($DryRun) {
        $filtered | ForEach-Object { Write-Host ("  [{0}] {1}" -f $(if ($_.level) { $_.level } else { 'custom' }), $_.label) }
        return
    }

    $compareRows = @($filtered | Where-Object { $_.benchmark_scope -eq 'compare-models' })
    if ($compareRows.Count -gt 0 -and $MinimalPolling) {
        throw 'compare-models requires full telemetry; minimal polling cannot support balanced RAM evidence'
    }
    $optimizeRows = @($filtered | Where-Object { $_.benchmark_scope -eq 'optimize-model' })
    if ($optimizeRows.Count -gt 0) {
        if ($optimizeRows.Count -ne $filtered.Count) {
            throw 'optimize-model cannot execute a plan mixed with another benchmark scope'
        }
        if ($MinimalPolling) {
            throw 'optimize-model requires full telemetry; minimal polling cannot support balanced RAM evidence'
        }
        Initialize-OptimizeModelInventory -Items $filtered | Out-Null
    } else {
        $script:OPTIMIZE_MODEL_INVENTORY = $null
    }

    $total      = $filtered.Count
    $startTime  = Get-Date
    $abandoned  = @{}
    $okCount    = 0
    $failCount  = 0
    $skipCount  = 0
    $unresolvedFailures = New-Object System.Collections.ArrayList
    $speedSweepStates = @{}
    $conditionalEligibility = @{}
    $optimizePrimarySourceIds = @{}
    $optimizeBaselineReady = @{}
    $dynamicSkipIds = @{}
    $knownPlanIds = @{}
    foreach ($known in $filtered) {
        if ($known.id) { $knownPlanIds[[string]$known.id] = $true }
        if ($known.benchmark_scope -eq 'optimize-model' -and -not $known.conditional_kind -and
            ([string]$known.workload_kind -eq 'baseline' -or -not $known.workload_kind)) {
            $optimizePrimarySourceIds[[string]$known.run_config_id] = [string]$known.id
        }
    }
    $i = 0
    # Shared-allocation threshold used by run metrics. Failure classification
    # intentionally does not infer OOM or spill from this value alone.
    # for the WDDM flag so all three views agree.
    $confirmThresh = if ($cfg.wddm_detection -and $null -ne $cfg.wddm_detection.shared_delta_confirm_mib) {
        [int]$cfg.wddm_detection.shared_delta_confirm_mib
    } else { 500 }

    # Rotation context: per-distinct-model_path tracking so we know when every
    # config touching a given .gguf is accounted for and can decide whether to
    # delete the file. We index by model_path (not model name) because the same
    # name could theoretically resolve to different files across scan paths.
    $modelStatus = @{}
    foreach ($item in $filtered) {
        $mp = $item.model_path
        if (-not $modelStatus.ContainsKey($mp)) {
            $modelStatus[$mp] = @{
                needed      = 0
                ok          = 0
                fail        = 0
                skip        = 0
                done        = 0
                modelName   = $item.model
                mmprojPath  = $item.mmproj_path
                rotated     = $false
            }
        }
        Increment-ModelStatusNeeded -Status $modelStatus[$mp] | Out-Null
    }
    $rotatedCount = 0
    $keptCount    = 0

    $getAbandonmentKey = {
        param($planItem)
        $pathKey = [string]$planItem.model_path
        if ($planItem.sweep -eq 'context') {
            $args = [string]$planItem.extra_args
            $kvK = if ($args -match '--cache-type-k\s+(\S+)') { $Matches[1] } else { 'default' }
            $kvV = if ($args -match '--cache-type-v\s+(\S+)') { $Matches[1] } else { 'default' }
            return "$pathKey|context|$kvK|$kvV"
        }
        return "$pathKey|$($planItem.sweep)"
    }
    $getProfileKey = {
        param($planItem)
        $args = [string]$planItem.extra_args
        $kvK = if ($args -match '--cache-type-k\s+(\S+)') { $Matches[1] } else { 'default' }
        $kvV = if ($args -match '--cache-type-v\s+(\S+)') { $Matches[1] } else { 'default' }
        return "$([string]$planItem.model_path)|profile|$kvK|$kvV"
    }
    $getWorkloadKey = {
        param($planItem)
        $kind = if ($planItem.workload_kind) { [string]$planItem.workload_kind } else { 'baseline' }
        $source = if ($planItem.diagnostic_source_id) { [string]$planItem.diagnostic_source_id } else { [string]$planItem.extra_args }
        return "$([string]$planItem.model_path)|workload|$kind|$source"
    }

    while ($i -lt $filtered.Count) {
        $item = $filtered[$i]
        $i++
        $total = $filtered.Count
        $mp = $item.model_path
        $allAbandonmentKey = "$mp|all"
        $sweepAbandonmentKey = & $getAbandonmentKey $item
        $profileAbandonmentKey = & $getProfileKey $item
        $workloadAbandonmentKey = & $getWorkloadKey $item

        if (-not $item.control_kind -and [string]$item.conditional_kind -eq 'kv_rescue') {
            $sourceId = [string]$item.conditional_source_id
            $eligible = $sourceId -and $conditionalEligibility.ContainsKey($sourceId) -and $conditionalEligibility[$sourceId]
            if (-not $eligible) {
                Write-Host ("[SKIP] {0,-55} (same-context KV rescue not needed)" -f $item.label) -ForegroundColor DarkGray
                Set-OptimizeModelInventoryStatus -Id ([string]$item.id) -Status 'not-applicable' -Reason 'primary placement did not fail with direct capacity evidence'
                $skipCount++
                Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'skip' | Out-Null
                Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'done' | Out-Null
                Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered $filtered -rotatedRef ([ref]$rotatedCount) -keptRef ([ref]$keptCount)
                continue
            }
            Write-Host ("[rescue] primary {0} failed for capacity; trying lower KV quality at the same context" -f $sourceId) -ForegroundColor DarkYellow
        }

        $itemWorkloadKind = if ($item.workload_kind) { [string]$item.workload_kind } else { 'baseline' }
        if ($item.benchmark_scope -eq 'optimize-model' -and $itemWorkloadKind -ne 'baseline') {
            $runConfigId = [string]$item.run_config_id
            $baselineReady = $optimizeBaselineReady.ContainsKey($runConfigId) -and $optimizeBaselineReady[$runConfigId]
            if (-not $baselineReady) {
                $reason = 'paired baseline was not observed successfully'
                Write-Host ("[SKIP] {0,-55} ({1})" -f $item.label, $reason) -ForegroundColor DarkYellow
                Set-OptimizeModelInventoryStatus -Id ([string]$item.id) -Status 'skipped' -Reason $reason
                $skipCount++
                Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'skip' | Out-Null
                Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'done' | Out-Null
                Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered $filtered -rotatedRef ([ref]$rotatedCount) -keptRef ([ref]$keptCount)
                continue
            }
        }

        if ($dynamicSkipIds.ContainsKey([string]$item.id)) {
            $reason = $dynamicSkipIds[[string]$item.id]
            Write-Host ("[SKIP] {0,-55} ({1})" -f $item.label, $reason) -ForegroundColor DarkGray
            Set-OptimizeModelInventoryStatus -Id ([string]$item.id) -Status 'skipped' -Reason ([string]$reason)
            $skipCount++
            Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'skip' | Out-Null
            Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'done' | Out-Null
            Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered $filtered -rotatedRef ([ref]$rotatedCount) -keptRef ([ref]$keptCount)
            continue
        }

        $activeAbandonmentKey = if ($abandoned.ContainsKey($allAbandonmentKey)) {
            $allAbandonmentKey
        } elseif ($abandoned.ContainsKey($profileAbandonmentKey)) {
            $profileAbandonmentKey
        } elseif ($abandoned.ContainsKey($workloadAbandonmentKey)) {
            $workloadAbandonmentKey
        } elseif ($abandoned.ContainsKey($sweepAbandonmentKey)) {
            $sweepAbandonmentKey
        } else { $null }
        if ($activeAbandonmentKey -and -not ([string]$item.conditional_kind -eq 'kv_rescue')) {
            $reason = $abandoned[$activeAbandonmentKey]
            Write-Host ("[SKIP] {0,-55} ({1})" -f $item.label, $reason) -ForegroundColor DarkYellow
            Set-OptimizeModelInventoryStatus -Id ([string]$item.id) -Status 'skipped' -Reason ([string]$reason)
            $skipCount++
            Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'skip' | Out-Null
            Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'done' | Out-Null
            Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered $filtered -rotatedRef ([ref]$rotatedCount) -keptRef ([ref]$keptCount)
            continue
        }

        $elapsed = (Get-Date) - $startTime
        $etaStr = "?"
        if ($i -gt 1) {
            $etaSec = ($elapsed.TotalSeconds / ($i - 1)) * ($total - $i + 1)
            $etaStr = "{0}m{1:D2}s" -f ([int]($etaSec / 60)), ([int]($etaSec % 60))
        }
        $pct = if ($total -gt 0) { (($i - 1) / $total) * 100 } else { 0 }

        Write-Progress -Activity "calibr bench" `
                       -Status   "[$i/$total] running - ETA $etaStr" `
                       -CurrentOperation $item.label `
                       -PercentComplete $pct

        Write-Host ("`n[$i/$total] $($item.label)") -ForegroundColor Cyan
        $manualRetry = $false
        do {
            if ($manualRetry) {
                $savedForce = $script:Force
                $script:Force = $true
                try {
                    $r = Invoke-OneBench -item $item -cfg $cfg
                } finally {
                    $script:Force = $savedForce
                }
            } else {
                $r = Invoke-OneBench -item $item -cfg $cfg
            }
            $r = Add-OptimizeModelContractToResult -Item $item -Result $r
            $failure = Get-RuntimeFailureFromResult -result $r
            $choice = if ($failure) { Resolve-RetryExhaustedChoice -item $item -failure $failure } else { 'skip' }
            if ($choice -eq 'abort') {
                Set-OptimizeModelInventoryStatus -Id ([string]$item.id) -Status 'failed' -Reason ([string]$failure.evidence)
                throw ("Benchmark aborted after retries were exhausted for '{0}': {1}" -f $item.label, $failure.evidence)
            }
            if ($choice -eq 'retry') {
                $manualRetry = $true
                continue
            }
            break
        } while ($true)
        Set-OptimizeModelInventoryStatus -Id ([string]$item.id) `
            -Status $(if ($r.ok) { 'observed' } else { 'failed' }) `
            -Reason $(if ($r.ok) { '' } elseif ($r.failure -and $r.failure.evidence) { [string]$r.failure.evidence } else { [string]$r.error })
        if ($item.benchmark_scope -eq 'optimize-model' -and $itemWorkloadKind -eq 'baseline') {
            $optimizeBaselineReady[[string]$item.run_config_id] = [bool]$r.ok
        }
        if ($r.ok) {
            $okCount++
            Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'ok' | Out-Null
            if ($item.control_kind -eq 'vanilla' -and $item.sweep -eq 'context') {
                $modelMaxCtx = if ($r.gguf_context_length) { [int]$r.gguf_context_length } elseif ($item.gguf_context_length) { [int]$item.gguf_context_length } else { 0 }
                $vanillaCtx = if ($r.effective_context_size) { [int]$r.effective_context_size } else { 0 }
                $vanillaParallel = if ($r.effective_parallel_slots) { [int]$r.effective_parallel_slots } elseif ($r.effective_n_parallel) { [int]$r.effective_n_parallel } else { 1 }
                if ($modelMaxCtx -gt 0 -and $vanillaCtx -ge $modelMaxCtx) {
                    $lowerSkipped = 0
                    foreach ($candidate in @($filtered)) {
                        if ($candidate.model_path -ne $mp) { continue }
                        if ($candidate.control_kind) {
                            if ($vanillaParallel -le 1 -and [string]$candidate.label -match 'parallel1') {
                                $dynamicSkipIds[[string]$candidate.id] = "vanilla already uses one slot; parallel1 control is redundant"
                            }
                            continue
                        }
                        if ($candidate.sweep -ne 'context') { continue }
                        if (Test-CanSkipLowerContextCandidate -Item $candidate -ModelMaxContext $modelMaxCtx) {
                            $dynamicSkipIds[[string]$candidate.id] = "vanilla already loaded model max context ($modelMaxCtx); lower context anchor skipped in baseline"
                            $lowerSkipped++
                        }
                    }
                    if ($lowerSkipped -gt 0) {
                        Write-Host ("  -> dynamic baseline: vanilla loaded max context {0}; skipping {1} lower context anchor(s)" -f $modelMaxCtx, $lowerSkipped) -ForegroundColor DarkCyan
                    }

                }
            }
            $workloadKind = if ($item.workload_kind) { [string]$item.workload_kind } else { 'baseline' }
            $isAdaptiveSpeedSweep = (
                $workloadKind -eq 'baseline' -and
                -not $item.control_kind -and
                ($item.sweep -eq 'offload' -or $item.sweep -eq 'moe-cpu')
            )
            if ($isAdaptiveSpeedSweep -and $null -ne $r.eval_tps) {
                $speedSettings = $cfg.planning.speed_sweep
                $declineTolerance = if ($speedSettings -and $null -ne $speedSettings.decline_tolerance_pct) {
                    [double]$speedSettings.decline_tolerance_pct
                } else { 0.02 }
                $descendingPoints = if ($speedSettings -and $speedSettings.descending_points_to_stop) {
                    [int]$speedSettings.descending_points_to_stop
                } else { 2 }
                $fullCurve = ($item.benchmark_scope -eq 'optimize-model' -or $FullSpeedCurve -or ($speedSettings -and $speedSettings.full_curve -eq $true))
                $speedKey = "$mp|speed|$($item.sweep)"
                $currentState = if ($speedSweepStates.ContainsKey($speedKey)) { $speedSweepStates[$speedKey] } else { $null }
                $decision = Update-AdaptiveSpeedSweepState `
                    -State $currentState -EvalTps ([double]$r.eval_tps) -ConfigId ([string]$item.id) `
                    -DeclineTolerancePct $declineTolerance -DescendingPointsToStop $descendingPoints
                $speedSweepStates[$speedKey] = $decision.state
                $speedStopAllowed = $true
                if ($item.sweep -eq 'moe-cpu') {
                    $currentMoe = if ($r.requested_n_cpu_moe -ne $null) {
                        [int]$r.requested_n_cpu_moe
                    } else {
                        Get-BenchArgInt -Args $item.extra_args -Names @('--n-cpu-moe', '-ncmoe')
                    }
                    $anchors = @()
                    if ($item.structural_n_cpu_moe -ne $null) { $anchors += [int]$item.structural_n_cpu_moe }
                    if ($item.verified_n_cpu_moe -ne $null) { $anchors += [int]$item.verified_n_cpu_moe }
                    if ($null -ne $currentMoe -and $anchors.Count -gt 0) {
                        $ridgeHigh = ([int]($anchors | Measure-Object -Maximum).Maximum) + 2
                        if ($currentMoe -lt $ridgeHigh) { $speedStopAllowed = $false }
                    }
                }

                $r | Add-Member -NotePropertyName speed_sweep_relation -NotePropertyValue $decision.relation -Force
                $r | Add-Member -NotePropertyName speed_sweep_best_eval_tps -NotePropertyValue $decision.state.best_eval_tps -Force
                $r | Add-Member -NotePropertyName speed_sweep_below_peak_count -NotePropertyValue $decision.state.below_peak_count -Force
                $r | Add-Member -NotePropertyName speed_sweep_stop_triggered -NotePropertyValue ($decision.should_stop -and -not $fullCurve -and $speedStopAllowed) -Force
                $resultFile = Join-Path $CALIBR_RESULTS_DIR "$($item.id).json"
                $r | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $resultFile

                if ($decision.should_stop -and -not $fullCurve -and $speedStopAllowed) {
                    $bestEval = [math]::Round([double]$decision.state.best_eval_tps, 2)
                    $abandoned[$sweepAbandonmentKey] = "adaptive speed sweep passed its peak ($bestEval t/s); $descendingPoints descending points confirmed"
                    Write-Host ("  -> adaptive stop: peak {0} t/s at {1}; later {2} configs in this sweep will be skipped" -f `
                        $bestEval, $decision.state.best_config_id, $descendingPoints) -ForegroundColor DarkCyan
                }
            }
        } else {
            $failCount++
            Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'fail' | Out-Null
            $failure = Get-RuntimeFailureFromResult -result $r
            if ($item.benchmark_scope -ne 'optimize-model' -and $item.control_kind -eq 'vanilla' -and $item.sweep -eq 'context' -and $supportsQ40Kv -and (Test-KvRescueEligibility -Result $r)) {
                $modelMaxCtx = if ($r.gguf_context_length) { [int]$r.gguf_context_length } elseif ($item.gguf_context_length) { [int]$item.gguf_context_length } else { 0 }
                if ($modelMaxCtx -gt 0) {
                    $halfCtx = [int]([math]::Max(1024, [math]::Floor($modelMaxCtx / 2)))
                    $rescueContexts = @($modelMaxCtx, $halfCtx) | Sort-Object -Descending -Unique
                    $templateSource = @($filtered | Where-Object {
                        $_.model_path -eq $mp -and
                        -not $_.control_kind -and
                        $_.sweep -eq 'context' -and
                        (Test-PlanItemCacheType -Item $_ -KvType 'q8_0')
                    } | Sort-Object { [math]::Abs((Get-PlanItemContextSize -Item $_) - $modelMaxCtx) } | Select-Object -First 1)
                    if ($templateSource.Count -gt 0) {
                        foreach ($rescueCtx in $rescueContexts) {
                            if (-not (Test-PlanContainsContextKv -Items $filtered -ModelPath $mp -ContextSize $rescueCtx -KvType 'q4_0')) {
                                $q40 = Copy-PlanItemForDynamicContext `
                                    -Source $templateSource[0] `
                                    -ContextSize $rescueCtx `
                                    -KvType 'q4_0' `
                                    -Reason 'vanilla_capacity_rescue'
                                if (Add-DynamicPlanItem -Filtered $filtered -ModelStatus $modelStatus -KnownIds $knownPlanIds -Item $q40) {
                                    Write-Host ("  -> dynamic rescue: vanilla failed for capacity; added ctx {0} q4_0 fallback" -f $rescueCtx) -ForegroundColor DarkYellow
                                }
                            }
                        }
                    }
                }
            }
            if ($failure) {
                [void]$unresolvedFailures.Add([pscustomobject]@{
                    id = $item.id; label = $item.label; cause = [string]$failure.cause
                    phase = [string]$failure.phase; action = [string]$failure.action
                    evidence = [string]$failure.evidence
                    log = (Join-Path $CALIBR_LOGS_DIR "$($item.id).log")
                })
            }
        }
        Increment-ModelStatusField -Status $modelStatus[$mp] -Name 'done' | Out-Null

        if (-not $item.conditional_kind -and $item.benchmark_scope -eq 'optimize-model') {
            Update-OptimizeKvRescueEligibility `
                -Item $item -Result $r `
                -ConditionalEligibility $conditionalEligibility `
                -PrimarySourceIds $optimizePrimarySourceIds | Out-Null
        } elseif (-not $item.conditional_kind -and $item.sweep -eq 'context' -and
            (-not $item.workload_kind -or $item.workload_kind -eq 'baseline')) {
            $conditionalEligibility[[string]$item.id] = (Test-KvRescueEligibility -Result $r)
        }

        if (-not $r.ok) {
            $failure = Get-RuntimeFailureFromResult -result $r
            if ($failure) {
                $message = "{0}: {1}" -f $failure.cause, $failure.evidence
                switch ([string]$failure.action) {
                    'abort_benchmark' {
                        Set-OptimizeModelInventoryStatus -Id ([string]$item.id) -Status 'failed' -Reason ([string]$message)
                        throw ("Benchmark cannot continue: {0}" -f $message)
                    }
                    'abandon_model' {
                        $abandoned[$allAbandonmentKey] = $message
                    }
                    'abandon_profile' {
                        $abandoned[$profileAbandonmentKey] = $message
                    }
                    'abandon_heavier' {
                        if ($item.sweep -eq 'context' -or $item.sweep -eq 'offload') {
                            $abandoned[$sweepAbandonmentKey] = $message
                        }
                    }
                    'reduce_kv_cache_or_context' {
                        if ($item.sweep -eq 'context') {
                            $abandoned[$sweepAbandonmentKey] = $message
                        }
                    }
                    'skip_larger_targets' {
                        $abandoned[$workloadAbandonmentKey] = $message
                    }
                }
                if ($failure.action -ne 'skip_config_continue' -and $failure.action -ne 'retry_same_config') {
                    Write-Host ("  -> {0}: {1}" -f $failure.action, $message) -ForegroundColor DarkYellow
                }
            }
        }

        Invoke-RotationCheck -item $item -modelStatus $modelStatus -filtered $filtered -rotatedRef ([ref]$rotatedCount) -keptRef ([ref]$keptCount)
    }

    Write-Progress -Activity "calibr bench" -Completed

    # Final summary
    $duration = (Get-Date) - $startTime
    $durStr = "{0}m{1:D2}s" -f ([int]$duration.TotalMinutes), ([int]($duration.TotalSeconds % 60))
    $bar = ("=" * 63)
    # Resolve the runs-per-config so the summary line can clarify that the
    # ok/fail counts are CONFIG-level - with runs_per_config > 1 each ok
    # config is N actual llama-server invocations, which surprised at
    # least one user (1 ok config ? 3 runs looked like only 3 things happened).
    $rppc = if ($Runs -gt 0) { $Runs }
            elseif ($null -ne $cfg.bench.runs_per_config) { [int]$cfg.bench.runs_per_config }
            else { 3 }
    $runsHint = if ($rppc -gt 1) { " configs ({0} runs each)" -f $rppc } else { " configs" }
    $okPct = if ($total -gt 0) { [math]::Round(($okCount / [double]$total) * 100, 0) } else { 0 }
    Write-Host ""
    Write-Host $bar -ForegroundColor Cyan
    Write-Host (" calibr - bench completed in $durStr") -ForegroundColor Cyan
    Write-Host ("   configs: {0} ok ({1}%) - {2} fail - {3} skipped / {4}{5}" -f $okCount, $okPct, $failCount, $skipCount, $total, $runsHint)
    if ($abandoned.Count -gt 0) {
        Write-Host ("   abandoned monotonic profiles: {0}" -f $abandoned.Count) -ForegroundColor DarkYellow
        $reasons = @($abandoned.Values | Sort-Object -Unique)
        Write-Host ("   reason: {0}" -f ($reasons -join '; ')) -ForegroundColor DarkYellow
    }
    if ($unresolvedFailures.Count -gt 0) {
        Write-Host ("   unresolved failures: {0}" -f $unresolvedFailures.Count) -ForegroundColor DarkYellow
        foreach ($group in @($unresolvedFailures | Group-Object cause | Sort-Object Count -Descending)) {
            Write-Host ("     {0}: {1}" -f $group.Name, $group.Count) -ForegroundColor DarkYellow
        }
        foreach ($entry in @($unresolvedFailures)) {
            Write-Host ("     - {0}: {1} [{2}] log={3}" -f $entry.label, $entry.evidence, $entry.action, $entry.log) -ForegroundColor DarkGray
        }
    }
    if ($rotatedCount -gt 0 -or $keptCount -gt 0) {
        Write-Host ("   files: {0} downloaded and deleted - {1} kept" -f $rotatedCount, $keptCount) -ForegroundColor DarkCyan
    }
    Write-Host $bar -ForegroundColor Cyan
}
