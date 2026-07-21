# Unit tests for guided workflow orchestration.
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\calibr.ps1"

Describe "Workflow catalog scope" {
    It "returns entries and planner policy without script-scoped preset state" {
        function Get-ModelCatalog {
            return @([pscustomobject]@{ id = "model-a"; model = "Model A" })
        }

        $script:Preset = ""
        $script:CatalogId = ""
        $script:Model = ""
        $script:ContextSizes = "16384,32768"

        $scope = Resolve-WorkflowCatalogScope

        Assert-Equal 1 $scope.entries.Count
        Assert-Equal 0 $scope.planning_policy.max_context
        Assert-Equal 2 $scope.planning_policy.context_sizes.Count
    }
}

Describe "Workflow benchmark scope by source" {
    # NOTE: the stub functions below are defined INSIDE each It block on purpose.
    # PowerShell resolves command names through the dynamic call stack, so a stub
    # defined here shadows the real workflow stage when Invoke-All calls it. If
    # the stubs were hoisted into a helper function they would fall out of scope
    # and Invoke-All would run the real bench/catalog workflow against the live
    # config - i.e. actually benchmark the user's models. Keep them inline.

    It "catalog-download mode benchmarks only the catalog scope, not the whole scan folder" {
        $script:benchCycleCalled = $false
        $script:catalogWorkflowCalled = $false
        function Ensure-WorkflowEngine {}
        function Ensure-WorkflowScanPath {}
        function Invoke-Report {}
        function Invoke-WorkflowBenchCycle { $script:benchCycleCalled = $true }
        function Invoke-CatalogWorkflow { $script:catalogWorkflowCalled = $true }
        function Resolve-WorkflowCatalogScope {
            return @{
                entries = @([pscustomobject]@{ id = "entry-a"; model = "Model A" })
                planning_policy = (New-PlanningPolicy)
            }
        }
        $script:CatalogId = ""; $script:Model = ""; $script:Preset = ""
        $script:ContextSizes = ""; $script:WorkloadSweep = "baseline"
        $script:FetchCatalog = $true

        Invoke-All

        # The scan folder is a cache here: no full-folder bench cycle, only the
        # scoped catalog workflow runs.
        Assert-Equal $false $script:benchCycleCalled
        Assert-Equal $true $script:catalogWorkflowCalled
    }

    It "local-folder mode benchmarks everything discovered in the scan folder" {
        $script:benchCycleCalled = $false
        $script:catalogWorkflowCalled = $false
        function Ensure-WorkflowEngine {}
        function Invoke-Report {}
        function Invoke-WorkflowBenchCycle { $script:benchCycleCalled = $true }
        function Invoke-CatalogWorkflow { $script:catalogWorkflowCalled = $true }
        $script:CatalogId = ""; $script:Model = ""; $script:Preset = ""
        $script:ContextSizes = ""; $script:WorkloadSweep = "baseline"
        $script:FetchCatalog = $false

        Invoke-All

        Assert-Equal $true $script:benchCycleCalled
        Assert-Equal $false $script:catalogWorkflowCalled
    }
}
Describe "Workflow catalog report provenance" {
    It "skips the final report when catalog intake produces no new benchmark session" {
        $oldSession = Get-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue
        $oldStarted = Get-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue
        $script:reportCalled = $false
        function Ensure-WorkflowEngine {}
        function Ensure-WorkflowScanPath {}
        function Invoke-CatalogWorkflow {}
        function Invoke-WorkflowReport { $script:reportCalled = $true }
        function Resolve-WorkflowCatalogScope {
            return @{
                entries = @([pscustomobject]@{ id = 'entry-a'; model = 'Model A' })
                planning_policy = (New-PlanningPolicy)
            }
        }
        try {
            $script:BENCH_SESSION_ID = 'historical-session'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-14T10:00:00.000Z'
            $script:FetchCatalog = $true
            $script:ContextSizes = ''
            $script:WorkloadSweep = 'baseline'

            Invoke-All

            Assert-Equal $false $script:reportCalled
        } finally {
            if ($oldSession) { $script:BENCH_SESSION_ID = $oldSession.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue }
            if ($oldStarted) { $script:BENCH_SESSION_STARTED_AT = $oldStarted.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue }
        }
    }

    It "publishes the final report only when a current-session result exists" {
        $oldResults = $script:CALIBR_RESULTS_DIR
        $oldSession = Get-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue
        $oldStarted = Get-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue
        $tmpResults = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-workflow-session-{0}" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_RESULTS_DIR = $tmpResults
        $script:reportCalled = $false
        $script:capturedReportSession = $null
        function Ensure-WorkflowEngine {}
        function Ensure-WorkflowScanPath {}
        function Invoke-CatalogWorkflow {
            $script:BENCH_SESSION_ID = 'current-session'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-15T10:00:00.000Z'
            [ordered]@{
                id = 'result-a'
                bench_session_id = $script:BENCH_SESSION_ID
                bench_session_started_at = $script:BENCH_SESSION_STARTED_AT
            } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $script:CALIBR_RESULTS_DIR 'result-a.json') -Encoding UTF8
        }
        function Invoke-WorkflowReport {
            param($PlanningPolicy, $BenchSessionId, $BenchSessionStartedAt)
            $script:reportCalled = $true
            $script:capturedReportSession = "$BenchSessionId|$BenchSessionStartedAt"
        }
        function Resolve-WorkflowCatalogScope {
            return @{
                entries = @([pscustomobject]@{ id = 'entry-a'; model = 'Model A' })
                planning_policy = (New-PlanningPolicy)
            }
        }
        try {
            New-Item -ItemType Directory -Path $tmpResults -Force | Out-Null
            [ordered]@{
                id = 'historical'
                bench_session_id = 'historical-session'
                bench_session_started_at = '2026-07-14T10:00:00.000Z'
            } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $tmpResults 'historical.json') -Encoding UTF8
            $script:BENCH_SESSION_ID = 'historical-session'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-14T10:00:00.000Z'
            $script:FetchCatalog = $true
            $script:ContextSizes = ''
            $script:WorkloadSweep = 'baseline'

            Invoke-All

            Assert-Equal $true $script:reportCalled
            Assert-Equal 'current-session|2026-07-15T10:00:00.000Z' $script:capturedReportSession
        } finally {
            $script:CALIBR_RESULTS_DIR = $oldResults
            if ($oldSession) { $script:BENCH_SESSION_ID = $oldSession.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue }
            if ($oldStarted) { $script:BENCH_SESSION_STARTED_AT = $oldStarted.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue }
            Remove-Item -LiteralPath $tmpResults -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Workflow local report provenance" {
    It "skips the final report when a local bench cycle creates no new result session" {
        $oldSession = Get-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue
        $oldStarted = Get-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue
        $script:reportCalled = $false
        function Ensure-WorkflowEngine {}
        function Invoke-WorkflowBenchCycle { return $true }
        function Invoke-WorkflowReport { $script:reportCalled = $true }
        try {
            $script:BENCH_SESSION_ID = 'historical-session'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-14T10:00:00.000Z'
            $script:FetchCatalog = $false
            $script:ContextSizes = ''
            $script:WorkloadSweep = 'baseline'

            Invoke-All

            Assert-Equal $false $script:reportCalled
        } finally {
            if ($oldSession) { $script:BENCH_SESSION_ID = $oldSession.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue }
            if ($oldStarted) { $script:BENCH_SESSION_STARTED_AT = $oldStarted.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue }
        }
    }

    It "publishes the final report only when the local cycle writes a current-session result" {
        $oldResults = $script:CALIBR_RESULTS_DIR
        $oldSession = Get-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue
        $oldStarted = Get-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue
        $tmpResults = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-local-session-{0}" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_RESULTS_DIR = $tmpResults
        $script:reportCalled = $false
        $script:capturedReportSession = $null
        function Ensure-WorkflowEngine {}
        function Invoke-WorkflowBenchCycle {
            $script:BENCH_SESSION_ID = 'current-local-session'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-15T11:00:00.000Z'
            [ordered]@{
                id = 'local-result'
                bench_session_id = $script:BENCH_SESSION_ID
                bench_session_started_at = $script:BENCH_SESSION_STARTED_AT
            } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $script:CALIBR_RESULTS_DIR 'local-result.json') -Encoding UTF8
            return $true
        }
        function Invoke-WorkflowReport {
            param($PlanningPolicy, $BenchSessionId, $BenchSessionStartedAt)
            $script:reportCalled = $true
            $script:capturedReportSession = "$BenchSessionId|$BenchSessionStartedAt"
        }
        try {
            New-Item -ItemType Directory -Path $tmpResults -Force | Out-Null
            [ordered]@{
                id = 'historical'
                bench_session_id = 'historical-session'
                bench_session_started_at = '2026-07-14T10:00:00.000Z'
            } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $tmpResults 'historical.json') -Encoding UTF8
            $script:BENCH_SESSION_ID = 'historical-session'
            $script:BENCH_SESSION_STARTED_AT = '2026-07-14T10:00:00.000Z'
            $script:FetchCatalog = $false
            $script:ContextSizes = ''
            $script:WorkloadSweep = 'baseline'

            Invoke-All

            Assert-Equal $true $script:reportCalled
            Assert-Equal 'current-local-session|2026-07-15T11:00:00.000Z' $script:capturedReportSession
        } finally {
            $script:CALIBR_RESULTS_DIR = $oldResults
            if ($oldSession) { $script:BENCH_SESSION_ID = $oldSession.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_ID -ErrorAction SilentlyContinue }
            if ($oldStarted) { $script:BENCH_SESSION_STARTED_AT = $oldStarted.Value }
            else { Remove-Variable -Scope Script -Name BENCH_SESSION_STARTED_AT -ErrorAction SilentlyContinue }
            Remove-Item -LiteralPath $tmpResults -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}


