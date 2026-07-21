# PS<->Node bridge adapter. This is the one PowerShell-side entry point for
# every TypeScript-owned operation: it resolves the compiled dispatcher
# (cli/dist/engine/bridge/dispatcherCli.js) and offers two invocation shapes
# that mirror the two transport patterns used across the engine:
#
#   Invoke-TsBridge        - P1 one-shot: write payload, run node, parse the
#                             single stdout response line, return .result or
#                             $null. Never throws.
#   Start-TsBridgeProcess   - P2/P3 long-running: start the dispatcher as a
#                             detached/polled process and hand back the
#                             Process object plus the temp paths it owns.
#                             Callers keep their existing event/status/stop
#                             file polling and process-kill logic unchanged.
#
# Per-area kill-switches (CALIBR_TS_RESULT_CORE, CALIBR_TS_BENCH, ...) are
# NOT checked here - each call site checks its own opt-out before invoking
# the bridge, exactly as it did before this file existed. This module only
# owns: finding the dispatcher build, and talking to it.
#
# See calibr-casebook/plans/2026-07-21-ps-node-bridge-contract.md.

$script:CalibrTsDispatcherCache = $null

function Resolve-CalibrTsDispatcher {
    # Resolves the compiled dispatcher path. Cached in script scope, keyed by
    # the inputs that can change it, so repeated calls within one process are
    # cheap but still observe a changed $env:CALIBR_TS_DISPATCHER or
    # $script:CALIBR_ROOT (as tests do between cases).
    $override = $env:CALIBR_TS_DISPATCHER
    $cacheKey = "{0}|{1}" -f $override, $script:CALIBR_ROOT
    if ($script:CalibrTsDispatcherCache -and $script:CalibrTsDispatcherCache.key -eq $cacheKey) {
        return $script:CalibrTsDispatcherCache.path
    }

    $resolved = ""
    if ($override -and (Test-Path -LiteralPath $override)) {
        $resolved = $override
    } else {
        $candidates = @(
            (Join-Path $script:CALIBR_ROOT "cli\dist\engine\bridge\dispatcherCli.js"),
            (Join-Path (Split-Path $script:CALIBR_ROOT -Parent) "dist\engine\bridge\dispatcherCli.js")
        )
        foreach ($candidate in $candidates) {
            if ($candidate -and (Test-Path -LiteralPath $candidate)) {
                $resolved = $candidate
                break
            }
        }
    }

    $script:CalibrTsDispatcherCache = @{ key = $cacheKey; path = $resolved }
    return $resolved
}

function ConvertTo-ProcessArgument {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    return '"' + ($Value -replace '\\', '\\' -replace '"', '\"') + '"'
}

function Invoke-TsBridge {
    # P1 one-shot bridge call. Writes { bridge = 1; op = $Op; payload = $Payload }
    # to a UTF-8 (no BOM) temp file, runs the dispatcher, and parses the single
    # JSON response line from stdout. Returns $resp.result when the dispatcher
    # reported ok with a non-null result; returns $null on ANY other outcome
    # (dispatcher missing, node failure, non-JSON output, ok:false, exception).
    # Never throws - callers fall back to their PowerShell-native path on $null.
    param(
        [Parameter(Mandatory)][string]$Op,
        $Payload,
        [int]$Depth = 30
    )
    $script = Resolve-CalibrTsDispatcher
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $envelope = [ordered]@{ bridge = 1; op = $Op; payload = $Payload } | ConvertTo-Json -Compress -Depth $Depth
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-{0}.json" -f ([Guid]::NewGuid().ToString("N")))
    try {
        [System.IO.File]::WriteAllText($payloadPath, $envelope, (New-Object System.Text.UTF8Encoding($false)))
        $out = & $node $script --json-file $payloadPath
        $text = (@($out) -join "`n").Trim()
        if (-not $text) { return $null }
        $resp = $null
        try { $resp = $text | ConvertFrom-Json } catch { return $null }
        if (-not $resp -or $resp.bridge -ne 1) { return $null }
        if ($resp.ok -and $null -ne $resp.result) { return $resp.result }
        return $null
    } catch {
        return $null
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
}

function Start-TsBridgeProcess {
    # P2/P3 long-running bridge call. Writes the same envelope shape as
    # Invoke-TsBridge to a temp payload file, then starts the dispatcher as a
    # redirected, windowless child process and returns immediately with:
    #   @{ process; payload_file; result_file; op }
    # so the caller's existing event/status/stop-file polling and
    # taskkill/process-tree-kill logic keeps working unchanged. Returns $null
    # when the dispatcher build cannot be resolved or the process could not
    # start; the caller falls back to its PowerShell-native path.
    param(
        [Parameter(Mandatory)][string]$Op,
        $Payload,
        [string]$ResultFile = "",
        [int]$Depth = 30
    )
    $script = Resolve-CalibrTsDispatcher
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $envelope = [ordered]@{ bridge = 1; op = $Op; payload = $Payload } | ConvertTo-Json -Compress -Depth $Depth
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-{0}.json" -f ([Guid]::NewGuid().ToString("N")))
    try {
        [System.IO.File]::WriteAllText($payloadPath, $envelope, (New-Object System.Text.UTF8Encoding($false)))
        $arguments = "{0} --json-file {1}" -f (ConvertTo-ProcessArgument $script), (ConvertTo-ProcessArgument $payloadPath)
        if ($ResultFile) {
            $arguments = "{0} --result-file {1}" -f $arguments, (ConvertTo-ProcessArgument $ResultFile)
        }
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $node
        $psi.Arguments = $arguments
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        if (-not $p) {
            Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
            return $null
        }
        return @{
            process = $p
            payload_file = $payloadPath
            result_file = $ResultFile
            op = $Op
        }
    } catch {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
        return $null
    }
}
