# This file is dot-sourced by calibr.ps1. Keep functions script-local aware;
# command dispatch stays in the root entrypoint.

# ============================================================================
# SUBCOMMAND: plan
# ============================================================================
function Get-SweepKind {
    param($meta, $cfg)
    return Get-FallbackSweepKind -Meta $meta -Config $cfg
}

function Resolve-TsLlamaCompatibilityScript {
    $candidates = @(
        (Join-Path $script:CALIBR_ROOT "cli\dist\engine\bench\llamaCompatibilityCli.js"),
        (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\bench\llamaCompatibilityCli.js")
    )
    return @($candidates | Where-Object { Test-Path $_ } | Select-Object -First 1)[0]
}

function Get-LlamaArgumentCapabilities {
    param($Config)
    if (-not $Config.llama_server_exe -or -not (Test-Path $Config.llama_server_exe)) { return $null }
    $scriptPath = Resolve-TsLlamaCompatibilityScript
    if (-not $scriptPath) { return $null }
    try {
        $json = & node $scriptPath $Config.llama_server_exe
        if (-not $json) { return $null }
        return ($json | ConvertFrom-Json)
    } catch {
        Write-Host ("  llama.cpp compatibility inspection failed: {0}" -f $_.Exception.Message) -ForegroundColor DarkYellow
        return $null
    }
}

function Test-LlamaArgumentOption {
    param($Capabilities, [string[]]$Names)
    if (-not $Capabilities -or -not $Capabilities.options) { return $true }
    foreach ($name in $Names) {
        if (@($Capabilities.options) -contains $name) { return $true }
    }
    return $false
}

function Resolve-CompatibleKvType {
    param([string]$Requested, $Allowed)
    $values = @($Allowed | ForEach-Object { [string]$_ })
    if ($values.Count -eq 0 -or $values -contains $Requested) { return $Requested }
    foreach ($fallback in @('q8_0', 'f16')) {
        if ($values -contains $fallback) { return $fallback }
    }
    return $values[0]
}

function Get-CompatibleContextCandidateKv {
    param($Candidate, $Capabilities)
    $kv = Get-ContextCandidateKv -Candidate $Candidate
    if (-not $Capabilities) { return $kv }
    $k = Resolve-CompatibleKvType -Requested $kv.k -Allowed $Capabilities.cacheTypesK
    $v = Resolve-CompatibleKvType -Requested $kv.v -Allowed $Capabilities.cacheTypesV
    return @{
        k = $k
        v = $v
        label = $(if ($k -eq $v) { "kv=$k" } else { "kvk=${k}_kvv=$v" })
    }
}

function Test-MultiShardGguf {
    param($Meta)
    $path = [string]$Meta.path
    if (-not $path) { return $false }
    $name = [System.IO.Path]::GetFileName($path)
    if ($name -match '-\d{5}-of-\d{5}\.gguf$') { return $true }
    return $false
}

function Get-SystemRamAvailableMib {
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        return [int]([math]::Round($os.FreePhysicalMemory / 1024))
    } catch {
        return 0
    }
}

function Remove-PlanFlag {
    param([string]$Args, [string]$Flag)
    if (-not $Args) { return "" }
    $tokens = @($Args -split '\s+' | Where-Object { $_ -and $_ -ne $Flag })
    return ($tokens -join ' ')
}

function Get-ModelPlanBaseArgs {
    param($Meta, [string]$BaseArgs, [int]$RamAvailableBeforeLoadMib = 0, [int]$VramDriverUsableMib = 0)
    $resolved = [string]$BaseArgs
    $need = 0
    if ($null -ne $Meta.size_mib) { $need += [int]$Meta.size_mib }
    if ($null -ne $Meta.mmproj_mib) { $need += [int]$Meta.mmproj_mib }
    $plausibleSplitMemoryMib = [math]::Max(0, $RamAvailableBeforeLoadMib) + [math]::Max(0, $VramDriverUsableMib)
    $hasNoMmap = $resolved -match '(^|\s)--no-mmap(\s|$)'
    $mode = if ($hasNoMmap) { 'mmap-disabled' } else { 'mmap-default' }
    $reason = if ($hasNoMmap) { 'model_size_within_plausible_ram_vram_before_load' } else { 'base_args_allow_mmap' }
    # --no-mmap asks llama.cpp to allocate model storage eagerly instead of
    # leaving it file-backed. For GPU/MoE runs the resident load can split
    # across host RAM and VRAM, so RAM-only gating is too conservative.
    # Only skip no-mmap when the model files exceed the plausible RAM+VRAM
    # envelope; ambiguous cases still try no-mmap and are rescued at bench
    # time if the observed load error is a host allocation OOM.
    if ($hasNoMmap -and $need -gt 0 -and $plausibleSplitMemoryMib -gt 0 -and $need -gt $plausibleSplitMemoryMib) {
        $resolved = Remove-PlanFlag -Args $resolved -Flag '--no-mmap'
        $mode = 'mmap-default'
        $reason = 'model_size_exceeds_plausible_ram_vram_before_load'
    }
    return [pscustomobject]@{
        args = $resolved.Trim()
        mmap_mode = $mode
        mmap_policy_reason = $reason
        nommap_required_mib = $need
        ram_available_before_load_mib = $RamAvailableBeforeLoadMib
    }
}

function Get-CatalogLevelMap {
    # Builds {hf_file.ToLower() -> level} where level is the hardware preset
    # (low / middle / high / ultra) a curated model belongs to. The presets
    # partition the curated catalog disjointly, so each model maps to exactly
    # one level. User-owned models (not in models_catalog.json) get no level
    # (lookup miss -> $null), which is correct: 'level' is a curated concept.
    $map = @{}
    try {
        $catalog = Get-ModelCatalog
        $byId = @{}
        foreach ($e in $catalog) { if ($e.id -and $e.hf_file) { $byId[$e.id] = $e.hf_file } }
        $presets = Get-PresetCatalog
        foreach ($lvl in @('low','middle','high','ultra')) {
            $p = $presets[$lvl]
            if (-not $p -or -not $p.models) { continue }
            if ($p.models -is [string] -and $p.models -eq '*') { continue }
            foreach ($id in @($p.models)) {
                if ($byId.ContainsKey($id)) { $map[$byId[$id].ToLower()] = $lvl }
            }
        }
    } catch { }
    return $map
}

function Get-PlanningTargetBudget {
    param([AllowNull()]$Config)

    $reserve = 512
    $generated = 128
    if ($null -ne $Config -and $null -ne $Config.planning -and
        $null -ne $Config.planning.workload_sweeps -and
        $null -ne $Config.planning.workload_sweeps.context_reserve_tokens) {
        $reserve = [int]$Config.planning.workload_sweeps.context_reserve_tokens
    }
    if ($null -ne $Config -and $null -ne $Config.bench -and $null -ne $Config.bench.n_predict) {
        $generated = [int]$Config.bench.n_predict
    }
    return [ordered]@{
        context_reserve_tokens = $reserve
        generated_tokens = $generated
    }
}

