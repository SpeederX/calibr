# TypeScript owns adaptive dense-model offload calibration. This module is
# the narrow PowerShell adapter used by the unified workflow; raw/headless
# runs retain an explicit conservative fallback when the adapter is absent.

function Resolve-TsOffloadCalibrationScript {
    # Path resolution is now Resolve-CalibrTsDispatcher's job (shared bridge
    # build); this function keeps its "$null when disabled or unavailable,
    # otherwise a script path" contract so Invoke-TsOffloadCalibration and
    # Invoke-CalibrationNodeProcess need no other change.
    if ($env:CALIBR_TS_OFFLOAD_CALIBRATION -eq '0') { return $null }
    $dispatcher = Resolve-CalibrTsDispatcher
    if ($dispatcher) { return $dispatcher }
    return $null
}

function ConvertTo-OffloadArgumentList {
    param([string]$Value)
    if (-not $Value) { return @() }
    return @([regex]::Matches($Value, '(?:"[^"]*"|''[^'']*''|\S+)') | ForEach-Object {
        $token = $_.Value
        if ($token.Length -ge 2 -and
            (($token.StartsWith('"') -and $token.EndsWith('"')) -or
             ($token.StartsWith("'") -and $token.EndsWith("'")))) {
            $token.Substring(1, $token.Length - 2)
        } else {
            $token
        }
    })
}

