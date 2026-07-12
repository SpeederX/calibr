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

function New-PlanningPolicy {
    param(
        [int]$MaxContext = 0,
        [int[]]$ContextSizes = @(),
        [ValidateSet("baseline", "prefill", "kv-fill", "all")]
        [string]$WorkloadSweep = "baseline"
    )

    return @{
        max_context  = $MaxContext
        context_sizes = @($ContextSizes)
        workload_sweep = $WorkloadSweep
    }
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
    $identityLabel = if ($workloadIdentity) { "${label}_${workloadIdentity}" } else { $label }
    $sanitizedLabel = $identityLabel -replace '[^\w]', '_'
    if ($sanitizedModel.Length -gt 40) { $sanitizedModel = $sanitizedModel.Substring(0, 40) }
    if ($sanitizedLabel.Length -gt 80) { $sanitizedLabel = $sanitizedLabel.Substring(0, 80) }
    $id = "{0}__{1}" -f $sanitizedModel, $sanitizedLabel
    $item = @{
        id          = $id
        model_path  = $meta.path
        mmproj_path = $meta.mmproj
        model       = $meta.model
        variant     = $meta.variant
        series      = $meta.series
        sweep       = $sweep
        level       = $level
        reasoning_mode = $meta.reasoning_mode
        template_note = $meta.template_note
        gguf_context_length = $meta.gguf_context_length
        gguf_architecture = $meta.gguf_architecture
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

function Invoke-Plan {
    param([hashtable]$PlanningPolicy = $null)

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
        $PlanningPolicy = New-PlanningPolicy `
            -ContextSizes (ConvertTo-ContextSizeList -Value $ContextSizes) `
            -WorkloadSweep $WorkloadSweep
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

    $plan = @()
    $idx = 1
    $planningModelIndex = 0
    $planningModelTotal = @($catalog).Count
    foreach ($m in $catalog) {
        if ($Model -and $m.model -notmatch $Model) { continue }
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
            $offloadSettings = $cfg.planning.offload_planning
            $probeCtx = if ($offloadSettings.context_size) { [int]$offloadSettings.context_size } else { 16384 }
            $probeKv = if ($offloadSettings.kv_type) { [string]$offloadSettings.kv_type } else { "q8_0" }
            $calibrationId = Get-OffloadCalibrationId `
                -Meta $m -Config $cfg -BaseArgs $modelBase -ContextSize $probeCtx -KvType $probeKv
            $calibration = Get-CachedOffloadCalibration -CalibrationId $calibrationId -Config $cfg
            if (-not $calibration) {
                $calibration = Invoke-TsOffloadCalibration -Meta $m -Config $cfg -BaseArgs $modelBase
                if ($calibration) { $calibration.cache_hit = $false }
            }
            if ($calibration -and $calibration.calibrated) {
                $sweep = [string]$calibration.mode
                if (-not $calibration.cache_hit) {
                    Save-OffloadCalibration `
                        -CalibrationId $calibrationId -Result $calibration -Meta $m -Config $cfg `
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
            $moeSettings = $cfg.planning.moe_planning
            $probeCtx = if ($moeSettings.context_size) { [int]$moeSettings.context_size } else { 16384 }
            $requestedProbeKv = if ($moeSettings.kv_type) { [string]$moeSettings.kv_type } else { "q8_0" }
            $probeKv = Resolve-CompatibleKvType -Requested $requestedProbeKv -Allowed $llamaCapabilities.cacheTypesK
            $calibrationId = Get-MoeCalibrationId `
                -Meta $m -Config $cfg -BaseArgs $modelBase -ContextSize $probeCtx -KvType $probeKv
            $calibration = Get-CachedOffloadCalibration `
                -CalibrationId $calibrationId -Config $cfg -Settings $moeSettings
            if (-not $calibration) {
                $calibration = Invoke-TsMoeCalibration -Meta $m -Config $cfg -BaseArgs $modelBase
                if ($calibration) { $calibration.cache_hit = $false }
            }
            if ($calibration -and $calibration.calibrated) {
                if (-not $calibration.cache_hit) {
                    Save-OffloadCalibration `
                        -CalibrationId $calibrationId -Result $calibration -Meta $m -Config $cfg `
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
                    if ($rescueEnabled -and [int]$c.ctx -ge $rescueMinCtx -and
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
    }
    $plan | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $CALIBR_PLAN
    Write-Host ("Plan: {0} test configs -> {1}" -f $plan.Count, $CALIBR_PLAN) -ForegroundColor Green
    if ($DryRun) {
        $plan | ForEach-Object { Write-Host ("  [{0}] {1}" -f $(if ($_.level) { $_.level } else { 'custom' }), $_.label) }
    }
}


