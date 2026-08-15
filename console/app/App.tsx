import { useEffect, useState } from "react";
import { existsSync } from "node:fs";
import { Box, Text, useApp, useInput } from "ink";
import { readStatus, traceAction, traceSessionEnd, traceSessionStart, type Status, type TraceContext } from "../api.js";
import { MainMenu } from "../mainMenu/MainMenu.js";
import { ReportBenchView } from "../guidedRun/ReportBenchView.js";
import { ResultView } from "../resultMenu/ResultView.js";
import { ResultsMenuView } from "../resultMenu/ResultsMenuView.js";
import { ResultsLogs } from "../resultMenu/ResultsLogs.js";
import { GuidedRunView, type GuidedRunSession } from "../guidedRun/GuidedRunView.js";
import { MultiModelCampaignView } from "../guidedRun/MultiModelCampaignView.js";
import type { MultiModelCampaignSpec } from "../guidedRun/multiModelCampaign.js";
import { LlamaConfigurationMenuView } from "../llamaMenu/LlamaConfigurationMenuView.js";
import { Doctor } from "../help/Doctor.js";
import { PreferencesView } from "../preferences/PreferencesView.js";

type Screen =
  | { kind: "menu" }
  | { kind: "help" }
  | { kind: "doctor" }
  | { kind: "allOptions" }
  | { kind: "llamaPath" }
  | { kind: "preferences" }
  | { kind: "run"; args: string[]; label: string; trace?: TraceContext; returnTo?: "menu" | "resultsMenu" }
  | { kind: "multiModelCampaign"; campaign: MultiModelCampaignSpec }
  | { kind: "resultsMenu" }
  | { kind: "results" }
  | { kind: "benchmarkLogs" };

type Badge = {
  text: string;
  color: "green" | "red";
};

type MenuItem = {
  id: string;
  label: string;
  description: string;
  badge?: Badge;
  run: () => void;
};

function readinessBadge(ready: boolean): Badge {
  return ready ? { text: "✓", color: "green" } : { text: "*", color: "red" };
}

function llamaPathIsReady(status: Status): boolean {
  const path = status.config.llama_server_exe;
  return Boolean(path && existsSync(path));
}

function renderRows(items: MenuItem[], cursor: number) {
  return items.map((item, index) => {
    const selected = index === cursor;
    return (
      <Box key={item.id}>
        <Text color={selected ? "cyan" : undefined} inverse={selected}>
          {selected ? "> " : "  "}
          {item.label.padEnd(20)}
        </Text>
        {item.badge && (
          <Text color={item.badge.color} bold>
            {item.badge.text}
          </Text>
        )}
        <Text dimColor>  {item.description}</Text>
      </Box>
    );
  });
}

