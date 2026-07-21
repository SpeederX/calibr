# Subprocess boundary test for the internal Guided Run decision-only handoff.
. "$PSScriptRoot\..\harness.ps1"

$labRoot = (Resolve-Path "$PSScriptRoot\..\..").Path

Describe "Guided decision output dispatch" {
    It "rejects the internal output path outside the all command without changing report state" {
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-dispatch-test-{0}" -f ([guid]::NewGuid()))
        $tmpData = Join-Path $tmpRoot 'data'
        $tmpBats = Join-Path $tmpData 'bats'
        New-Item -ItemType Directory -Path $tmpBats -Force | Out-Null

        $reportPath = Join-Path $tmpData 'report.html'
        $reportV2Path = Join-Path $tmpData 'report-v2.html'
        $recommendationPath = Join-Path $tmpData 'recommendation.json'
        $launcherPath = Join-Path $tmpBats 'recommended.bat'
        $decisionPath = Join-Path $tmpRoot 'decision.json'
        Set-Content -LiteralPath $reportPath -Value 'legacy-report'
        Set-Content -LiteralPath $reportV2Path -Value 'v2-report'
        Set-Content -LiteralPath $recommendationPath -Value 'recommendation'
        Set-Content -LiteralPath $launcherPath -Value 'launcher'

        $previousDataDir = $env:CALIBR_DATA_DIR
        $env:CALIBR_DATA_DIR = $tmpData
        try {
            $labScript = Join-Path $labRoot 'calibr.ps1'
            $powerShellExecutable = (Get-Process -Id $PID).Path
            $powerShellArgs = @('-NoProfile')
            if ($env:OS -eq 'Windows_NT') { $powerShellArgs += @('-ExecutionPolicy', 'Bypass') }
            $powerShellArgs += @('-File', $labScript, 'report', '-GuidedDecisionOutputPath', $decisionPath)
            $output = & $powerShellExecutable @powerShellArgs 2>&1 | Out-String
            $exitCode = $LASTEXITCODE

            Assert-True ($exitCode -ne 0) "dispatch must fail closed"
            Assert-True ($output -match 'internal handoff valid only with the all command')
            Assert-False (Test-Path -LiteralPath $decisionPath)
            Assert-Equal 'legacy-report' ((Get-Content -LiteralPath $reportPath -Raw).Trim())
            Assert-Equal 'v2-report' ((Get-Content -LiteralPath $reportV2Path -Raw).Trim())
            Assert-Equal 'recommendation' ((Get-Content -LiteralPath $recommendationPath -Raw).Trim())
            Assert-Equal 'launcher' ((Get-Content -LiteralPath $launcherPath -Raw).Trim())
        } finally {
            if ($null -eq $previousDataDir) {
                Remove-Item Env:\CALIBR_DATA_DIR -ErrorAction SilentlyContinue
            } else {
                $env:CALIBR_DATA_DIR = $previousDataDir
            }
            if (Test-Path -LiteralPath $tmpRoot) {
                Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

Exit-WithResults
