. "$PSScriptRoot\..\harness.ps1"

$labRoot = (Resolve-Path "$PSScriptRoot\..\..").Path
$templatePath = Join-Path $labRoot "report.v2.template.html"
$reportSource = Get-Content -LiteralPath (Join-Path $labRoot "engine\report.ps1") -Raw
. (Join-Path $labRoot "engine\report.ps1")

Describe "report V2 decision-first surface" {
    $template = Get-Content -LiteralPath $templatePath -Raw

    It "keeps a separate standalone template with the canonical payload placeholders" {
        Assert-True (Test-Path -LiteralPath $templatePath)
        foreach ($placeholder in @('%%DATA%%','%%WINNERS%%','%%CFG%%','%%POLICY%%','%%NOW%%')) {
            Assert-True ($template.Contains($placeholder)) "missing $placeholder"
        }
        Assert-True ($template -match 'precomputed by the canonical TypeScript policy')
    }

    It "ships a dark accessible screen theme with a light print contract" {
        Assert-True ($template -match 'color-scheme:dark')
        Assert-True ($template -match 'background:var\(--paper\)')
        Assert-True ($template -match '@media \(prefers-reduced-motion:reduce\)')
        Assert-True ($template -match '@media print')
        Assert-True ($template -match 'color-scheme:light')
        Assert-True ($template -match '\.help::after \{ position:fixed; inset:auto 16px 16px;')
    }

    It "renders the report as a real dashboard shell without fake application routes" {
        Assert-True ($template -match 'class="app-shell"')
        Assert-True ($template -match 'class="sidebar"')
        Assert-True ($template -match 'id="hardware-content"')
        Assert-True ($template -match 'id="report-status"')
        Assert-True ($template -match 'id="main-content"')
        # adb66db added the "Leaderboard" section/nav entry (comparable
        # measured leaderboard) after this test was written in 776557e, so
        # the dashboard now has 7 real sections, not 6.
        Assert-Equal 7 ([regex]::Matches($template, '<a[^>]+data-report-nav').Count)
        foreach ($label in @('Overview','Leaderboard','Recommendations','Validation','Compare','Measurements','Run details')) {
            Assert-True ($template.Contains('>' + $label + '</a>')) "missing dashboard navigation label $label"
        }
        Assert-False ($template -match '>Guided run</a>|>Models</a>|>Settings</a>')
        Assert-True ($template -match 'function renderReportChrome')
        Assert-True ($template -match 'class="hardware-list"')
        Assert-True ($template -match 'aria-current')
        Assert-True ($template -match 'syncActiveFromViewport')
        Assert-True ($template -match 'addEventListener\("scrollend"')
        Assert-True ($template -match '<button class=\\?"help')
        Assert-False ($template -match 'role=\\?"img\\?" aria-label=\\?"[^"]*data-tip')
    }

    It "uses accessible decision sections and keeps technical identifiers in details" {
        Assert-True ($template -match 'id="summary"')
        Assert-True ($template -match 'id="decision"')
        Assert-True ($template -match 'id="coverage"')
        Assert-True ($template -match 'id="comparison"')
        Assert-True ($template -match 'id="measured"')
        Assert-True ($template -match 'Configuration details')
        Assert-False ($template -match '>R[0-9]+<|>P[0-9]+<')
        Assert-False ($template -match 'required placement')
    }

    It "provides an explanatory two-option comparison without changing policy" {
        Assert-True ($template -match 'compare-option-first')
        Assert-True ($template -match 'compare-option-second')
        Assert-True ($template -match 'compare-card')
        Assert-True ($template -match 'radar-shape-a')
        Assert-True ($template -match 'Absolute values are authoritative')
        Assert-True ($template -match 'never used by the winner policy')
        Assert-True ($template -match 'higher is better')
        Assert-True ($template -match 'lower is better')
    }

    It "keeps comparison evidence target-aligned and frontier-first" {
        Assert-True ($template -match 'function rankingTargetRowOf')
        Assert-True ($template -match 'rankingWorkloadIdOf')
        Assert-True ($template -match 'targetRow\?\.vram_process_peak_mib')
        Assert-True ($template -match 'for \(const candidate of \[\.\.\.preferred, \.\.\.all\]\)')
        Assert-True ($template -match 'decisionAlternatives\(decision\)')
    }

    It "names GPU and MoE CPU allocation settings in selectable configurations" {
        Assert-True ($template -match 'requested_gpu_layers')
        Assert-True ($template -match 'requested_n_cpu_moe')
        Assert-True ($template -match '--n-cpu-moe')
        Assert-True ($template -match 'CPU expert offload')
    }

    It "fails comparison closed on provenance mismatch and exposes unavailable evidence" {
        Assert-True ($template -match 'if \(!PROVENANCE_MATCHED\)')
        Assert-True ($template -match 'Comparison unavailable')
        Assert-True ($template -match 'radar-axis\.unavailable')
        Assert-True ($template -match 'Dashed axes are unavailable')
        Assert-True ($template -match 'Required evidence failed')
        Assert-True ($template -match 'Required target evidence missing')
        Assert-True ($template -match 'Required target evidence not confirmed')
    }

    It "keeps the measured table searchable, sortable, and column-selectable" {
        Assert-True ($template -match 'id="measured-filter"')
        Assert-True ($template -match 'data-sort-key')
        Assert-True ($template -match 'data-column-toggle')
        Assert-True ($template -match 'Visible columns')
        Assert-True ($template -match 'aria-sort')
    }

    It "renders the exclusive crawl floor and inclusive higher usability floors" {
        Assert-True ($template.Contains('constraints.evalFloorProfile === "crawl" ? "> " : ">= "'))
    }

    It "consumes the exact capability-class Layer 2 contract" {
        Assert-True ($template -match 'policy\?\.groups')
        Assert-True ($template -match 'ambiguous_model_tradeoff')
        Assert-True ($template -match 'modelFrontiers')
        Assert-True ($template -match 'winner_id === id')
        Assert-False ($template -match 'item\?\.model === option\?\.model')
    }

    It "keeps exact Layer 2 identities, campaign provenance, and the launcher veto explicit" {
        Assert-True ($template -match 'exactModelId')
        Assert-True ($template -match 'winnerExactModelId')
        Assert-True ($template -match 'modelPath')
        Assert-True ($template -match 'variant')
        Assert-True ($template -match 'linkedLayer2RowReferences')
        Assert-True ($template -match 'Linked session')
        Assert-True ($template -match 'model-comparison campaign')
        Assert-True ($template.Contains('if (decision?._layer2 || IS_LAYER2) return "";'))
        Assert-True ($template.Contains('launcherFor(option, decision)'))
        Assert-True ($template.Contains('.option details code { display:block; min-width:0; max-width:100%; margin-top:4px; overflow-wrap:anywhere; word-break:break-word; white-space:pre-wrap; }'))
        Assert-True ($template -match 'target_identity_mismatch')
        Assert-True ($template -match 'Target identity mismatch')
        Assert-True ($template -match 'modelEvidenceIssuesHtml')
        Assert-True ($template -match 'exact_model_identity_missing')
        Assert-True ($template -match 'exact_model_identity_mismatch')
        Assert-True ($template -match 'capability_metadata_inconsistent')
        Assert-True ($template -match 'Technical evidence codes')
    }

    It "is emitted alongside the established report" {
        Assert-True ($reportSource -match 'report\.v2\.template\.html')
        Assert-True ($reportSource -match '\$CALIBR_REPORT_V2')
        Assert-True ($reportSource -match 'Report V2:')
        Assert-True ($reportSource -match '\$isLayer2Decision')
        Assert-True ($reportSource -match 'Write-Layer2ReportSummary -PolicyDecision')
        Assert-True ($reportSource -match '\$reportPayload\.reportV2Rows')
        Assert-True ($reportSource -match '\$reportPayload\.reportV2PolicyDecision')
        Assert-True ($reportSource -match '\$resJsonV2')
        Assert-True ($reportSource -match '\$policyJsonV2')
        Assert-True (
            $reportSource.IndexOf('if ($isLayer2Decision)') -lt
            $reportSource.IndexOf('elseif ($policyDecision -and $policyDecision.status -eq ''winner''')
        )
    }

    It "reports Layer 2 groups without promising a global launcher" {
        $policy = [pscustomobject]@{
            groups = @(
                [pscustomobject]@{
                    capabilityClass = 'medium'
                    status = 'winner'
                    winnerModel = 'Qwen Medium'
                    reason = 'winner_model_selected'
                },
                [pscustomobject]@{
                    capabilityClass = 'large'
                    status = 'no-winner'
                    winnerModel = $null
                    reason = 'ambiguous_model_tradeoff'
                }
            )
        }

        $output = & { Write-Layer2ReportSummary -PolicyDecision $policy } 6>&1 | Out-String
        Assert-True ($output -match '2 capability group\(s\) evaluated') $output
        Assert-True ($output -match '1 model winner, 1 no-winner') $output
        Assert-True ($output -match 'no global launcher in V1') $output
        Assert-True ($output -match 'medium: Qwen Medium') $output
        Assert-True ($output -match 'large: no-winner \(ambiguous_model_tradeoff\)') $output
    }

    It "renders exact Layer 2 variants and vetoes matching WINNERS launchers without recomputing policy" {
        $smoke = Join-Path $PSScriptRoot "report-v2-smoke.mjs"
        $output = & node $smoke 2>&1 | Out-String
        Assert-Equal 0 $LASTEXITCODE $output
        Assert-True ($output -match 'OK: report V2 renders') $output
    }
}

Exit-WithResults
