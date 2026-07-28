# Windows native adapters

The Node CLI packages two x64 executables: the mandatory persistent sampler
`adapters/windows/bin/win32-x64/calibr-metrics-adapter.exe`, and the optional
one-shot picker `adapters/windows/bin/win32-x64/calibr-dialog-adapter.exe`. A missing, timed-out,
crashed, malformed, or protocol-incompatible telemetry adapter aborts the
benchmark with `native_telemetry_unavailable`; there is no alternate provider.
Missing picker support, a picker failure, or cancellation falls back to manual
path input and never changes telemetry eligibility.

It reads newline-delimited JSON requests from stdin. Every request must include
the target `pid` and an explicit `kind`:

```json
{"pid": 1234, "kind": "process"}
{"pid": 1234, "kind": "system"}
```

`process` samples only PID-scoped sources; `system` samples only system/WDDM
sources. Fields outside the requested kind are `-1`. The response echoes both
the `pid` and `kind`. `all` is retained only for the helper self-test, not as a
benchmark request. A request line longer than 4,096 bytes is rejected.

Each response is one JSON line with stable numeric fields. `-1` means the
metric was unavailable; the protocol never substitutes zero for an unavailable
counter.

```json
{"ok":true,"pid":1234,"kind":"process","process_working_set_mib":42.000,"process_private_bytes_mib":18.000,"process_virtual_bytes_mib":-1,"process_disk_read_bytes":4096.000,"process_page_faults":12.000,"shared_mib":-1,"disk_read_mb_s":-1,"system_page_reads_per_sec":-1,"system_pages_input_per_sec":-1,"pagefile_usage_pct":-1}
```

## Build and smoke test

Open a Visual Studio Developer Command Prompt, then run:

```cmd
cd adapters\windows\native
build.cmd ..\bin\win32-x64\calibr-metrics-adapter.exe ..\bin\win32-x64\calibr-dialog-adapter.exe
```

The script compiles with `cl.exe`, the static C/C++ runtime (`/MT`), and
reproducible-build metadata, links only the Windows SDK libraries `pdh.lib` and
`psapi.lib`, `ole32.lib`, `shell32.lib`, and `uuid.lib`, rejects dynamic Visual
C++ runtime dependencies, and runs
`--self-test`. No third-party library, Node native addon, PowerShell, or
hard-coded localized counter path is used.

## Native picker adapter

The separate picker executable provides Windows file and folder dialogs. It is
one-shot and never initializes the telemetry sampler:

```cmd
calibr-dialog-adapter.exe --pick-file --title "Choose llama-server" --initial-dir "C:\\models" --filter "Executables|*.exe|All files|*.*"
calibr-dialog-adapter.exe --pick-folder --title "Choose model folder" --initial-dir "C:\\models"
```

Both use the Win32 Common Item Dialog (`IFileOpenDialog`) and write one selected
absolute path as UTF-8 to stdout. Cancel is successful (`exit 0`) with no
stdout; malformed arguments or a dialog failure write a diagnostic to stderr
and return a non-zero exit code. File filters use the Windows dialog syntax
`label|pattern|label|pattern`.

## Sources and exactness

| Field | Native source | Compatibility note |
|---|---|---|
| `process_working_set_mib` | `GetProcessMemoryInfo` `WorkingSetSize` | Process working-set bytes converted to MiB. |
| `process_private_bytes_mib` | `GetProcessMemoryInfo` `PrivateUsage` | Private committed bytes converted to MiB. |
| `process_disk_read_bytes` | `GetProcessIoCounters` `ReadTransferCount` | Cumulative process read bytes; Node can derive a rate from successive samples. |
| `process_page_faults` | `GetProcessMemoryInfo` `PageFaultCount` | Cumulative count; Node can derive a rate. |
| system counters | `PdhAddEnglishCounterW` | Uses English PDH API paths, not localized counter names. |
| `process_virtual_bytes_mib` | PDH localized `Process(*)\\ID Process` + `Virtual Bytes`, matched by PID | Uses the supported Process performance counter rather than an undocumented `NtQueryInformationProcess` substitute. It is `-1` when that provider or the PID instance is unavailable. |

For wildcard counters the helper follows the PDH locale-safe procedure: add the
English path with `PdhAddEnglishCounterW`, obtain PDH's localized full path via
`PdhGetCounterInfoW`, expand that localized wildcard, then add each localized
instance with `PdhAddCounterW`. Disk/page/pagefile rate counters use one
persistent query. WDDM shared usage uses a fresh, short-lived query per
`system` request after expanding a cached localized wildcard, so disappeared
adapter instances cannot accumulate retained PDH handles. `Process(*)`
instances are matched through the localized `ID Process` counter before reading
their paired `Virtual Bytes` counter; a same-PID miss rebuilds the instance set
on the next attempt instead of becoming a permanent `-1`.

A first `system` request can return `-1` for rate counters: PDH requires two
collection intervals before a rate is valid. The `--self-test` exercises a
process sample and a system sample separately, waits for a second interval, and
verifies the current process' working set, private bytes, virtual bytes, I/O
read bytes, and page-fault count. WDDM and some system counters are legitimately
absent on supported Windows systems and are not self-test gates.

Windows exposes cumulative I/O byte counters as 64-bit integers, while the
native JSON path represents them as JavaScript numbers. Values above
`2^53 - 1` therefore have JavaScript's sub-integer precision limit; derived
rates remain based on successive cumulative samples.

The native-only boundary preserves the established metric fields, units,
sampling cadence, and unavailable-value semantics. Helper availability is a
runtime prerequisite, not a measurement substitution: if the protocol fails,
the attempt stops instead of emitting an eligible partial-telemetry row.
