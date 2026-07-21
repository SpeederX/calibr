# Contract tests for report and launcher policy ownership.
. "$PSScriptRoot\..\harness.ps1"
$reportPath = Join-Path $PSScriptRoot "..\..\engine\report.ps1"
. $reportPath

Describe "canonical report winner policy" {
    $reportSource = Get-Content -LiteralPath $reportPath -Raw
    $template = Get-Content -LiteralPath (Join-Path $PSScriptRoot "..\..\report.template.html") -Raw

    It "does not rank rows in PowerShell" {
        Assert-False ($reportSource -match "function\s+Test-IsBetterWinner")
        Assert-False ($reportSource -match "Test-IsBetterWinner\s+-candidate")
        Assert-True ($reportSource -match "policyDecision")
    }

    It "emits at most the canonical global launcher" {
        Assert-True ($reportSource -match '\$base\s*=\s*"recommended"')
        Assert-True ($reportSource -match "Recommendation: no-winner")
        Assert-True ($reportSource -match "hasMultipleBalancedAlternatives")
        Assert-True ($reportSource -match '-not \$hasMultipleBalancedAlternatives')
        Assert-True ($reportSource -match "Balanced alternatives:.*no unique launcher")
        Assert-False ($reportSource -match "Grouping by")
    }

    It "passes an explicit complete policy input without defining planner schema" {
        Assert-True ($reportSource.Contains('[AllowNull()]$GuidedWinnerPolicyInput'))
        Assert-True ($reportSource.Contains('payloadObject.guidedWinnerPolicyInput'))
        Assert-True ($reportSource.Contains('-guidedWinnerPolicyInput $GuidedWinnerPolicyInput'))
        Assert-True ($reportSource.Contains('$sessionMode = if ($null -ne $GuidedWinnerPolicyInput -or $null -ne $GuidedLayer2PolicyInput)'))
        Assert-False ($reportSource.Contains('$sessionMode = if ($ExpectedBenchSessionId)'))
    }
    It "renders a precomputed TypeScript decision without profile scorers" {
        Assert-True ($template -match "const POLICY_DECISION = %%POLICY%%")
        Assert-True ($template -match "precomputed TypeScript decision")
        Assert-True ($template -match "Balanced alternatives")
        Assert-True ($template -match "function renderBalancedAlternatives")
        Assert-True ($template -match "ambiguous_balanced_tradeoff")
        Assert-False ($template -match "data-filter=.speed.")
        Assert-False ($template -match "Weighted: 50%")
    }

    It "serializes DATA and WINNERS as arrays even for one row" {
        Assert-True ($reportSource -match 'ConvertTo-Json\s+-InputObject\s+@\(\$reportPayload\.rows\)')
        Assert-True ($reportSource -match 'ConvertTo-Json\s+-InputObject\s+@\(\$winnerRecords\)')
        $single = ConvertTo-Json -InputObject @([pscustomobject]@{ id = 'one' }) -Compress
        Assert-True ($single.StartsWith('['))
    }

    It "keeps full history in V1 and emits the compact snapshot only in V2" {
        Assert-True ($reportSource.Contains('$resJson = ConvertTo-ReportInlineJson -Json (ConvertTo-Json -InputObject @($reportPayload.rows)'))
        Assert-True ($reportSource.Contains('$resJsonV2 = ConvertTo-ReportInlineJson -Json (ConvertTo-Json -InputObject $reportV2Rows'))
        Assert-True ($reportSource.Contains('$policyJsonV2 = ConvertTo-ReportInlineJson -Json ($reportV2PolicyDecision'))
        Assert-True ($reportSource -match '\$html = \$html\.Replace\("%%NOW%%", \$now\).*"%%DATA%%", \$resJson')
        Assert-True ($reportSource -match '\$htmlV2 = \$htmlV2\.Replace\("%%NOW%%", \$now\).*"%%DATA%%", \$resJsonV2')
    }

    It "escapes inline script terminators without changing the JSON value" {
        $raw = '{"model":"</script><script>alert(1)</script>&"}'
        $safe = ConvertTo-ReportInlineJson -Json $raw
        Assert-False ($safe.Contains('</script>'))
        Assert-True ($safe.Contains('\u003c/script\u003e'))
        Assert-True ($safe.Contains('\u0026'))
        $roundTrip = $safe | ConvertFrom-Json
        Assert-Equal '</script><script>alert(1)</script>&' $roundTrip.model
    }

    It "escapes every JSON payload before inserting it into either report" {
        foreach ($assignment in @(
            '$resJson = ConvertTo-ReportInlineJson',
            '$cfgJson = ConvertTo-ReportInlineJson',
            '$policyJson = ConvertTo-ReportInlineJson',
            '$resJsonV2 = ConvertTo-ReportInlineJson',
            '$policyJsonV2 = ConvertTo-ReportInlineJson',
            '$winJson = ConvertTo-ReportInlineJson'
        )) {
            Assert-True ($reportSource.Contains($assignment)) "missing safe inline JSON assignment: $assignment"
        }
    }

    It "accepts only one complete latest-session ID" {
        $started = "2026-07-14T10:00:00.000Z"
        $consistent = Get-LatestReportSession @(
            [pscustomobject]@{ bench_session_started_at = $started; bench_session_id = "s1" },
            [pscustomobject]@{ bench_session_started_at = $started; bench_session_id = "s1" }
        )
        Assert-Equal "s1" $consistent.bench_session_id

        $mixed = Get-LatestReportSession @(
            [pscustomobject]@{ bench_session_started_at = $started; bench_session_id = "s1" },
            [pscustomobject]@{ bench_session_started_at = $started; bench_session_id = "s2" }
        )
        Assert-Equal "" $mixed.bench_session_id

        $missing = Get-LatestReportSession @(
            [pscustomobject]@{ bench_session_started_at = $started; bench_session_id = "s1" },
            [pscustomobject]@{ bench_session_started_at = $started }
        )
        Assert-Equal "" $missing.bench_session_id
    }
}

