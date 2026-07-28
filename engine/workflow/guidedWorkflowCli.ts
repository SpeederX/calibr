#!/usr/bin/env node
// Node process boundary for Ink Guided Run. It emits the stable marker lines
// consumed by the current views.
import { parseGuidedWorkflowArgs } from "./guidedWorkflowArgs.js";
import { runNodeGuidedWorkflow, stopNodeGuidedWorkflow } from "./guidedWorkflowHost.js";

function write(line: string): void { process.stdout.write(`${line}\n`); }

async function main(argv: readonly string[]): Promise<number> {
  const controller = new AbortController();
  let interrupted = false;
  const cancel = (signal: string): void => {
    if (interrupted) return;
    interrupted = true;
    controller.abort(`guided workflow cancelled by ${signal}`);
    stopNodeGuidedWorkflow();
  };
  process.once("SIGINT", () => cancel("SIGINT"));
  process.once("SIGTERM", () => cancel("SIGTERM"));
  try {
    const options = parseGuidedWorkflowArgs(argv);
    const output = await runNodeGuidedWorkflow(options, {
      effects: { emitRawLine: write },
    }, controller.signal);
    if (output.status === "failed") {
      write(`[FAIL] ${output.error ?? "Node Guided Run failed"}`);
      return 1;
    }
    if (output.status === "aborted") {
      write(`[ABORT] ${output.error ?? "Node Guided Run cancelled"}`);
      return 130;
    }
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    write(`${interrupted ? "[ABORT]" : "[FAIL]"} ${message}`);
    return interrupted ? 130 : 1;
  } finally {
    stopNodeGuidedWorkflow();
  }
}

const code = await main(process.argv.slice(2));
process.exitCode = code;
