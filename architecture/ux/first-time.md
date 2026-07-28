# UX flow: first run

## Goal

Reach a useful guided benchmark through the app.

## Flow

1. Install the package and run `calibr`.
2. Let hardware detection populate the initial defaults.
3. Select or download a compatible `llama-server` build when none is
   configured.
4. Choose local models or a curated catalog level.
5. Review the policy summary and start guided run.

The CLI and Node workflow own prompts, choices, progress, recovery guidance,
setup, discovery, planning, benchmarking, and report publication for supported
CUDA runs. Doctor and its export are Node-owned. On Windows, the packaged native
helper owns system file/folder dialogs and mandatory process/WDDM/system
telemetry; it does not fall back to PowerShell.
Personal absolute paths are persisted locally and redacted or normalized in
shared reports.

## Recovery

If setup is incomplete, guided run repairs it before benchmarking. Preferences
and **configure llama path** cover normal changes; **help → doctor** handles
diagnostics.
