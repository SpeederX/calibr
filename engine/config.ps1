# Retained support module loaded by doctor.ps1.

# ============================================================================
# CONFIG LOADING (default <- local override, deep merge)
# ============================================================================
function Merge-Hashtables {
    param($base, $over)
    if ($null -eq $over) { return $base }
    foreach ($k in $over.Keys) {
        if ($base.ContainsKey($k) -and $base[$k] -is [hashtable] -and $over[$k] -is [hashtable]) {
            $base[$k] = Merge-Hashtables $base[$k] $over[$k]
        } else {
            $base[$k] = $over[$k]
        }
    }
    return $base
}

function ConvertTo-Hashtable {
    param($obj)
    if ($null -eq $obj) { return $null }
    if ($obj -is [System.Management.Automation.PSCustomObject]) {
        $h = @{}
        foreach ($p in $obj.PSObject.Properties) {
            $h[$p.Name] = ConvertTo-Hashtable $p.Value
        }
        return $h
    }
    if ($obj -is [array]) {
        # The leading comma prevents PowerShell from unwrapping single-element
        # arrays, which would turn ["path"] into the string "path" and break
        # any subsequent [0] index.
        $arr = @($obj | ForEach-Object { ConvertTo-Hashtable $_ })
        return ,$arr
    }
    return $obj
}

function Get-Config {
    if (-not (Test-Path $CALIBR_DEFAULT_CFG)) { throw "Missing config.default.json at $CALIBR_DEFAULT_CFG" }
    $defRaw = Get-Content $CALIBR_DEFAULT_CFG -Raw | ConvertFrom-Json
    $default = ConvertTo-Hashtable -obj $defRaw
    if (Test-Path $CALIBR_LOCAL_CFG) {
        $locRaw = Get-Content $CALIBR_LOCAL_CFG -Raw | ConvertFrom-Json
        $local = ConvertTo-Hashtable -obj $locRaw
        $default = Merge-Hashtables $default $local
    }
    # Strip _comment_* keys for cleanliness
    $result = @{}
    foreach ($k in $default.Keys) {
        if ($k -notmatch '^_comment') { $result[$k] = $default[$k] }
    }

    # Canonical VRAM budget: use NVIDIA FB Total - Reserved when available,
    # otherwise fall back to detected physical VRAM with explicit provenance.
    if ($result.hardware -and -not $result.hardware.vram_budget_mib) {
        if ($result.hardware.vram_driver_usable_mib) {
            $result.hardware.vram_budget_mib = $result.hardware.vram_driver_usable_mib
            $result.hardware.vram_budget_source = if ($result.hardware.vram_budget_source) { $result.hardware.vram_budget_source } else { "nvidia_fb_reserved" }
        } elseif ($result.hardware.gpu_backend_hint -eq "cuda" -or $result.hardware.gpu_name) {
            $fb = Get-NvidiaFbMemoryUsage
            if ($fb.vram_driver_usable_mib) {
                $result.hardware.vram_driver_usable_mib = $fb.vram_driver_usable_mib
                $result.hardware.vram_budget_mib = $fb.vram_driver_usable_mib
                $result.hardware.vram_budget_source = "nvidia_fb_reserved"
                if ($null -ne $fb.fb_reserved_mib) { $result.hardware.fb_reserved_mib = $fb.fb_reserved_mib }
                if ($fb.fb_total_mib -and -not $result.hardware.vram_total_mib) { $result.hardware.vram_total_mib = $fb.fb_total_mib }
            }
        }
        if (-not $result.hardware.vram_budget_mib -and $result.hardware.vram_total_mib) {
            $result.hardware.vram_budget_mib = $result.hardware.vram_total_mib
            $result.hardware.vram_budget_source = "physical_total_fallback"
        }
    }
    if ($result.hardware -is [hashtable]) {
        foreach ($legacyBudgetKey in @(
            ("vram" + "_safety_budget_mib"),
            ("vram" + "_safety_budget_pct")
        )) {
            $result.hardware.Remove($legacyBudgetKey) | Out-Null
        }
    }

    # Auto-detect hardware in memory when the configured values are incomplete.
    if ($result.hardware -and -not $result.hardware.vram_total_mib -and $result.hardware.auto_detect) {
        $detected = Get-DetectedHardware
        if ($detected.vram_total_mib) {
            $result.hardware.vram_total_mib = $detected.vram_total_mib
            if ($detected.vram_driver_usable_mib) {
                $result.hardware.vram_driver_usable_mib = $detected.vram_driver_usable_mib
                $result.hardware.vram_budget_mib = $detected.vram_driver_usable_mib
                $result.hardware.vram_budget_source = "nvidia_fb_reserved"
            } else {
                $result.hardware.vram_budget_mib = $detected.vram_total_mib
                $result.hardware.vram_budget_source = "physical_total_fallback"
            }
            if ($null -ne $detected.fb_reserved_mib) { $result.hardware.fb_reserved_mib = $detected.fb_reserved_mib }
            $result.hardware.gpu_name           = $detected.gpu_name
            $result.hardware.gpu_compute_cap    = $detected.gpu_compute_cap
            $result.hardware.gpu_backend_hint   = $detected.gpu_backend_hint
            $result.hardware.memory_unified     = $detected.memory_unified
            $result.hardware.unified_memory_total_mib = $detected.unified_memory_total_mib
            $result.hardware.cpu_cores_physical = $detected.cpu_cores_physical
            $result.hardware.cpu_threads_logical= $detected.cpu_threads_logical
        }
    }

    return $result
}
