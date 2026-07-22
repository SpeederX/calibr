// The local model-folder sub-flow (non-Windows manual path entry; Windows
// uses the native folder picker directly from GuidedRunView and never enters
// these phases): type/paste a path, confirm creating it if missing, and
// confirm the scan result. GuidedRunView keeps owning modelFolderDraft and
// all the validation/side-effecting logic (normalizedModelFolder,
// saveModelFolder, mkdirSync, traceAction); these views only own navigation.
import React from "react";
import { Box, Text, useInput } from "ink";

interface ModelFolderInputViewProps {
  value: string;
  error?: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function ModelFolderInputView({ value, error, onChange, onSubmit, onCancel }: ModelFolderInputViewProps) {
  useInput((input, key) => {
    if (key.escape) { onCancel(); return; }
    if (key.return) { onSubmit(); return; }
    if (key.backspace || key.delete || input === "\u007f") { onChange(value.slice(0, -1)); return; }
    if (input && !key.ctrl && !key.meta) { onChange(value + input); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">model folder</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>Paste or type the folder that contains local .gguf files.</Text>
        <Text dimColor>Catalog downloads are also stored here when you choose to keep them.</Text>
        <Text dimColor>Use <Text color="cyan">&lt;CURRENT_PATH&gt;</Text> for the folder where calibr was launched.</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text>path: <Text color="cyan">{value || "(empty)"}</Text></Text>
        {error && <Text color="red">{error}</Text>}
      </Box>
      <Box marginTop={1}><Text dimColor>enter saves | backspace edits | esc cancels</Text></Box>
    </Box>
  );
}

interface ModelFolderCreateViewProps {
  path: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ModelFolderCreateView({ path, onConfirm, onCancel }: ModelFolderCreateViewProps) {
  useInput((input, key) => {
    if (key.escape || input === "q" || input === "n" || input === "N") { onCancel(); return; }
    if (key.return || input === "y" || input === "Y") { onConfirm(); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="yellow">model folder does not exist</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>calibr could not find this folder:</Text>
        <Text color="cyan">{path}</Text>
      </Box>
      <Box marginTop={1}>
        <Text>Create it now? <Text color="cyan">[y/n]</Text></Text>
      </Box>
      <Box marginTop={1}><Text dimColor>enter/y creates | n/q/esc back</Text></Box>
    </Box>
  );
}

interface ModelFolderSavedViewProps {
  path: string;
  count: number;
  created: boolean;
  onDismiss: () => void;
}

export function ModelFolderSavedView({ path, count, created, onDismiss }: ModelFolderSavedViewProps) {
  useInput(() => { onDismiss(); });

  return (
    <Box flexDirection="column">
      <Text bold color="green">model folder saved</Text>
      <Box marginTop={1} flexDirection="column">
        <Text>folder: <Text color="cyan">{path}</Text></Text>
        <Text>
          In the path provided, we found <Text color="cyan">{count}</Text>{" "}
          model{count === 1 ? "" : "s"} available.
        </Text>
        {created && <Text dimColor>The folder was created because it did not exist.</Text>}
      </Box>
      <Box marginTop={1}><Text dimColor>press any key to return</Text></Box>
    </Box>
  );
}
