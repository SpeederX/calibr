import { spawnSync } from "node:child_process";

export interface LlamaCapabilities {
  executable: string;
  version: string;
  options: string[];
  cacheTypesK: string[];
  cacheTypesV: string[];
  helpExitCode: number | null;
  ok: boolean;
  error: string | null;
}

interface ParsedOptionToken {
  name: string;
  inlineValue: string | null;
}

const CLI_OPTION_PATTERN = /(?:^|[,\s])(-{1,2}[a-z][a-z0-9-]*)/gi;

function optionBlock(help: string, option: string): string {
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex((line) =>
    new RegExp(`(?:^|[,\\s])${escapeRegExp(option)}(?:[=,\\s]|$)`, "i").test(
      line,
    ),
  );
  if (start < 0) return "";

  const block = [lines[start]];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s*-{1,2}[a-z0-9]/i.test(lines[index])) break;
    block.push(lines[index]);
  }
  return block.join(" ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function allowedValues(help: string, option: string): string[] {
  const match = optionBlock(help, option).match(
    /allowed values:\s*([a-z0-9_]+(?:\s*,\s*[a-z0-9_]+)*)/i,
  );
  if (!match) return [];

  return match[1]
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseOptionToken(token: string): ParsedOptionToken | null {
  const match = token.match(/^(-{1,2}[a-z][a-z0-9-]*)(?:=(.*))?$/i);
  if (!match) return null;
  return {
    name: match[1],
    inlineValue: match[2] ?? null,
  };
}

function optionValue(
  args: string[],
  index: number,
  inlineValue: string | null,
): string | null {
  return inlineValue ?? args[index + 1] ?? null;
}

export function parseLlamaHelp(
  help: string,
  executable = "",
): LlamaCapabilities {
  const options = new Set<string>();
  for (const line of help.split(/\r?\n/)) {
    if (!/^\s*-{1,2}[a-z0-9]/i.test(line)) continue;
    for (const match of line.matchAll(CLI_OPTION_PATTERN))
      options.add(match[1]);
  }

  const hasOptions = options.size > 0;
  return {
    executable,
    version: "unknown",
    options: [...options].sort(),
    cacheTypesK: allowedValues(help, "--cache-type-k"),
    cacheTypesV: allowedValues(help, "--cache-type-v"),
    helpExitCode: 0,
    ok: hasOptions,
    error: hasOptions
      ? null
      : "llama-server help did not expose any CLI options",
  };
}

/**
 * llama-server --version is not consistent across upstream builds: some
 * releases print a numeric version without the release's `b` tag.  The
 * installed release directory remains trustworthy provenance for calibr's
 * managed and explicitly selected binaries, so use it only as a fallback.
 */
export function inferLlamaServerVersion(
  versionOutput: string,
  executable: string,
): string {
  const reportedTag = /\bb\d{4,}\b/i.exec(versionOutput)?.[0];
  if (reportedTag) return reportedTag.toLowerCase();
  const pathTag = /\bb\d{4,}\b/i.exec(executable)?.[0];
  return pathTag ? pathTag.toLowerCase() : (versionOutput || "unknown");
}

export function inspectLlamaServer(executable: string): LlamaCapabilities {
  const help = spawnSync(executable, ["--help"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const helpText = `${help.stdout ?? ""}\n${help.stderr ?? ""}`;
  const capabilities = parseLlamaHelp(helpText, executable);

  const version = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const versionText = `${version.stdout ?? ""}\n${version.stderr ?? ""}`
    .trim()
    .split(/\r?\n/)[0];

  capabilities.version = inferLlamaServerVersion(versionText, executable);
  capabilities.helpExitCode = help.status;
  if (help.error) {
    capabilities.ok = false;
    capabilities.error = help.error.message;
  }
  return capabilities;
}

export function supportsOption(
  capabilities: LlamaCapabilities,
  ...names: string[]
): boolean {
  const available = new Set(capabilities.options);
  return names.some((name) => available.has(name));
}

export function compatibleCacheType(
  requested: string,
  allowed: string[],
  fallbacks = ["q8_0", "f16"],
): string | null {
  if (allowed.length === 0 || allowed.includes(requested)) return requested;
  return (
    fallbacks.find((candidate) => allowed.includes(candidate)) ??
    allowed[0] ??
    null
  );
}

export function validateLlamaArgs(
  args: string[],
  capabilities: LlamaCapabilities,
): string[] {
  const issues: string[] = [];
  const available = new Set(capabilities.options);

  for (let index = 0; index < args.length; index += 1) {
    const parsed = parseOptionToken(args[index]);
    if (!parsed) continue;

    if (!available.has(parsed.name)) {
      issues.push(`unsupported option ${parsed.name}`);
    }

    const value = optionValue(args, index, parsed.inlineValue);
    if (
      (parsed.name === "--cache-type-k" || parsed.name === "-ctk") &&
      value &&
      capabilities.cacheTypesK.length > 0 &&
      !capabilities.cacheTypesK.includes(value)
    ) {
      issues.push(`unsupported K cache type ${value}`);
    }

    if (
      (parsed.name === "--cache-type-v" || parsed.name === "-ctv") &&
      value &&
      capabilities.cacheTypesV.length > 0 &&
      !capabilities.cacheTypesV.includes(value)
    ) {
      issues.push(`unsupported V cache type ${value}`);
    }
  }

  return [...new Set(issues)];
}
