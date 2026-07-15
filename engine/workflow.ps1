# Guided-run workflow orchestration.
#
# The TypeScript CLI invokes `all` once. This module coordinates the internal
# PowerShell stages; those stages remain separate because they own distinct
# artifacts and tests, not because they are separate user journeys.

function Invoke-AllCommand {
    if (-not $GuidedDecisionOutputPath) {
        Clear-CanonicalRecommendation
    }
    Invoke-All
}

function Invoke-All {
    Ensure-WorkflowEngine
    $targetBudget = Get-PlanningTargetBudget -Config (Get-Config)
    $planningPolicy = New-PlanningPolicy `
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

    if ($GuidedDecisionOutputPath -and $planningPolicy.benchmark_scope -ne 'optimize-model') {
        throw '-GuidedDecisionOutputPath is only valid with -BenchmarkScope optimize-model.'
    }

    if ($planningPolicy.benchmark_scope -eq 'optimize-model' -and $FetchCatalog -and
        $DownloadRetention -eq 'cleanup') {
        $script:DownloadRetention = 'keep-all'
        Write-Host '[all] optimize-model keeps the selected catalog model so a unique launcher remains usable.' -ForegroundColor DarkCyan
    }
    if ($planningPolicy.benchmark_scope -eq 'compare-models' -and $FetchCatalog -and
        $DownloadRetention -ne 'keep-all') {
        $script:DownloadRetention = 'keep-all'
        Write-Host '[all] compare-models keeps every screened model available for full validation.' -ForegroundColor DarkCyan
    }

    if (-not $FetchCatalog) {
        $sessionBeforeLocal = [pscustomobject]@{
            id = [string]$script:BENCH_SESSION_ID
            started_at = [string]$script:BENCH_SESSION_STARTED_AT
        }
        if (-not (Invoke-WorkflowBenchCycle -PlanningPolicy $planningPolicy)) {
            return
        }
        $currentSessionId = [string]$script:BENCH_SESSION_ID
        $currentSessionStartedAt = [string]$script:BENCH_SESSION_STARTED_AT
        $sessionChanged = $currentSessionId -and $currentSessionStartedAt -and (
            $currentSessionId -ne $sessionBeforeLocal.id -or $currentSessionStartedAt -ne $sessionBeforeLocal.started_at)
        if (-not $sessionChanged -or -not (Test-WorkflowBenchSessionHasResults -BenchSessionId $currentSessionId -BenchSessionStartedAt $currentSessionStartedAt)) {
            Write-Host "No local benchmark results were produced in this run. Final report skipped." -ForegroundColor Yellow
            return
        }
        Invoke-WorkflowReport -PlanningPolicy $planningPolicy `
            -BenchSessionId $currentSessionId `
            -BenchSessionStartedAt $currentSessionStartedAt `
            -GuidedDecisionOutputPath $GuidedDecisionOutputPath
        return
    }

    $scope = Resolve-WorkflowCatalogScope
    $catalogEntries = @($scope.entries)
    $planningPolicy = $scope.planning_policy
    if ($catalogEntries.Count -eq 0) {
        Write-Host "No catalog entries match the current scope. Nothing to do." -ForegroundColor Yellow
        return
    }

    Ensure-WorkflowScanPath

    Write-Host ""
    Write-Host ("=== guided workflow: {0} catalog model(s), interleaved ===" -f $catalogEntries.Count) -ForegroundColor Cyan

    # Catalog-download mode benchmarks exactly the resolved catalog scope. The
    # scan folder is only a download cache: Invoke-CatalogWorkflow reuses a model
    # already present there and fetches the rest from Hugging Face, benching each
    # entry on its own. Models in the folder that are outside the scope are not
    # benchmarked - that is what "local folder" mode (the -not $FetchCatalog
    # branch above) is for.
    $sessionBeforeCatalog = [pscustomobject]@{
        id = [string]$script:BENCH_SESSION_ID
        started_at = [string]$script:BENCH_SESSION_STARTED_AT
    }
    Invoke-CatalogWorkflow -CatalogEntries $catalogEntries -PlanningPolicy $planningPolicy
    $currentSessionId = [string]$script:BENCH_SESSION_ID
    $currentSessionStartedAt = [string]$script:BENCH_SESSION_STARTED_AT
    $sessionChanged = $currentSessionId -and $currentSessionStartedAt -and (
        $currentSessionId -ne $sessionBeforeCatalog.id -or $currentSessionStartedAt -ne $sessionBeforeCatalog.started_at)
    if (-not $sessionChanged -or -not (Test-WorkflowBenchSessionHasResults -BenchSessionId $currentSessionId -BenchSessionStartedAt $currentSessionStartedAt)) {
        Write-Host "No catalog benchmark results were produced in this run. Final report skipped." -ForegroundColor Yellow
        return
    }

    if ($planningPolicy.benchmark_scope -ne 'compare-models') {
        Write-Host ""
        Write-Host "--- final report ---" -ForegroundColor DarkCyan
    }
    Invoke-WorkflowReport -PlanningPolicy $planningPolicy `
        -BenchSessionId $currentSessionId `
        -BenchSessionStartedAt $currentSessionStartedAt `
        -GuidedDecisionOutputPath $GuidedDecisionOutputPath
}

function Invoke-WorkflowReport {
    param(
        [hashtable]$PlanningPolicy,
        [Parameter(Mandatory)][string]$BenchSessionId,
        [Parameter(Mandatory)][string]$BenchSessionStartedAt,
        [string]$GuidedDecisionOutputPath = ''
    )
    if ($PlanningPolicy -and $PlanningPolicy.benchmark_scope -eq 'compare-models') {
        Write-Host '[all] compare-models initial check complete; Guided Run will publish the final report after every shortlisted model is validated.' -ForegroundColor DarkCyan
        return
    }
    if ($PlanningPolicy -and $PlanningPolicy.benchmark_scope -eq 'optimize-model') {
        $guidedInput = Get-OptimizeModelGuidedWinnerPolicyInput -ExpectedBenchSessionId $BenchSessionId
        Invoke-Report -GuidedWinnerPolicyInput $guidedInput `
            -ExpectedBenchSessionId $BenchSessionId `
            -ExpectedBenchSessionStartedAt $BenchSessionStartedAt `
            -GuidedDecisionOutputPath $GuidedDecisionOutputPath
        return
    }
    Invoke-Report `
        -ExpectedBenchSessionId $BenchSessionId `
        -ExpectedBenchSessionStartedAt $BenchSessionStartedAt
}

