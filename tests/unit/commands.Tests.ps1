# Unit tests for the matching engine module.
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\calibr.ps1"

Describe "Get-ResetTargets" {
    # Use a fresh per-test temp dir so we can create real files / dirs for
    # the existence checks without polluting the repo data/ folder.
    function _newTempRoot {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-reset-test-{0}" -f ([guid]::NewGuid()))
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        return $tmp
    }
    function _pathsUnder($root) {
        $resultsDir = Join-Path $root 'results'
        $logsDir    = Join-Path $root 'logs'
        $batsDir    = Join-Path $root 'bats'
        New-Item -ItemType Directory -Path $resultsDir, $logsDir, $batsDir -Force | Out-Null
        return @{
            ResultsDir      = $resultsDir
            CatalogFile     = Join-Path $root 'catalog.json'
            PlanFile        = Join-Path $root 'plan.json'
            OptimizeModelInventoryFile = Join-Path $root 'optimize-model-inventory.json'
            Layer2CampaignInventoryFile = Join-Path $root 'layer2-campaign-inventory.json'
            Layer2PolicyInputFile = Join-Path $root 'layer2-policy-input.json'
            CampaignDecisionsDir = Join-Path $root 'campaign-decisions'
            ReportFile      = Join-Path $root 'report.html'
            ReportV2File    = Join-Path $root 'report-v2.html'
            RecommendationFile = Join-Path $root 'recommendation.json'
            RecommendedBat  = Join-Path $batsDir 'recommended.bat'
            RecommendedSh   = Join-Path $batsDir 'recommended.sh'
            LogsDir         = $logsDir
            BatsDir         = $batsDir
            DownloadsFile   = Join-Path $root 'downloads.json'
            LocalConfigFile = Join-Path $root 'config.json'
        }
    }

    It "returns empty when no toggle is set" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        $r = Get-ResetTargets -Toggles @{} -Paths $p -ManagedFiles @()
        Assert-Equal 0 $r.Count
        Remove-Item -Recurse -Force $root
    }
    It "returns only the buckets whose toggle is true AND whose path exists" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        Set-Content -LiteralPath $p.CatalogFile -Value '[]'
        Set-Content -LiteralPath $p.ReportFile -Value '<html></html>'
        $r = Get-ResetTargets -Toggles @{ Catalog = $true; Report = $true; Plan = $true } -Paths $p -ManagedFiles @()
        # Catalog + Report exist, Plan toggle is on but file is missing.
        Assert-Equal 2 $r.Count
        Assert-True (@($r | ForEach-Object { $_.kind }) -contains 'catalog')
        Assert-True (@($r | ForEach-Object { $_.kind }) -contains 'report')
        Remove-Item -Recurse -Force $root
    }
    It "expands -All into every bucket" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        Set-Content -LiteralPath $p.CatalogFile -Value '[]'
        Set-Content -LiteralPath $p.PlanFile -Value '[]'
        Set-Content -LiteralPath $p.ReportFile -Value '<html></html>'
        Set-Content -LiteralPath $p.DownloadsFile -Value '[]'
        Set-Content -LiteralPath $p.LocalConfigFile -Value '{}'
        $r = Get-ResetTargets -Toggles @{ All = $true } -Paths $p -ManagedFiles @()
        # 5 single-files (catalog, plan, report, downloads, localconfig)
        # PLUS 3 directories that exist (results, logs, bats) = 8 entries.
        Assert-Equal 8 $r.Count
        Remove-Item -Recurse -Force $root
    }
    It "invalidates the persisted recommendation with results or report state" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        Set-Content -LiteralPath $p.RecommendationFile -Value '{}'
        Set-Content -LiteralPath $p.RecommendedBat -Value '@echo off'
        $r = Get-ResetTargets -Toggles @{ Results = $true } -Paths $p -ManagedFiles @()
        Assert-True (@($r | ForEach-Object { $_.kind }) -contains 'recommendation')
        Assert-True (@($r | ForEach-Object { $_.kind }) -contains 'recommended_launcher')
        Remove-Item -Recurse -Force $root
    }
    It "invalidates optimize-model session coverage with results or plan state" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        Set-Content -LiteralPath $p.OptimizeModelInventoryFile -Value '{}'
        $r = Get-ResetTargets -Toggles @{ Plan = $true } -Paths $p -ManagedFiles @()
        Assert-True (@($r | ForEach-Object { $_.kind }) -contains 'optimize_inventory')
        Remove-Item -Recurse -Force $root
    }
    It "includes both generated reports in the report bucket" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        Set-Content -LiteralPath $p.ReportFile -Value '<html>legacy</html>'
        Set-Content -LiteralPath $p.ReportV2File -Value '<html>v2</html>'
        $r = Get-ResetTargets -Toggles @{ Report = $true } -Paths $p -ManagedFiles @()
        $kinds = @($r | ForEach-Object { $_.kind })
        Assert-True ($kinds -contains 'report')
        Assert-True ($kinds -contains 'report_v2')
        Remove-Item -Recurse -Force $root
    }
    It "invalidates Layer 2 campaign state with results or plan state" {
        foreach ($toggle in @('Results', 'Plan')) {
            $root = _newTempRoot
            $p = _pathsUnder $root
            Set-Content -LiteralPath $p.Layer2CampaignInventoryFile -Value '{}'
            Set-Content -LiteralPath $p.Layer2PolicyInputFile -Value '{}'
            $r = Get-ResetTargets -Toggles @{ $toggle = $true } -Paths $p -ManagedFiles @()
            $kinds = @($r | ForEach-Object { $_.kind })
            Assert-True ($kinds -contains 'layer2_campaign_inventory') $toggle
            Assert-True ($kinds -contains 'layer2_policy_input') $toggle
            Remove-Item -Recurse -Force $root
        }
    }
    It "preserves Layer 2 campaign input when only generated reports are reset" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        Set-Content -LiteralPath $p.Layer2CampaignInventoryFile -Value '{}'
        Set-Content -LiteralPath $p.Layer2PolicyInputFile -Value '{}'
        $r = Get-ResetTargets -Toggles @{ Report = $true } -Paths $p -ManagedFiles @()
        $kinds = @($r | ForEach-Object { $_.kind })
        Assert-False ($kinds -contains 'layer2_campaign_inventory')
        Assert-False ($kinds -contains 'layer2_policy_input')
        Remove-Item -Recurse -Force $root
    }
    It "removes internal campaign decisions recursively with results, plan, or all" {
        foreach ($toggle in @('Results', 'Plan', 'All')) {
            $root = _newTempRoot
            $p = _pathsUnder $root
            $nested = Join-Path (Join-Path $p.CampaignDecisionsDir 'campaign-one') 'nested'
            New-Item -ItemType Directory -Path $nested -Force | Out-Null
            Set-Content -LiteralPath (Join-Path $nested 'decision.json') -Value '{}'
            Set-Content -LiteralPath (Join-Path $p.CampaignDecisionsDir '.calibr-guided-decision.tmp') -Value '{}'

            $r = Get-ResetTargets -Toggles @{ $toggle = $true } -Paths $p -ManagedFiles @()
            $target = @($r | Where-Object { $_.kind -eq 'campaign_decisions' })
            Assert-Equal 1 $target.Count $toggle
            Assert-True ($target[0].description -match '^2 internal campaign decision artifact')

            Remove-ResetTarget -Target $target[0]
            Assert-False (Test-Path -LiteralPath $p.CampaignDecisionsDir) $toggle
            Remove-Item -Recurse -Force $root
        }
    }
    It "accepts callers that do not provide the new optional reset paths" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        $p.Remove('ReportV2File')
        $p.Remove('Layer2CampaignInventoryFile')
        $p.Remove('Layer2PolicyInputFile')
        $p.Remove('CampaignDecisionsDir')
        Set-Content -LiteralPath $p.ReportFile -Value '<html></html>'
        $r = Get-ResetTargets -Toggles @{ Results = $true; Plan = $true; Report = $true } -Paths $p -ManagedFiles @()
        Assert-True (@($r | ForEach-Object { $_.kind }) -contains 'report')
        Remove-Item -Recurse -Force $root
    }
    It "lists each managed file individually when -DownloadedModels is on" {
        $root = _newTempRoot
        $p = _pathsUnder $root
        $f1 = Join-Path $root 'a.gguf'; Set-Content -LiteralPath $f1 -Value 'x'
        $f2 = Join-Path $root 'b.gguf'; Set-Content -LiteralPath $f2 -Value 'y'
        # Plus a 'managed' path that doesn't exist on disk - must be skipped.
        $r = Get-ResetTargets -Toggles @{ DownloadedModels = $true } -Paths $p -ManagedFiles @($f1, $f2, 'C:\nope\missing.gguf')
        Assert-Equal 2 $r.Count
        Remove-Item -Recurse -Force $root
    }
    It "never includes user-owned .gguf files (they are not in ManagedFiles)" {
        # Regression: the contract is 'DownloadedModels' lists ONLY files
        # we know calibr fetched. A user.gguf placed in scan_paths must
        # not be returned even when -DownloadedModels is on AND -All is on.
        $root = _newTempRoot
        $p = _pathsUnder $root
        $userFile = Join-Path $root 'i-own-this.gguf'; Set-Content -LiteralPath $userFile -Value 'mine'
        $r = Get-ResetTargets -Toggles @{ All = $true; DownloadedModels = $true } -Paths $p -ManagedFiles @()
        $allPaths = @($r | ForEach-Object { $_.path })
        Assert-False ($allPaths -contains $userFile)  "user-owned .gguf must not appear in reset targets"
        Remove-Item -Recurse -Force $root
    }
}

