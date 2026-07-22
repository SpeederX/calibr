// Generic numeric field editor reused for every target-setup number (context
// capacity, parallelism, validation depth, minimum evidence tokens).
// GuidedRunView owns the draft text and validation/save logic
// (saveTargetNumber); this view only owns digit entry and reports the
// current draft back through onChange.
import React from "react";
import { Box, Text, useInput } from "ink";

interface TargetNumberInputViewProps {
  label: string;
  value: string;
  error?: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function TargetNumberInputView({ label, value, error, onChange, onSubmit, onCancel }: TargetNumberInputViewProps) {
  useInput((input, key) => {
    if (key.escape) { onCancel(); return; }
    if (key.return) { onSubmit(); return; }
    if (key.backspace || key.delete || input === "\u007f") { onChange(value.slice(0, -1)); return; }
    if (input && /^\d+$/.test(input)) { onChange((value + input).slice(0, 10)); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">{label}</Text>
      <Box marginTop={1} flexDirection="column">
        <Text>value: <Text color="cyan">{value || "(empty)"}</Text></Text>
        {error && <Text color="red">{error}</Text>}
      </Box>
      <Box marginTop={1}><Text dimColor>enter saves | backspace edits | esc cancels</Text></Box>
    </Box>
  );
}
