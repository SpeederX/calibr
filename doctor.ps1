#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Config = "",
    [switch]$Json,
    [switch]$Export,
    [string]$ExportPath = "",
    [switch]$Extended
)

# The Node CLI uses this narrow PowerShell boundary only for the portable
# system doctor. Benchmark and workflow orchestration are Node-owned.
$script:CALIBR_ROOT = $PSScriptRoot
$script:CALIBR_DEFAULT_CFG = Join-Path $script:CALIBR_ROOT "config.default.json"
$script:CALIBR_LOCAL_CFG = if ($Config) { $Config } else { Join-Path $script:CALIBR_ROOT "config.json" }
$script:CALIBR_DATA_DIR = if ($env:CALIBR_DATA_DIR) { $env:CALIBR_DATA_DIR } else { Join-Path $script:CALIBR_ROOT "data" }
if (-not (Test-Path -LiteralPath $script:CALIBR_DATA_DIR)) {
    New-Item -ItemType Directory -Path $script:CALIBR_DATA_DIR -Force | Out-Null
}

$engineDir = Join-Path $script:CALIBR_ROOT "engine"
foreach ($module in @("platform.ps1", "config.ps1", "llama.ps1", "doctor.ps1")) {
    $modulePath = Join-Path $engineDir $module
    if (-not (Test-Path -LiteralPath $modulePath)) {
        throw "Missing doctor module: $modulePath"
    }
    . $modulePath
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-Doctor
}
