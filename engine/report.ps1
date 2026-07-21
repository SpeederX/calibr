# This file is dot-sourced by calibr.ps1. Keep functions script-local aware;
# command dispatch stays in the root entrypoint.

# ============================================================================
# SUBCOMMAND: report
# ============================================================================
function Get-LatestReportSession {
    param($results)
    $startedAt = ($results | Where-Object { $_.bench_session_started_at } |
        Sort-Object bench_session_started_at -Descending | Select-Object -First 1).bench_session_started_at
    $rows = if ($startedAt) {
        @($results | Where-Object { $_.bench_session_started_at -eq $startedAt })
    } else {
        @()
    }
    $ids = @($rows | ForEach-Object { [string]$_.bench_session_id })
    $validIds = @($ids | Where-Object { $_ -and $_ -ne "unknown" } | Sort-Object -Unique)
    $id = if ($rows.Count -gt 0 -and $validIds.Count -eq 1 -and $ids.Count -eq $rows.Count -and
        @($ids | Where-Object { -not $_ -or $_ -eq "unknown" }).Count -eq 0) {
        [string]$validIds[0]
    } else {
        ""
    }
    return [pscustomobject]@{
        bench_session_id = $id
        bench_session_started_at = if ($startedAt) { [string]$startedAt } else { "" }
        rows = $rows
    }
}

function ConvertTo-ReportInlineJson {
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Json
    )

    $escaped = $Json.Replace('&', '\u0026')
    $escaped = $escaped.Replace('<', '\u003c')
    $escaped = $escaped.Replace('>', '\u003e')
    $escaped = $escaped.Replace([string][char]0x2028, '\u2028')
    $escaped = $escaped.Replace([string][char]0x2029, '\u2029')
    return $escaped
}

