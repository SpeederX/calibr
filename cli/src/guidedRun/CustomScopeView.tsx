import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import {
  readModelCatalog,
  saveUserPreset,
  type CatalogEntry,
} from "../engine.js";
import {
  catalogPickerModelMetadata,
  formatPickerModelMetadata,
} from "./pickerModelMetadata.js";

export interface CustomScopeModelChoice {
  value: string;
  label: string;
  searchText?: string;
  sizeBytes?: number;
  meta?: string;
}

interface SharedProps {
  onCancel: () => void;
  onBackToTiers?: () => void;
  singleContext?: boolean;
  initialContext?: number | null;
  initialCatalogIds?: readonly string[];
  initialContextSizes?: readonly number[] | null;
  contextOptions?: readonly number[];
  modelChoices?: readonly CustomScopeModelChoice[];
  initialSelectedValues?: readonly string[];
  allowSavePreset?: boolean;
  backLabel?: string;
}

type Props = SharedProps & (
  | {
      onSubmit: (catalogIdList: string, contextSizes?: number[]) => void;
      onSubmitValues?: (values: string[], contextSizes?: number[]) => void;
    }
  | {
      onSubmit?: never;
      onSubmitValues: (values: string[], contextSizes?: number[]) => void;
    }
);

// The five common choices remain available; configured and restored values
// extend this set so reopening the picker never drops a valid context.
const DEFAULT_CTX_OPTIONS = [16384, 32768, 65536, 131072, 262144];
const MODEL_PAGE_SIZE = 12;
const ctxLabel = (n: number) => `${Math.round(n / 1024)}k`;

type Mode = "nav" | "search" | "savePrompt";

