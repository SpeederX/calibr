import type { ChildProcess } from "node:child_process";

/** Shared child-process shape used by Node workflow hosts. */
export interface EngineRun {
  proc: ChildProcess;
  done: Promise<number>;
}

/** Keep local model paths out of action traces regardless of process owner. */
export function redactEngineArgsForTrace(args: string[]): string[] {
  const redacted = [...args];
  for (let i = 0; i < redacted.length - 1; i++) {
    if (redacted[i] === "-ScanPath" || redacted[i] === "-Destination") {
      redacted[i + 1] = "<model_folder_dir>";
      i++;
    } else if (redacted[i] === "-ModelPath") {
      redacted[i + 1] = "<model_file>";
      i++;
    } else if (redacted[i] === "-ModelPathsJson") {
      redacted[i + 1] = "<model_files_json>";
      i++;
    }
  }
  return redacted;
}