function Get-ReportResultDedupeKey {
    param($Result)

    $hasLinkage = $Result.run_config_id -and $Result.workload_id
    $configIdentity = if ($hasLinkage) {
        "{0}|{1}" -f $Result.run_config_id, $Result.workload_id
    } else {
        [string]$Result.label
    }
    $modelPath = if ($Result.model_path) { [string]$Result.model_path } else { "" }
    if ($env:OS -eq 'Windows_NT') {
        $modelPath = $modelPath.Replace('/', '\').ToLowerInvariant()
    }
    return "{0}|{1}|{2}|{3}" -f $Result.model, $Result.variant, $modelPath, $configIdentity
}

function Write-Layer2ReportSummary {
    param($PolicyDecision)
    $groups = @($PolicyDecision.groups)
    $winnerGroups = @($groups | Where-Object { $_.status -eq 'winner' })
    $noWinnerGroups = @($groups | Where-Object { $_.status -ne 'winner' })
    Write-Host (
        "Best-balanced model: {0} capability group(s) evaluated ({1} model winner, {2} no-winner); no global launcher in V1" -f
        $groups.Count, $winnerGroups.Count, $noWinnerGroups.Count
    ) -ForegroundColor DarkYellow
    foreach ($group in $groups) {
        $className = if ($group.capabilityClass) { [string]$group.capabilityClass } else { 'unknown' }
        if ($group.status -eq 'winner' -and $group.winnerModel) {
            Write-Host ("  {0}: {1} (model winner)" -f $className, $group.winnerModel) -ForegroundColor Green
        } else {
            $reason = if ($group.reason) { [string]$group.reason } else { 'no_group_decision' }
            Write-Host ("  {0}: no-winner ({1})" -f $className, $reason) -ForegroundColor DarkYellow
        }
    }
}

function Clear-CanonicalLayer2ReportArtifacts {
    Clear-CanonicalRecommendation
    foreach ($path in @($CALIBR_REPORT, $CALIBR_REPORT_V2)) {
        if ($path -and (Test-Path -LiteralPath $path)) {
            Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        }
    }
}

function New-ReportPublicationTempPath {
    param(
        [Parameter(Mandatory)][string]$Directory,
        [Parameter(Mandatory)][string]$Label
    )
    return (Join-Path $Directory (".calibr-{0}-{1}.tmp" -f $Label, ([Guid]::NewGuid().ToString('N'))))
}

function Resolve-GuidedDecisionOutputPath {
    param([Parameter(Mandatory)][string]$Path)

    $fullPath = [System.IO.Path]::GetFullPath($Path)
    $comparison = if ($env:OS -eq 'Windows_NT') {
        [System.StringComparison]::OrdinalIgnoreCase
    } else {
        [System.StringComparison]::Ordinal
    }
    foreach ($canonicalPath in @($CALIBR_RECOMMENDATION, $CALIBR_REPORT, $CALIBR_REPORT_V2)) {
        if ($canonicalPath -and $fullPath.Equals([System.IO.Path]::GetFullPath($canonicalPath), $comparison)) {
            throw '-GuidedDecisionOutputPath cannot replace a canonical report artifact.'
        }
    }
    if ($CALIBR_BATS_DIR) {
        $separator = [System.IO.Path]::DirectorySeparatorChar
        $batsRoot = [System.IO.Path]::GetFullPath($CALIBR_BATS_DIR).TrimEnd(
            [System.IO.Path]::DirectorySeparatorChar,
            [System.IO.Path]::AltDirectorySeparatorChar
        ) + $separator
        if ($fullPath.StartsWith($batsRoot, $comparison)) {
            throw '-GuidedDecisionOutputPath cannot write inside the launcher directory.'
        }
    }
    return $fullPath
}

function Write-GuidedDecisionOutput {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Json
    )

    $destination = Resolve-GuidedDecisionOutputPath -Path $Path
    $directory = [System.IO.Path]::GetDirectoryName($destination)
    if (-not $directory) {
        throw '-GuidedDecisionOutputPath must include a parent directory.'
    }
    New-Item -ItemType Directory -Path $directory -Force -ErrorAction Stop | Out-Null
    $temporary = New-ReportPublicationTempPath -Directory $directory -Label 'guided-decision'
    try {
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($temporary, $Json, $utf8NoBom)
        Install-StagedReportArtifact -StagedPath $temporary -DestinationPath $destination
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
    return $destination
}

function Get-UniqueReportArchivePath {
    param(
        [Parameter(Mandatory)][string]$ReportPath,
        [Parameter(Mandatory)][string]$ReportsDirectory
    )
    $stamp = (Get-Item -LiteralPath $ReportPath -ErrorAction Stop).LastWriteTime.ToString('yyyyMMdd-HHmmss')
    $candidate = Join-Path $ReportsDirectory ("report-{0}.html" -f $stamp)
    $suffix = 1
    while (Test-Path -LiteralPath $candidate) {
        $candidate = Join-Path $ReportsDirectory ("report-{0}-{1}.html" -f $stamp, $suffix)
        $suffix++
    }
    return $candidate
}

function Copy-ReportPublicationBackup {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Directory,
        [Parameter(Mandatory)][string]$Label
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    $backup = New-ReportPublicationTempPath -Directory $Directory -Label ("backup-{0}" -f $Label)
    Copy-Item -LiteralPath $Path -Destination $backup -Force -ErrorAction Stop
    return $backup
}

function Restore-ReportPublicationFile {
    param(
        [Parameter(Mandatory)][string]$Path,
        [AllowNull()][string]$BackupPath = $null
    )
    if ($BackupPath -and (Test-Path -LiteralPath $BackupPath -PathType Leaf)) {
        Copy-Item -LiteralPath $BackupPath -Destination $Path -Force -ErrorAction Stop
        return
    }
    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
}

function Install-StagedReportArtifact {
    param(
        [Parameter(Mandatory)][string]$StagedPath,
        [Parameter(Mandatory)][string]$DestinationPath
    )
    Move-Item -LiteralPath $StagedPath -Destination $DestinationPath -Force -ErrorAction Stop
}

function Enter-ReportPublicationLock {
    param(
        [Parameter(Mandatory)][string]$Directory
    )

    $lockPath = Join-Path $Directory '.report-publication.lock'
    try {
        $stream = [System.IO.File]::Open(
            $lockPath,
            [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::None
        )
    } catch {
        throw ("Another report publication is already in progress: {0}" -f $lockPath)
    }
    return [pscustomobject]@{
        Path = $lockPath
        Stream = $stream
    }
}

function Exit-ReportPublicationLock {
    param(
        [AllowNull()]$Lock
    )
    if ($Lock -and $Lock.Stream) {
        $Lock.Stream.Dispose()
    }
}

function Remove-GeneratedLaunchersStrict {
    if (-not (Test-Path -LiteralPath $CALIBR_BATS_DIR -PathType Container)) { return }

    foreach ($launcher in @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction Stop |
            Where-Object { $_.Extension -in @('.bat', '.sh') })) {
        Remove-Item -LiteralPath $launcher.FullName -Force -ErrorAction Stop
    }
    $remaining = @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction Stop |
        Where-Object { $_.Extension -in @('.bat', '.sh') })
    if ($remaining.Count -gt 0) {
        throw ("Generated launcher cleanup was incomplete: {0}" -f (($remaining | ForEach-Object Name) -join ', '))
    }
}

function Restore-ReportPublicationLaunchers {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][array]$LauncherBackups
    )

    $expectedByName = @{}
    foreach ($backup in $LauncherBackups) {
        $expectedByName[[string]$backup.Name] = [string]$backup.Path
    }

    $errors = @()
    foreach ($launcher in @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -in @('.bat', '.sh') })) {
        if ($expectedByName.ContainsKey($launcher.Name)) { continue }
        try {
            Remove-Item -LiteralPath $launcher.FullName -Force -ErrorAction Stop
        } catch {
            $errors += ("could not remove unexpected launcher {0}: {1}" -f $launcher.Name, $_.Exception.Message)
        }
    }

    foreach ($backup in $LauncherBackups) {
        $destination = Join-Path $CALIBR_BATS_DIR $backup.Name
        if (Test-Path -LiteralPath $destination -PathType Leaf) { continue }
        try {
            Copy-Item -LiteralPath $backup.Path -Destination $destination -Force -ErrorAction Stop
        } catch {
            $errors += ("could not restore launcher {0}: {1}" -f $backup.Name, $_.Exception.Message)
        }
    }

    $currentNames = @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -in @('.bat', '.sh') } |
        ForEach-Object Name)
    $expectedNames = @($LauncherBackups | ForEach-Object { [string]$_.Name })
    $missing = @($expectedNames | Where-Object { $currentNames -notcontains $_ })
    $unexpected = @($currentNames | Where-Object { $expectedNames -notcontains $_ })
    if ($missing.Count -gt 0) {
        $errors += ("missing restored launcher(s): {0}" -f ($missing -join ', '))
    }
    if ($unexpected.Count -gt 0) {
        $errors += ("unexpected launcher(s) remain: {0}" -f ($unexpected -join ', '))
    }
    if ($errors.Count -gt 0) {
        throw ("Launcher rollback was incomplete: {0}" -f ($errors -join '; '))
    }
}

