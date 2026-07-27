# Unit tests for llama.cpp discovery and inspection retained by Doctor.
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\doctor.ps1"

Describe "llama.cpp discovery" {
    It "includes a Guided Run cached llama-server under CALIBR_DATA_DIR" {
        $oldData = $script:CALIBR_DATA_DIR
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-llama-find-" + [guid]::NewGuid())
        try {
            $script:CALIBR_DATA_DIR = $tmp
            $serverDir = Join-Path (Join-Path (Join-Path $tmp "llama-bin") "b9360") "cuda-13.1"
            New-Item -ItemType Directory -Path $serverDir -Force | Out-Null
            $server = Join-Path $serverDir ("llama-server$script:ExeExt")
            New-Item -ItemType File -Path $server -Force | Out-Null

            $found = @(Find-LlamaServerExe)
            Assert-True ($found -contains $server) "cached server path should be discoverable"
        } finally {
            $script:CALIBR_DATA_DIR = $oldData
            if (Test-Path -LiteralPath $tmp) {
                Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

Describe "llama.cpp version inspection" {
    It "falls back to the official build tag embedded in the executable path" {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-llama-version-b12345-" + [guid]::NewGuid())
        try {
            New-Item -ItemType Directory -Path $tmp -Force | Out-Null
            $server = Join-Path $tmp ("llama-server$script:ExeExt")
            New-Item -ItemType File -Path $server -Force | Out-Null
            Assert-Equal "b12345" (Get-LlamaServerVersion -Exe $server)
        } finally {
            if (Test-Path -LiteralPath $tmp) {
                Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    It "returns null for a missing executable" {
        $missing = Join-Path ([System.IO.Path]::GetTempPath()) ("missing-llama-" + [guid]::NewGuid() + $script:ExeExt)
        Assert-Equal $null (Get-LlamaServerVersion -Exe $missing)
    }
}

Describe "llama.cpp backend inspection" {
    It "detects backend libraries beside llama-server" {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-llama-backends-" + [guid]::NewGuid())
        try {
            New-Item -ItemType Directory -Path $tmp -Force | Out-Null
            $server = Join-Path $tmp ("llama-server$script:ExeExt")
            New-Item -ItemType File -Path $server -Force | Out-Null
            New-Item -ItemType File -Path (Join-Path $tmp ("ggml-cuda." + $script:LibExt)) -Force | Out-Null
            New-Item -ItemType File -Path (Join-Path $tmp ("ggml-cpu." + $script:LibExt)) -Force | Out-Null

            $backends = Get-LlamaBackends -exe $server
            Assert-True $backends.cuda
            Assert-True $backends.cpu
            Assert-False $backends.vulkan
        } finally {
            if (Test-Path -LiteralPath $tmp) {
                Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    It "reports a missing CUDA backend for an NVIDIA GPU" {
        $cfg = @{ hardware = @{ gpu_name = "NVIDIA GeForce RTX 2070" } }
        $backends = @{ cuda=$false; vulkan=$false; metal=$false; hip=$false; sycl=$false; cpu=$true }
        $warnings = @(Test-BackendHealthy -cfg $cfg -backends $backends)
        Assert-Equal 1 $warnings.Count
        Assert-True ($warnings[0] -match "NO CUDA backend")
    }

    It "accepts a CUDA backend for an NVIDIA GPU" {
        $cfg = @{ hardware = @{ gpu_name = "NVIDIA GeForce RTX 2070" } }
        $backends = @{ cuda=$true; vulkan=$false; metal=$false; hip=$false; sycl=$false; cpu=$true }
        $warnings = @(Test-BackendHealthy -cfg $cfg -backends $backends)
        Assert-Equal 0 $warnings.Count
    }
}

Exit-WithResults
