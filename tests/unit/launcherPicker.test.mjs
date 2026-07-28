import assert from "node:assert/strict";
import test from "node:test";

const { nativePickerArgs, nativePickerHelperPath } = await import("../../dist/adapters/windows/dialogAdapter.js");

test("native picker resolves the package-root helper rather than dist/bin", () => {
  const helper = nativePickerHelperPath().replace(/\\/g, "/");
  assert.match(helper, /\/adapters\/windows\/bin\/win32-x64\/calibr-dialog-adapter\.exe$/);
  assert.doesNotMatch(helper, /\/dist\/adapters\/windows\/bin\//);
});

test("native file picker forwards title, initial directory, and filter", () => {
  assert.deepEqual(
    nativePickerArgs("file", {
      title: "Choose llama-server",
      initialDir: "C:\\models",
      filter: "Executables|*.exe|All files|*.*",
    }),
    [
      "--pick-file",
      "--title",
      "Choose llama-server",
      "--initial-dir",
      "C:\\models",
      "--filter",
      "Executables|*.exe|All files|*.*",
    ],
  );
});

test("native folder picker does not pass file-only filters", () => {
  assert.deepEqual(
    nativePickerArgs("folder", {
      title: "Choose model folder",
      initialDir: "C:\\models",
      filter: "Ignored|*.gguf",
    }),
    ["--pick-folder", "--title", "Choose model folder", "--initial-dir", "C:\\models"],
  );
});
