import React, { useState } from "react";
import { Box, Text, useInput } from "ink";

interface Props {
  options: readonly number[];
  current: number | null;
  onSelect: (contextTokens: number) => void;
  onManual: () => void;
  onCancel: () => void;
}

export function formatContextChoice(contextTokens: number): string {
  const kib = contextTokens / 1024;
  const short = Number.isInteger(kib) ? `${kib}k` : contextTokens.toLocaleString("en-US");
  return `${short} (${contextTokens} tokens)`;
}

export function targetContextCapacityLabel(
  targetContextTokens: number | null,
  selectedContextOptions: readonly number[],
): string {
  if (targetContextTokens !== null) return `${targetContextTokens} tokens`;
  const count = new Set(selectedContextOptions.filter(value => Number.isSafeInteger(value) && value > 0)).size;
  if (count > 1) return `conflict: ${count} contexts selected - choose one`;
  if (count === 1) return "1 context selected - choose one";
  return "<choose> tokens";
}

export function TargetContextChoiceView({ options, current, onSelect, onManual, onCancel }: Props) {
  const uniqueOptions = [...new Set(options)]
    .filter((value) => Number.isSafeInteger(value) && value > 0)
    .sort((left, right) => left - right);
  const manualIdx = uniqueOptions.length;
  const backIdx = manualIdx + 1;
  const [cursor, setCursor] = useState(() => {
    const currentIndex = current === null ? -1 : uniqueOptions.indexOf(current);
    return currentIndex >= 0 ? currentIndex : 0;
  });

  useInput((input, key) => {
    if (key.escape || input === "q") { onCancel(); return; }
    if (key.upArrow || input === "k") { setCursor(value => Math.max(0, value - 1)); return; }
    if (key.downArrow || input === "j") { setCursor(value => Math.min(backIdx, value + 1)); return; }
    if (!key.return && input !== " ") return;
    if (cursor < uniqueOptions.length) { onSelect(uniqueOptions[cursor]!); return; }
    if (cursor === manualIdx) { onManual(); return; }
    onCancel();
  });

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">context capacity</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>
          {uniqueOptions.length > 0
            ? "Choose one context already selected for this scope, or enter another value."
            : "No context is preselected for this scope. Enter a value explicitly."}
        </Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {uniqueOptions.map((value, index) => {
          const selected = cursor === index;
          const mark = current === value ? "[x]" : "[ ]";
          return (
            <Text key={value} color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "> " : "  "}{mark} {formatContextChoice(value)}
            </Text>
          );
        })}
        <Text color={cursor === manualIdx ? "cyan" : undefined} inverse={cursor === manualIdx}>
          {cursor === manualIdx ? "> " : "  "}{">"} enter a different context
        </Text>
        <Text color={cursor === backIdx ? "cyan" : undefined} inverse={cursor === backIdx}>
          {cursor === backIdx ? "> " : "  "}{">"} back
        </Text>
      </Box>
      <Box marginTop={1}><Text dimColor>up/down to move | enter to select | q/esc back</Text></Box>
    </Box>
  );
}