Describe "Report result dedupe identity" {
    It "keeps exact model paths distinct when labels and configs match" {
        $first = [pscustomobject]@{
            model = 'Same model'
            variant = 'Q4_K_M'
            model_path = 'C:\models\one\model.gguf'
            run_config_id = 'same-config'
            workload_id = 'baseline'
        }
        $second = [pscustomobject]@{
            model = 'Same model'
            variant = 'Q4_K_M'
            model_path = 'C:\models\two\model.gguf'
            run_config_id = 'same-config'
            workload_id = 'baseline'
        }
        Assert-False ((Get-ReportResultDedupeKey -Result $first) -eq (Get-ReportResultDedupeKey -Result $second))
        Assert-Equal (Get-ReportResultDedupeKey -Result $first) (Get-ReportResultDedupeKey -Result $first)
    }
}
Describe "Decision-only report publication" {
    It "writes only the requested decision and preserves canonical artifacts" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-decision-only-{0}" -f ([guid]::NewGuid()))
        $CALIBR_DATA_DIR = $tmpRoot
        $CALIBR_RESULTS_DIR = Join-Path $tmpRoot 'results'
        $CALIBR_REPORT = Join-Path $tmpRoot 'report.html'
        $CALIBR_REPORT_V2 = Join-Path $tmpRoot 'report-v2.html'
        $CALIBR_RECOMMENDATION = Join-Path $tmpRoot 'recommendation.json'
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        $decisionPath = Join-Path $tmpRoot 'campaign\qwen-decision.json'
        try {
            New-Item -ItemType Directory -Path $CALIBR_RESULTS_DIR,$CALIBR_BATS_DIR -Force | Out-Null
            Set-Content -LiteralPath $CALIBR_REPORT -Value 'old report' -Encoding Ascii
            Set-Content -LiteralPath $CALIBR_REPORT_V2 -Value 'old report v2' -Encoding Ascii
            Set-Content -LiteralPath $CALIBR_RECOMMENDATION -Value 'old recommendation' -Encoding Ascii
            $launcherPath = Join-Path $CALIBR_BATS_DIR 'recommended.bat'
            Set-Content -LiteralPath $launcherPath -Value 'old launcher' -Encoding Ascii
            [ordered]@{
                id = 'qwen-baseline'
                run_config_id = 'qwen-config'
                workload_id = 'baseline'
                model = 'Qwen'
                variant = 'Q4_K_M'
                model_path = 'C:\models\qwen.gguf'
                bench_session_id = 'session-qwen'
                bench_session_started_at = '2026-07-15T10:00:00.000Z'
                timestamp = '2026-07-15T10:01:00.000Z'
            } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $CALIBR_RESULTS_DIR 'qwen.json') -Encoding UTF8
            function Get-Config { return @{ hardware = @{}; wddm_detection = @{} } }
            function Invoke-TsReportPayload {
                return [pscustomobject]@{
                    rows = @()
                    cfg = @{}
                    policyDecision = [pscustomobject]@{
                        category = 'best-balanced-config'
                        status = 'winner'
                        reason = 'winner_selected'
                    }
                }
            }

            Invoke-Report `
                -GuidedWinnerPolicyInput @{ category = 'best-balanced-config' } `
                -ExpectedBenchSessionId 'session-qwen' `
                -ExpectedBenchSessionStartedAt '2026-07-15T10:00:00.000Z' `
                -GuidedDecisionOutputPath $decisionPath

            Assert-True (Test-Path -LiteralPath $decisionPath)
            $decision = Get-Content -LiteralPath $decisionPath -Raw | ConvertFrom-Json
            Assert-Equal 'best-balanced-config' $decision.category
            Assert-Equal 'winner' $decision.status
            Assert-Equal 'old report' (Get-Content -LiteralPath $CALIBR_REPORT -Raw).Trim()
            Assert-Equal 'old report v2' (Get-Content -LiteralPath $CALIBR_REPORT_V2 -Raw).Trim()
            Assert-Equal 'old recommendation' (Get-Content -LiteralPath $CALIBR_RECOMMENDATION -Raw).Trim()
            Assert-Equal 'old launcher' (Get-Content -LiteralPath $launcherPath -Raw).Trim()
            Assert-Equal 0 @(Get-ChildItem -LiteralPath $tmpRoot -Recurse -Filter '.calibr-*.tmp' -File -ErrorAction SilentlyContinue).Count
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "rejects canonical report and launcher destinations" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-decision-path-{0}" -f ([guid]::NewGuid()))
        $CALIBR_REPORT = Join-Path $tmpRoot 'report.html'
        $CALIBR_REPORT_V2 = Join-Path $tmpRoot 'report-v2.html'
        $CALIBR_RECOMMENDATION = Join-Path $tmpRoot 'recommendation.json'
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        try {
            Assert-Throws { Resolve-GuidedDecisionOutputPath -Path $CALIBR_RECOMMENDATION } 'cannot replace a canonical report artifact'
            Assert-Throws { Resolve-GuidedDecisionOutputPath -Path (Join-Path $CALIBR_BATS_DIR 'stage.json') } 'cannot write inside the launcher directory'
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Layer 2 report input handoff" {
    $layer2ReportSource = Get-Content -LiteralPath $reportPath -Raw
    It "exposes the explicit Layer 2 input through the TypeScript report payload" {
        Assert-True ($layer2ReportSource -match '\[AllowNull\(\)\]\$GuidedLayer2PolicyInput')
        Assert-True ($layer2ReportSource -match '\[string\]\$GuidedLayer2PolicyInputPath')
        Assert-True ($layer2ReportSource -match 'payloadObject\.guidedLayer2PolicyInput')
        Assert-True ($layer2ReportSource -match '-guidedLayer2PolicyInput \$GuidedLayer2PolicyInput')
    }

    It "does not attribute a multi-session decision to the latest deep stage" {
        Assert-True ($layer2ReportSource -match 'if \(\$null -ne \$guidedLayer2PolicyInput\)')
        Assert-True ($layer2ReportSource -match '\$benchSessionId = ''''')
        Assert-True ($layer2ReportSource -match '\$benchSessionStartedAt = ''''')
    }

    It "loads one explicit best-balanced-model JSON object" {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-layer2-input-{0}.json" -f ([guid]::NewGuid()))
        try {
            [ordered]@{
                category = 'best-balanced-model'
                constraints = [ordered]@{}
                candidates = @()
            } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tmp -Encoding UTF8
            $inputObject = Read-GuidedLayer2PolicyInput -Path $tmp
            Assert-Equal 'best-balanced-model' $inputObject.category
            Assert-Equal 0 @($inputObject.candidates).Count
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }

    It "rejects a missing or malformed Layer 2 input file" {
        $missing = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-layer2-missing-{0}.json" -f ([guid]::NewGuid()))
        Assert-Throws { Read-GuidedLayer2PolicyInput -Path $missing } 'was not found'

        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-layer2-malformed-{0}.json" -f ([guid]::NewGuid()))
        try {
            Set-Content -LiteralPath $tmp -Value '{broken' -Encoding UTF8
            Assert-Throws { Read-GuidedLayer2PolicyInput -Path $tmp } 'not valid JSON'
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }

    It "clears stale canonical reports, recommendation, and launchers after a Layer 2 rejection" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-layer2-clear-{0}" -f ([guid]::NewGuid()))
        $CALIBR_REPORT = Join-Path $tmpRoot 'report.html'
        $CALIBR_REPORT_V2 = Join-Path $tmpRoot 'report-v2.html'
        $CALIBR_RECOMMENDATION = Join-Path $tmpRoot 'recommendation.json'
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        function Clear-GeneratedLaunchers {
            Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in @('.bat', '.sh') } |
                Remove-Item -Force -ErrorAction SilentlyContinue
        }
        function Clear-CanonicalRecommendation {
            Remove-Item -LiteralPath $CALIBR_RECOMMENDATION -Force -ErrorAction SilentlyContinue
            Clear-GeneratedLaunchers
        }
        try {
            New-Item -ItemType Directory -Path $CALIBR_BATS_DIR -Force | Out-Null
            foreach ($path in @($CALIBR_REPORT, $CALIBR_REPORT_V2, $CALIBR_RECOMMENDATION)) {
                Set-Content -LiteralPath $path -Value 'stale' -Encoding Ascii
            }
            Set-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'recommended.bat') -Value 'stale' -Encoding Ascii

            Clear-CanonicalLayer2ReportArtifacts

            Assert-False (Test-Path -LiteralPath $CALIBR_REPORT)
            Assert-False (Test-Path -LiteralPath $CALIBR_REPORT_V2)
            Assert-False (Test-Path -LiteralPath $CALIBR_RECOMMENDATION)
            Assert-Equal 0 @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue).Count
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    It "rejects an unrelated policy category or incomplete root contract" {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-layer2-wrong-{0}.json" -f ([guid]::NewGuid()))
        try {
            [ordered]@{
                category = 'best-balanced-config'
                constraints = [ordered]@{}
                candidates = @()
            } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tmp -Encoding UTF8
            Assert-Throws { Read-GuidedLayer2PolicyInput -Path $tmp } 'best-balanced-model'

            [ordered]@{
                category = 'best-balanced-model'
                constraints = [ordered]@{}
            } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tmp -Encoding UTF8
            Assert-Throws { Read-GuidedLayer2PolicyInput -Path $tmp } "missing 'candidates'"
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Atomic report publication" {
    It "commits reports before recommendation and replaces generated launchers" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-report-publish-{0}" -f ([guid]::NewGuid()))
        $CALIBR_DATA_DIR = $tmpRoot
        $CALIBR_REPORT = Join-Path $tmpRoot 'report.html'
        $CALIBR_REPORT_V2 = Join-Path $tmpRoot 'report-v2.html'
        $CALIBR_RECOMMENDATION = Join-Path $tmpRoot 'recommendation.json'
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        $CALIBR_REPORTS_DIR = Join-Path $tmpRoot 'reports'
        function Clear-GeneratedLaunchers {
            Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in @('.bat', '.sh') } |
                Remove-Item -Force -ErrorAction SilentlyContinue
        }
        try {
            New-Item -ItemType Directory -Path $CALIBR_BATS_DIR, $CALIBR_REPORTS_DIR -Force | Out-Null
            Set-Content -LiteralPath $CALIBR_REPORT -Value 'old report' -Encoding Ascii
            Set-Content -LiteralPath $CALIBR_REPORT_V2 -Value 'old report v2' -Encoding Ascii
            Set-Content -LiteralPath $CALIBR_RECOMMENDATION -Value 'old recommendation' -Encoding Ascii
            Set-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'legacy.bat') -Value 'old launcher' -Encoding Ascii

            $reportTemp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report'
            $reportV2Temp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report-v2'
            $recommendationTemp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'recommendation'
            $launcherTemp = New-ReportPublicationTempPath -Directory $CALIBR_BATS_DIR -Label 'launcher'
            Set-Content -LiteralPath $reportTemp -Value 'new report' -Encoding Ascii
            Set-Content -LiteralPath $reportV2Temp -Value 'new report v2' -Encoding Ascii
            Set-Content -LiteralPath $recommendationTemp -Value 'new recommendation' -Encoding Ascii
            Set-Content -LiteralPath $launcherTemp -Value 'new launcher' -Encoding Ascii

            $published = Publish-CanonicalReportArtifacts `
                -ReportTempPath $reportTemp `
                -ReportV2TempPath $reportV2Temp `
                -RecommendationTempPath $recommendationTemp `
                -LauncherTempPath $launcherTemp `
                -LauncherName 'recommended.bat'

            Assert-True $published.Committed
            Assert-Equal 'new report' (Get-Content -LiteralPath $CALIBR_REPORT -Raw).Trim()
            Assert-Equal 'new report v2' (Get-Content -LiteralPath $CALIBR_REPORT_V2 -Raw).Trim()
            Assert-Equal 'new recommendation' (Get-Content -LiteralPath $CALIBR_RECOMMENDATION -Raw).Trim()
            Assert-Equal 'new launcher' (Get-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'recommended.bat') -Raw).Trim()
            Assert-False (Test-Path -LiteralPath (Join-Path $CALIBR_BATS_DIR 'legacy.bat'))
            Assert-True (Test-Path -LiteralPath $published.ArchivePath)
            Assert-Equal 'old report' (Get-Content -LiteralPath $published.ArchivePath -Raw).Trim()
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "rolls every canonical artifact back when a late launcher install fails" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-report-rollback-{0}" -f ([guid]::NewGuid()))
        $CALIBR_DATA_DIR = $tmpRoot
        $CALIBR_REPORT = Join-Path $tmpRoot 'report.html'
        $CALIBR_REPORT_V2 = Join-Path $tmpRoot 'report-v2.html'
        $CALIBR_RECOMMENDATION = Join-Path $tmpRoot 'recommendation.json'
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        $CALIBR_REPORTS_DIR = Join-Path $tmpRoot 'reports'
        function Clear-GeneratedLaunchers {
            Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in @('.bat', '.sh') } |
                Remove-Item -Force -ErrorAction SilentlyContinue
        }
        try {
            New-Item -ItemType Directory -Path $CALIBR_BATS_DIR, $CALIBR_REPORTS_DIR -Force | Out-Null
            Set-Content -LiteralPath $CALIBR_REPORT -Value 'old report' -Encoding Ascii
            Set-Content -LiteralPath $CALIBR_REPORT_V2 -Value 'old report v2' -Encoding Ascii
            Set-Content -LiteralPath $CALIBR_RECOMMENDATION -Value 'old recommendation' -Encoding Ascii
            Set-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'legacy.bat') -Value 'old launcher' -Encoding Ascii

            $reportTemp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report'
            $reportV2Temp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report-v2'
            $recommendationTemp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'recommendation'
            $launcherTemp = New-ReportPublicationTempPath -Directory $CALIBR_BATS_DIR -Label 'launcher'
            Set-Content -LiteralPath $reportTemp -Value 'new report' -Encoding Ascii
            Set-Content -LiteralPath $reportV2Temp -Value 'new report v2' -Encoding Ascii
            Set-Content -LiteralPath $recommendationTemp -Value 'new recommendation' -Encoding Ascii
            Set-Content -LiteralPath $launcherTemp -Value 'new launcher' -Encoding Ascii
            $nestedLauncher = Join-Path 'missing-parent' 'recommended.bat'

            Assert-Throws {
                Publish-CanonicalReportArtifacts `
                    -ReportTempPath $reportTemp `
                    -ReportV2TempPath $reportV2Temp `
                    -RecommendationTempPath $recommendationTemp `
                    -LauncherTempPath $launcherTemp `
                    -LauncherName $nestedLauncher | Out-Null
            }

            Assert-Equal 'old report' (Get-Content -LiteralPath $CALIBR_REPORT -Raw).Trim()
            Assert-Equal 'old report v2' (Get-Content -LiteralPath $CALIBR_REPORT_V2 -Raw).Trim()
            Assert-Equal 'old recommendation' (Get-Content -LiteralPath $CALIBR_RECOMMENDATION -Raw).Trim()
            Assert-Equal 'old launcher' (Get-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'legacy.bat') -Raw).Trim()
            Assert-Equal 0 @(Get-ChildItem -LiteralPath $CALIBR_REPORTS_DIR -File -ErrorAction SilentlyContinue).Count
            Assert-Equal 0 @(Get-ChildItem -LiteralPath $CALIBR_DATA_DIR -Filter '.calibr-*.tmp' -File -ErrorAction SilentlyContinue).Count
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Report publication serialization" {
    It "rejects a second publisher and permits acquisition after release" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-report-lock-{0}" -f ([guid]::NewGuid()))
        $first = $null
        $second = $null
        try {
            New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null
            $first = Enter-ReportPublicationLock -Directory $tmpRoot
            Assert-Throws { Enter-ReportPublicationLock -Directory $tmpRoot | Out-Null } 'already in progress'

            Exit-ReportPublicationLock -Lock $first
            $first = $null
            $second = Enter-ReportPublicationLock -Directory $tmpRoot
            Assert-True ($null -ne $second.Stream)
        } finally {
            Exit-ReportPublicationLock -Lock $first
            Exit-ReportPublicationLock -Lock $second
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "publishes a no-launcher decision without leaving stale launchers" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-report-no-launcher-{0}" -f ([guid]::NewGuid()))
        $CALIBR_DATA_DIR = $tmpRoot
        $CALIBR_REPORT = Join-Path $tmpRoot 'report.html'
        $CALIBR_REPORT_V2 = Join-Path $tmpRoot 'report-v2.html'
        $CALIBR_RECOMMENDATION = Join-Path $tmpRoot 'recommendation.json'
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        $CALIBR_REPORTS_DIR = Join-Path $tmpRoot 'reports'
        try {
            New-Item -ItemType Directory -Path $CALIBR_BATS_DIR, $CALIBR_REPORTS_DIR -Force | Out-Null
            Set-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'stale.bat') -Value 'stale' -Encoding Ascii

            $reportTemp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report'
            $reportV2Temp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'report-v2'
            $recommendationTemp = New-ReportPublicationTempPath -Directory $CALIBR_DATA_DIR -Label 'recommendation'
            Set-Content -LiteralPath $reportTemp -Value 'new report' -Encoding Ascii
            Set-Content -LiteralPath $reportV2Temp -Value 'new report v2' -Encoding Ascii
            Set-Content -LiteralPath $recommendationTemp -Value 'no launcher' -Encoding Ascii

            $publishArgs = @{
                ReportTempPath = $reportTemp
                ReportV2TempPath = $reportV2Temp
                RecommendationTempPath = $recommendationTemp
            }
            $published = Publish-CanonicalReportArtifacts @publishArgs

            Assert-True $published.Committed
            Assert-Equal 0 @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File |
                Where-Object { $_.Extension -in @('.bat', '.sh') }).Count
            Assert-True ((Get-Content -LiteralPath $CALIBR_RECOMMENDATION -Raw) -match 'no launcher')
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "accepts an empty prior launcher set during rollback" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-launcher-empty-rollback-{0}" -f ([guid]::NewGuid()))
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        try {
            New-Item -ItemType Directory -Path $CALIBR_BATS_DIR -Force | Out-Null
            Restore-ReportPublicationLaunchers -LauncherBackups @()
            Assert-Equal 0 @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File).Count
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    It "restores launchers already removed before another launcher blocks publication" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-launcher-partial-rollback-{0}" -f ([guid]::NewGuid()))
        $CALIBR_BATS_DIR = Join-Path $tmpRoot 'bats'
        try {
            New-Item -ItemType Directory -Path $CALIBR_BATS_DIR -Force | Out-Null
            $batBackup = Join-Path $tmpRoot 'recommended-bat.backup'
            $shBackup = Join-Path $tmpRoot 'recommended-sh.backup'
            Set-Content -LiteralPath $batBackup -Value 'old bat' -Encoding Ascii
            Set-Content -LiteralPath $shBackup -Value 'old sh' -Encoding Ascii
            Set-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'recommended.sh') -Value 'old sh' -Encoding Ascii

            Restore-ReportPublicationLaunchers -LauncherBackups @(
                [pscustomobject]@{ Name = 'recommended.bat'; Path = $batBackup },
                [pscustomobject]@{ Name = 'recommended.sh'; Path = $shBackup }
            )

            Assert-Equal 'old bat' (Get-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'recommended.bat') -Raw).Trim()
            Assert-Equal 'old sh' (Get-Content -LiteralPath (Join-Path $CALIBR_BATS_DIR 'recommended.sh') -Raw).Trim()
            Assert-Equal 2 @(Get-ChildItem -LiteralPath $CALIBR_BATS_DIR -File).Count
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    It "uses strict removal and verifies the launcher post-state" {
        $source = Get-Content -LiteralPath $reportPath -Raw
        Assert-True ($source -match 'Remove-Item -LiteralPath \$launcher\.FullName -Force -ErrorAction Stop')
        Assert-True ($source -match 'Generated launcher cleanup was incomplete')
        Assert-True ($source -match 'Restore-ReportPublicationLaunchers -LauncherBackups \$launcherBackups')
        Assert-False ($source -match '(?m)^\s*Clear-GeneratedLaunchers\s*$')
    }
}
Exit-WithResults