Describe "Workflow empty local-folder handling" {
    It "bench cycle exits cleanly before plan/bench/report when discover finds no models" {
        $origCatalog = $script:CALIBR_CATALOG
        $origPlan = $script:CALIBR_PLAN
        $tmpCatalog = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-empty-catalog-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $tmpPlan = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-empty-plan-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_CATALOG = $tmpCatalog
        $script:CALIBR_PLAN = $tmpPlan
        $script:planCalled = $false
        $script:benchCalled = $false
        function Invoke-Discover { "[]" | Out-File -Encoding utf8 $script:CALIBR_CATALOG }
        function Invoke-Plan { $script:planCalled = $true }
        function Invoke-Bench { $script:benchCalled = $true }
        try {
            $ran = Invoke-WorkflowBenchCycle -PlanningPolicy (New-PlanningPolicy)
            Assert-Equal $false $ran
            Assert-Equal $false $script:planCalled
            Assert-Equal $false $script:benchCalled
        } finally {
            $script:CALIBR_CATALOG = $origCatalog
            $script:CALIBR_PLAN = $origPlan
            Remove-Item -LiteralPath $tmpCatalog,$tmpPlan -Force -ErrorAction SilentlyContinue
        }
    }

    It "bench cycle exits cleanly before bench/report when planning yields no configs" {
        $origCatalog = $script:CALIBR_CATALOG
        $origPlan = $script:CALIBR_PLAN
        $tmpCatalog = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-one-catalog-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $tmpPlan = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-empty-plan-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_CATALOG = $tmpCatalog
        $script:CALIBR_PLAN = $tmpPlan
        $script:benchCalled = $false
        function Invoke-Discover { '[{"model":"M"}]' | Out-File -Encoding utf8 $script:CALIBR_CATALOG }
        function Invoke-Plan { "[]" | Out-File -Encoding utf8 $script:CALIBR_PLAN }
        function Invoke-Bench { $script:benchCalled = $true }
        try {
            $ran = Invoke-WorkflowBenchCycle -PlanningPolicy (New-PlanningPolicy)
            Assert-Equal $false $ran
            Assert-Equal $false $script:benchCalled
        } finally {
            $script:CALIBR_CATALOG = $origCatalog
            $script:CALIBR_PLAN = $origPlan
            Remove-Item -LiteralPath $tmpCatalog,$tmpPlan -Force -ErrorAction SilentlyContinue
        }
    }

    It "local all skips report when the bench cycle has nothing to run" {
        $script:reportCalled = $false
        function Ensure-WorkflowEngine {}
        function Invoke-WorkflowBenchCycle { return $false }
        function Invoke-Report { $script:reportCalled = $true }
        $script:FetchCatalog = $false
        $script:ContextSizes = ""
        $script:WorkloadSweep = "baseline"

        Invoke-All

        Assert-Equal $false $script:reportCalled
    }
}