function Invoke-CalibrationNodeProcess {
    param(
        [string]$Node,
        [string]$Script,
        [string]$PayloadPath,
        [string]$Prefix
    )
    $stdoutPath = Join-Path $script:CALIBR_DATA_DIR ("{0}-{1}.stdout.log" -f $Prefix, [guid]::NewGuid().ToString('N'))
    $stderrPath = Join-Path $script:CALIBR_DATA_DIR ("{0}-{1}.stderr.log" -f $Prefix, [guid]::NewGuid().ToString('N'))
    try {
        $args = @(
            ('"{0}"' -f $Script),
            "--json-file",
            ('"{0}"' -f $PayloadPath)
        )
        $proc = Start-Process `
            -FilePath $Node `
            -ArgumentList $args `
            -NoNewWindow `
            -Wait `
            -PassThru `
            -RedirectStandardOutput $stdoutPath `
            -RedirectStandardError $stderrPath
        return @{
            exit_code = $proc.ExitCode
            stdout = if (Test-Path -LiteralPath $stdoutPath) { @(Get-Content -LiteralPath $stdoutPath) } else { @() }
            stderr = if (Test-Path -LiteralPath $stderrPath) { @(Get-Content -LiteralPath $stderrPath) } else { @() }
        }
    } finally {
        Remove-Item -LiteralPath $stdoutPath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $stderrPath -Force -ErrorAction SilentlyContinue
    }
}

function Get-FallbackSweepKind {
    param($Meta, $Config)
    if ($Meta.is_moe) { return 'moe-cpu' }
    $budget = [int]$Config.hardware.vram_budget_mib
    $mmprojMib = if ($Meta.mmproj -and (Test-Path -LiteralPath $Meta.mmproj)) {
        [math]::Ceiling((Get-Item -LiteralPath $Meta.mmproj).Length / 1MB)
    } else { 0 }
    if (($Meta.size_mib + $mmprojMib + 1200) -lt $budget) { return 'context' }
    return 'offload'
}

function Get-FallbackOffloadLayers {
    return @(20, 24, 28, 32, 36)
}

function Get-OffloadCalibrationId {
    param($Meta, $Config, [string]$BaseArgs, [int]$ContextSize, [string]$KvType)
    $model = if ($Meta.path -and (Test-Path -LiteralPath $Meta.path)) {
        Get-Item -LiteralPath $Meta.path
    } else { $null }
    $llama = if ($Config.llama_server_exe -and (Test-Path -LiteralPath $Config.llama_server_exe)) {
        Get-Item -LiteralPath $Config.llama_server_exe
    } else { $null }
    $mmproj = if ($Meta.mmproj -and (Test-Path -LiteralPath $Meta.mmproj)) {
        Get-Item -LiteralPath $Meta.mmproj
    } else { $null }
    $planning = $Config.planning.offload_planning | ConvertTo-Json -Compress -Depth 5
    $identity = @(
        [string]$Meta.path,
        $(if ($model) { [string]$model.Length } else { '' }),
        $(if ($model) { $model.LastWriteTimeUtc.ToString('o') } else { '' }),
        [string]$Config.llama_server_exe,
        $(if ($llama) { [string]$llama.Length } else { '' }),
        $(if ($llama) { $llama.LastWriteTimeUtc.ToString('o') } else { '' }),
        [string]$Config.hardware.gpu_name,
        [string]$Config.hardware.vram_total_mib,
        [string]$Config.hardware.vram_budget_mib,
        [string]$Meta.mmproj,
        $(if ($mmproj) { [string]$mmproj.Length } else { '' }),
        $(if ($mmproj) { $mmproj.LastWriteTimeUtc.ToString('o') } else { '' }),
        $BaseArgs,
        [string]$ContextSize,
        $KvType,
        $planning
    ) -join '|'
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($identity)
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').Substring(0, 16).ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Get-OffloadBaselineVramMib {
    try {
        if (Get-Command Get-GpuSnapshot -ErrorAction SilentlyContinue) {
            $value = [int](Get-GpuSnapshot).mem_mib
            if ($value -ge 0) { return $value }
        }
    } catch { }
    return $null
}

function Get-CachedOffloadCalibration {
    param(
        [string]$CalibrationId,
        $Config,
        $Settings = $null,
        $CurrentBaselineMib = $null
    )
    if (-not $CalibrationId) { return $null }
    $path = Join-Path $script:CALIBR_CALIBRATIONS_DIR "$CalibrationId.json"
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try {
        $record = ConvertTo-Hashtable -obj (Get-Content -LiteralPath $path -Raw | ConvertFrom-Json)
        if (-not $record.result -or -not $record.result.calibrated) { return $null }
        $settings = if ($Settings) { $Settings } else { $Config.planning.offload_planning }
        $maxAge = if ($settings.cache_max_age_hours) { [double]$settings.cache_max_age_hours } else { 168 }
        $created = [datetime]::Parse([string]$record.created_at).ToUniversalTime()
        $ageHours = ((Get-Date).ToUniversalTime() - $created).TotalHours
        if ($maxAge -gt 0 -and $ageHours -gt $maxAge) { return $null }
        $currentBaseline = if ($null -ne $CurrentBaselineMib) {
            [int]$CurrentBaselineMib
        } else {
            Get-OffloadBaselineVramMib
        }
        $cachedBaseline = $record.result.baseline_vram_mib
        $tolerance = if ($null -ne $settings.cache_baseline_tolerance_mib) {
            [int]$settings.cache_baseline_tolerance_mib
        } else { 128 }
        if ($null -eq $currentBaseline -or $null -eq $cachedBaseline) { return $null }
        if ([math]::Abs([int]$currentBaseline - [int]$cachedBaseline) -gt $tolerance) { return $null }
        $record.result.cache_hit = $true
        $record.result.cache_age_hours = [math]::Round($ageHours, 2)
        return $record.result
    } catch {
        return $null
    }
}

function Save-OffloadCalibration {
    param(
        [string]$CalibrationId,
        $Result,
        $Meta,
        $Config,
        [string]$BaseArgs,
        [int]$ContextSize,
        [string]$KvType
    )
    if (-not $CalibrationId -or -not $Result) { return }
    $record = [ordered]@{
        schema_version = 1
        calibration_id = $CalibrationId
        created_at = (Get-Date).ToUniversalTime().ToString('o')
        model_path = $Meta.path
        model_size_mib = $Meta.size_mib
        llama_server_exe = $Config.llama_server_exe
        gpu_name = $Config.hardware.gpu_name
        vram_total_mib = $Config.hardware.vram_total_mib
        vram_budget_mib = $Config.hardware.vram_budget_mib
        vram_budget_source = $Config.hardware.vram_budget_source
        context_size = $ContextSize
        kv_type = $KvType
        base_args = $BaseArgs
        result = $Result
    }
    $path = Join-Path $script:CALIBR_CALIBRATIONS_DIR "$CalibrationId.json"
    [System.IO.File]::WriteAllText(
        $path,
        ($record | ConvertTo-Json -Depth 15),
        (New-Object System.Text.UTF8Encoding($false))
    )
}

function Invoke-TsOffloadCalibration {
    param($Meta, $Config, [string]$BaseArgs)

    if ($Meta.is_moe) { return $null }
    $script = Resolve-TsOffloadCalibrationScript
    if (-not $script) { return $null }
    if (-not $Config.llama_server_exe -or -not (Test-Path -LiteralPath $Config.llama_server_exe)) {
        return @{ calibrated = $false; mode = 'fallback'; reason = 'llama-server unavailable' }
    }
    if (-not $Meta.gguf_block_count) {
        return @{ calibrated = $false; mode = 'fallback'; reason = 'GGUF block metadata unavailable' }
    }

    $vramTotal = [double]$Config.hardware.vram_total_mib
    if ($vramTotal -le 0) {
        return @{ calibrated = $false; mode = 'fallback'; reason = 'detected VRAM unavailable' }
    }
    $vramBudget = if ($Config.hardware.vram_budget_mib) { [double]$Config.hardware.vram_budget_mib } else { $vramTotal }
    if ($vramBudget -gt $vramTotal) { $vramBudget = $vramTotal }
    if ($vramBudget -le 0) { $vramBudget = $vramTotal }

    $settings = $Config.planning.offload_planning
    $ctx = if ($settings.context_size) { [int]$settings.context_size } else { 16384 }
    $kv = if ($settings.kv_type) { [string]$settings.kv_type } else { 'q8_0' }
    $mmprojMib = if ($Meta.mmproj -and (Test-Path -LiteralPath $Meta.mmproj)) {
        [math]::Ceiling((Get-Item -LiteralPath $Meta.mmproj).Length / 1MB)
    } else { 0 }
    $payload = @{
        executable = [string]$Config.llama_server_exe
        modelPath = [string]$Meta.path
        mmprojPath = if ($Meta.mmproj) { [string]$Meta.mmproj } else { $null }
        mmprojMib = $mmprojMib
        baseArgs = @(ConvertTo-OffloadArgumentList $BaseArgs)
        contextSize = $ctx
        kvType = $kv
        timeoutMs = $(if ($Config.bench.wait_sec_ready) { [int]$Config.bench.wait_sec_ready * 1000 } else { 120000 })
        vramTotalMib = $vramTotal
        vramBudgetMib = $vramBudget
        sharedConfirmMib = $(if ($Config.wddm_detection.shared_delta_confirm_mib) { [int]$Config.wddm_detection.shared_delta_confirm_mib } else { 500 })
        parentPid = $PID
        metadata = @{
            size_mib = $Meta.size_mib
            gguf_block_count = $Meta.gguf_block_count
            gguf_tensor_bytes = $Meta.gguf_tensor_bytes
            gguf_global_tensor_bytes = $Meta.gguf_global_tensor_bytes
            gguf_expert_tensor_bytes = $Meta.gguf_expert_tensor_bytes
            gguf_block_tensor_bytes = @($Meta.gguf_block_tensor_bytes)
        }
        planning = @{
            runtimeReserveMib = $(if ($null -ne $settings.runtime_reserve_mib) { [int]$settings.runtime_reserve_mib } else { 512 })
            benchmarkOffsets = @($settings.benchmark_offsets | ForEach-Object { [int]$_ })
            maxProbeCount = $(if ($settings.max_probe_count) { [int]$settings.max_probe_count } else { 4 })
            stableSampleCount = $(if ($settings.stable_sample_count) { [int]$settings.stable_sample_count } else { 3 })
            stableToleranceMib = $(if ($settings.stable_tolerance_mib) { [double]$settings.stable_tolerance_mib } else { 16 })
            maxReadySamples = $(if ($settings.max_ready_samples) { [int]$settings.max_ready_samples } else { 8 })
            sampleIntervalMs = $(if ($settings.sample_interval_ms) { [int]$settings.sample_interval_ms } else { 200 })
        }
    }

    $payloadPath = Join-Path $script:CALIBR_DATA_DIR ("offload-calibration-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    try {
        # Invoke-CalibrationNodeProcess only knows "run this script with this
        # payload file"; it is not bridge-aware and needs no change, so the
        # [planning-probe] stderr capture/filter/coloring it enables keeps
        # working unchanged. Only the payload file's content (now a bridge
        # envelope) and the response shape (now bridge-wrapped once) differ.
        $envelope = [ordered]@{ bridge = 1; op = "planning.offload-calibration"; payload = $payload }
        [System.IO.File]::WriteAllText(
            $payloadPath,
            ($envelope | ConvertTo-Json -Depth 12),
            (New-Object System.Text.UTF8Encoding($false))
        )
        $processResult = Invoke-CalibrationNodeProcess `
            -Node $node -Script $script -PayloadPath $payloadPath -Prefix "offload-calibration"
        foreach ($line in @($processResult.stderr)) {
            if ($line.StartsWith('[planning-probe]')) {
                Write-Host $line -ForegroundColor DarkCyan
            }
        }
        $json = @($processResult.stdout | Where-Object {
            $_ -and $_.ToString().TrimStart().StartsWith('{')
        } | Select-Object -Last 1)
        $resp = if ($json) { $json | ConvertFrom-Json } else { $null }
        if (-not $resp) {
            return @{ calibrated = $false; mode = 'fallback'; reason = "adapter returned no result (exit $($processResult.exit_code))" }
        }
        if ($resp.bridge -eq 1) {
            if ($resp.ok -and $null -ne $resp.result) { return ConvertTo-Hashtable -obj $resp.result }
            return @{ calibrated = $false; mode = 'fallback'; reason = "adapter returned no result (exit $($processResult.exit_code))" }
        }
        # A SIGINT/SIGTERM/parent-death shutdown writes its own bare result
        # directly (bypassing the bridge envelope, same as before there was
        # one to bypass) so the specific interruption reason still comes
        # through instead of collapsing to the generic fallback above.
        return ConvertTo-Hashtable -obj $resp
    } catch {
        return @{ calibrated = $false; mode = 'fallback'; reason = $_.Exception.Message }
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
}
