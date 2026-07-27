# Unit tests for the config loader retained by Doctor.
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\doctor.ps1"

function With-TestConfigFiles {
    param(
        [hashtable]$Default,
        $Local = $null,
        [scriptblock]$Body
    )
    $oldDefault = $script:CALIBR_DEFAULT_CFG
    $oldLocal = $script:CALIBR_LOCAL_CFG
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-config-" + [guid]::NewGuid())
    try {
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        $script:CALIBR_DEFAULT_CFG = Join-Path $tmp "config.default.json"
        $script:CALIBR_LOCAL_CFG = Join-Path $tmp "config.json"
        $Default | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $script:CALIBR_DEFAULT_CFG -Encoding UTF8
        if ($null -ne $Local) {
            $Local | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $script:CALIBR_LOCAL_CFG -Encoding UTF8
        }
        & $Body
    } finally {
        $script:CALIBR_DEFAULT_CFG = $oldDefault
        $script:CALIBR_LOCAL_CFG = $oldLocal
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "ConvertTo-Hashtable" {
    It "recursively converts JSON objects and preserves single-item arrays" {
        $obj = '{"outer":{"items":["only"]}}' | ConvertFrom-Json
        $result = ConvertTo-Hashtable $obj
        Assert-True ($result -is [hashtable])
        Assert-True ($result.outer -is [hashtable])
        Assert-True ($result.outer.items -is [array])
        Assert-Equal 1 $result.outer.items.Count
        Assert-Equal "only" $result.outer.items[0]
    }
}

Describe "Merge-Hashtables" {
    It "deep-merges an override without dropping sibling defaults" {
        $base = @{ nested = @{ keep = "yes"; replace = "old" }; untouched = 42 }
        $merged = Merge-Hashtables $base @{ nested = @{ replace = "new" } }
        Assert-Equal "yes" $merged.nested.keep
        Assert-Equal "new" $merged.nested.replace
        Assert-Equal 42 $merged.untouched
    }
}

Describe "Get-Config" {
    It "loads default plus local override and strips top-level comment keys" {
        With-TestConfigFiles `
            -Default @{
                _comment_source = "not part of the runtime config"
                scan_paths = @("default")
                nested = @{ keep = "yes"; replace = "old" }
                hardware = @{
                    auto_detect = $false
                    vram_total_mib = 8192
                    vram_driver_usable_mib = 7680
                }
            } `
            -Local @{
                scan_paths = @("local")
                nested = @{ replace = "new" }
            } `
            -Body {
                $cfg = Get-Config
                Assert-False $cfg.ContainsKey("_comment_source")
                Assert-Equal 1 $cfg.scan_paths.Count
                Assert-Equal "local" $cfg.scan_paths[0]
                Assert-Equal "yes" $cfg.nested.keep
                Assert-Equal "new" $cfg.nested.replace
                Assert-Equal 7680 $cfg.hardware.vram_budget_mib
                Assert-Equal "nvidia_fb_reserved" $cfg.hardware.vram_budget_source
            }
    }

    It "works without a local config and removes retired safety-budget keys" {
        With-TestConfigFiles `
            -Default @{
                hardware = @{
                    auto_detect = $false
                    vram_total_mib = 4096
                    vram_safety_budget_mib = 3500
                    vram_safety_budget_pct = 90
                }
            } `
            -Body {
                $cfg = Get-Config
                Assert-Equal 4096 $cfg.hardware.vram_budget_mib
                Assert-Equal "physical_total_fallback" $cfg.hardware.vram_budget_source
                Assert-False $cfg.hardware.ContainsKey("vram_safety_budget_mib")
                Assert-False $cfg.hardware.ContainsKey("vram_safety_budget_pct")
            }
    }

    It "throws a clear error when the default config is absent" {
        $oldDefault = $script:CALIBR_DEFAULT_CFG
        try {
            $script:CALIBR_DEFAULT_CFG = Join-Path ([System.IO.Path]::GetTempPath()) ("missing-" + [guid]::NewGuid() + ".json")
            Assert-Throws { Get-Config } "Missing config.default.json"
        } finally {
            $script:CALIBR_DEFAULT_CFG = $oldDefault
        }
    }
}

Exit-WithResults