function Test-WorkflowBenchSessionHasResults {
    param(
        [Parameter(Mandatory)][string]$BenchSessionId,
        [Parameter(Mandatory)][string]$BenchSessionStartedAt
    )
    if (-not $BenchSessionId -or -not $BenchSessionStartedAt -or
        -not (Test-Path -LiteralPath $CALIBR_RESULTS_DIR -PathType Container)) {
        return $false
    }

    foreach ($file in @(Get-ChildItem -LiteralPath $CALIBR_RESULTS_DIR -Filter '*.json' -File -ErrorAction SilentlyContinue)) {
        try {
            $result = Get-Content -LiteralPath $file.FullName -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            if ([string]$result.bench_session_id -eq $BenchSessionId -and
                [string]$result.bench_session_started_at -eq $BenchSessionStartedAt) {
                return $true
            }
        } catch {
            Write-Host ("[all] ignoring unreadable result while checking current catalog session: {0}" -f $file.Name) -ForegroundColor DarkYellow
        }
    }
    return $false
}

function Ensure-WorkflowEngine {
    $config = Get-Config
    if (-not (Test-ConfigNeedsInit -cfg $config)) {
        return
    }

    Write-Host "[all] setup incomplete - running setup first..." -ForegroundColor Cyan
    $savedNonInteractive = $script:NonInteractive
    $savedForce = $script:Force
    $script:NonInteractive = $true
    $script:Force = $false

    try {
        Invoke-Init
    } catch {
        Write-Host ("[all] setup failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
    } finally {
        $script:NonInteractive = $savedNonInteractive
        $script:Force = $savedForce
    }

    $config = Get-Config
    if (-not $config.llama_server_exe -or -not (Test-Path $config.llama_server_exe)) {
        throw "llama-server$script:ExeExt could not be configured. Use guided run to download or select llama.cpp, or run the raw init command with -AutoFetchLlama/-LlamaServer."
    }

    Write-Host ("[all] setup done. llama_server_exe = {0}" -f $config.llama_server_exe) -ForegroundColor Green
}

function Invoke-WorkflowBenchCycle {
    param([hashtable]$PlanningPolicy)
    Invoke-Discover
    if ((Get-WorkflowJsonArrayCount -Path $CALIBR_CATALOG) -eq 0) {
        Write-Host "No local GGUF models found in scan_paths. Nothing to benchmark." -ForegroundColor Yellow
        return $false
    }
    Invoke-Plan -PlanningPolicy $PlanningPolicy
    if ((Get-WorkflowJsonArrayCount -Path $CALIBR_PLAN) -eq 0) {
        Write-Host "Planning produced no runnable configs. Nothing to benchmark." -ForegroundColor Yellow
        return $false
    }
    Invoke-Bench
    $diagnosticIds = if ($PlanningPolicy.benchmark_scope -eq 'optimize-model') {
        @()
    } else {
        @(Add-MoeWorkloadDiagnostics -PlanningPolicy $PlanningPolicy)
    }
    if ($diagnosticIds.Count -gt 0) {
        Invoke-BenchScopedToPlanIds -PlanIds $diagnosticIds
    }
    return $true
}

function Invoke-BenchScopedToPlanIds {
    param([string[]]$PlanIds)
    $ids = @($PlanIds | Where-Object { $_ } | ForEach-Object { [string]$_ })
    if ($ids.Count -eq 0) { return }

    $previous = Get-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue
    $previousValue = if ($previous) { @($previous.Value) } else { $null }
    $script:CALIBR_BENCH_INCLUDE_IDS = $ids
    try {
        Invoke-Bench
    } finally {
        if ($previous) {
            $script:CALIBR_BENCH_INCLUDE_IDS = $previousValue
        } else {
            Remove-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue
        }
    }
}

function Get-WorkflowJsonArrayCount {
    param([string]$Path)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return 0 }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw
        if (-not $raw -or -not $raw.Trim()) { return 0 }
        $json = $raw | ConvertFrom-Json
        if ($null -eq $json) { return 0 }
        return @($json).Count
    } catch {
        return 0
    }
}

