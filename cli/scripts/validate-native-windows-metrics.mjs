#!/usr/bin/env node
// Manual UAT only. Compare the persistent native helper with the retained
// PowerShell provider on this Node process or an explicit target PID. It
// changes no runtime provider selection and intentionally never treats
// volatile rate deltas as a pass/fail condition.

import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  powerShellWindowsMetricProvider,
} from "../dist/engine/bench/metricsPoller.js";
import {
  createNativeWindowsMetricProvider,
} from "../dist/engine/bench/nativeWindowsMetricProvider.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const defaultHelper = resolve(repoRoot, "native", "win-metrics", "calibr-win-metrics.exe");
const requiredProcessFields = [
  "process_working_set_mib",
  "process_private_bytes_mib",
  "process_disk_read_bytes",
  "process_page_faults",
];
const fields = [
  ...requiredProcessFields,
  "process_virtual_bytes_mib",
  "shared_mib",
  "disk_read_mb_s",
  "system_page_reads_per_sec",
  "system_pages_input_per_sec",
  "pagefile_usage_pct",
];

function usage() {
  return [
    "Usage: node scripts/validate-native-windows-metrics.mjs [--helper <path>] [--pid <n>] [--samples <n>] [--interval-ms <n>]",
    `Default helper: ${defaultHelper}`,
  ].join("\n");
}

function positiveInt(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function parseArgs(argv) {
  const options = { helper: defaultHelper, pid: process.pid, samples: 4, intervalMs: 1_100 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    const value = argv[index + 1];
    if (arg === "--helper") options.helper = value ?? "";
    else if (arg === "--pid") options.pid = positiveInt(value, "--pid");
    else if (arg === "--samples") options.samples = positiveInt(value, "--samples");
    else if (arg === "--interval-ms") options.intervalMs = positiveInt(value, "--interval-ms");
    else throw new Error(`unknown argument: ${arg}`);
    index += 1;
  }
  return options;
}

function available(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function shown(value) {
  return available(value) ? Number(value).toFixed(3) : "unavailable";
}

async function timed(read) {
  const started = performance.now();
  const value = await read();
  return { value, elapsedMs: performance.now() - started };
}

async function sample(provider, pid) {
  const systemMetrics = await timed(() => provider.sampleSystemMetrics());
  const processMetrics = await timed(() => provider.sampleProcessHostMetrics(pid));
  return {
    values: { ...processMetrics.value, ...systemMetrics.value },
    elapsedMs: processMetrics.elapsedMs + systemMetrics.elapsedMs,
    processMs: processMetrics.elapsedMs,
    systemMs: systemMetrics.elapsedMs,
  };
}

function printPair(index, native, powerShell) {
  console.log(`\nSample ${index}: native ${native.elapsedMs.toFixed(1)} ms (process ${native.processMs.toFixed(1)}, system ${native.systemMs.toFixed(1)}) | PowerShell ${powerShell.elapsedMs.toFixed(1)} ms (process ${powerShell.processMs.toFixed(1)}, system ${powerShell.systemMs.toFixed(1)})`);
  console.log("field                               native       PowerShell       delta   native/PS available");
  for (const field of fields) {
    const left = native.values[field];
    const right = powerShell.values[field];
    const delta = available(left) && available(right) ? Number(left) - Number(right) : null;
    console.log(
      `${field.padEnd(35)} ${shown(left).padStart(11)} ${shown(right).padStart(16)} ${delta === null ? "n/a".padStart(11) : delta.toFixed(3).padStart(11)} ${String(available(left)).padStart(6)}/${String(available(right)).padEnd(5)}`,
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error(`manual UAT requires Windows x64; got ${process.platform}/${process.arch}`);
  }
  if (!options.helper || !existsSync(options.helper)) {
    throw new Error(`native helper not found: ${options.helper}`);
  }

  let fallbackCalls = 0;
  const guardedFallback = {
    async sampleProcessHostMetrics(pid) {
      fallbackCalls += 1;
      return powerShellWindowsMetricProvider.sampleProcessHostMetrics(pid);
    },
    async sampleSystemMetrics() {
      fallbackCalls += 1;
      return powerShellWindowsMetricProvider.sampleSystemMetrics();
    },
  };
  const native = createNativeWindowsMetricProvider({
    helperPath: options.helper,
    fallback: guardedFallback,
  });
  const failures = [];
  console.log(`Native helper: ${options.helper}`);
  console.log(`Target PID: ${options.pid}; samples: ${options.samples}; cadence: ${options.intervalMs} ms`);

  try {
    console.log("Warming both providers at the production system -> process order...");
    for (let index = 0; index < 2; index += 1) {
      await sample(native, options.pid);
      await sample(powerShellWindowsMetricProvider, options.pid);
      if (index === 0) await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
    }
    if (!native.nativeAvailable || fallbackCalls > 0) {
      throw new Error("native helper failed during warm-up and used the PowerShell fallback");
    }

    for (let index = 1; index <= options.samples; index += 1) {
      const nativeSample = await sample(native, options.pid);
      const powerShellSample = await sample(powerShellWindowsMetricProvider, options.pid);
      printPair(index, nativeSample, powerShellSample);

      if (!native.nativeAvailable) {
        failures.push(`native helper disabled during sample ${index}; PowerShell fallback was used`);
      }
      if (fallbackCalls > 0) {
        failures.push(`native provider used the PowerShell fallback during sample ${index}`);
      }
      for (const field of requiredProcessFields) {
        if (!available(nativeSample.values[field])) {
          failures.push(`native ${field} unavailable at sample ${index}`);
        }
      }
      if (index < options.samples) await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
    }
  } finally {
    native.close();
  }

  if (failures.length) {
    console.error(`\nSTRUCTURAL UAT FAILURE (${failures.length}):`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  } else {
    console.log("\nUAT structural checks passed. Availability and rate deltas above are observational, not pass/fail thresholds.");
  }
}

main().catch((error) => {
  console.error(`native Windows metrics UAT failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