// CustomScopeView v2: typed search filter + model checkboxes + context-size
// checkboxes (cross-product = bench scope) + save-as-user-preset.
export function CustomScopeView({
  onSubmit,
  onSubmitValues,
  onCancel,
  onBackToTiers,
  singleContext = false,
  initialContext = null,
  initialCatalogIds = [],
  initialContextSizes = null,
  contextOptions: providedContextOptions,
  modelChoices: providedModelChoices,
  initialSelectedValues,
  allowSavePreset,
  backLabel = "back to tiers",
}: Props) {
  const catalog = useMemo<CatalogEntry[]>(
    () => providedModelChoices ? [] : readModelCatalog(),
    [providedModelChoices],
  );
  const modelChoices = useMemo<CustomScopeModelChoice[]>(
    () => providedModelChoices
      ? [...providedModelChoices]
      : catalog.map(entry => {
          const tag = entry.sweep_hint ? `[${entry.sweep_hint}]` : "";
          const metadata = catalogPickerModelMetadata(entry);
          return {
            value: entry.id,
            label: entry.id,
            searchText: [entry.id, entry.model, entry.series, entry.variant].filter(Boolean).join(" "),
            sizeBytes: entry.size_bytes,
            meta: `${tag ? `${tag} | ` : ""}${formatPickerModelMetadata(metadata)} | ctx <= ${entry.max_context ?? "?"}`,
          };
        }),
    [catalog, providedModelChoices],
  );
  const savePresetEnabled = allowSavePreset ?? providedModelChoices === undefined;
  const contextOptions = useMemo<number[]>(() => [...new Set([
    ...DEFAULT_CTX_OPTIONS,
    ...(providedContextOptions ?? []),
    ...(initialContext === null ? [] : [initialContext]),
    ...(initialContextSizes ?? []),
  ].filter(value => Number.isSafeInteger(value) && value > 0))]
    .sort((left, right) => left - right), [
      initialContext,
      initialContextSizes,
      providedContextOptions,
    ]);
  const initialModelValues = initialSelectedValues
    ?? initialCatalogIds.map(id => id.trim()).filter(Boolean);
  const [checkedModels, setCheckedModels] = useState<Set<string>>(
    () => new Set(initialModelValues),
  );
  const [checkedCtx, setCheckedCtx] = useState<Set<number>>(() => {
    if (singleContext) {
      const selected = initialContext !== null
        ? initialContext
        : initialContextSizes?.length === 1 && contextOptions.includes(initialContextSizes[0]!)
          ? initialContextSizes[0]!
          : null;
      return selected !== null && contextOptions.includes(selected)
        ? new Set([selected])
        : new Set();
    }
    if (!initialContextSizes?.length) return new Set(contextOptions); // all on = full sweep
    return new Set(initialContextSizes.filter(context => contextOptions.includes(context)));
  });
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<Mode>("nav");
  const [saveName, setSaveName] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);

  // Filter against the caller-provided label/search metadata. Catalog choices
  // normalize id/model/series/variant into the same source-agnostic shape.
  const filtered = useMemo<CustomScopeModelChoice[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return modelChoices;
    return modelChoices.filter(choice =>
      [choice.label, choice.searchText, choice.meta]
        .some(value => (value ?? "").toLowerCase().includes(q))
    );
  }, [modelChoices, query]);

  // Flat navigable list: [filtered models] [ctx options] [apply] [back to tiers].
  const ctxStart = filtered.length;
  const submitIdx = filtered.length + contextOptions.length;
  const backToTiersIdx = submitIdx + 1;
  const total = backToTiersIdx + 1;
  const clampedCursor = Math.min(cursor, total - 1);
  const modelWindowStart = (() => {
    if (filtered.length <= MODEL_PAGE_SIZE) return 0;
    if (clampedCursor >= ctxStart) return 0;
    const centered = clampedCursor - Math.floor(MODEL_PAGE_SIZE / 2);
    return Math.max(0, Math.min(filtered.length - MODEL_PAGE_SIZE, centered));
  })();
  const visibleModels = filtered.slice(modelWindowStart, modelWindowStart + MODEL_PAGE_SIZE);

  const selectedValues = modelChoices
    .filter(choice => checkedModels.has(choice.value))
    .map(choice => choice.value);
  const ctxAllOn = !singleContext && checkedCtx.size === contextOptions.length;
  // Only send an explicit ctx set when the user actually narrowed it.
  const ctxForSubmit = ctxAllOn ? undefined : [...checkedCtx].sort((a, b) => a - b);
  const totalGB = modelChoices
    .filter(choice => checkedModels.has(choice.value))
    .reduce((acc, choice) => acc + (choice.sizeBytes || 0), 0) / (1024 ** 3);

  const toggleModel = (value: string) =>
    setCheckedModels(prev => { const n = new Set(prev); n.has(value) ? n.delete(value) : n.add(value); return n; });
  const toggleCtx = (n: number) =>
    setCheckedCtx(prev => {
      if (singleContext) return new Set([n]);
      const s = new Set(prev);
      s.has(n) ? s.delete(n) : s.add(n);
      return s;
    });

  const submit = () => {
    if (selectedValues.length === 0 || checkedCtx.size === 0) return;
    if (onSubmitValues) onSubmitValues(selectedValues, ctxForSubmit);
    else onSubmit?.(selectedValues.join(","), ctxForSubmit);
  };

  useInput((input, key) => {
    setNotice(null);

    if (mode === "search") {
      if (key.return || key.escape) { setMode("nav"); return; }
      if (key.backspace || key.delete) { setQuery(q => q.slice(0, -1)); setCursor(0); return; }
      if (input && /^[^\x00-\x1F\x7F]$/.test(input)) { setQuery(q => q + input); setCursor(0); }
      return;
    }

    if (mode === "savePrompt") {
      if (key.escape) { setMode("nav"); setSaveName(""); return; }
      if (key.return) {
        const name = saveName.trim().toLowerCase().replace(/\s+/g, "-");
        if (name && selectedValues.length > 0) {
          try { saveUserPreset(name, selectedValues, ctxForSubmit); setNotice(`saved preset '${name}' (${selectedValues.length} models)`); }
          catch (e) { setNotice(`save failed: ${String(e)}`); }
        }
        setMode("nav"); setSaveName("");
        return;
      }
      if (key.backspace || key.delete) { setSaveName(s => s.slice(0, -1)); return; }
      if (input && /^[\w.\- ]$/.test(input)) setSaveName(s => s + input);
      return;
    }

    // nav mode
    if (key.escape || input === "q") { onCancel(); return; }
    if (input === "/") { setMode("search"); return; }
    if (input === "a") { setCheckedModels(new Set(filtered.map(choice => choice.value))); return; }
    if (input === "x") { setCheckedModels(new Set()); return; }
    if (input === "s") { if (savePresetEnabled && selectedValues.length > 0) { setSaveName(""); setMode("savePrompt"); } return; }
    if (key.upArrow) { setCursor(c => Math.max(0, Math.min(c, total - 1) - 1)); return; }
    if (key.downArrow) { setCursor(c => Math.min(total - 1, c + 1)); return; }
    if (key.return || input === " ") {
      const c = clampedCursor;
      if (c < ctxStart) { const e = filtered[c]; if (e) toggleModel(e.value); }
      else if (c < submitIdx) { toggleCtx(contextOptions[c - ctxStart]); }
      else if (c === submitIdx) { submit(); }
      else { (onBackToTiers ?? onCancel)(); }
    }
  });

  return (
    <Box flexDirection="column">
      <Text bold color="cyan">{singleContext ? "custom - pick models + target context" : "custom — pick models × context sizes"}</Text>

      <Box marginTop={1}>
        <Text>
          <Text dimColor>search: </Text>
          {mode === "search"
            ? <Text color="cyan">{query}_</Text>
            : <Text>{query ? query : <Text dimColor>(press / to filter)</Text>}</Text>}
          {query && <Text dimColor>  · {filtered.length}/{modelChoices.length} match</Text>}
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {filtered.length === 0 && <Text dimColor>  (no models match the filter)</Text>}
        {filtered.length > MODEL_PAGE_SIZE && modelWindowStart > 0 && (
          <Text dimColor>  ... {modelWindowStart} model{modelWindowStart === 1 ? "" : "s"} above</Text>
        )}
        {visibleModels.map((choice, localIdx) => {
          const i = modelWindowStart + localIdx;
          const selected = clampedCursor === i;
          const mark = checkedModels.has(choice.value) ? "[x]" : "[ ]";
          return (
            <Text key={choice.value} color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "> " : "  "}{mark} {choice.label.padEnd(26)}
              {choice.meta && <Text dimColor>{choice.meta}</Text>}
            </Text>
          );
        })}
        {filtered.length > MODEL_PAGE_SIZE && modelWindowStart + MODEL_PAGE_SIZE < filtered.length && (
          <Text dimColor>
            {"  "}... {filtered.length - (modelWindowStart + MODEL_PAGE_SIZE)} model{filtered.length - (modelWindowStart + MODEL_PAGE_SIZE) === 1 ? "" : "s"} below
          </Text>
        )}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text dimColor>{singleContext ? "target context (select one):" : "context sizes (cross-product with selected models):"}</Text>
        {contextOptions.map((n, j) => {
          const idx = ctxStart + j;
          const selected = clampedCursor === idx;
          const mark = checkedCtx.has(n) ? "[x]" : "[ ]";
          return (
            <Text key={n} color={selected ? "cyan" : undefined} inverse={selected}>
              {selected ? "> " : "  "}{mark} {ctxLabel(n)}
            </Text>
          );
        })}
      </Box>

      <Box marginTop={1}>
        <Text color={clampedCursor === submitIdx ? "cyan" : (selectedValues.length > 0 ? "green" : "gray")} inverse={clampedCursor === submitIdx}>
          {clampedCursor === submitIdx ? "> " : "  "}{">"} apply selected ({selectedValues.length} model{selectedValues.length === 1 ? "" : "s"}{singleContext ? ` @ ${checkedCtx.size === 1 ? ctxLabel([...checkedCtx][0]!) : "no context"}` : ` x ${checkedCtx.size} ctx`}, ~{totalGB.toFixed(1)} GB)
        </Text>
      </Box>

      <Box>
        <Text color={clampedCursor === backToTiersIdx ? "cyan" : undefined} inverse={clampedCursor === backToTiersIdx}>
          {clampedCursor === backToTiersIdx ? "> " : "  "}{">"} {backLabel}
        </Text>
      </Box>

      {notice && <Box marginTop={1}><Text color="green">{notice}</Text></Box>}
      {savePresetEnabled && mode === "savePrompt" && (
        <Box marginTop={1}><Text>save as preset: <Text color="cyan">{saveName}_</Text> <Text dimColor>(enter to save · esc cancel)</Text></Text></Box>
      )}

      <Box marginTop={1} flexDirection="column">
        <Text dimColor>↑/↓ move/scroll · space/enter toggle/apply · / search · a all matches · x none{savePresetEnabled ? " · s save preset" : ""} · q/esc guided run</Text>
      </Box>
    </Box>
  );
}
