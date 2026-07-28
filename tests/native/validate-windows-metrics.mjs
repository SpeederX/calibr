#!/usr/bin/env node
// Manual native-only UAT for the packaged Windows telemetry helper.

import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createNativeWindowsMetricProvider } from "../../dist/adapters/windows/metricsAdapter.js";

const here = dirname(fileURLToPath(import.meta.url));
const defaultHelper = resolve(here, "..", "..", "adapters", "windows", "bin", "win32-x64", "calibr-metrics-adapter.exe");
const requiredProcessFields = [
  "process_working_set_mib",
  "process_private_bytes_mib",
  "process_virtual_bytes_mib",
  "process_disk_read_bytes",
  "process_page_faults",
];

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
      console.log("Usage: node tests/native/validate-windows-metrics.mjs [--helper <path>] [--pid <n>] [--samples <n>] [--interval-ms <n>]");
      process.exit(0);
    }
    const value = argv[++index];
    if (arg === "--helper") options.helper = value ?? "";
    else if (arg === "--pid") options.pid = positiveInt(value, "--pid");
    else if (arg === "--samples") options.samples = positiveInt(value, "--samples");
    else if (arg === "--interval-ms") options.intervalMs = positiveInt(value, "--interval-ms");
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function finiteCounter(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error(`native telemetry UAT requires Windows x64; got ${process.platform}/${process.arch}`);
  }
  if (!existsSync(options.helper)) throw new Error(`native helper not found: ${options.helper}`);

  const provider = createNativeWindowsMetricProvider({ helperPath: options.helper });
  const failures = [];
  try {
    for (let index = 1; index <= options.samples; index += 1) {
      const started = performance.now();
      const system = await provider.sampleSystemMetrics();
      const processMetrics = await provider.sampleProcessHostMetrics(options.pid);
      const elapsedMs = performance.now() - started;
      console.log(JSON.stringify({ sample: index, elapsed_ms: Number(elapsedMs.toFixed(2)), ...processMetrics, ...system }));

      for (const field of requiredProcessFields) {
        if (!finiteCounter(processMetrics[field])) failures.push(`${field} unavailable at sample ${index}`);
      }
      if (index < options.samples) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, options.intervalMs));
      }
    }
  } finally {
    provider.close();
  }

  if (failures.length > 0) throw new Error(failures.join("; "));
  console.log("Native telemetry UAT passed.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