Describe "Fresh setup helpers" {
    It "requires init for a file-picker-only config" {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-llama-valid-" + [guid]::NewGuid() + ".exe")
        try {
            New-Item -ItemType File -Path $tmp -Force | Out-Null
            $cfg = @{
                llama_server_exe = $tmp
                scan_paths = @()
                hardware = @{
                    gpu_name = $null
                    vram_total_mib = $null
                    cpu_cores_physical = $null
                }
            }
            Assert-True (Test-ConfigNeedsInit -cfg $cfg)
        } finally {
            if (Test-Path $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        }
    }

    It "does not recurse through node_modules for packaged engine roots" {
        $oldRoot = $script:CALIBR_ROOT
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-packaged-root-" + [guid]::NewGuid())
        try {
            $pkgRoot = Join-Path $tmp "node_modules\calibr"
            $engineRoot = Join-Path $pkgRoot "engine"
            $distRoot = Join-Path $pkgRoot "dist"
            New-Item -ItemType Directory -Path $engineRoot -Force | Out-Null
            New-Item -ItemType Directory -Path $distRoot -Force | Out-Null
            "{}" | Out-File -Encoding utf8 (Join-Path $pkgRoot "package.json")
            $fakeModelDir = Join-Path $tmp "node_modules\some-package\models"
            New-Item -ItemType Directory -Path $fakeModelDir -Force | Out-Null
            New-Item -ItemType File -Path (Join-Path $fakeModelDir "fake.gguf") -Force | Out-Null

            $script:CALIBR_ROOT = $engineRoot
            $roots = @(Find-ModelRoots)
            Assert-Equal 0 $roots.Count
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            if (Test-Path $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }
}

Exit-WithResults
