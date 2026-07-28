import { runGuidedEngine } from "../../adapters/process/guidedProcess.ts";

const run = runGuidedEngine(["all", "-DefinitelyInvalid"]);
let output = "";
run.proc.stdout?.on("data", (chunk) => {
  output += String(chunk);
});
run.proc.stderr?.on("data", (chunk) => {
  output += String(chunk);
});
const code = await run.done;

if (
  code !== 1
  || !output.includes(
    "[FAIL] unsupported Node Guided Run option '-DefinitelyInvalid'",
  )
  || output.includes("MODULE_NOT_FOUND")
) {
  process.stderr.write(
    `source Guided worker probe failed: code=${code}\n${output}`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write("source Guided worker probe: PASS\n");
}
