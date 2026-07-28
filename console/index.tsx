#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

function packageVersion(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
      if (pkg.name === "calibr" && typeof pkg.version === "string") return pkg.version;
    } catch { /* keep walking from source or dist/console to the package root */ }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return "unknown";
}

function usageText(): string {
  return [
    `calibr ${packageVersion()}`,
    "",
    "Benchmark llama.cpp models and recommend measured configurations for your hardware.",
    "",
    "Usage:",
    "  calibr              open the interactive console",
    "  calibr --help       show this help",
    "  calibr --version    print the package version",
    "",
    "Supported Guided Run platforms/backends:",
    "  Windows 10/11 + NVIDIA CUDA",
    "  Linux + NVIDIA CUDA",
    "",
    "Other backends stop as unsupported; they do not use a legacy fallback.",
    "",
  ].join("\n");
}

const cliArgs = process.argv.slice(2);
if (cliArgs.some(arg => arg === "--help" || arg === "-h" || arg === "help")) {
  process.stdout.write(usageText());
  process.exit(0);
}
if (cliArgs.some(arg => arg === "--version" || arg === "-v" || arg === "version")) {
  process.stdout.write(`${packageVersion()}\n`);
  process.exit(0);
}
if (cliArgs.length > 0) {
  process.stderr.write(`Unknown argument(s): ${cliArgs.join(" ")}\n\n${usageText()}`);
  process.exit(2);
}

// Guided Run is Node-owned and has no backend-based workflow fallback.
if (process.platform !== "win32" && process.platform !== "linux") {
  process.stderr.write(
    `calibr does not support platform '${process.platform}'.\n` +
    "Supported Guided Run platforms: Windows and Linux with NVIDIA CUDA.\n"
  );
  process.exit(2);
}

const { default: React } = await import("react");
const { render } = await import("ink");
const { App } = await import("./app/App.js");

render(React.createElement(App));
