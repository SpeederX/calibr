// Pre-launch confirmation dialogs shown right before onRun/advanceFromGate
// fires: the disk-space pre-flight gate (only when fetching from the
// catalog) and the cached-results reuse prompt (only when data/results/
// already has entries). GuidedRunView keeps owning every side effect
// (advanceFromGate, buildArgs, traceForRun, onRun); these views only render
// the confirmation and report the choice back.
import React from "react";
import { Box, Text, useInput } from "ink";
import { formatBytes } from "../engine.js";
import type { DownloadRetention } from "./guidedRunReducer.js";

interface GateViewProps {
  destination: string;
  effectiveDownloadRetention: DownloadRetention;
  entryCount: number;
  cachedCount: number;
  toDownload: number;
  totalDownload: number;
  required: number;
  available: number;
  sufficient: boolean;
  onProceed: () => void;
  onCancel: () => void;
}

export function GateView({
  destination,
  effectiveDownloadRetention,
  entryCount,
  cachedCount,
  toDownload,
  totalDownload,
  required,
  available,
  sufficient,
  onProceed,
  onCancel,
}: GateViewProps) {
  useInput((input, key) => {
    if (key.escape || input === "q" || input === "n" || input === "N") { onCancel(); return; }
    if (sufficient && (key.return || input === "y" || input === "Y" || input === " ")) { onProceed(); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color={sufficient ? "yellow" : "red"}>pre-flight: download space check</Text>
      <Box marginTop={1} flexDirection="column">
        <Text>destination: <Text color="cyan">{destination}</Text></Text>
        <Text>catalog entries in scope: <Text color="cyan">{entryCount}</Text></Text>
        <Text>already available locally: <Text color="green">{cachedCount}</Text></Text>
        <Text>files to download: <Text color={toDownload > 0 ? "yellow" : "green"}>{toDownload}</Text></Text>
        <Text>total download transfer: <Text color="cyan">{formatBytes(totalDownload)}</Text></Text>
        <Text>additional disk required by retention policy: <Text color="cyan">{formatBytes(required)}</Text></Text>
        <Text>free on destination: <Text color={sufficient ? "green" : "red"}>{formatBytes(available)}</Text></Text>
      </Box>
      <Box marginTop={1}>
        {sufficient ? (
          <Text color="yellow">
            The campaign will transfer {formatBytes(totalDownload)} in total
            {cachedCount > 0 ? ` (${cachedCount} already cached).` : "."}
            {effectiveDownloadRetention === "keep-all"
              ? ` Keeping all downloads requires ${formatBytes(required)} of additional disk. Proceed?`
              : ` Cleanup needs up to ${formatBytes(required)} for the largest downloaded file. Proceed?`}
          </Text>
        ) : (
          <Text color="red">
            Not enough free space on {destination}: need {formatBytes(required)},
            have {formatBytes(available)}. Free up space or change the model folder.
          </Text>
        )}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>
          {sufficient ? "y/enter to proceed · n/esc to back out" : "esc/q to go back"}
        </Text>
      </Box>
    </Box>
  );
}

interface CachePromptViewProps {
  cachedCount: number;
  onUseCache: () => void;
  onRerunAll: () => void;
  onCancel: () => void;
}

export function CachePromptView({ cachedCount, onUseCache, onRerunAll, onCancel }: CachePromptViewProps) {
  useInput((input, key) => {
    if (key.escape || input === "q") { onCancel(); return; }
    if (input === "y" || input === "Y") { onUseCache(); return; }
    if (input === "n" || input === "N") { onRerunAll(); }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="yellow">
        {cachedCount} cached result{cachedCount === 1 ? "" : "s"} found in data\results\.
      </Text>
      <Box marginTop={1}>
        <Text>
          Use the cached results and only bench the new configs?{" "}
          <Text color="cyan">[y/n]</Text>
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text dimColor>y = use cache, bench only new · n = re-run every config from scratch · q/esc = back</Text>
      </Box>
    </Box>
  );
}
