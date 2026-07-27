// The llama.cpp setup sub-flow: choose download vs. scan-local, enter a
// build tag, pick among local candidates, or handle the no-candidates-found
// case. Each view owns only its own cursor/navigation; GuidedRunView keeps
// owning the actual decision state (llamaDecision, phase) and passes it down
// as props/callbacks, same pattern as CustomScopeView/TargetContextChoiceView.
import React, { type Dispatch, type SetStateAction } from "react";
import { Box, Text, useInput } from "ink";
import type { LlamaServerCandidate } from "../engine.js";

interface LlamaSourceViewProps {
  cursor: number;
  onCursorChange: Dispatch<SetStateAction<number>>;
  onChooseDownload: () => void;
  onChooseLocal: () => void;
  onCancel: () => void;
}

export function LlamaSourceView({ cursor, onCursorChange, onChooseDownload, onChooseLocal, onCancel }: LlamaSourceViewProps) {
  useInput((input, key) => {
    if (key.escape || input === "q") { onCancel(); return; }
    if (key.upArrow || input === "k") { onCursorChange(c => Math.max(0, c - 1)); return; }
    if (key.downArrow || input === "j") { onCursorChange(c => Math.min(2, c + 1)); return; }
    if (key.return || input === " ") {
      if (cursor === 0) onChooseDownload();
      else if (cursor === 1) onChooseLocal();
      else onCancel();
    }
  });

  const sourceRows = [
    "download official NVIDIA CUDA llama.cpp",
    "scan existing llama-server",
    "back",
  ];
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">llama.cpp setup</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>llama_server_exe is not configured. Choose how guided run should continue.</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {sourceRows.map((label, i) => {
          const selected = i === cursor;
          return (
            <Text key={label} color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "> " : "  "}{label}
            </Text>
          );
        })}
      </Box>
      <Box marginTop={1}><Text dimColor>up/down to move | enter to select | q/esc back</Text></Box>
    </Box>
  );
}

interface LlamaDownloadVersionViewProps {
  value: string;
  error?: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onBack: () => void;
}

export function LlamaDownloadVersionView({ value, error, onChange, onSubmit, onBack }: LlamaDownloadVersionViewProps) {
  useInput((input, key) => {
    if (key.escape) { onBack(); return; }
    if (key.return) { onSubmit(); return; }
    if (key.backspace || key.delete) { onChange(value.slice(0, -1)); return; }
    if (input && /^[bB0-9]+$/.test(input)) { onChange((value + input).slice(0, 11)); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">download NVIDIA CUDA llama.cpp</Text>
      <Box marginTop={1} flexDirection="column">
        <Text>build tag: <Text color="cyan">{value || "(latest)"}</Text></Text>
        <Text dimColor>Enter b&lt;number&gt; or digits only. Leave empty for latest.</Text>
        {error && <Text color="red">{error}</Text>}
      </Box>
      <Box marginTop={1}><Text dimColor>type build | enter continue | backspace edit | esc back</Text></Box>
    </Box>
  );
}

interface LlamaLocalPickViewProps {
  candidates: readonly LlamaServerCandidate[];
  cursor: number;
  onCursorChange: Dispatch<SetStateAction<number>>;
  onPick: (candidate: LlamaServerCandidate) => void;
  onCancel: () => void;
}

export function LlamaLocalPickView({ candidates, cursor, onCursorChange, onPick, onCancel }: LlamaLocalPickViewProps) {
  useInput((input, key) => {
    if (key.escape || input === "q") { onCancel(); return; }
    if (key.upArrow || input === "k") { onCursorChange(c => Math.max(0, c - 1)); return; }
    if (key.downArrow || input === "j") { onCursorChange(c => Math.min(candidates.length - 1, c + 1)); return; }
    if (key.return || input === " ") {
      const picked = candidates[cursor];
      if (picked) onPick(picked);
    }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">choose local llama-server</Text>
      <Box marginTop={1} flexDirection="column">
        {candidates.map((candidate, i) => {
          const selected = i === cursor;
          return (
            <Text key={candidate.path} color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "> " : "  "}{candidate.label}
            </Text>
          );
        })}
      </Box>
      <Box marginTop={1}><Text dimColor>up/down to move | enter to use | q/esc back</Text></Box>
    </Box>
  );
}

interface LlamaNoLocalViewProps {
  onDownload: () => void;
  onCancel: () => void;
}

export function LlamaNoLocalView({ onDownload, onCancel }: LlamaNoLocalViewProps) {
  useInput((input, key) => {
    if (key.escape || input === "q") { onCancel(); return; }
    if (input === "d" || input === "D" || key.return) { onDownload(); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="yellow">no local llama-server found</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>calibr did not find llama-server on PATH, in its llama-bin folder, or nearby folders.</Text>
        <Text>Press <Text color="cyan">enter</Text> to download official NVIDIA CUDA llama.cpp, or <Text color="cyan">q</Text> to go back.</Text>
      </Box>
    </Box>
  );
}