function Add-MoeWorkloadDiagnostics {
    param([hashtable]$PlanningPolicy)

    if ($PlanningPolicy.benchmark_scope -eq 'optimize-model') { return @() }
    $mode = if ($PlanningPolicy.workload_sweep) { [string]$PlanningPolicy.workload_sweep } else { 'baseline' }
    if ($mode -eq 'baseline' -or -not (Test-Path $CALIBR_PLAN)) { return @() }

    $cfg = Get-Config
    $plan = @(Get-Content $CALIBR_PLAN -Raw | ConvertFrom-Json | ForEach-Object { $_ })
    $existingIds = @{}
    foreach ($item in $plan) { $existingIds[[string]$item.id] = $true }
    $added = @()

    $groups = @($plan | Where-Object {
        $_.sweep -eq 'moe-cpu' -and
        (
            ($_.row_role -and [string]$_.row_role -eq 'candidate') -or
            ((-not $_.row_role) -and -not $_.control_kind -and ((-not $_.workload_kind) -or $_.workload_kind -eq 'baseline'))
        )
    } | Group-Object model_path)

    foreach ($group in $groups) {
        $measured = @()
        foreach ($item in @($group.Group)) {
            $resultPath = Join-Path $CALIBR_RESULTS_DIR "$($item.id).json"
            if (-not (Test-Path $resultPath)) { continue }
            $result = Get-Content $resultPath -Raw | ConvertFrom-Json
            if ($result.ok -and [double]$result.eval_tps -gt 0) {
                $measured += [pscustomobject]@{ item = $item; result = $result }
            }
        }
        if ($measured.Count -eq 0) { continue }

        # Diagnostics follow the empirically fastest baseline run config. This
        # keeps the second pass bounded while testing the configuration users
        # would actually launch, instead of multiplying every MoE candidate by
        # every prefill/KV target.
        $anchor = @($measured | Sort-Object `
            @{ Expression = { [double]$_.result.eval_tps }; Descending = $true }, `
            @{ Expression = { [double]$_.result.prompt_tps }; Descending = $true } |
            Select-Object -First 1)[0]
        $source = $anchor.item
        $ctx = if ([string]$source.extra_args -match '--ctx-size\s+(\d+)') {
            [int]$Matches[1]
        } elseif ($cfg.planning.moe_planning.context_size) {
            [int]$cfg.planning.moe_planning.context_size
        } else { 16384 }

        foreach ($profile in @(Get-WorkloadProfilesForContext -ContextSize $ctx -Config $cfg -Mode $mode)) {
            $target = if ($profile.kind -eq 'prefill') { [int]$profile.prefill_tokens } else { [int]$profile.kv_fill_tokens }
            $suffix = if ($profile.kind -eq 'prefill') { "prefill_$target" } else { "kvfill_$target" }
            $id = "$($source.id)__$suffix"
            if ($existingIds.ContainsKey($id)) { continue }

            $clone = [ordered]@{}
            foreach ($property in $source.PSObject.Properties) {
                $clone[$property.Name] = $property.Value
            }
            $clone.id = $id
            $clone.label = "$($source.label) [$($profile.kind)=$target]"
            $clone.workload_kind = $profile.kind
            $clone.workload_id = if ($profile.kind -eq 'prefill') { "prefill:$target" } else { "kv-fill:$target" }
            $clone.row_role = 'diagnostic'
            $clone.prefill_target_tokens = [int]$profile.prefill_tokens
            $clone.kv_fill_target_tokens = [int]$profile.kv_fill_tokens
            $clone.diagnostic_source_id = $source.id
            $added += [pscustomobject]$clone
            $existingIds[$id] = $true
        }
    }

    if ($added.Count -eq 0) { return @() }
    $combinedPlan = @($plan) + @($added)
    ConvertTo-Json -InputObject @($combinedPlan) -Depth 10 | Out-File -Encoding utf8 $CALIBR_PLAN
    Write-Host ("[plan] added {0} MoE workload diagnostics from empirical speed winner(s)" -f $added.Count) -ForegroundColor Cyan
    return @($added | ForEach-Object { [string]$_.id })
}

