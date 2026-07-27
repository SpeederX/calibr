// The multi-tier "benchmark scope" picker: check one or more catalog tiers
// (or "all"), jump into the exact model/context picker (CustomScopeView), or
// apply the checked tiers back to GuidedRunView. GuidedRunView keeps owning
// the cursor/checked state (both live on its Phase union, same as before)
// and the actual scope-application logic (applyScopeSelection); this view
// only owns navigation and reports patches back up.
import React from "react";
import { Box, Text, useInput } from "ink";
import type { Preset } from "../engine.js";

interface ScopeSelectorViewProps {
  choices: readonly string[];
  presets: Record<string, Preset>;
  cursor: number;
  checked: readonly string[];
  onCursorChange: (cursor: number) => void;
  onCheckedChange: (checked: string[]) => void;
  onOpenCustom: () => void;
  onApply: (checked: string[]) => void;
  onCancel: () => void;
}

export function ScopeSelectorView({
  choices,
  presets,
  cursor,
  checked,
  onCursorChange,
  onCheckedChange,
  onOpenCustom,
  onApply,
  onCancel,
}: ScopeSelectorViewProps) {
  const customIdx = choices.length;
  const applyIdx = customIdx + 1;
  const backIdx = applyIdx + 1;

  useInput((input, key) => {
    if (key.escape || input === "q") { onCancel(); return; }
    if (key.upArrow || input === "k") { onCursorChange(Math.max(0, cursor - 1)); return; }
    if (key.downArrow || input === "j") { onCursorChange(Math.min(backIdx, cursor + 1)); return; }
    if (key.return || input === " ") {
      const idx = cursor;
      if (idx < choices.length) {
        const picked = choices[idx]!;
        if (picked === "all") { onCheckedChange(["all"]); return; }
        const nextChecked = new Set(checked);
        nextChecked.delete("all");
        nextChecked.has(picked) ? nextChecked.delete(picked) : nextChecked.add(picked);
        onCheckedChange([...nextChecked]);
        return;
      }
      if (idx === customIdx) { onOpenCustom(); return; }
      if (idx === applyIdx) { onApply([...checked]); return; }
      onCancel();
    }
  });

  const checkedSet = new Set(checked);
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">benchmark scope</Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>Pick one or more catalog tiers, or open the exact model picker.</Text>
        <Text dimColor>Multi-tier scopes preserve the exact selected catalog entries.</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {choices.map((name, i) => {
          const selected = cursor === i;
          const mark = checkedSet.has(name) ? "[x]" : "[ ]";
          const p = presets[name];
          const label = name === "all"
            ? "all catalog entries"
            : `${name}${p?.max_ctx ? ` · max ctx ${p.max_ctx}` : ""}`;
          return (
            <Text key={name} color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "> " : "  "}{mark} {label}
            </Text>
          );
        })}
        <Text color={cursor === customIdx ? "cyan" : undefined} inverse={cursor === customIdx}>
          {cursor === customIdx ? "> " : "  "}{">"} custom: pick exact models × context sizes
        </Text>
        <Text color={cursor === applyIdx ? "green" : undefined} inverse={cursor === applyIdx}>
          {cursor === applyIdx ? "> " : "  "}{">"} apply selected tiers
        </Text>
        <Text color={cursor === backIdx ? "cyan" : undefined} inverse={cursor === backIdx}>
          {cursor === backIdx ? "> " : "  "}back
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text dimColor>↑/↓ move · space/enter toggle/open/apply · q/esc back</Text>
      </Box>
    </Box>
  );
}
