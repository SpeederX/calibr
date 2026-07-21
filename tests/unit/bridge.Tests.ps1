# Unit tests for the PS<->Node bridge adapter (engine/bridge.ps1).
. "$PSScriptRoot\..\harness.ps1"
. "$PSScriptRoot\..\..\calibr.ps1"

Describe "Resolve-CalibrTsDispatcher" {
    It "finds the local cli/dist dispatcher for standalone repo runs" {
        $oldRoot = $script:CALIBR_ROOT
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-resolve-{0}" -f [guid]::NewGuid().ToString('N'))
        $dispatcher = Join-Path $tmpRoot "cli\dist\engine\bridge\dispatcherCli.js"
        New-Item -ItemType Directory -Path (Split-Path $dispatcher -Parent) -Force | Out-Null
        Set-Content -LiteralPath $dispatcher -Value "stub" -Encoding UTF8
        try {
            $script:CALIBR_ROOT = $tmpRoot
            $env:CALIBR_TS_DISPATCHER = $null
            Assert-Equal $dispatcher (Resolve-CalibrTsDispatcher)
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            $env:CALIBR_TS_DISPATCHER = $oldOverride
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "prefers CALIBR_TS_DISPATCHER when set and present on disk" {
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-override-{0}.js" -f [guid]::NewGuid().ToString('N'))
        Set-Content -LiteralPath $tmp -Value "stub" -Encoding UTF8
        try {
            $env:CALIBR_TS_DISPATCHER = $tmp
            Assert-Equal $tmp (Resolve-CalibrTsDispatcher)
        } finally {
            $env:CALIBR_TS_DISPATCHER = $oldOverride
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }

    It "ignores CALIBR_TS_DISPATCHER when the override path does not exist" {
        $oldRoot = $script:CALIBR_ROOT
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-fallback-{0}" -f [guid]::NewGuid().ToString('N'))
        $dispatcher = Join-Path $tmpRoot "cli\dist\engine\bridge\dispatcherCli.js"
        New-Item -ItemType Directory -Path (Split-Path $dispatcher -Parent) -Force | Out-Null
        Set-Content -LiteralPath $dispatcher -Value "stub" -Encoding UTF8
        try {
            $script:CALIBR_ROOT = $tmpRoot
            $env:CALIBR_TS_DISPATCHER = Join-Path $tmpRoot "does-not-exist.js"
            Assert-Equal $dispatcher (Resolve-CalibrTsDispatcher)
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            $env:CALIBR_TS_DISPATCHER = $oldOverride
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It "returns an empty string when no dispatcher build can be found" {
        $oldRoot = $script:CALIBR_ROOT
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-missing-{0}" -f [guid]::NewGuid().ToString('N'))
        try {
            $script:CALIBR_ROOT = $tmpRoot
            $env:CALIBR_TS_DISPATCHER = $null
            Assert-Equal "" (Resolve-CalibrTsDispatcher)
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            $env:CALIBR_TS_DISPATCHER = $oldOverride
        }
    }

    It "caches per (override, root) pair instead of re-resolving identical inputs" {
        $oldRoot = $script:CALIBR_ROOT
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-cache-{0}" -f [guid]::NewGuid().ToString('N'))
        $dispatcher = Join-Path $tmpRoot "cli\dist\engine\bridge\dispatcherCli.js"
        New-Item -ItemType Directory -Path (Split-Path $dispatcher -Parent) -Force | Out-Null
        Set-Content -LiteralPath $dispatcher -Value "stub" -Encoding UTF8
        try {
            $script:CALIBR_ROOT = $tmpRoot
            $env:CALIBR_TS_DISPATCHER = $null
            Assert-Equal $dispatcher (Resolve-CalibrTsDispatcher)
            Remove-Item -LiteralPath $dispatcher -Force
            # Still cached: deleting the file after the first resolution must not
            # change the answer for the same (override, root) cache key.
            Assert-Equal $dispatcher (Resolve-CalibrTsDispatcher)
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            $env:CALIBR_TS_DISPATCHER = $oldOverride
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "ConvertTo-ProcessArgument" {
    It "wraps a plain value in quotes" {
        Assert-Equal '"hello"' (ConvertTo-ProcessArgument "hello")
    }
    It "escapes embedded double quotes" {
        Assert-Equal '"a\"b"' (ConvertTo-ProcessArgument 'a"b')
    }
    It "returns a quoted empty string for `$null" {
        Assert-Equal '""' (ConvertTo-ProcessArgument $null)
    }
}

Describe "Invoke-TsBridge" {
    It "returns `$null when the dispatcher build cannot be resolved" {
        $oldRoot = $script:CALIBR_ROOT
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-invoke-missing-{0}" -f [guid]::NewGuid().ToString('N'))
        try {
            $script:CALIBR_ROOT = $tmpRoot
            $env:CALIBR_TS_DISPATCHER = $null
            Assert-Equal $null (Invoke-TsBridge -Op "bridge.echo" -Payload @{ a = 1 })
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            $env:CALIBR_TS_DISPATCHER = $oldOverride
        }
    }

    It "never throws even when the resolved dispatcher is not runnable JavaScript" {
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-garbage-{0}.js" -f [guid]::NewGuid().ToString('N'))
        Set-Content -LiteralPath $tmp -Value "this is not valid javascript {{{" -Encoding UTF8
        try {
            $env:CALIBR_TS_DISPATCHER = $tmp
            $result = Invoke-TsBridge -Op "bridge.echo" -Payload @{ a = 1 }
            Assert-Equal $null $result
        } finally {
            $env:CALIBR_TS_DISPATCHER = $oldOverride
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe "Start-TsBridgeProcess" {
    It "returns `$null when the dispatcher build cannot be resolved" {
        $oldRoot = $script:CALIBR_ROOT
        $oldOverride = $env:CALIBR_TS_DISPATCHER
        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("calibr-bridge-start-missing-{0}" -f [guid]::NewGuid().ToString('N'))
        try {
            $script:CALIBR_ROOT = $tmpRoot
            $env:CALIBR_TS_DISPATCHER = $null
            Assert-Equal $null (Start-TsBridgeProcess -Op "bench.coordinate" -Payload @{ a = 1 })
        } finally {
            $script:CALIBR_ROOT = $oldRoot
            $env:CALIBR_TS_DISPATCHER = $oldOverride
        }
    }
}

Exit-WithResults