Describe "Workflow dynamic diagnostic scope" {
    It "runs the diagnostic pass only for newly added MoE workload ids" {
        $origCatalog = $script:CALIBR_CATALOG
        $origPlan = $script:CALIBR_PLAN
        $origInclude = Get-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue
        $tmpCatalog = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-diagnostic-catalog-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $tmpPlan = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-diagnostic-plan-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_CATALOG = $tmpCatalog
        $script:CALIBR_PLAN = $tmpPlan
        $script:benchScopes = @()
        function Invoke-Discover { '[{"model":"M"}]' | Out-File -Encoding utf8 $script:CALIBR_CATALOG }
        function Invoke-Plan { '[{"id":"base_a","model":"M"}]' | Out-File -Encoding utf8 $script:CALIBR_PLAN }
        function Invoke-Bench {
            $scope = @()
            $include = Get-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue
            if ($include) { $scope = @($include.Value) }
            $script:benchScopes += ,@($scope)
        }
        function Add-MoeWorkloadDiagnostics { return @("diag_a", "diag_b") }
        try {
            $ran = Invoke-WorkflowBenchCycle -PlanningPolicy (New-PlanningPolicy)
            Assert-Equal $true $ran
            Assert-Equal 2 $script:benchScopes.Count
            Assert-Equal 0 $script:benchScopes[0].Count
            Assert-Equal 2 $script:benchScopes[1].Count
            Assert-Equal "diag_a" $script:benchScopes[1][0]
            Assert-Equal "diag_b" $script:benchScopes[1][1]
            Assert-Equal $null (Get-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue)
        } finally {
            $script:CALIBR_CATALOG = $origCatalog
            $script:CALIBR_PLAN = $origPlan
            if ($origInclude) {
                $script:CALIBR_BENCH_INCLUDE_IDS = $origInclude.Value
            } else {
                Remove-Variable -Scope Script -Name CALIBR_BENCH_INCLUDE_IDS -ErrorAction SilentlyContinue
            }
            Remove-Item -LiteralPath $tmpCatalog,$tmpPlan -Force -ErrorAction SilentlyContinue
        }
    }

    It "preserves run config linkage on dynamic MoE workload clones" {
        $origPlan = $script:CALIBR_PLAN
        $origResults = $script:CALIBR_RESULTS_DIR
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-workload-link-{0}" -f [guid]::NewGuid().ToString('N'))
        $tmpPlan = Join-Path $tmp "plan.json"
        $tmpResults = Join-Path $tmp "results"
        New-Item -ItemType Directory -Path $tmpResults -Force | Out-Null
        $script:CALIBR_PLAN = $tmpPlan
        $script:CALIBR_RESULTS_DIR = $tmpResults

        $source = [pscustomobject]@{
            id = "Gemma_Q4__ncpumoe_25"
            run_config_id = "Gemma_Q4__ncpumoe_25"
            workload_id = "baseline"
            model = "Gemma"; variant = "Q4"; model_path = "gemma.gguf"
            sweep = "moe-cpu"; row_role = "candidate"; workload_kind = "baseline"
            label = "Gemma Q4 @ ncpumoe=25"
            extra_args = "--ctx-size 8192 --n-cpu-moe 25"
            prefill_target_tokens = 0; kv_fill_target_tokens = 0
        }
        ConvertTo-Json -InputObject @($source) -Depth 10 | Out-File -Encoding utf8 $tmpPlan
        @{ id = $source.id; ok = $true; eval_tps = 12.5 } |
            ConvertTo-Json -Depth 10 |
            Out-File -Encoding utf8 (Join-Path $tmpResults "$($source.id).json")

        function Get-Config {
            return @{
                bench = @{ n_predict = 128 }
                planning = @{
                    workload_sweeps = @{
                        prefill_micro_tokens = @(2048)
                        context_reserve_tokens = 512
                    }
                }
            }
        }

        try {
            $added = @(Add-MoeWorkloadDiagnostics -PlanningPolicy @{ workload_sweep = "prefill" })
            Assert-Equal 1 $added.Count
            $plan = @(Get-Content $tmpPlan -Raw | ConvertFrom-Json | ForEach-Object { $_ })
            $diagnostic = @($plan | Where-Object { $_.workload_kind -eq "prefill" })[0]
            Assert-Equal $source.run_config_id $diagnostic.run_config_id
            Assert-Equal "prefill:2048" $diagnostic.workload_id
            Assert-Equal $source.id $diagnostic.diagnostic_source_id
        } finally {
            $script:CALIBR_PLAN = $origPlan
            $script:CALIBR_RESULTS_DIR = $origResults
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Workflow optimize-model report handoff" {
    It "defers compare-models shallow report publication to the outer campaign" {
        $script:reportCalled = $false
        function Invoke-Report { $script:reportCalled = $true }

        Invoke-WorkflowReport `
            -PlanningPolicy @{ benchmark_scope = 'compare-models' } `
            -BenchSessionId 'shallow-session' `
            -BenchSessionStartedAt '2026-07-15T12:00:00.000Z'

        Assert-Equal $false $script:reportCalled
    }

    It "passes the session-scoped guided policy input to report" {
        $script:capturedGuidedInput = $null
        $script:capturedReportSession = $null
        $script:BENCH_SESSION_ID = 'session-1'
        $script:BENCH_SESSION_STARTED_AT = '2026-07-14T10:00:00.000Z'
        function Get-OptimizeModelGuidedWinnerPolicyInput {
            param([string]$ExpectedBenchSessionId)
            return @{ category = 'right-sized'; session = $ExpectedBenchSessionId }
        }
        function Invoke-Report {
            param($GuidedWinnerPolicyInput, $ExpectedBenchSessionId, $ExpectedBenchSessionStartedAt)
            $script:capturedGuidedInput = $GuidedWinnerPolicyInput
            $script:capturedReportSession = "$ExpectedBenchSessionId|$ExpectedBenchSessionStartedAt"
        }

        Invoke-WorkflowReport `
            -PlanningPolicy @{ benchmark_scope = 'optimize-model' } `
            -BenchSessionId 'session-1' `
            -BenchSessionStartedAt '2026-07-14T10:00:00.000Z'

        Assert-Equal 'right-sized' $script:capturedGuidedInput.category
        Assert-Equal 'session-1' $script:capturedGuidedInput.session
        Assert-Equal 'session-1|2026-07-14T10:00:00.000Z' $script:capturedReportSession
    }

    It "passes an explicit decision-only output to the optimize-model report stage" {
        $script:capturedDecisionOutput = $null
        function Get-OptimizeModelGuidedWinnerPolicyInput {
            return @{ category = 'best-balanced-config' }
        }
        function Invoke-Report {
            param(
                $GuidedWinnerPolicyInput,
                $ExpectedBenchSessionId,
                $ExpectedBenchSessionStartedAt,
                $GuidedDecisionOutputPath
            )
            $script:capturedDecisionOutput = $GuidedDecisionOutputPath
        }

        Invoke-WorkflowReport `
            -PlanningPolicy @{ benchmark_scope = 'optimize-model' } `
            -BenchSessionId 'session-1' `
            -BenchSessionStartedAt '2026-07-14T10:00:00.000Z' `
            -GuidedDecisionOutputPath 'C:\temp\qwen-local-decision.json'

        Assert-Equal 'C:\temp\qwen-local-decision.json' $script:capturedDecisionOutput
    }

    It "pins ordinary workflow reports without guided policy input" {
        $script:capturedGuidedInput = 'unset'
        $script:capturedReportSession = $null
        function Invoke-Report {
            param($GuidedWinnerPolicyInput, $ExpectedBenchSessionId, $ExpectedBenchSessionStartedAt)
            $script:capturedGuidedInput = $GuidedWinnerPolicyInput
            $script:capturedReportSession = "$ExpectedBenchSessionId|$ExpectedBenchSessionStartedAt"
        }

        Invoke-WorkflowReport `
            -PlanningPolicy @{ benchmark_scope = 'baseline' } `
            -BenchSessionId 'diagnostic-session' `
            -BenchSessionStartedAt '2026-07-15T12:00:00.000Z'

        Assert-Equal $null $script:capturedGuidedInput
        Assert-Equal 'diagnostic-session|2026-07-15T12:00:00.000Z' $script:capturedReportSession
    }
}

Describe "Workflow decision-only publication boundary" {
    It "skips canonical invalidation for an internal decision-only stage" {
        $script:clearCalled = $false
        $script:allCalled = $false
        function Clear-CanonicalRecommendation { $script:clearCalled = $true }
        function Invoke-All { $script:allCalled = $true }
        $script:GuidedDecisionOutputPath = 'C:\temp\local-decision.json'

        Invoke-AllCommand

        Assert-Equal $false $script:clearCalled
        Assert-Equal $true $script:allCalled
    }

    It "invalidates the previous recommendation for a normal all workflow" {
        $script:clearCalled = $false
        $script:allCalled = $false
        function Clear-CanonicalRecommendation { $script:clearCalled = $true }
        function Invoke-All { $script:allCalled = $true }
        $script:GuidedDecisionOutputPath = ''

        Invoke-AllCommand

        Assert-Equal $true $script:clearCalled
        Assert-Equal $true $script:allCalled
    }
}

Describe "Workflow state cleanup" {
    It "restores outer catalog filters when a catalog entry fails" {
        # Make the workflow proceed to the loop without spawning node for the pre-pass.
        function Resolve-TsModelIntakeScript { return "x" }
        function Get-Config { return @{} }
        function Get-DownloadRoot { param($cfg) return "/root" }
        function Invoke-TsCatalogPlan { param($Entries, $DestRoot, $Script) return $null }
        function Invoke-CatalogEntry {
            $script:CatalogId = "temporary-id"
            $script:Model = "temporary-model"
            throw "simulated bench failure"
        }

        $script:CatalogId = "outer-id"
        $script:Model = "outer-model"

        Assert-Throws {
            Invoke-CatalogWorkflow `
                -CatalogEntries @([pscustomobject]@{ id = "entry"; model = "Model" }) `
                -PlanningPolicy (New-PlanningPolicy)
        } "simulated bench failure"

        Assert-Equal "outer-id" $script:CatalogId
        Assert-Equal "outer-model" $script:Model
    }
}

Describe "Catalog entry intake (lean, no fallback)" {
    It "Invoke-CatalogWorkflow throws when no Node intake build is present" {
        function Resolve-TsModelIntakeScript { return "" }
        Assert-Throws {
            Invoke-CatalogWorkflow `
                -CatalogEntries @([pscustomobject]@{ id = "e"; model = "M" }) `
                -PlanningPolicy (New-PlanningPolicy)
        } "Node intake build not found"
    }

    It "uses Node intake and skips the per-entry discover when an intake script is present" {
        $origCatalog = $script:CALIBR_CATALOG
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-intake-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_CATALOG = $tmp
        $script:discoverCalled = $false; $script:planCalled = $false; $script:benchCalled = $false
        function Get-Config { return @{} }
        function Get-DownloadRoot { param($cfg) return "/root" }
        function Invoke-TsCatalogIntake { param($Entry, $DestRoot, $Script) return @{ ok = $true; downloaded = $false; metadata = @{ model = "M"; path = "/root/M/m.gguf"; size_bytes = 1; mmproj = $null } } }
        function Invoke-Discover { $script:discoverCalled = $true }
        function Invoke-FetchModels { $script:discoverCalled = $true }
        function Invoke-Plan { $script:planCalled = $true; $script:planModelAtCall = $script:Model }
        function Invoke-Bench { $script:benchCalled = $true }
        function Add-MoeWorkloadDiagnostics { return 0 }
        $script:CatalogId = ""
        $script:Model = "Qwen3.5-0.8B"   # stale filter from a previous entry
        try {
            Invoke-CatalogEntry -Entry ([pscustomobject]@{ id = "e"; model = "M" }) -Number 1 -Total 1 -PlanningPolicy (New-PlanningPolicy) -IntakeScript "x"
            Assert-Equal $false $script:discoverCalled    # no per-entry full discover
            Assert-Equal $true $script:planCalled
            Assert-Equal "" $script:planModelAtCall       # plan not filtered by the previous model
            Assert-Equal $true $script:benchCalled
        } finally {
            $script:CALIBR_CATALOG = $origCatalog
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }

    It "throws (no PowerShell fallback) when intake produces no result" {
        function Get-Config { return @{} }
        function Get-DownloadRoot { param($cfg) return "/root" }
        function Invoke-TsCatalogIntake { param($Entry, $DestRoot, $Script) return $null }
        function Invoke-Plan {}
        function Invoke-Bench {}
        function Add-MoeWorkloadDiagnostics { return 0 }
        $script:CatalogId = ""; $script:Model = ""
        Assert-Throws {
            Invoke-CatalogEntry -Entry ([pscustomobject]@{ id = "e"; model = "M" }) -Number 1 -Total 1 -PlanningPolicy (New-PlanningPolicy) -IntakeScript "x"
        } "intake produced no result"
    }

    It "skips the model (no plan/bench) when intake reports an error" {
        $origCatalog = $script:CALIBR_CATALOG
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-intake-{0}.json" -f [guid]::NewGuid().ToString('N'))
        $script:CALIBR_CATALOG = $tmp
        $script:planCalled = $false; $script:benchCalled = $false
        function Get-Config { return @{} }
        function Get-DownloadRoot { param($cfg) return "/root" }
        function Invoke-TsCatalogIntake { param($Entry, $DestRoot, $Script) return @{ ok = $false; error = "GGUF signature mismatch" } }
        function Invoke-Discover {}
        function Invoke-FetchModels {}
        function Invoke-Plan { $script:planCalled = $true }
        function Invoke-Bench { $script:benchCalled = $true }
        function Add-MoeWorkloadDiagnostics { return 0 }
        $script:CatalogId = ""; $script:Model = ""
        try {
            Invoke-CatalogEntry -Entry ([pscustomobject]@{ id = "e"; model = "M" }) -Number 1 -Total 1 -PlanningPolicy (New-PlanningPolicy) -IntakeScript "x"
            Assert-Equal $false $script:planCalled
            Assert-Equal $false $script:benchCalled
        } finally {
            $script:CALIBR_CATALOG = $origCatalog
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

Exit-WithResults