function Publish-CanonicalReportArtifacts {
    param(
        [Parameter(Mandatory)][string]$ReportTempPath,
        [Parameter(Mandatory)][string]$ReportV2TempPath,
        [Parameter(Mandatory)][string]$RecommendationTempPath,
        [AllowNull()][string]$LauncherTempPath = $null,
        [AllowNull()][string]$LauncherName = $null
    )

    foreach ($staged in @($ReportTempPath, $ReportV2TempPath, $RecommendationTempPath)) {
        if (-not (Test-Path -LiteralPath $staged -PathType Leaf)) {
            throw ("Staged report artifact is missing: {0}" -f $staged)
        }
    }
    if (($LauncherTempPath -and -not $LauncherName) -or ($LauncherName -and -not $LauncherTempPath)) {
        throw 'Launcher staging requires both a temporary path and a canonical name.'
    }
    if ($LauncherTempPath -and -not (Test-Path -LiteralPath $LauncherTempPath -PathType Leaf)) {
        throw ("Staged launcher is missing: {0}" -f $LauncherTempPath)
    }

    $reportBackup = $null
    $reportV2Backup = $null
    $recommendationBackup = $null
    $launcherBackups = @()
    $archivePath = $null
    $publicationCommitted = $false
    $canonicalMutationStarted = $false
    $publicationLock = $null
    try {
        $publicationLock = Enter-ReportPublicationLock -Directory $CALIBR_DATA_DIR
        $reportBackup = Copy-ReportPublicationBackup -Path $CALIBR_REPORT -Directory $CALIBR_DATA_DIR -Label 'report'
        $reportV2Backup = Copy-ReportPublicationBackup -Path $CALIBR_REPORT_V2 -Directory $CALIBR_DATA_DIR -Label 'report-v2'
        $recommendationBackup = Copy-ReportPublicationBackup -Path $CALIBR_RECOMMENDATION -Directory $CALIBR_DATA_DIR -Label 'recommendation'
        foreach ($launcher in @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in @('.bat', '.sh') })) {
            $backup = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label ("launcher-{0}" -f $launcher.Name)
            Copy-Item -LiteralPath $launcher.FullName -Destination $backup -Force -ErrorAction Stop
            $launcherBackups += [pscustomobject]@{ Name = $launcher.Name; Path = $backup }
        }

        if (Test-Path -LiteralPath $CALIBR_REPORT -PathType Leaf) {
            $archivePath = Get-UniqueReportArchivePath -ReportPath $CALIBR_REPORT -ReportsDirectory $CALIBR_REPORTS_DIR
            Copy-Item -LiteralPath $CALIBR_REPORT -Destination $archivePath -Force -ErrorAction Stop
        }

        # Reports become canonical first. Recommendation and launcher are
        # committed only after both HTML surfaces have been replaced.
        $canonicalMutationStarted = $true
        Install-StagedReportArtifact -StagedPath $ReportTempPath -DestinationPath $CALIBR_REPORT
        Install-StagedReportArtifact -StagedPath $ReportV2TempPath -DestinationPath $CALIBR_REPORT_V2
        Install-StagedReportArtifact -StagedPath $RecommendationTempPath -DestinationPath $CALIBR_RECOMMENDATION

        Remove-GeneratedLaunchersStrict
        if ($LauncherTempPath) {
            $launcherPath = Join-Path $CALIBR_BATS_DIR $LauncherName
            Install-StagedReportArtifact -StagedPath $LauncherTempPath -DestinationPath $launcherPath
        }
        $publicationCommitted = $true
    } catch {
        $publicationError = $_
        try {
            if ($canonicalMutationStarted) {
                Restore-ReportPublicationFile -Path $CALIBR_REPORT -BackupPath $reportBackup
                Restore-ReportPublicationFile -Path $CALIBR_REPORT_V2 -BackupPath $reportV2Backup
                Restore-ReportPublicationFile -Path $CALIBR_RECOMMENDATION -BackupPath $recommendationBackup
                Restore-ReportPublicationLaunchers -LauncherBackups $launcherBackups
            }
            if ($archivePath -and (Test-Path -LiteralPath $archivePath)) {
                Remove-Item -LiteralPath $archivePath -Force -ErrorAction SilentlyContinue
            }
        } catch {
            throw ("Report publication failed ({0}); rollback also failed ({1})." -f $publicationError.Exception.Message, $_.Exception.Message)
        }
        throw $publicationError
    } finally {
        foreach ($temporary in @($ReportTempPath, $ReportV2TempPath, $RecommendationTempPath,
                $LauncherTempPath, $reportBackup, $reportV2Backup, $recommendationBackup) + @($launcherBackups | ForEach-Object { $_.Path })) {
            if ($temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
        }
        Exit-ReportPublicationLock -Lock $publicationLock
    }

    return [pscustomobject]@{
        ArchivePath = $archivePath
        LauncherName = if ($LauncherTempPath) { $LauncherName } else { $null }
        Committed = $publicationCommitted
    }
}