export function App() {
  const { exit } = useApp();
  const [screen, setScreen] = useState<Screen>({ kind: "menu" });
  const [status, setStatus] = useState<Status>(() => readStatus());
  const [guidedSession, setGuidedSession] = useState<GuidedRunSession>({});
  const [menuCursor, setMenuCursor] = useState(0);
  const [helpCursor, setHelpCursor] = useState(0);

  useEffect(() => {
    traceSessionStart();
  }, []);

  // Refresh status whenever we return to the main menu readiness indicators.
  useEffect(() => {
    if (screen.kind === "menu") setStatus(readStatus());
  }, [screen.kind]);

  const mainItems: MenuItem[] = [
    {
      id: "guided-run",
      label: "guided run",
      description: "download, discover, plan, bench, report",
      run: () => setScreen({ kind: "allOptions" }),
    },
    {
      id: "results",
      label: "results",
      description: "browse benchmark results and run logs",
      run: () => setScreen({ kind: "resultsMenu" }),
    },
    {
      id: "llama-path",
      label: "configure llama path",
      description: "choose a llama.cpp server binary",
      badge: readinessBadge(llamaPathIsReady(status)),
      run: () => setScreen({ kind: "llamaPath" }),
    },
    {
      id: "preferences",
      label: "preferences",
      description: "user defaults and warnings",
      run: () => setScreen({ kind: "preferences" }),
    },
    {
      id: "help",
      label: "help",
      description: "doctor: check system & dependencies",
      run: () => setScreen({ kind: "help" }),
    },
  ];

  const helpItems: MenuItem[] = [
    {
      id: "doctor",
      label: "doctor",
      description: "sanity-check CPU/GPU/OS + deps, see fixes, export a bundle",
      run: () => setScreen({ kind: "doctor" }),
    },
  ];

  useInput((input, key) => {
    if (screen.kind === "menu") {
      if (input === "q" || key.escape) {
        traceAction({
          flow: "app",
          action: "quit",
          status: "completed",
          message: "app > quit",
        });
        traceSessionEnd("user quit from main menu");
        exit();
        return;
      }
      if (key.upArrow) {
        setMenuCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow) {
        setMenuCursor((c) => Math.min(mainItems.length - 1, c + 1));
        return;
      }
      if (key.return || input === " ") {
        mainItems[menuCursor]?.run();
        return;
      }
    }

    if (screen.kind === "help") {
      if (input === "q" || key.escape) {
        setScreen({ kind: "menu" });
        return;
      }
      if (key.upArrow) {
        setHelpCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow) {
        setHelpCursor((c) => Math.min(helpItems.length - 1, c + 1));
        return;
      }
      if (key.return || input === " ") {
        helpItems[helpCursor]?.run();
      }
    }
  });

  if (screen.kind === "multiModelCampaign") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <MultiModelCampaignView campaign={screen.campaign} onExit={() => setScreen({ kind: "menu" })} />
      </Box>
    );
  }
  if (screen.kind === "run") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <ReportBenchView
          args={screen.args}
          label={screen.label}
          trace={screen.trace}
          onExit={() => setScreen({ kind: screen.returnTo ?? "menu" })}
          onDeepValidation={(args, label) => setScreen({
            kind: "run",
            args,
            label,
            trace: {
              flow: "guided-run",
              action: "validate long-context depth",
              message: "post-report long-context depth validation",
            },
          })}
        />
      </Box>
    );
  }

  if (screen.kind === "results") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <ResultView
          onExit={() => setScreen({ kind: "resultsMenu" })}
          onRun={(args, label) => setScreen({
            kind: "run",
            args,
            label,
            trace: {
              flow: "results",
              action: "re-run selected config",
              message: "results > re-run selected config",
              details: { label },
            },
          })}
        />
      </Box>
    );
  }

  if (screen.kind === "benchmarkLogs") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <ResultsLogs onExit={() => setScreen({ kind: "resultsMenu" })} />
      </Box>
    );
  }

  if (screen.kind === "resultsMenu") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <ResultsMenuView
          onResults={() => setScreen({ kind: "results" })}
          onLogs={() => setScreen({ kind: "benchmarkLogs" })}
          onRegenerateReport={() => setScreen({
            kind: "run",
            args: ["report", "-RefreshCurrent"],
            label: "regenerate report",
            returnTo: "resultsMenu",
            trace: {
              flow: "results",
              action: "regenerate report",
              message: "results > regenerate report",
            },
          })}
          onExit={() => setScreen({ kind: "menu" })}
        />
      </Box>
    );
  }

  if (screen.kind === "allOptions") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <GuidedRunView
          session={guidedSession}
          onSessionChange={(patch) => setGuidedSession((current) => ({ ...current, ...patch }))}
          onRun={(args, label, trace) => setScreen({ kind: "run", args, label, trace })}
          onCampaign={(campaign) => setScreen({ kind: "multiModelCampaign", campaign })}
          onCancel={() => setScreen({ kind: "menu" })}
        />
      </Box>
    );
  }

  if (screen.kind === "llamaPath") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <LlamaConfigurationMenuView onCancel={() => setScreen({ kind: "menu" })} />
      </Box>
    );
  }

  if (screen.kind === "preferences") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <PreferencesView onExit={() => setScreen({ kind: "menu" })} />
      </Box>
    );
  }

  if (screen.kind === "doctor") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <Doctor onExit={() => setScreen({ kind: "help" })} />
      </Box>
    );
  }

  if (screen.kind === "help") {
    return (
      <Box flexDirection="column" paddingX={1} paddingY={1}>
        <Text bold>help</Text>
        <Box marginTop={1} flexDirection="column">
          {renderRows(helpItems, helpCursor)}
        </Box>
        <Box marginTop={1}>
          <Text dimColor>up/down to move | enter to open | q/esc back</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
      <MainMenu status={status} />
      <Box marginTop={1} flexDirection="column">
        <Text bold>what next?</Text>
        <Box marginTop={1} flexDirection="column">
          {renderRows(mainItems, menuCursor)}
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>up/down to move | enter to open | q to quit</Text>
          <Text dimColor>
            <Text color="green">✓</Text> ready | <Text color="red">*</Text> needs attention
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
