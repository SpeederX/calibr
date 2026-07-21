#!/usr/bin/env node
import { inspectLlamaServer } from "./llamaCompatibility.js";

const USAGE = "usage: llamaCompatibilityCli <llama-server>";
const executable = process.argv[2];

if (!executable) {
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
} else {
  const result = inspectLlamaServer(executable);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