function Read-GuidedLayer2PolicyInput {
    param(
        [Parameter(Mandatory)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw ("Guided Layer 2 policy input was not found: {0}" -f $Path)
    }
    try {
        $raw = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $Path).Path)
        if ([string]::IsNullOrWhiteSpace($raw)) {
            throw 'the file is empty'
        }
        $inputObject = $raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw ("Guided Layer 2 policy input is not valid JSON: {0}" -f $_.Exception.Message)
    }

    if ($null -eq $inputObject -or $inputObject -is [System.Array]) {
        throw 'Guided Layer 2 policy input must be one JSON object.'
    }
    $properties = @($inputObject.PSObject.Properties.Name)
    foreach ($required in @('category', 'constraints', 'candidates')) {
        if ($properties -notcontains $required) {
            throw ("Guided Layer 2 policy input is missing '{0}'." -f $required)
        }
    }
    if ([string]$inputObject.category -ne 'best-balanced-model') {
        throw "Guided Layer 2 policy input category must be 'best-balanced-model'."
    }
    return $inputObject
}
function Invoke-TsReportPayload {
    param(
        $results,
        $cfg,
        [int]$vramTotal,
        [int]$vramBudget = 0,
        [int]$vramDriverUsable = 0,
        [string]$vramBudgetSource = "",
        [int]$sharedConfirmMib = 500,
        [string]$recommendationCategory = "",
        [string]$evalFloorProfile = "",
        [string]$benchSessionId = "",
        [string]$benchSessionStartedAt = "",
        [string]$recommendationSessionMode = "latest",
        [AllowNull()]$guidedWinnerPolicyInput = $null,
        [AllowNull()]$guidedLayer2PolicyInput = $null
    )
    # A Layer 2 decision links several exact benchmark sessions through its
    # candidate rows. Attributing it to the chronologically latest deep stage
    # would make that model look like the provenance owner of the campaign.
    if ($null -ne $guidedLayer2PolicyInput) {
        $benchSessionId = ''
        $benchSessionStartedAt = ''
        $recommendationSessionMode = 'guided-inventory'
    }
    $script = Resolve-TsResultCoreScript
    if (-not $script) { return $null }
    $node = if ($env:CALIBR_NODE) { $env:CALIBR_NODE } else { 'node' }
    $payloadObject = [ordered]@{
        action       = "report-payload"
        results      = @($results)
        cfg          = $cfg
        vramTotalMib = $vramTotal
        vramBudgetMib = $vramBudget
        vramDriverUsableMib = $vramDriverUsable
        vramBudgetSource = $vramBudgetSource
        sharedConfirmMib = $sharedConfirmMib
        recommendationCategory = $recommendationCategory
        evalFloorProfile = $evalFloorProfile
        recommendationSession = [ordered]@{
            bench_session_id = $benchSessionId
            bench_session_started_at = $benchSessionStartedAt
            selection_mode = $recommendationSessionMode
        }
    }
    if ($null -ne $guidedWinnerPolicyInput) {
        $payloadObject.guidedWinnerPolicyInput = $guidedWinnerPolicyInput
    }
    if ($null -ne $guidedLayer2PolicyInput) {
        $payloadObject.guidedLayer2PolicyInput = $guidedLayer2PolicyInput
    }
    $payload = $payloadObject | ConvertTo-Json -Compress -Depth 20
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-ts-report-payload-{0}.json" -f ([Guid]::NewGuid().ToString("N")))
    try {
        [System.IO.File]::WriteAllText($payloadPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
        $out = & $node $script --json-file $payloadPath
        $text = (@($out) -join "`n").Trim()
        if (-not $text) { throw 'TypeScript report payload builder returned no response.' }
        $resp = $text | ConvertFrom-Json -ErrorAction Stop
        if ($resp.ok -and $null -ne $resp.result) { return $resp.result }
        $message = if ($resp.error) { [string]$resp.error } else { 'unknown TypeScript report payload error' }
        throw ("TypeScript report payload rejected: {0}" -f $message)
    } catch {
        throw
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
}

function Compress-ReportTelemetry {
    param($telemetry)
    if (-not $telemetry) { return @() }
    $allowed = @{
        kv_fill = $true
        latency_prompt = $true
        latency_eval = $true
        latency_reasoning = $true
        latency_answer = $true
    }
    $rows = New-Object System.Collections.ArrayList
    foreach ($p in @($telemetry)) {
        $phase = [string]$p.phase
        if (-not $allowed.ContainsKey($phase)) { continue }
        $rows.Add([pscustomobject]@{
            elapsed_ms              = $p.elapsed_ms
            phase                   = $p.phase
            event_kind              = $p.event_kind
            vram_total_mib          = $p.vram_total_mib
            vram_run_mib            = $p.vram_run_mib
            shared_mib              = $p.shared_mib
            ram_used_mib            = $p.ram_used_mib
            process_working_set_mib = $p.process_working_set_mib
            process_private_bytes_mib = $p.process_private_bytes_mib
            process_disk_read_mb_s  = $p.process_disk_read_mb_s
            server_tps              = $p.server_tps
            rolling_tps             = $p.rolling_tps
            delivery_gap_ms         = $p.delivery_gap_ms
        }) | Out-Null
    }
    if ($rows.Count -le 240) { return @($rows) }

    $out = New-Object System.Collections.ArrayList
    $stride = [math]::Ceiling($rows.Count / 240.0)
    for ($i = 0; $i -lt $rows.Count; $i += $stride) {
        $out.Add($rows[$i]) | Out-Null
    }
    $last = $rows[$rows.Count - 1]
    if ($out.Count -eq 0 -or $out[$out.Count - 1].elapsed_ms -ne $last.elapsed_ms) {
        $out.Add($last) | Out-Null
    }
    return @($out)
}

function Compress-ReportRuns {
    param($runs)
    if (-not $runs) { return @() }
    $out = New-Object System.Collections.ArrayList
    foreach ($run in @($runs)) {
        $out.Add([pscustomobject]@{
            run_index = $run.run_index
            eval_tps  = $run.eval_tps
            telemetry = @(Compress-ReportTelemetry $run.telemetry)
        }) | Out-Null
    }
    return @($out)
}

function Read-ReportResultFile {
    param(
        [string]$Path,
        [switch]$IncludeRuns
    )
    $r = Get-Content $Path -Raw | ConvertFrom-Json
    if ($r.PSObject.Properties.Name -contains 'runs') {
        if ($IncludeRuns) {
            $r.runs = @(Compress-ReportRuns $r.runs)
        } else {
            $r.runs = @()
        }
    }
    return $r
}

function Invoke-Report {
    param(
        [AllowNull()]$GuidedWinnerPolicyInput = $null,
        [AllowNull()]$GuidedLayer2PolicyInput = $null,
        [string]$GuidedLayer2PolicyInputPath = "",
        [string]$ExpectedBenchSessionId = "",
        [string]$ExpectedBenchSessionStartedAt = '',
        [string]$GuidedDecisionOutputPath = ''
    )
    if ($GuidedDecisionOutputPath -and $null -eq $GuidedWinnerPolicyInput) {
        throw '-GuidedDecisionOutputPath requires an explicit GuidedWinnerPolicyInput.'
    }
    if ($GuidedDecisionOutputPath -and ($GuidedLayer2PolicyInputPath -or $null -ne $GuidedLayer2PolicyInput)) {
        throw '-GuidedDecisionOutputPath is only valid for a single-model guided decision.'
    }
    if ($GuidedDecisionOutputPath) {
        $GuidedDecisionOutputPath = Resolve-GuidedDecisionOutputPath -Path $GuidedDecisionOutputPath
    }
    if ($GuidedLayer2PolicyInputPath -and $null -ne $GuidedLayer2PolicyInput) {
        throw 'Pass GuidedLayer2PolicyInput or GuidedLayer2PolicyInputPath, not both.'
    }
    if ($GuidedLayer2PolicyInputPath) {
        try {
            $GuidedLayer2PolicyInput = Read-GuidedLayer2PolicyInput -Path $GuidedLayer2PolicyInputPath
        } catch {
            Clear-CanonicalLayer2ReportArtifacts
            throw
        }
    }

    $cfg = Get-Config
    if ($GuidedDecisionOutputPath) {
        Write-Host '=== recommendation decision ===' -ForegroundColor Cyan
    } else {
        Write-Host '=== report ===' -ForegroundColor Cyan
    }

    $results = New-Object System.Collections.ArrayList
    Get-ChildItem $CALIBR_RESULTS_DIR -Filter "*.json" | Sort-Object Name | ForEach-Object {
        $result = Read-ReportResultFile -Path $_.FullName
        $result | Add-Member -NotePropertyName __report_source_path -NotePropertyValue $_.FullName -Force
        $results.Add($result) | Out-Null
    }
    if ($results.Count -eq 0) { throw "No results. Run 'calibr bench' first." }

    # Dedupe stale result JSONs. A legacy concern: pre-v0.1.3 plan IDs
    # included an auto-incrementing index so the SAME logical config (same
    # exact model path + variant + label) could end up in two files, e.g.
    # T001_Qwen3_5_0_8B_Q8_0_ctx_16384_kv_q8_0.json and
    # T007_Qwen3_5_0_8B_Q8_0_ctx_16384_kv_q8_0.json - the report then drew
    # two bars per config. New IDs are deterministic but old result files
    # still exist on disk, so we group by (model, variant, label) and keep
    # the newest timestamp per group. Counts before/after so the user
    # notices if their data/results/ has accumulated leftover junk worth
    # cleaning up.
    $rawCount = $results.Count
    $byKey = @{}
    foreach ($r in $results) {
        $key = Get-ReportResultDedupeKey -Result $r
        if (-not $byKey.ContainsKey($key)) {
            $byKey[$key] = $r
        } else {
            $existingTs = if ($byKey[$key].timestamp) { $byKey[$key].timestamp } else { "" }
            $newTs      = if ($r.timestamp)            { $r.timestamp }            else { "" }
            if ($newTs -gt $existingTs) { $byKey[$key] = $r }
        }
    }
    $results = @($byKey.Values)
    if ($rawCount -gt $results.Count) {
        $orphaned = $rawCount - $results.Count
        Write-Host ("deduped {0} stale result file(s) (probably legacy T###-prefixed IDs); kept newest per exact (model, variant, path, config)" -f $orphaned) -ForegroundColor DarkYellow
    }

    # v1.0 migration: pre-v1 result JSONs used `family` and `quant`. Detect
    # any in the loaded set, backfill model/variant/series, and rewrite the
    # file so subsequent runs are clean. Idempotent.
    $migrated = 0
    foreach ($jsonFile in (Get-ChildItem $CALIBR_RESULTS_DIR -Filter "*.json" -ErrorAction SilentlyContinue)) {
        $r = Get-Content $jsonFile.FullName -Raw | ConvertFrom-Json
        $touched = $false
        if ($null -eq $r.model -and $r.PSObject.Properties.Name -contains 'family') {
            $r | Add-Member -NotePropertyName model -NotePropertyValue $r.family -Force
            $touched = $true
        }
        if ($null -eq $r.variant -and $r.PSObject.Properties.Name -contains 'quant') {
            $r | Add-Member -NotePropertyName variant -NotePropertyValue $r.quant -Force
            $touched = $true
        }
        if ($null -eq $r.series -and $r.model) {
            $s = $r.model
            if ($s -match '^(.+?)-[A-Z]?\d+(\.\d+)?B(-A\d+B)?(-it|-Instruct)?$') { $s = $Matches[1] }
            $r | Add-Member -NotePropertyName series -NotePropertyValue $s -Force
            $touched = $true
        }
        if ($touched) {
            $r.PSObject.Properties.Remove('family') | Out-Null
            $r.PSObject.Properties.Remove('quant')  | Out-Null
            $r | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $jsonFile.FullName
            $migrated++
        }
    }
    if ($migrated -gt 0) {
        Write-Host ("migrated {0} result file(s) to v1 schema" -f $migrated) -ForegroundColor DarkGray
        # Reload the now-migrated results so the rest of the function sees the new shape.
        $results = New-Object System.Collections.ArrayList
        Get-ChildItem $CALIBR_RESULTS_DIR -Filter "*.json" | Sort-Object Name | ForEach-Object {
            $result = Read-ReportResultFile -Path $_.FullName
            $result | Add-Member -NotePropertyName __report_source_path -NotePropertyValue $_.FullName -Force
            $results.Add($result) | Out-Null
        }
    }

    # Report timelines are useful for the current run/debug session, but keeping
    # every historical run telemetry block in the self-contained HTML makes the
    # report and the PowerShell process explode in memory. Keep compact runs only
    # for the latest benchmark session; historical rows remain comparable through
    # their aggregate metrics.
    $latestSession = Get-LatestReportSession -results $results
    if ($ExpectedBenchSessionId -or $ExpectedBenchSessionStartedAt) {
        if (-not $ExpectedBenchSessionId -or -not $ExpectedBenchSessionStartedAt) {
            throw 'explicit report session requires both id and started-at provenance'
        }
        $expectedRows = @($results | Where-Object {
            [string]$_.bench_session_id -eq $ExpectedBenchSessionId -and
            [string]$_.bench_session_started_at -eq $ExpectedBenchSessionStartedAt
        })
        if ($expectedRows.Count -eq 0) {
            throw 'explicit report session has no matching result rows'
        }
        $latestSession = [pscustomobject]@{
            bench_session_id = $ExpectedBenchSessionId
            bench_session_started_at = $ExpectedBenchSessionStartedAt
            rows = $expectedRows
        }
    }
    $latestSessionStarted = $latestSession.bench_session_started_at
    $latestSessionRows = @($latestSession.rows)
    $latestSessionId = $latestSession.bench_session_id
    foreach ($r in $results) {
        $sourcePath = if ($r.PSObject.Properties.Name -contains '__report_source_path') { $r.__report_source_path } else { "" }
        if ($latestSessionStarted -and $sourcePath -and $r.bench_session_started_at -eq $latestSessionStarted) {
            $withRuns = Read-ReportResultFile -Path $sourcePath -IncludeRuns
            if ($withRuns.PSObject.Properties.Name -contains 'runs') {
                $r.runs = @($withRuns.runs)
            }
        }
        if ($r.PSObject.Properties.Name -contains '__report_source_path') {
            $r.PSObject.Properties.Remove('__report_source_path') | Out-Null
        }
    }

    $confirmMib = if ($cfg.wddm_detection -and $cfg.wddm_detection.shared_delta_confirm_mib) {
        [int]$cfg.wddm_detection.shared_delta_confirm_mib
    } else { 500 }

    # TypeScript owns the recommendation decision. PowerShell renders that
    # decision and may emit one eligible config launcher; it does not rank rows.
    $vramTotal = if ($cfg.hardware -and $cfg.hardware.vram_total_mib) { [int]$cfg.hardware.vram_total_mib } else { 0 }
    $vramBudget = if ($cfg.hardware -and $cfg.hardware.vram_budget_mib) { [int]$cfg.hardware.vram_budget_mib } else { 0 }
    $vramDriverUsable = if ($cfg.hardware -and $cfg.hardware.vram_driver_usable_mib) { [int]$cfg.hardware.vram_driver_usable_mib } else { 0 }
    $vramBudgetSource = if ($cfg.hardware -and $cfg.hardware.vram_budget_source) { [string]$cfg.hardware.vram_budget_source } else { "" }
    $sessionMode = if ($null -ne $GuidedWinnerPolicyInput -or $null -ne $GuidedLayer2PolicyInput) { 'guided-inventory' } else { 'latest' }
    try {
        $reportPayload = Invoke-TsReportPayload -results $results -cfg $cfg -vramTotal $vramTotal -vramBudget $vramBudget -vramDriverUsable $vramDriverUsable -vramBudgetSource $vramBudgetSource -sharedConfirmMib $confirmMib -recommendationCategory $RecommendationCategory -evalFloorProfile $EvalFloorProfile -benchSessionId $latestSessionId -benchSessionStartedAt $latestSessionStarted -recommendationSessionMode $sessionMode -guidedWinnerPolicyInput $GuidedWinnerPolicyInput -guidedLayer2PolicyInput $GuidedLayer2PolicyInput
        if (-not $reportPayload) { throw "TypeScript report payload builder unavailable. Run 'npm run build' or reinstall calibr." }
    } catch {
        if ($null -ne $GuidedLayer2PolicyInput) {
            Clear-CanonicalLayer2ReportArtifacts
        }
        throw
    }

    $policyDecision = $reportPayload.policyDecision
    if ($GuidedDecisionOutputPath) {
        $policyJson = $policyDecision | ConvertTo-Json -Depth 20 -Compress
        $decisionPath = Write-GuidedDecisionOutput -Path $GuidedDecisionOutputPath -Json $policyJson
        Write-Host ('Decision output: {0}' -f $decisionPath) -ForegroundColor Green
        return
    }
    $decisionCategory = if ($policyDecision -and $policyDecision.category) {
        [string]$policyDecision.category
    } else {
        $RecommendationCategory
    }
    $decisionEvalFloorProfile = if ($policyDecision -and $policyDecision.constraints -and
        $policyDecision.constraints.evalFloorProfile) {
        [string]$policyDecision.constraints.evalFloorProfile
    } else {
        $EvalFloorProfile
    }
    $winners = @{}
    $balancedFrontier = if ($policyDecision -and
        $policyDecision.PSObject.Properties.Name -contains 'balancedFrontier') {
        @($policyDecision.balancedFrontier)
    } else {
        @()
    }
    $hasMultipleBalancedAlternatives = $balancedFrontier.Count -gt 1
    $isLayer2Decision = $policyDecision -and
        $decisionCategory -eq 'best-balanced-model' -and
        $policyDecision.grouping -eq 'capability-class'
    if ($isLayer2Decision) {
        Write-Layer2ReportSummary -PolicyDecision $policyDecision
    } elseif ($policyDecision -and $policyDecision.status -eq 'winner' -and
        -not $hasMultipleBalancedAlternatives -and $policyDecision.winner.candidate.baseline) {
        $winnerRow = $policyDecision.winner.candidate.baseline
        if ($winnerRow.model_path -and (Test-Path -LiteralPath ([string]$winnerRow.model_path))) {
            $winners[[string]$winnerRow.model] = $winnerRow
            Write-Host ("Recommendation: {0} ({1})" -f $winnerRow.model, $decisionCategory) -ForegroundColor Green
        } else {
            Write-Host ("Recommendation: {0} ({1}); launcher omitted because the measured model file is unavailable" -f $winnerRow.model, $decisionCategory) -ForegroundColor DarkYellow
        }
    } elseif ($hasMultipleBalancedAlternatives) {
        Write-Host ("Balanced alternatives: {0} (no unique launcher)" -f $balancedFrontier.Count) -ForegroundColor DarkYellow
    } elseif ($policyDecision -and $policyDecision.status -eq 'not-evaluated') {
        Write-Host "Recommendation: not evaluated (not requested for this benchmark scope)" -ForegroundColor Cyan
    } else {
        $reason = if ($policyDecision -and $policyDecision.reason) { [string]$policyDecision.reason } else { 'policy_unavailable' }
        Write-Host ("Recommendation: no-winner ({0})" -f $reason) -ForegroundColor DarkYellow
    }
    # Build at most one launcher in memory. It is staged and committed only
    # after both report surfaces are ready.
    $launchName = $null
    $launcherContent = $null
    $launcherEncoding = $null
    $launcherNeedsExecutable = $false
    foreach ($key in $winners.Keys) {
        $w = $winners[$key]
        $base = "recommended"
        # Split extra_args into pairs "--flag value" or bare switches "--flag".
        # Regex grabs a `--name` and optionally its following non-flag value.
        $pairs = [regex]::Matches($w.extra_args, '(--\S+)(?:\s+("[^"]*"|[^-\s]\S*))?') |
                 ForEach-Object { $_.Value.Trim() }
        if ($script:IsWin) {
            $launchName = "$base.bat"
            $lines = @(
                "@echo off"
                "REM Auto-generated by calibr on $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
                "REM Model: $key"
                "REM Bench: prompt=$($w.prompt_tps) t/s, eval=$($w.eval_tps) t/s, VRAM peak=$($w.vram_peak_mib) MiB"
                "REM Test ID: $($w.id)"
                "REM Recommendation: $decisionCategory; eval floor profile: $decisionEvalFloorProfile"
                "REM Policy: canonical TypeScript decision; status=$($policyDecision.status)"
                ""
                "`"$($cfg.llama_server_exe)`" ^"
                "    -m `"$($w.model_path)`" ^"
            )
            if ($w.mmproj_path) { $lines += "    --mmproj `"$($w.mmproj_path)`" ^" }
            foreach ($pair in $pairs) { $lines += "    $pair ^" }
            $lines += "    --metrics"
            $launcherContent = ($lines -join "`r`n") + "`r`n"
            $launcherEncoding = [System.Text.Encoding]::ASCII
        } else {
            $launchName = "$base.sh"
            $lines = @(
                "#!/usr/bin/env bash"
                "# Auto-generated by calibr on $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
                "# Model: $key"
                "# Bench: prompt=$($w.prompt_tps) t/s, eval=$($w.eval_tps) t/s, VRAM peak=$($w.vram_peak_mib) MiB"
                "# Test ID: $($w.id)"
                "# Recommendation: $decisionCategory; eval floor profile: $decisionEvalFloorProfile"
                "# Policy: canonical TypeScript decision; status=$($policyDecision.status)"
                ""
                "exec `"$($cfg.llama_server_exe)`" \"
                "    -m `"$($w.model_path)`" \"
            )
            if ($w.mmproj_path) { $lines += "    --mmproj `"$($w.mmproj_path)`" \" }
            foreach ($pair in $pairs) { $lines += "    $pair \" }
            $lines += "    --metrics"
            # LF endings and no BOM keep the shebang as the first bytes.
            $launcherContent = ($lines -join "`n") + "`n"
            $launcherEncoding = New-Object System.Text.UTF8Encoding($false)
            $launcherNeedsExecutable = $true
        }
    }

    # Build HTML (compact, self-contained)
    $resJson = ConvertTo-ReportInlineJson -Json (ConvertTo-Json -InputObject @($reportPayload.rows) -Depth 10 -Compress)
    $cfgJson = ConvertTo-ReportInlineJson -Json ($reportPayload.cfg | ConvertTo-Json -Depth 10 -Compress)
    $policyJson = ConvertTo-ReportInlineJson -Json ($policyDecision | ConvertTo-Json -Depth 20 -Compress)
    $reportV2Rows = if ($reportPayload.PSObject.Properties.Name -contains 'reportV2Rows') {
        @($reportPayload.reportV2Rows)
    } else {
        @($reportPayload.rows)
    }
    $reportV2PolicyDecision = if ($reportPayload.PSObject.Properties.Name -contains 'reportV2PolicyDecision') {
        $reportPayload.reportV2PolicyDecision
    } else {
        $policyDecision
    }
    $resJsonV2 = ConvertTo-ReportInlineJson -Json (ConvertTo-Json -InputObject $reportV2Rows -Depth 10 -Compress)
    $policyJsonV2 = ConvertTo-ReportInlineJson -Json ($reportV2PolicyDecision | ConvertTo-Json -Depth 20 -Compress)
    $winnerRecords = @($winners.GetEnumerator() | ForEach-Object {
        [ordered]@{ model=$_.Key; winner_id=$_.Value.id; bat=$launchName }
    })
    $winJson = ConvertTo-ReportInlineJson -Json (ConvertTo-Json -InputObject @($winnerRecords) -Depth 5 -Compress)

    $now = (Get-Date).ToString("yyyy-MM-dd HH:mm")
    $templatePath = Join-Path $CALIBR_ROOT "report.template.html"
    if (-not (Test-Path $templatePath)) { throw "Missing report.template.html" }
    $templateV2Path = Join-Path $CALIBR_ROOT "report.v2.template.html"
    if (-not (Test-Path $templateV2Path)) { throw "Missing report.v2.template.html" }
    # -Encoding UTF8 is required: the template contains characters outside
    # ASCII (e.g. the ~ glyph in the headroom annotation). PS 5.1's default
    # is the system code page (Windows-1252 on Italian Windows), which would
    # silently mojibake those bytes on read and then re-encode the garbage
    # as 'valid' UTF-8 on write.
    $html = Get-Content $templatePath -Raw -Encoding UTF8
    $html = $html.Replace("%%NOW%%", $now).Replace("%%DATA%%", $resJson).Replace("%%WINNERS%%", $winJson).Replace("%%CFG%%", $cfgJson).Replace("%%POLICY%%", $policyJson)
    $htmlV2 = Get-Content $templateV2Path -Raw -Encoding UTF8
    $htmlV2 = $htmlV2.Replace("%%NOW%%", $now).Replace("%%DATA%%", $resJsonV2).Replace("%%WINNERS%%", $winJson).Replace("%%CFG%%", $cfgJson).Replace("%%POLICY%%", $policyJsonV2)

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $reportTempPath = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report'
    $reportV2TempPath = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report-v2'
    $recommendationTempPath = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'recommendation'
    $launcherTempPath = if ($launchName) {
        New-ReportPublicationTempPath -Directory $CALIBR_BATS_DIR -Label 'launcher'
    } else { $null }
    try {
        [System.IO.File]::WriteAllText($reportTempPath, $html, $utf8NoBom)
        [System.IO.File]::WriteAllText($reportV2TempPath, $htmlV2, $utf8NoBom)
        [System.IO.File]::WriteAllText($recommendationTempPath, $policyJson, $utf8NoBom)
        if ($launcherTempPath) {
            [System.IO.File]::WriteAllText($launcherTempPath, $launcherContent, $launcherEncoding)
        }

        $publication = Publish-CanonicalReportArtifacts `
            -ReportTempPath $reportTempPath `
            -ReportV2TempPath $reportV2TempPath `
            -RecommendationTempPath $recommendationTempPath `
            -LauncherTempPath $launcherTempPath `
            -LauncherName $launchName
        if ($publication.ArchivePath) {
            Write-Host ("Archived previous report -> {0}" -f $publication.ArchivePath) -ForegroundColor DarkGray
        }
        if ($publication.LauncherName) {
            $canonicalLauncherPath = Join-Path $CALIBR_BATS_DIR $publication.LauncherName
            if ($launcherNeedsExecutable) {
                try { & chmod +x $canonicalLauncherPath 2>$null } catch { }
            }
            Write-Host ("  wrote {0}" -f $publication.LauncherName)
        }
    } finally {
        foreach ($temporary in @($reportTempPath, $reportV2TempPath, $recommendationTempPath, $launcherTempPath)) {
            if ($temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
        }
    }
    Write-Host "Report: $CALIBR_REPORT" -ForegroundColor Green
    Write-Host "Report V2: $CALIBR_REPORT_V2" -ForegroundColor Green
}