function Resolve-WorkflowCatalogScope {
    $presetObject = $null
    if ($Preset) {
        $presetObject = Get-Preset -Name $Preset
        if ($null -eq $presetObject) {
            $knownPresets = ((Get-PresetCatalog).Keys | Sort-Object) -join ', '
            throw "Preset '$Preset' not found. Known: $knownPresets"
        }
    }

    $contextSizes = ConvertTo-ContextSizeList -Value $ContextSizes
    if ($contextSizes.Count -eq 0 -and $presetObject -and $presetObject.context_sizes) {
        $contextSizes = @($presetObject.context_sizes | ForEach-Object { [int]$_ })
    }
    $maxContext = if ($presetObject -and $null -ne $presetObject.max_ctx) { [int]$presetObject.max_ctx } else { 0 }
    $targetBudget = Get-PlanningTargetBudget -Config (Get-Config)
    $policy = New-PlanningPolicy `
        -MaxContext $maxContext `
        -ContextSizes $contextSizes `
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
    $entries = @(Select-ModelCatalog -Catalog (Get-ModelCatalog) -Preset $presetObject -CatalogId $CatalogId -ModelRegex $Model)
    if ($policy.benchmark_scope -eq 'optimize-model') {
        $paths = @($entries | ForEach-Object { [string]$_.hf_file } | Where-Object { $_ } | Sort-Object -Unique)
        if ($paths.Count -ne 1) {
            throw ("optimize-model requires exactly one catalog model path/variant; resolved {0}" -f $paths.Count)
        }
    }

    if ($Preset) {
        $maxContextLabel = if ($maxContext -gt 0) { $maxContext } else { '(no cap)' }
        Write-Host ("[all] preset '{0}': {1} entries, max_ctx={2}" -f $Preset, $entries.Count, $maxContextLabel) -ForegroundColor Cyan
    }

    return @{
        entries = $entries
        planning_policy = $policy
    }
}

function Ensure-WorkflowScanPath {
    $config = Get-Config
    $hasConfiguredPath = $config.scan_paths -and $config.scan_paths.Count -gt 0
    $hasCommandPath = $script:ScanPath -and $script:ScanPath.Count -gt 0
    if ($hasConfiguredPath -or $hasCommandPath) {
        return
    }

    $downloadPath = if ($Destination) { $Destination } else { $CALIBR_DOWNLOADED_MODELS_DIR }
    $script:ScanPath = @($downloadPath)
    Write-Host "[all] No model folder configured. Will use $downloadPath." -ForegroundColor Cyan
}

function Invoke-CatalogWorkflow {
    param(
        [object[]]$CatalogEntries,
        [hashtable]$PlanningPolicy
    )

    # The lean intake path reads only the scope models (no per-entry rescan of
    # the whole folder). Node build required - no PowerShell fallback, so a
    # missing build or a Node failure surfaces instead of being masked.
    $intakeScript = Resolve-TsModelIntakeScript
    if (-not $intakeScript) {
        throw "Node intake build not found. Run 'npm run build' in cli/ (expected dist/engine/catalog/modelIntakeCli.js)."
    }
    $root = Get-DownloadRoot -cfg (Get-Config)
    $plan = Invoke-TsCatalogPlan -Entries $CatalogEntries -DestRoot $root -Script $intakeScript
    if ($plan) {
        Write-Host ""
        Write-Host ("=== intake pre-pass: {0} model(s), {1} to download (~{2}) ===" -f `
            $plan.total, $plan.toDownload, (Format-HumanSize ([long]$plan.transferBytes))) -ForegroundColor Cyan
        # Flag present-but-mismatched files (local size != catalog) up front
        # instead of silently re-downloading/overwriting them.
        foreach ($item in @($plan.items)) {
            if ($item -and $item.reason -and ([string]$item.reason).StartsWith('size mismatch')) {
                Write-Host ("  [warn] {0}: local file does not match the catalog signature ({1}); it will be re-downloaded" -f $item.id, $item.reason) -ForegroundColor Yellow
            }
        }
    }

    $savedCatalogId = $script:CatalogId
    $savedModel = $script:Model

    try {
        for ($index = 0; $index -lt $CatalogEntries.Count; $index++) {
            Invoke-CatalogEntry `
                -Entry $CatalogEntries[$index] `
                -Number ($index + 1) `
                -Total $CatalogEntries.Count `
                -PlanningPolicy $PlanningPolicy `
                -IntakeScript $intakeScript
        }
    } finally {
        $script:CatalogId = $savedCatalogId
        $script:Model = $savedModel
    }
}

function Invoke-CatalogEntry {
    param(
        [object]$Entry,
        [int]$Number,
        [int]$Total,
        [hashtable]$PlanningPolicy,
        [string]$IntakeScript = ""
    )

    $outerCatalogId = $script:CatalogId
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    Write-Host ""
    Write-Host ("[sample {0}/{1}] {2}" -f $Number, $Total, $Entry.id)
    Write-Host ("--- model {0}/{1}: {2} ({3}) ---" -f $Number, $Total, $Entry.id, $Entry.model) -ForegroundColor Cyan

    $root = Get-DownloadRoot -cfg (Get-Config)
    # Fetch the paired mmproj first (via the Node downloader) so the intake's
    # metadata picks it up; the main model is fetched by the intake itself.
    if ($Entry.mmproj_file) {
        $mmDest = Join-Path (Join-Path $root $Entry.target_dir) $Entry.mmproj_file
        Invoke-HFDownload -Repo $Entry.hf_repo -File $Entry.mmproj_file -DestPath $mmDest | Out-Null
    }
    $result = Invoke-TsCatalogIntake -Entry $Entry -DestRoot $root -Script $IntakeScript
    if ($null -eq $result) { throw "intake produced no result for $($Entry.id)" }
    if (-not $result.ok) {
        Write-Host ("  [intake] skipped {0}: {1}" -f $Entry.id, $result.error) -ForegroundColor Yellow
        $script:CatalogId = $outerCatalogId
        $timer.Stop()
        return
    }
    # catalog.json is a runtime artifact; in catalog mode it holds just this
    # model so Invoke-Plan plans only it (no full-folder re-plan).
    ConvertTo-Json -InputObject @($result.metadata) -Depth 8 | Out-File -Encoding utf8 $CALIBR_CATALOG
    if ($result.downloaded) {
        $mmPath = if ($result.metadata.mmproj) { [string]$result.metadata.mmproj } else { "" }
        Add-DownloadManifestEntry -CatalogId $Entry.id -Model ([string]$result.metadata.model) `
            -ModelPath ([string]$result.metadata.path) -MmprojPath $mmPath -SizeBytes ([long]$result.metadata.size_bytes)
    }

    # Plan the whole catalog.json (this one model in the lean path) - clear any
    # leftover model filter from a previous entry, or Invoke-Plan filters it out
    # (plan.ps1: `if ($Model -and $m.model -notmatch $Model)`) and yields 0 configs.
    $script:Model = ""
    Invoke-Plan -PlanningPolicy $PlanningPolicy
    $script:Model = $Entry.model
    Invoke-Bench
    $diagnosticIds = if ($PlanningPolicy.benchmark_scope -eq 'optimize-model') {
        @()
    } else {
        @(Add-MoeWorkloadDiagnostics -PlanningPolicy $PlanningPolicy)
    }
    if ($diagnosticIds.Count -gt 0) {
        Invoke-BenchScopedToPlanIds -PlanIds $diagnosticIds
    }

    $script:CatalogId = $outerCatalogId
    $timer.Stop()
    Write-Host ("[sample-done {0}/{1}] {2} elapsed_ms={3}" -f $Number, $Total, $Entry.id, $timer.ElapsedMilliseconds)
}