function New-PlanningPolicy {
    param(
        [int]$MaxContext = 0,
        [int[]]$ContextSizes = @(),
        [ValidateSet("baseline", "prefill", "kv-fill", "all")]
        [string]$WorkloadSweep = "baseline",
        [ValidateSet("", "baseline", "load-curves", "exhaustive", "optimize-model", "compare-models")]
        [string]$BenchmarkScope = "",
        [int]$TargetContextTokens = 0,
        [string]$TargetContextProvenance = "",
        [int]$TargetParallelism = 0,
        [string]$TargetParallelismProvenance = "",
        [ValidateSet("", "prefill", "kv-fill")]
        [string]$TargetWorkloadKind = "",
        [int]$TargetTokens = 0,
        [string]$TargetTokensProvenance = "",
        [int]$TargetMinimumObservedTokens = 0,
        [string]$TargetMinimumObservedTokensProvenance = "",
        [ValidateSet("", "f16", "q8_0")]
        [string]$TargetPrimaryKvProfile = "",
        [string]$TargetPrimaryKvProfileProvenance = "",
        [int]$TargetContextReserveTokens = 512,
        [int]$TargetGeneratedTokens = 128
    )

    $policy = @{
        max_context  = $MaxContext
        context_sizes = @($ContextSizes)
        workload_sweep = $WorkloadSweep
        benchmark_scope = $BenchmarkScope
        fresh_execution = ($BenchmarkScope -eq 'optimize-model')
        full_placement_curve = ($BenchmarkScope -eq 'optimize-model')
    }
    if ($BenchmarkScope -eq 'compare-models') {
        $provenances = @(
            $TargetContextProvenance,
            $TargetParallelismProvenance,
            $TargetPrimaryKvProfileProvenance
        )
        if ($TargetContextTokens -le 0 -or $TargetParallelism -le 0 -or -not $TargetPrimaryKvProfile) {
            throw 'compare-models requires positive context and parallelism plus a primary KV profile'
        }
        if (@($provenances | Where-Object { -not $_ -or -not $_.Trim() }).Count -gt 0) {
            throw 'compare-models requires provenance for context, parallelism, and primary KV profile'
        }
        $policy.context_sizes = @($TargetContextTokens)
        $policy.compare_target = [ordered]@{
            context_tokens = $TargetContextTokens
            context_provenance = $TargetContextProvenance
            parallelism = $TargetParallelism
            parallelism_provenance = $TargetParallelismProvenance
            primary_kv_profile = $TargetPrimaryKvProfile
            primary_kv_profile_provenance = $TargetPrimaryKvProfileProvenance
        }
        return $policy
    }
    if ($BenchmarkScope -ne 'optimize-model') { return $policy }

    $provenances = @(
        $TargetContextProvenance,
        $TargetParallelismProvenance,
        $TargetTokensProvenance,
        $TargetMinimumObservedTokensProvenance,
        $TargetPrimaryKvProfileProvenance
    )
    if ($TargetContextTokens -le 0 -or $TargetParallelism -le 0 -or $TargetTokens -le 0 -or
        $TargetMinimumObservedTokens -le 0 -or -not $TargetWorkloadKind -or -not $TargetPrimaryKvProfile) {
        throw 'optimize-model requires positive context, parallelism, target tokens, minimum observed tokens, workload kind, and primary KV profile'
    }
    if (@($provenances | Where-Object { -not $_ -or -not $_.Trim() }).Count -gt 0) {
        throw 'optimize-model requires provenance for every explicit target input'
    }
    if ($TargetMinimumObservedTokens -gt $TargetTokens) {
        throw 'optimize-model minimum observed tokens cannot exceed target tokens'
    }
    if ($TargetContextReserveTokens -lt 0 -or $TargetGeneratedTokens -lt 0) {
        throw 'optimize-model context reserve and generated tokens cannot be negative'
    }
    $maximumTargetTokens = $TargetContextTokens - $TargetContextReserveTokens - $TargetGeneratedTokens
    if ($maximumTargetTokens -le 0) {
        throw 'optimize-model target context leaves no validation budget after reserve and generated tokens'
    }
    if ($TargetTokens -gt $maximumTargetTokens) {
        throw ("optimize-model target tokens cannot exceed {0} for this context ({1} reserved + {2} generated)" -f `
            $maximumTargetTokens, $TargetContextReserveTokens, $TargetGeneratedTokens)
    }
    $policy.optimize_target = [ordered]@{
        context_tokens = $TargetContextTokens
        context_provenance = $TargetContextProvenance
        parallelism = $TargetParallelism
        parallelism_provenance = $TargetParallelismProvenance
        workload_kind = $TargetWorkloadKind
        target_tokens = $TargetTokens
        target_tokens_provenance = $TargetTokensProvenance
        minimum_observed_tokens = $TargetMinimumObservedTokens
        minimum_observed_tokens_provenance = $TargetMinimumObservedTokensProvenance
        primary_kv_profile = $TargetPrimaryKvProfile
        primary_kv_profile_provenance = $TargetPrimaryKvProfileProvenance
    }
    return $policy
}
function ConvertTo-ContextSizeList {
    param([string]$Value)
    if (-not $Value) { return @() }
    return @(($Value -split ',') |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ -match '^\d+$' } |
        ForEach-Object { [int]$_ })
}

function Get-ContextCandidateKv {
    param($Candidate)
    $fallback = if ($Candidate.kv) { [string]$Candidate.kv } else { "q8_0" }
    $k = if ($Candidate.kv_k) { [string]$Candidate.kv_k } else { $fallback }
    $v = if ($Candidate.kv_v) { [string]$Candidate.kv_v } else { $fallback }
    return @{
        k = $k
        v = $v
        label = $(if ($k -eq $v) { "kv=$k" } else { "kvk=${k}_kvv=$v" })
    }
}

function Get-PlanWorkloadIdentity {
    param(
        [ValidateSet("baseline", "prefill", "kv-fill")]
        [string]$Kind = "baseline",
        [int]$PrefillTokens = 0,
        [int]$KvFillTokens = 0
    )

    if ($Kind -eq "prefill") { return "prefill=$PrefillTokens" }
    if ($Kind -eq "kv-fill") { return "kvfill=$KvFillTokens" }
    return ""
}

function Get-PlanWorkloadId {
    param(
        [ValidateSet("baseline", "prefill", "kv-fill")]
        [string]$Kind = "baseline",
        [int]$PrefillTokens = 0,
        [int]$KvFillTokens = 0
    )
    if ($Kind -eq "prefill") { return "prefill:$PrefillTokens" }
    if ($Kind -eq "kv-fill") { return "kv-fill:$KvFillTokens" }
    return "baseline"
}

function Get-WorkloadProfilesForContext {
    param(
        [int]$ContextSize,
        $Config,
        [ValidateSet("baseline", "prefill", "kv-fill", "all")]
        [string]$Mode = "baseline"
    )

    if ($Mode -eq "baseline") { return @() }
    $settings = $Config.planning.workload_sweeps
    $reserve = if ($settings -and $null -ne $settings.context_reserve_tokens) {
        [int]$settings.context_reserve_tokens
    } else { 512 }
    $nPredict = if ($Config.bench -and $null -ne $Config.bench.n_predict) {
        [int]$Config.bench.n_predict
    } else { 128 }
    $maxTarget = [math]::Max(0, $ContextSize - $reserve - $nPredict)
    $profiles = [System.Collections.ArrayList]::new()
    $seen = @{}
    function Add-WorkloadProfile {
        param([hashtable]$Profile)
        $target = if ($Profile.kind -eq "prefill") { [int]$Profile.prefill_tokens } else { [int]$Profile.kv_fill_tokens }
        $key = "$($Profile.kind):$target"
        if ($seen.ContainsKey($key)) { return }
        [void]$profiles.Add($Profile)
        $seen[$key] = $true
    }

    if ($Mode -eq "prefill" -or $Mode -eq "all") {
        $microTargets = if ($settings.prefill_micro_tokens) {
            @($settings.prefill_micro_tokens)
        } elseif ($settings.prefill_ratios) {
            @(2048)
        } elseif ($settings.prefill_tokens) {
            @($settings.prefill_tokens)
        } else { @(2048) }
        foreach ($target in @($microTargets)) {
            $tokens = [int]$target
            if ($tokens -gt 0 -and $tokens -le $maxTarget) {
                Add-WorkloadProfile @{ kind = "prefill"; prefill_tokens = $tokens; kv_fill_tokens = 0 }
            }
        }
        foreach ($ratioValue in @($settings.prefill_ratios)) {
            $ratio = [double]$ratioValue
            $tokens = [int][math]::Floor($ContextSize * $ratio)
            if ($ratio -gt 0 -and $ratio -lt 1 -and $tokens -gt 0 -and $tokens -le $maxTarget) {
                Add-WorkloadProfile @{ kind = "prefill"; prefill_tokens = $tokens; kv_fill_tokens = 0 }
            }
        }
    }
    if ($Mode -eq "kv-fill" -or $Mode -eq "all") {
        foreach ($ratioValue in @($settings.kv_fill_ratios)) {
            $ratio = [double]$ratioValue
            $tokens = [int][math]::Floor($ContextSize * $ratio)
            if ($ratio -gt 0 -and $ratio -lt 1 -and $tokens -gt 0 -and $tokens -le $maxTarget) {
                Add-WorkloadProfile @{ kind = "kv-fill"; prefill_tokens = 0; kv_fill_tokens = $tokens }
            }
        }
    }
    return @($profiles)
}

function Get-PlanRowRole {
    param(
        [string]$ControlKind = "",
        [string]$WorkloadKind = "baseline",
        [string]$FairControlTargetId = ""
    )
    if ($ControlKind -eq "vanilla") { return "raw_control" }
    if ($ControlKind -eq "vanilla-matched") {
        # A matched row is a fair_control only when it declares which candidate
        # profile it compares against; otherwise it stays a diagnostic.
        if ($FairControlTargetId) { return "fair_control" }
        return "diagnostic"
    }
    if ($ControlKind -eq "vanilla-adjacent") { return "diagnostic" }
    if ($ControlKind) { return "diagnostic" }
    if ($WorkloadKind -and $WorkloadKind -ne "baseline") { return "diagnostic" }
    return "candidate"
}

function New-PlanItem {
    param(
        $meta,
        $sweep,
        $level,
        $extraArgs,
        $label,
        $idx,
        [ValidateSet("baseline", "prefill", "kv-fill")]
        [string]$WorkloadKind = "baseline",
        [int]$PrefillTokens = 0,
        [int]$KvFillTokens = 0,
        [ValidateSet("", "vanilla", "vanilla-matched", "vanilla-adjacent")]
        [string]$ControlKind = "",
        $Calibration = $null,
        [string]$CalibrationId = "",
        $FitOffset = $null,
        [ValidateSet("", "kv_rescue")]
        [string]$ConditionalKind = "",
        [string]$ConditionalSourceId = "",
        $MmapPolicy = $null,
        $TargetContract = $null,
        [string]$FairControlTargetId = "",
        [string[]]$FairControlMatchedDims = @(),
        [string]$FairControlReason = ""
    )
    # IDs used to be 'T{idx:D3}_{model_variant}_{label}'. The idx prefix made
    # them NON-deterministic across plan regenerations: re-running discover
    # with a different catalog (or the per-sample loop in 'all -FetchCatalog'
    # where each iteration plans against a single model) shifted idx and
    # produced new IDs for the SAME logical config. Two consequences in the
    # wild:
    #   1. result JSONs accumulated in data/results/ with the same suffix but
    #      different idx, and the report rendered them as visual duplicates
    #      (one bar per file, same model + same config).
    #   2. cache hits missed across plan regenerations because the cache check
    #      is keyed off the ID, so the same config got re-benched.
    # The fix: ID is now '{model_variant}__{label}' - deterministic over
    # (model, variant, label), which is unique within any single plan. The
    # `$idx` param is kept for backwards compat with callers but unused.
    $sanitizedModel = ($meta.model + "_" + $meta.variant) -replace '[^\w]', '_'
    $workloadIdentity = Get-PlanWorkloadIdentity -Kind $WorkloadKind -PrefillTokens $PrefillTokens -KvFillTokens $KvFillTokens
    $workloadId = Get-PlanWorkloadId -Kind $WorkloadKind -PrefillTokens $PrefillTokens -KvFillTokens $KvFillTokens
    $identityLabel = if ($workloadIdentity) { "${label}_${workloadIdentity}" } else { $label }
    $sanitizedRunConfigLabel = $label -replace '[^\w]', '_'
    $sanitizedLabel = $identityLabel -replace '[^\w]', '_'
    if ($sanitizedModel.Length -gt 40) { $sanitizedModel = $sanitizedModel.Substring(0, 40) }
    if ($sanitizedRunConfigLabel.Length -gt 80) { $sanitizedRunConfigLabel = $sanitizedRunConfigLabel.Substring(0, 80) }
    if ($sanitizedLabel.Length -gt 80) { $sanitizedLabel = $sanitizedLabel.Substring(0, 80) }
    $id = "{0}__{1}" -f $sanitizedModel, $sanitizedLabel
    $runConfigId = "{0}__{1}" -f $sanitizedModel, $sanitizedRunConfigLabel
    $item = @{
        id          = $id
        run_config_id = $runConfigId
        workload_id = $workloadId
        model_path  = $meta.path
        mmproj_path = $meta.mmproj
        model       = $meta.model
        variant     = $meta.variant
        series      = $meta.series
        sweep       = $sweep
        level       = $level
        reasoning_mode = $meta.reasoning_mode
        template_note = $meta.template_note
        model_size_bytes = $meta.model_size_bytes
        gguf_context_length = $meta.gguf_context_length
        gguf_architecture = $meta.gguf_architecture
        gguf_total_parameter_count = $meta.gguf_total_parameter_count
        gguf_total_parameter_count_source = $meta.gguf_total_parameter_count_source
        gguf_active_parameter_count = $meta.gguf_active_parameter_count
        gguf_active_parameter_count_source = $meta.gguf_active_parameter_count_source
        workload_kind = $WorkloadKind
        control_kind = $(if ($ControlKind) { $ControlKind } else { $null })
        row_role = Get-PlanRowRole -ControlKind $ControlKind -WorkloadKind $WorkloadKind -FairControlTargetId $FairControlTargetId
        conditional_kind = $(if ($ConditionalKind) { $ConditionalKind } else { $null })
        conditional_source_id = $(if ($ConditionalSourceId) { $ConditionalSourceId } else { $null })
        prefill_target_tokens = $PrefillTokens
        kv_fill_target_tokens = $KvFillTokens
        label       = "$($meta.model) $($meta.variant) @ $identityLabel"
        extra_args  = $extraArgs
        mmap_mode = if ($MmapPolicy -and $MmapPolicy.mmap_mode) { $MmapPolicy.mmap_mode } elseif ($extraArgs -match '(^|\s)--no-mmap(\s|$)') { 'mmap-disabled' } else { 'mmap-default' }
        mmap_policy_reason = if ($MmapPolicy) { $MmapPolicy.mmap_policy_reason } else { $null }
        nommap_required_mib = if ($MmapPolicy) { $MmapPolicy.nommap_required_mib } else { $null }
        ram_available_before_load_mib = if ($MmapPolicy) { $MmapPolicy.ram_available_before_load_mib } else { $null }
        benchmark_scope = if ($TargetContract) { 'optimize-model' } else { $null }
        target_context_tokens = if ($TargetContract) { [int]$TargetContract.context_tokens } else { $null }
        target_context_provenance = if ($TargetContract) { [string]$TargetContract.context_provenance } else { $null }
        target_parallelism = if ($TargetContract) { [int]$TargetContract.parallelism } else { $null }
        target_parallelism_provenance = if ($TargetContract) { [string]$TargetContract.parallelism_provenance } else { $null }
        target_workload_kind = if ($TargetContract) { [string]$TargetContract.workload_kind } else { $null }
        target_tokens = if ($TargetContract) { [int]$TargetContract.target_tokens } else { $null }
        target_tokens_provenance = if ($TargetContract) { [string]$TargetContract.target_tokens_provenance } else { $null }
        target_minimum_observed_tokens = if ($TargetContract) { [int]$TargetContract.minimum_observed_tokens } else { $null }
        target_minimum_observed_tokens_provenance = if ($TargetContract) { [string]$TargetContract.minimum_observed_tokens_provenance } else { $null }
        target_primary_kv_profile = if ($TargetContract) { [string]$TargetContract.primary_kv_profile } else { $null }
        target_primary_kv_profile_provenance = if ($TargetContract) { [string]$TargetContract.primary_kv_profile_provenance } else { $null }
        placement_kv_profile = $null
    }
    if ($ControlKind -eq "vanilla-matched") {
        $item.fair_control_target_id = $(if ($FairControlTargetId) { $FairControlTargetId } else { $null })
        $item.fair_control_matched_dims = $(if ($FairControlMatchedDims.Count -gt 0) { @($FairControlMatchedDims) } else { $null })
        $item.fair_control_reason = $(if ($FairControlReason) { $FairControlReason } else { $null })
    }
    if ($Calibration -and ($Calibration.calibrated -or $Calibration.planning_mode)) {
        $item.planning_mode = if ($Calibration.planning_mode) { $Calibration.planning_mode } else { "adaptive-offload" }
        $item.calibration_id = $CalibrationId
        if ($item.planning_mode -eq "adaptive-moe") {
            $item.predicted_n_cpu_moe = $Calibration.predicted_n_cpu_moe
            $item.verified_n_cpu_moe = $Calibration.verified_n_cpu_moe
            $item.structural_n_cpu_moe = $Calibration.structural_n_cpu_moe
            $item.first_spill_n_cpu_moe = $Calibration.first_spill_n_cpu_moe
        } else {
            $item.predicted_fit_layers = $Calibration.predicted_fit_layers
            $item.verified_fit_layers = $Calibration.verified_fit_layers
            $item.first_spill_layers = $Calibration.first_spill_layers
        }
        $item.probe_count = $Calibration.probe_count
        $item.fit_offset = $FitOffset
        $item.calibration_cache_hit = [bool]$Calibration.cache_hit
        $item.calibration_cache_age_hours = $Calibration.cache_age_hours
    }
    return $item
}

function New-OptimizePlacementItems {
    param(
        [Parameter(Mandatory)]$Meta,
        [Parameter(Mandatory)][string]$Sweep,
        $Level,
        [Parameter(Mandatory)][string]$ExtraArgs,
        [Parameter(Mandatory)][string]$Label,
        [Parameter(Mandatory)]$TargetContract,
        [Parameter(Mandatory)][string]$PlacementKvProfile,
        $Calibration = $null,
        [string]$CalibrationId = "",
        $FitOffset = $null,
        $MmapPolicy = $null,
        [string]$ConditionalSourceId = ""
    )

    $conditionalKind = if ($ConditionalSourceId) { 'kv_rescue' } else { '' }
    $baseline = New-PlanItem `
        -meta $Meta -sweep $Sweep -level $Level -extraArgs $ExtraArgs -label $Label -idx 0 `
        -Calibration $Calibration -CalibrationId $CalibrationId -FitOffset $FitOffset `
        -ConditionalKind $conditionalKind -ConditionalSourceId $ConditionalSourceId `
        -MmapPolicy $MmapPolicy -TargetContract $TargetContract
    $baseline.placement_kv_profile = $PlacementKvProfile

    $workloadParams = @{
        meta = $Meta; sweep = $Sweep; level = $Level; extraArgs = $ExtraArgs; label = $Label; idx = 0
        WorkloadKind = [string]$TargetContract.workload_kind
        Calibration = $Calibration; CalibrationId = $CalibrationId; FitOffset = $FitOffset
        ConditionalKind = $conditionalKind; ConditionalSourceId = $ConditionalSourceId
        MmapPolicy = $MmapPolicy; TargetContract = $TargetContract
    }
    if ($TargetContract.workload_kind -eq 'prefill') {
        $workloadParams.PrefillTokens = [int]$TargetContract.target_tokens
    } else {
        $workloadParams.KvFillTokens = [int]$TargetContract.target_tokens
    }
    $target = New-PlanItem @workloadParams
    $target.placement_kv_profile = $PlacementKvProfile
    return @($baseline, $target)
}

function Test-OptimizeKvProfileSupported {
    param(
        [Parameter(Mandatory)][string]$Profile,
        $Capabilities,
        [bool]$SupportsCacheK,
        [bool]$SupportsCacheV
    )
    if (-not $SupportsCacheK -or -not $SupportsCacheV) { return ($Profile -eq 'f16') }
    if (-not $Capabilities) { return $true }
    $allowedK = @($Capabilities.cacheTypesK | ForEach-Object { [string]$_ })
    $allowedV = @($Capabilities.cacheTypesV | ForEach-Object { [string]$_ })
    return (($allowedK.Count -eq 0 -or $allowedK -contains $Profile) -and
            ($allowedV.Count -eq 0 -or $allowedV -contains $Profile))
}

function Set-CompareModelCandidateContract {
    param(
        [Parameter(Mandatory)]$Item,
        [Parameter(Mandatory)]$TargetContract,
        [bool]$SupportsCacheK,
        [bool]$SupportsCacheV
    )
    if ([string]$Item.row_role -ne 'candidate') { return $Item }
    $context = [int]$TargetContract.context_tokens
    $parallel = [int]$TargetContract.parallelism
    $kv = [string]$TargetContract.primary_kv_profile
    $cacheArgs = if ($SupportsCacheK -and $SupportsCacheV) {
        " --cache-type-k $kv --cache-type-v $kv"
    } else { '' }
    $Item.extra_args = (([string]$Item.extra_args) + " --ctx-size $context --parallel $parallel$cacheArgs").Trim()
    $Item.benchmark_scope = 'compare-models'
    $Item.target_context_tokens = $context
    $Item.target_context_provenance = [string]$TargetContract.context_provenance
    $Item.target_parallelism = $parallel
    $Item.target_parallelism_provenance = [string]$TargetContract.parallelism_provenance
    $Item.target_primary_kv_profile = $kv
    $Item.target_primary_kv_profile_provenance = [string]$TargetContract.primary_kv_profile_provenance
    $Item.placement_kv_profile = $kv
    return $Item
}

function Copy-ConfigForOptimizeProbe {
    param([Parameter(Mandatory)]$Config, [Parameter(Mandatory)]$TargetContract)
    $copy = ConvertTo-Hashtable -obj (($Config | ConvertTo-Json -Depth 20) | ConvertFrom-Json)
    foreach ($settingsName in @('offload_planning', 'moe_planning')) {
        if (-not $copy.planning.ContainsKey($settingsName)) { $copy.planning[$settingsName] = @{} }
        $copy.planning[$settingsName].context_size = [int]$TargetContract.context_tokens
        $copy.planning[$settingsName].kv_type = [string]$TargetContract.primary_kv_profile
    }
    return $copy
}

function Get-CatalogMaxContextMap {
    # Builds a hashtable {hf_file.ToLower() -> max_context (int)} from
    # models_catalog.json. Used by Invoke-Plan to skip context candidates above
    # the model's officially-supported ctx. User-owned models (not in
    # models_catalog.json by basename) fall through to the global max_context_cap
    # only - a per-model cap for those would require reading GGUF metadata,
    # which is a separate (larger) piece of work.
    $samples = Get-ModelCatalog
    $map = @{}
    foreach ($s in $samples) {
        if ($null -ne $s.max_context -and $s.hf_file) {
            $map[$s.hf_file.ToLower()] = [int]$s.max_context
        }
    }
    return $map
}

function Test-CtxAllowedForModel {
    # Pure predicate: returns $true iff $ctx is allowed by both caps.
    # 0 disables either cap (matches Invoke-Plan's existing convention
    # for max_context_cap). Both caps are upper bounds; <=  passes,
    # > fails.
    param(
        [Parameter(Mandatory)][int]$Ctx,
        [int]$GlobalCap = 0,
        [int]$PerModelCap = 0
    )
    if ($GlobalCap   -gt 0 -and $Ctx -gt $GlobalCap)   { return $false }
    if ($PerModelCap -gt 0 -and $Ctx -gt $PerModelCap) { return $false }
    return $true
}

function ConvertFrom-ModelPathsJson {
    param([string]$Value = "")

    if (-not $Value) { return @() }
    $trimmed = $Value.Trim()
    if (-not ($trimmed.StartsWith('[') -and $trimmed.EndsWith(']'))) {
        throw "ModelPathsJson must be a JSON array of absolute GGUF paths."
    }

    try {
        $decoded = ConvertFrom-Json -InputObject $trimmed -ErrorAction Stop
    } catch {
        throw ("ModelPathsJson is not valid JSON: {0}" -f $_.Exception.Message)
    }

    $values = @($decoded)
    if ($values.Count -eq 0) {
        throw "ModelPathsJson must contain at least one absolute GGUF path."
    }

    $comparison = if ([IO.Path]::DirectorySeparatorChar -eq '\') {
        [StringComparer]::OrdinalIgnoreCase
    } else {
        [StringComparer]::Ordinal
    }
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ($comparison)
    $paths = @()
    foreach ($entry in $values) {
        if ($entry -isnot [string] -or -not $entry.Trim()) {
            throw "ModelPathsJson entries must be non-empty strings."
        }
        if (-not [IO.Path]::IsPathRooted($entry)) {
            throw ("ModelPathsJson entries must be absolute paths: {0}" -f $entry)
        }
        try {
            $path = [IO.Path]::GetFullPath($entry)
        } catch {
            throw ("ModelPathsJson contains an invalid path '{0}': {1}" -f $entry, $_.Exception.Message)
        }
        if ($seen.Add($path)) { $paths += $path }
    }
    return $paths
}

function Resolve-PlanExactModelPaths {
    param(
        [string]$ExactModelPath = "",
        [string]$ExactModelPathsJson = ""
    )
    if ($ExactModelPath -and $ExactModelPathsJson) {
        throw "ModelPath and ModelPathsJson cannot be used together."
    }
    if ($ExactModelPathsJson) {
        return @(ConvertFrom-ModelPathsJson -Value $ExactModelPathsJson)
    }
    if ($ExactModelPath) { return @($ExactModelPath) }
    return @()
}
function Test-PlanModelSelection {
    param(
        [Parameter(Mandatory)]$Meta,
        [string]$ModelRegex = "",
        [string]$ExactModelPath = "",
        [string[]]$ExactModelPaths = @()
    )
    if ($ModelRegex -and [string]$Meta.model -notmatch $ModelRegex) { return $false }
    $requestedPaths = @()
    if ($ExactModelPath) { $requestedPaths += $ExactModelPath }
    $requestedPaths += @($ExactModelPaths | Where-Object { $_ })
    if ($requestedPaths.Count -gt 0) {
        $candidatePath = if ($Meta.path) { [string]$Meta.path } else { [string]$Meta.model_path }
        if (-not $candidatePath) { return $false }
        try {
            $left = [IO.Path]::GetFullPath($candidatePath)
            $comparison = if ([IO.Path]::DirectorySeparatorChar -eq '\') {
                [StringComparison]::OrdinalIgnoreCase
            } else {
                [StringComparison]::Ordinal
            }
            $matched = $false
            foreach ($requestedPath in $requestedPaths) {
                $right = [IO.Path]::GetFullPath([string]$requestedPath)
                if ([String]::Equals($left, $right, $comparison)) {
                    $matched = $true
                    break
                }
            }
            if (-not $matched) { return $false }
        } catch {
            return $false
        }
    }
    return $true
}
function Invoke-Plan {
    param([hashtable]$PlanningPolicy = $null)

    $exactModelPaths = @(Resolve-PlanExactModelPaths `
        -ExactModelPath $ModelPath -ExactModelPathsJson $ModelPathsJson)
    $cfg = Get-Config
    Write-Host "=== planning & load calibration ===" -ForegroundColor Cyan
    $llamaCapabilities = Get-LlamaArgumentCapabilities -Config $cfg
    if ($llamaCapabilities) {
        Write-Host ("  llama.cpp compatibility: {0} options, K cache [{1}], V cache [{2}]" -f `
            @($llamaCapabilities.options).Count, `
            (@($llamaCapabilities.cacheTypesK) -join ','), `
            (@($llamaCapabilities.cacheTypesV) -join ',')) -ForegroundColor DarkGray
    }
    $supportsMoe = Test-LlamaArgumentOption -Capabilities $llamaCapabilities -Names @('--n-cpu-moe', '-ncmoe')
    $supportsCacheK = Test-LlamaArgumentOption -Capabilities $llamaCapabilities -Names @('--cache-type-k', '-ctk')
    $supportsCacheV = Test-LlamaArgumentOption -Capabilities $llamaCapabilities -Names @('--cache-type-v', '-ctv')
    $supportsFit = Test-LlamaArgumentOption -Capabilities $llamaCapabilities -Names @('--fit', '-fit')
    $supportsCacheRam = Test-LlamaArgumentOption -Capabilities $llamaCapabilities -Names @('--cache-ram', '-cram')
    $supportsNoWarmup = Test-LlamaArgumentOption -Capabilities $llamaCapabilities -Names @('--no-warmup')
    $supportsAdaptiveProbe = $supportsFit -and $supportsCacheK -and $supportsCacheV -and $supportsCacheRam -and $supportsNoWarmup
    if (-not (Test-Path $CALIBR_CATALOG)) { throw "catalog.json missing. Run: calibr discover" }
    $catRaw = Get-Content $CALIBR_CATALOG -Raw | ConvertFrom-Json
    $catalog = ConvertTo-Hashtable -obj $catRaw

    $threadsArg = ""
    if ($cfg.hardware.cpu_cores_physical) {
        $threadsArg = " --threads $($cfg.hardware.cpu_cores_physical) --threads-batch $($cfg.hardware.cpu_threads_logical)"
    }
    $base = $cfg.base_args + $threadsArg

    $absoluteCtxCap = if ($null -ne $cfg.max_context_cap) { [int]$cfg.max_context_cap } else { 0 }
    $globalCtxCap = $absoluteCtxCap
    if ($null -eq $PlanningPolicy) {
        $targetBudget = Get-PlanningTargetBudget -Config $cfg
        $PlanningPolicy = New-PlanningPolicy `
            -ContextSizes (ConvertTo-ContextSizeList -Value $ContextSizes) `
            -WorkloadSweep $WorkloadSweep `
            -BenchmarkScope $BenchmarkScope `
            -TargetContextTokens $TargetContextTokens `
            -TargetContextProvenance $TargetContextProvenance `
            -TargetParallelism $TargetParallelism `
            -TargetParallelismProvenance $TargetParallelismProvenance `
            -TargetWorkloadKind $TargetWorkloadKind `
            -TargetTokens $TargetTokens `
            -TargetTokensProvenance $TargetTokensProvenance `
            -TargetMinimumObservedTokens $TargetMinimumObservedTokens `
            -TargetMinimumObservedTokensProvenance $TargetMinimumObservedTokensProvenance `
            -TargetPrimaryKvProfile $TargetPrimaryKvProfile `
            -TargetPrimaryKvProfileProvenance $TargetPrimaryKvProfileProvenance `
            -TargetContextReserveTokens $targetBudget.context_reserve_tokens `
            -TargetGeneratedTokens $targetBudget.generated_tokens
    }
    $isOptimize = ($PlanningPolicy.benchmark_scope -eq 'optimize-model')
    $isCompare = ($PlanningPolicy.benchmark_scope -eq 'compare-models')
    if ($ModelPathsJson -and -not $isCompare) {
        throw "ModelPathsJson is available only for compare-models planning."
    }
    if ($isOptimize) {
        $optimizeCatalog = @($catalog | Where-Object {
            Test-PlanModelSelection -Meta $_ -ModelRegex $Model -ExactModelPaths $exactModelPaths
        })
        $optimizeTargets = @($optimizeCatalog | ForEach-Object {
            if ($_.path) { "{0}`0{1}" -f [string]$_.path, [string]$_.variant }
        } | Where-Object { $_ } | Sort-Object -Unique)
        if ($optimizeTargets.Count -ne 1) {
            throw ("optimize-model requires exactly one model_path/variant; resolved {0}" -f $optimizeTargets.Count)
        }
    }
    if ($isCompare -and -not (Test-OptimizeKvProfileSupported `
        -Profile ([string]$PlanningPolicy.compare_target.primary_kv_profile) `
        -Capabilities $llamaCapabilities -SupportsCacheK $supportsCacheK -SupportsCacheV $supportsCacheV)) {
        throw ("compare-models primary KV profile '{0}' is not supported by this llama.cpp build" -f `
            [string]$PlanningPolicy.compare_target.primary_kv_profile)
    }
    if ($PlanningPolicy.max_context -and [int]$PlanningPolicy.max_context -gt 0) {
        $presetCap = [int]$PlanningPolicy.max_context
        if ($globalCtxCap -eq 0 -or $presetCap -lt $globalCtxCap) {
            $globalCtxCap = $presetCap
        }
    }
    $perModelCaps = Get-CatalogMaxContextMap
    $levelMap = Get-CatalogLevelMap

    # Effective context candidates for the context sweep. The caller passes
    # session policy explicitly; direct raw plan calls derive it from
    # -ContextSizes. KV per size comes from the matching default, else q8_0.
    $ctxCandidates = $cfg.context_candidates
    $ramAvailableBeforeLoadMib = Get-SystemRamAvailableMib
    $ctxOverride = @($PlanningPolicy.context_sizes | ForEach-Object { [int]$_ })
    if ($ctxOverride -and $ctxOverride.Count -gt 0) {
        $kvByCtx = @{}
        foreach ($c in $cfg.context_candidates) {
            $kvByCtx[[int]$c.ctx] = Get-CompatibleContextCandidateKv -Candidate $c -Capabilities $llamaCapabilities
        }
        $ctxCandidates = @($ctxOverride | ForEach-Object {
            $kv = if ($kvByCtx.ContainsKey($_)) { $kvByCtx[$_] } else { @{ k = 'q8_0'; v = 'q8_0' } }
            @{ ctx = $_; kv_k = $kv.k; kv_v = $kv.v }
        })
    }
    if ($isCompare) {
        $compareTarget = $PlanningPolicy.compare_target
        $ctxOverride = @([int]$compareTarget.context_tokens)
        $ctxCandidates = @(@{
            ctx = [int]$compareTarget.context_tokens
            kv_k = [string]$compareTarget.primary_kv_profile
            kv_v = [string]$compareTarget.primary_kv_profile
        })
    }

    $plan = @()
    $idx = 1
    $planningModelIndex = 0
    $planningModelTotal = @($catalog).Count
    foreach ($m in $catalog) {
        if (-not (Test-PlanModelSelection -Meta $m -ModelRegex $Model -ExactModelPaths $exactModelPaths)) { continue }
        $planningModelIndex++
        Write-Host ("[planning] model {0}/{1}: {2} ({3})" -f `
            $planningModelIndex, $planningModelTotal, $m.model, $(if ($m.is_moe) { 'MoE' } else { 'dense' })) `
            -ForegroundColor Cyan
        $vramDriverUsableMib = 0
        if ($cfg.hardware -and $cfg.hardware.vram_driver_usable_mib) { $vramDriverUsableMib = [int]$cfg.hardware.vram_driver_usable_mib }
        elseif ($cfg.hardware -and $cfg.hardware.vram_budget_mib) { $vramDriverUsableMib = [int]$cfg.hardware.vram_budget_mib }
        $mmapPolicy = Get-ModelPlanBaseArgs -Meta $m -BaseArgs $base -RamAvailableBeforeLoadMib $ramAvailableBeforeLoadMib -VramDriverUsableMib $vramDriverUsableMib
        $modelBase = [string]$mmapPolicy.args
        if ($modelBase -ne $base) {
            $residentPrefilterMib = [math]::Max(0, [int]$mmapPolicy.ram_available_before_load_mib) + [math]::Max(0, [int]$vramDriverUsableMib)
            Write-Host ("  planning args adjusted: --no-mmap disabled ({0}; need {1} MiB, RAM avail {2} MiB + VRAM usable {3} MiB = {4} MiB)" -f `
                $mmapPolicy.mmap_policy_reason, $mmapPolicy.nommap_required_mib, $mmapPolicy.ram_available_before_load_mib, $vramDriverUsableMib, $residentPrefilterMib) -ForegroundColor DarkYellow
        }
        $sweep = Get-SweepKind -meta $m -cfg $cfg
        $calibration = $null
        $calibrationId = ""
        $bnameLvl = [System.IO.Path]::GetFileName($m.path)
        $level = if ($bnameLvl -and $levelMap.ContainsKey($bnameLvl.ToLower())) { $levelMap[$bnameLvl.ToLower()] } else { $null }
        if ($Level -and $level -ne $Level) { continue }
        if (-not $m.is_moe -and -not $DryRun -and $supportsAdaptiveProbe) {
            $probeConfig = if ($isOptimize) {
                Copy-ConfigForOptimizeProbe -Config $cfg -TargetContract $PlanningPolicy.optimize_target
            } elseif ($isCompare) {
                Copy-ConfigForOptimizeProbe -Config $cfg -TargetContract $PlanningPolicy.compare_target
            } else { $cfg }
            $offloadSettings = $probeConfig.planning.offload_planning
            $probeCtx = if ($offloadSettings.context_size) { [int]$offloadSettings.context_size } else { 16384 }
            $probeKv = if ($offloadSettings.kv_type) { [string]$offloadSettings.kv_type } else { "q8_0" }
            $calibrationId = Get-OffloadCalibrationId `
                -Meta $m -Config $probeConfig -BaseArgs $modelBase -ContextSize $probeCtx -KvType $probeKv
            $calibration = if ($isOptimize) { $null } else { Get-CachedOffloadCalibration -CalibrationId $calibrationId -Config $probeConfig }
            if (-not $calibration) {
                $calibration = Invoke-TsOffloadCalibration -Meta $m -Config $probeConfig -BaseArgs $modelBase
                if ($calibration) { $calibration.cache_hit = $false }
            }
            if ($calibration -and $calibration.calibrated) {
                $sweep = [string]$calibration.mode
                if (-not $calibration.cache_hit) {
                    Save-OffloadCalibration `
                        -CalibrationId $calibrationId -Result $calibration -Meta $m -Config $probeConfig `
                        -BaseArgs $modelBase -ContextSize $probeCtx -KvType $probeKv
                }
                $source = if ($calibration.cache_hit) { "cached" } else { "$($calibration.probe_count) probes" }
                Write-Host ("  adaptive offload: {0}, fit {1}/{2} layers ({3})" -f `
                    $m.model, $calibration.verified_fit_layers, $calibration.block_count, $source) `
                    -ForegroundColor DarkCyan
            } elseif ($calibration) {
                Write-Host ("  adaptive offload fallback for {0}: {1}" -f $m.model, $calibration.reason) `
                    -ForegroundColor DarkYellow
            }
        } elseif ($m.is_moe -and -not $DryRun -and $supportsMoe -and $supportsAdaptiveProbe) {
            $probeConfig = if ($isOptimize) {
                Copy-ConfigForOptimizeProbe -Config $cfg -TargetContract $PlanningPolicy.optimize_target
            } elseif ($isCompare) {
                Copy-ConfigForOptimizeProbe -Config $cfg -TargetContract $PlanningPolicy.compare_target
            } else { $cfg }
            $moeSettings = $probeConfig.planning.moe_planning
            $probeCtx = if ($moeSettings.context_size) { [int]$moeSettings.context_size } else { 16384 }
            $requestedProbeKv = if ($moeSettings.kv_type) { [string]$moeSettings.kv_type } else { "q8_0" }
            $probeKv = Resolve-CompatibleKvType -Requested $requestedProbeKv -Allowed $llamaCapabilities.cacheTypesK
            $calibrationId = Get-MoeCalibrationId `
                -Meta $m -Config $probeConfig -BaseArgs $modelBase -ContextSize $probeCtx -KvType $probeKv
            $calibration = if ($isOptimize) { $null } else {
                Get-CachedOffloadCalibration -CalibrationId $calibrationId -Config $probeConfig -Settings $moeSettings
            }
            if (-not $calibration) {
                $calibration = Invoke-TsMoeCalibration -Meta $m -Config $probeConfig -BaseArgs $modelBase
                if ($calibration) { $calibration.cache_hit = $false }
            }
            if ($calibration -and $calibration.calibrated) {
                if (-not $calibration.cache_hit) {
                    Save-OffloadCalibration `
                        -CalibrationId $calibrationId -Result $calibration -Meta $m -Config $probeConfig `
                        -BaseArgs $modelBase -ContextSize $probeCtx -KvType $probeKv
                }
                $source = if ($calibration.cache_hit) { "cached" } else { "$($calibration.probe_count) probes" }
                Write-Host ("  adaptive MoE: {0}, load-fit anchor n-cpu-moe {1} ({2})" -f `
                    $m.model, $calibration.verified_n_cpu_moe, $source) -ForegroundColor DarkCyan
            } elseif ($calibration) {
                Write-Host ("  adaptive MoE fallback for {0}: {1}" -f $m.model, $calibration.reason) `
                    -ForegroundColor DarkYellow
            }
        } elseif ($m.is_moe -and -not $supportsMoe) {
            if ($isOptimize) {
                throw ("optimize-model cannot build a MoE placement curve because this llama.cpp build does not expose --n-cpu-moe for {0}" -f $m.model)
            }
            Write-Host ("  llama.cpp build does not expose --n-cpu-moe; keeping only the vanilla control for {0}" -f $m.model) -ForegroundColor DarkYellow
        }

        # Per-model ctx cap if the .gguf basename matches a curated sample.
        # User-owned files won't match -> $perModelCap stays 0 -> only the
        # global cap applies.
        $perModelCap = 0
        $bname = [System.IO.Path]::GetFileName($m.path)
        if ($bname -and $perModelCaps.ContainsKey($bname.ToLower())) {
            $perModelCap = $perModelCaps[$bname.ToLower()]
        } elseif ($m.gguf_context_length) {
            $perModelCap = [int]$m.gguf_context_length
        }

        if ($isOptimize) {
            $target = $PlanningPolicy.optimize_target
            $targetCtx = [int]$target.context_tokens
            if (-not (Test-CtxAllowedForModel -Ctx $targetCtx -GlobalCap $globalCtxCap -PerModelCap $perModelCap)) {
                throw ("optimize-model target context {0} exceeds the selected model or session cap" -f $targetCtx)
            }
            $primaryKv = [string]$target.primary_kv_profile
            if (-not (Test-OptimizeKvProfileSupported -Profile $primaryKv -Capabilities $llamaCapabilities `
                -SupportsCacheK $supportsCacheK -SupportsCacheV $supportsCacheV)) {
                throw ("optimize-model primary KV profile '{0}' is not supported by this llama.cpp build" -f $primaryKv)
            }
            $q4Supported = Test-OptimizeKvProfileSupported -Profile 'q4_0' -Capabilities $llamaCapabilities `
                -SupportsCacheK $supportsCacheK -SupportsCacheV $supportsCacheV
            $rescueSettings = $cfg.planning.kv_rescue
            $rescueEnabled = $q4Supported -and (-not $rescueSettings -or $rescueSettings.enabled -ne $false)
            $fitArg = if ($calibration -and $calibration.calibrated -and $supportsFit) { ' --fit off' } else { '' }
            $cacheArg = if ($supportsCacheK -and $supportsCacheV) {
                " --cache-type-k $primaryKv --cache-type-v $primaryKv"
            } else { '' }
            $placementSpecs = @()
            switch ($sweep) {
                'context' {
                    $placementSpecs += @{ placement_args = '--gpu-layers 99'; label = 'resident_ngl_99'; fit_offset = $null }
                }
                'moe-cpu' {
                    $values = if ($calibration -and @($calibration.benchmark_n_cpu_moe).Count -gt 0) {
                        @($calibration.benchmark_n_cpu_moe | ForEach-Object { [int]$_ })
                    } else { @(Get-FallbackMoeCpuLayers) }
                    foreach ($n in $values) {
                        $anchor = if ($calibration -and $null -ne $calibration.verified_n_cpu_moe) {
                            [int]$calibration.verified_n_cpu_moe
                        } elseif ($calibration -and $null -ne $calibration.structural_n_cpu_moe) {
                            [int]$calibration.structural_n_cpu_moe
                        } else { $null }
                        $placementSpecs += @{
                            placement_args = "--gpu-layers 99 --n-cpu-moe $n"
                            label = "ncpumoe_$n"
                            fit_offset = if ($null -ne $anchor) { [int]$n - $anchor } else { $null }
                        }
                    }
                }
                'offload' {
                    $layers = if ($calibration -and $calibration.calibrated -and @($calibration.benchmark_layers).Count -gt 0) {
                        @($calibration.benchmark_layers | ForEach-Object { [int]$_ })
                    } else { @(Get-FallbackOffloadLayers) }
                    foreach ($n in $layers) {
                        $placementSpecs += @{
                            placement_args = "--gpu-layers $n"
                            label = "ngl_$n"
                            fit_offset = if ($calibration -and $null -ne $calibration.verified_fit_layers) {
                                [int]$n - [int]$calibration.verified_fit_layers
                            } else { $null }
                        }
                    }
                }
            }
            if ($placementSpecs.Count -eq 0) {
                throw ("optimize-model produced no structurally eligible placements for {0}" -f $m.model)
            }
            foreach ($spec in $placementSpecs) {
                $common = "--ctx-size $targetCtx --parallel $([int]$target.parallelism) $($spec.placement_args)"
                $primaryArgs = "$common$cacheArg $modelBase$fitArg --ctx-size $targetCtx --parallel $([int]$target.parallelism)$cacheArg"
                $primaryLabel = "ctx=${targetCtx}_$($spec.label)_kv=$primaryKv"
                $primaryItems = @(New-OptimizePlacementItems `
                    -Meta $m -Sweep $sweep -Level $level -ExtraArgs $primaryArgs -Label $primaryLabel `
                    -TargetContract $target -PlacementKvProfile $primaryKv `
                    -Calibration $calibration -CalibrationId $calibrationId -FitOffset $spec.fit_offset `
                    -MmapPolicy $mmapPolicy)
                $plan += $primaryItems
                $idx += $primaryItems.Count

                if ($rescueEnabled) {
                    $rescueArgs = "$common --cache-type-k q4_0 --cache-type-v q4_0 $modelBase$fitArg --ctx-size $targetCtx --parallel $([int]$target.parallelism) --cache-type-k q4_0 --cache-type-v q4_0"
                    $rescueLabel = "ctx=${targetCtx}_$($spec.label)_kv=q4_0_rescue"
                    $rescueItems = @(New-OptimizePlacementItems `
                        -Meta $m -Sweep $sweep -Level $level -ExtraArgs $rescueArgs -Label $rescueLabel `
                        -TargetContract $target -PlacementKvProfile 'q4_0' `
                        -Calibration $calibration -CalibrationId $calibrationId -FitOffset $spec.fit_offset `
                        -MmapPolicy $mmapPolicy -ConditionalSourceId ([string]$primaryItems[0].id))
                    $plan += $rescueItems
                    $idx += $rescueItems.Count
                }
            }
            continue
        }

        $modelPlanStart = $plan.Count
        $plan += (New-PlanItem `
            -meta $m -sweep $sweep -level $level -extraArgs "" `
            -label "vanilla_llama_cpp" -idx $idx -ControlKind "vanilla")
        $idx++

        switch ($sweep) {
            "context" {
                $skipped = 0
                $modelCandidates = @($ctxCandidates)
                if (-not $ctxOverride -and $perModelCap -gt 0) {
                    $modelCandidates = @($modelCandidates | ForEach-Object {
                        $candidate = $_
                        if ([int]$candidate.ctx -eq $perModelCap) {
                            $clone = [ordered]@{}
                            if ($candidate -is [System.Collections.IDictionary]) {
                                foreach ($key in $candidate.Keys) {
                                    $clone[$key] = $candidate[$key]
                                }
                            } else {
                                foreach ($property in $candidate.PSObject.Properties) {
                                    $clone[$property.Name] = $property.Value
                                }
                            }
                            $clone.from_model_max = $true
                            [pscustomobject]$clone
                        } else {
                            $candidate
                        }
                    })
                }
                if (-not $ctxOverride -and $perModelCap -gt 0 -and
                    (Test-CtxAllowedForModel -Ctx $perModelCap -GlobalCap $absoluteCtxCap -PerModelCap $perModelCap) -and
                    @($modelCandidates | Where-Object { [int]$_.ctx -eq $perModelCap }).Count -eq 0) {
                    $next = @($ctxCandidates | Where-Object { [int]$_.ctx -gt $perModelCap } | Sort-Object { [int]$_.ctx } | Select-Object -First 1)
                    $fallback = @($ctxCandidates | Sort-Object { [int]$_.ctx } | Select-Object -Last 1)
                    $source = if ($next.Count -gt 0) { $next[0] } elseif ($fallback.Count -gt 0) { $fallback[0] } else { @{ kv = 'q8_0' } }
                    $kv = Get-CompatibleContextCandidateKv -Candidate $source -Capabilities $llamaCapabilities
                    $modelCandidates = @($ctxCandidates) + @(@{ ctx = $perModelCap; kv_k = $kv.k; kv_v = $kv.v; from_model_max = $true })
                    $modelCandidates = @($modelCandidates | Sort-Object { [int]$_.ctx })
                }
                $validCandidates = @()
                $primaryIdByCtx = @{}
                foreach ($c in $modelCandidates) {
                    $candidateGlobalCap = if ($c.from_model_max) { $absoluteCtxCap } else { $globalCtxCap }
                    if (-not (Test-CtxAllowedForModel -Ctx ([int]$c.ctx) -GlobalCap $candidateGlobalCap -PerModelCap $perModelCap)) {
                        $skipped++
                        continue
                    }
                    $validCandidates += $c
                    $kv = Get-CompatibleContextCandidateKv -Candidate $c -Capabilities $llamaCapabilities
                    $fitArg = if ($calibration -and $calibration.calibrated -and $supportsFit) { " --fit off" } else { "" }
                    $cacheArgs = if ($supportsCacheK -and $supportsCacheV) { " --cache-type-k $($kv.k) --cache-type-v $($kv.v)" } else { "" }
                    $argStr = "--ctx-size $($c.ctx) --gpu-layers 99$cacheArgs $modelBase$fitArg"
                    $primary = New-PlanItem `
                        -meta $m -sweep $sweep -level $level -extraArgs $argStr `
                        -label "ctx=$($c.ctx)_$($kv.label)" -idx $idx `
                        -Calibration $calibration -CalibrationId $calibrationId `
                        -MmapPolicy $mmapPolicy
                    $plan += $primary
                    $primaryIdByCtx[[int]$c.ctx] = [string]$primary.id
                    $idx++
                    $rescueSettings = $cfg.planning.kv_rescue
                    $rescueEnabled = (-not $rescueSettings -or $rescueSettings.enabled -ne $false)
                    $rescueMinCtx = if ($rescueSettings -and $rescueSettings.min_context_tokens) {
                        [int]$rescueSettings.min_context_tokens
                    } else { 65536 }
                    $requestedRescueK = if ($rescueSettings -and $rescueSettings.kv_k) { [string]$rescueSettings.kv_k } else { 'q4_0' }
                    $requestedRescueV = if ($rescueSettings -and $rescueSettings.kv_v) { [string]$rescueSettings.kv_v } else { 'q4_0' }
                    $rescueK = Resolve-CompatibleKvType -Requested $requestedRescueK -Allowed $llamaCapabilities.cacheTypesK
                    $rescueV = Resolve-CompatibleKvType -Requested $requestedRescueV -Allowed $llamaCapabilities.cacheTypesV
                    if (-not $isCompare -and $rescueEnabled -and [int]$c.ctx -ge $rescueMinCtx -and
                        ($kv.k -ne $rescueK -or $kv.v -ne $rescueV)) {
                        $rescueCacheArgs = if ($supportsCacheK -and $supportsCacheV) { " --cache-type-k $rescueK --cache-type-v $rescueV" } else { "" }
                        $rescueArgs = "--ctx-size $($c.ctx) --gpu-layers 99$rescueCacheArgs $modelBase$fitArg"
                        $rescueLabel = if ($rescueK -eq $rescueV) { "kv=$rescueK" } else { "kvk=${rescueK}_kvv=${rescueV}" }
                        $plan += (New-PlanItem `
                            -meta $m -sweep $sweep -level $level -extraArgs $rescueArgs `
                            -label "ctx=$($c.ctx)_${rescueLabel}_rescue" -idx $idx `
                            -Calibration $calibration -CalibrationId $calibrationId `
                            -ConditionalKind "kv_rescue" -ConditionalSourceId $primary.id `
                            -MmapPolicy $mmapPolicy)
                        $idx++
                    }
                }
                $anchor = @($validCandidates | Sort-Object { [int]$_.ctx } | Select-Object -Last 1)
                if ($anchor.Count -gt 0) {
                    $anchorCtx = [int]$anchor[0].ctx
                    $anchorKv = Get-CompatibleContextCandidateKv -Candidate $anchor[0] -Capabilities $llamaCapabilities
                    $anchorTargetId = [string]$primaryIdByCtx[$anchorCtx]
                    $plan += (New-PlanItem `
                        -meta $m -sweep $sweep -level $level `
                        -extraArgs "--ctx-size $anchorCtx" `
                        -label "llama_cpp_matched_ctx=${anchorCtx}_default" -idx $idx `
                        -ControlKind "vanilla-matched" `
                        -FairControlTargetId $anchorTargetId `
                        -FairControlMatchedDims @('ctx') `
                        -FairControlReason "raw llama.cpp constrained to the anchor candidate context")
                    $idx++
                    $plan += (New-PlanItem `
                        -meta $m -sweep $sweep -level $level `
                        -extraArgs "--ctx-size $anchorCtx --parallel 1" `
                        -label "llama_cpp_matched_ctx=${anchorCtx}_parallel1" -idx $idx `
                        -ControlKind "vanilla-matched" `
                        -FairControlTargetId $anchorTargetId `
                        -FairControlMatchedDims @('ctx', 'parallel') `
                        -FairControlReason "anchor context plus single-slot parallelism matching the candidate profile")
                    $idx++
                    if ($supportsCacheK -and $supportsCacheV) {
                        $matchedKvLabel = if ($anchorKv.k -eq $anchorKv.v) {
                            "kv=$($anchorKv.k)"
                        } else {
                            "kvk=$($anchorKv.k)_kvv=$($anchorKv.v)"
                        }
                        $plan += (New-PlanItem `
                            -meta $m -sweep $sweep -level $level `
                            -extraArgs "--ctx-size $anchorCtx --parallel 1 --cache-type-k $($anchorKv.k) --cache-type-v $($anchorKv.v)" `
                            -label "llama_cpp_matched_ctx=${anchorCtx}_parallel1_${matchedKvLabel}" -idx $idx `
                            -ControlKind "vanilla-matched" `
                            -FairControlTargetId $anchorTargetId `
                            -FairControlMatchedDims @('ctx', 'parallel', 'ctk', 'ctv') `
                            -FairControlReason "anchor context, single slot, and candidate KV cache profile")
                        $idx++
                    }
                    $fitArg = if ($calibration -and $calibration.calibrated -and $supportsFit) { " --fit off" } else { "" }
                    $cacheArgs = if ($supportsCacheK -and $supportsCacheV) { " --cache-type-k $($anchorKv.k) --cache-type-v $($anchorKv.v)" } else { "" }
                    $argStr = "--ctx-size $anchorCtx --gpu-layers 99$cacheArgs $modelBase$fitArg"
                    $profiles = @(Get-WorkloadProfilesForContext `
                        -ContextSize $anchorCtx `
                        -Config $cfg `
                        -Mode $PlanningPolicy.workload_sweep)
                    foreach ($profile in $profiles) {
                        $target = if ($profile.kind -eq "prefill") { $profile.prefill_tokens } else { $profile.kv_fill_tokens }
                        $label = "ctx=${anchorCtx}_$($anchorKv.label)"
                        $plan += (New-PlanItem `
                            -meta $m -sweep $sweep -level $level -extraArgs $argStr -label $label -idx $idx `
                            -WorkloadKind $profile.kind `
                            -PrefillTokens $profile.prefill_tokens `
                            -KvFillTokens $profile.kv_fill_tokens `
                            -Calibration $calibration `
                            -CalibrationId $calibrationId `
                            -MmapPolicy $mmapPolicy)
                        $idx++
                    }
                }
                if ($skipped -gt 0 -and $perModelCap -gt 0) {
                    $skipReason = if ($globalCtxCap -gt 0 -and $globalCtxCap -lt $perModelCap) {
                        "above active context cap ($globalCtxCap); kept max-context anchor $perModelCap"
                    } else {
                        "above $($m.model)'s max_context ($perModelCap)"
                    }
                    Write-Host ("  skipped {0} regular context candidates {1}" -f $skipped, $skipReason) -ForegroundColor DarkGray
                }
            }
            "moe-cpu" {
                if (-not $supportsMoe) { break }
                $values = if ($calibration -and @($calibration.benchmark_n_cpu_moe).Count -gt 0) {
                    @($calibration.benchmark_n_cpu_moe | ForEach-Object { [int]$_ })
                } else {
                    @(Get-FallbackMoeCpuLayers)
                }
                $moeSettings = $cfg.planning.moe_planning
                $moeCtx = if ($moeSettings.context_size) { [int]$moeSettings.context_size } else { 16384 }
                $requestedMoeKv = if ($moeSettings.kv_type) { [string]$moeSettings.kv_type } else { "q8_0" }
                $moeKv = Resolve-CompatibleKvType -Requested $requestedMoeKv -Allowed $llamaCapabilities.cacheTypesK
                $strategyContexts = @()
                if ($ctxOverride -and @($ctxOverride).Count -gt 0) {
                    foreach ($c in $ctxCandidates) {
                        if (Test-CtxAllowedForModel -Ctx ([int]$c.ctx) -GlobalCap $globalCtxCap -PerModelCap $perModelCap) {
                            $strategyContexts += $c
                        }
                    }
                } else {
                    $strategyContexts = @(@{ ctx = $moeCtx; kv_k = $moeKv; kv_v = $moeKv })
                }
                $includeCtxInLabel = (($ctxOverride -and @($ctxOverride).Count -gt 0) -or @($strategyContexts).Count -gt 1)
                foreach ($c in $strategyContexts) {
                    $ctx = [int]$c.ctx
                    $kv = Get-CompatibleContextCandidateKv -Candidate $c -Capabilities $llamaCapabilities
                    foreach ($n in $values) {
                        $fitArg = if ($calibration -and $calibration.calibrated -and $supportsFit) { " --fit off" } else { "" }
                        $cacheArgs = if ($supportsCacheK -and $supportsCacheV) { " --cache-type-k $($kv.k) --cache-type-v $($kv.v)" } else { "" }
                        $argStr = "--ctx-size $ctx --gpu-layers 99 --n-cpu-moe $n$cacheArgs $modelBase$fitArg"
                        $fitOffset = if ($calibration -and $calibration.calibrated) {
                            [int]$n - [int]$calibration.verified_n_cpu_moe
                        } elseif ($calibration -and $calibration.structural_n_cpu_moe -ne $null) {
                            [int]$n - [int]$calibration.structural_n_cpu_moe
                        } else { $null }
                        $labelPrefix = if ($includeCtxInLabel) { "ctx=${ctx}_" } else { "" }
                        $plan += (New-PlanItem `
                            -meta $m -sweep $sweep -level $level -extraArgs $argStr `
                            -label "${labelPrefix}ncpumoe_$n" -idx $idx -Calibration $calibration `
                            -CalibrationId $calibrationId -FitOffset $fitOffset `
                            -MmapPolicy $mmapPolicy)
                        $idx++
                    }
                }
            }
            "offload" {
                $layers = if ($calibration -and $calibration.calibrated) {
                    @($calibration.benchmark_layers | ForEach-Object { [int]$_ })
                } else {
                    @(Get-FallbackOffloadLayers)
                }
                $offloadSettings = $cfg.planning.offload_planning
                $offloadCtx = if ($offloadSettings.context_size) { [int]$offloadSettings.context_size } else { 16384 }
                $requestedOffloadKv = if ($offloadSettings.kv_type) { [string]$offloadSettings.kv_type } else { "q8_0" }
                $offloadKv = Resolve-CompatibleKvType -Requested $requestedOffloadKv -Allowed $llamaCapabilities.cacheTypesK
                $strategyContexts = @()
                if ($ctxOverride -and @($ctxOverride).Count -gt 0) {
                    foreach ($c in $ctxCandidates) {
                        if (Test-CtxAllowedForModel -Ctx ([int]$c.ctx) -GlobalCap $globalCtxCap -PerModelCap $perModelCap) {
                            $strategyContexts += $c
                        }
                    }
                } else {
                    $strategyContexts = @(@{ ctx = $offloadCtx; kv_k = $offloadKv; kv_v = $offloadKv })
                }
                $includeCtxInLabel = (($ctxOverride -and @($ctxOverride).Count -gt 0) -or @($strategyContexts).Count -gt 1)
                foreach ($c in $strategyContexts) {
                    $ctx = [int]$c.ctx
                    $kv = Get-CompatibleContextCandidateKv -Candidate $c -Capabilities $llamaCapabilities
                    foreach ($n in $layers) {
                        $fitArg = if ($calibration -and $calibration.calibrated -and $supportsFit) { " --fit off" } else { "" }
                        $cacheArgs = if ($supportsCacheK -and $supportsCacheV) { " --cache-type-k $($kv.k) --cache-type-v $($kv.v)" } else { "" }
                        $argStr = "--ctx-size $ctx --gpu-layers $n$cacheArgs $modelBase$fitArg"
                        $fitOffset = if ($calibration -and $calibration.calibrated) {
                            [int]$n - [int]$calibration.verified_fit_layers
                        } else { $null }
                        $labelPrefix = if ($includeCtxInLabel) { "ctx=${ctx}_" } else { "" }
                        $plan += (New-PlanItem `
                            -meta $m -sweep $sweep -level $level -extraArgs $argStr `
                            -label "${labelPrefix}ngl_$n" -idx $idx -Calibration $calibration `
                            -CalibrationId $calibrationId -FitOffset $fitOffset `
                            -MmapPolicy $mmapPolicy)
                        $idx++
                    }
                }
            }

        }
        if ($isCompare) {
            for ($planIndex = $modelPlanStart; $planIndex -lt $plan.Count; $planIndex++) {
                [void](Set-CompareModelCandidateContract `
                    -Item $plan[$planIndex] -TargetContract $PlanningPolicy.compare_target `
                    -SupportsCacheK $supportsCacheK -SupportsCacheV $supportsCacheV)
            }
        }
    }
    $plan | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $CALIBR_PLAN
    Write-Host ("Plan: {0} test configs -> {1}" -f $plan.Count, $CALIBR_PLAN) -ForegroundColor Green
    if ($DryRun) {
        $plan | ForEach-Object { Write-Host ("  [{0}] {1}" -f $(if ($_.level) { $_.level } else { 'custom' }), $_.label) }
    }
}


