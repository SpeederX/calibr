// catalog.download <- modelDownloadCli, catalog.intake <- modelIntakeCli.
// Both are mechanical moves of each former CLI wrapper's logic (unchanged);
// only the CLI entrypoint (argv/--json-file reading, direct stdout write of
// the final line) was dropped in favor of the bridge op wiring.
//
// Both preserve a deliberate stdout side-channel: [phase]/[dldone]/[warn]
// progress markers are written directly to stdout DURING the op, ahead of
// the dispatcher's own final enveloped JSON line. The PS call sites
// (engine/catalog.ps1) already separate "["-prefixed progress lines from
// the trailing "{"-prefixed JSON line over a merged stdout+stderr stream -
// this is the exact protocol S0 found and flagged to preserve, not clean up
// (moving progress to stderr would be a transport/behavior change this
// refactor does not make).
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileDownloadInfo } from "@huggingface/hub";
import { downloadModel, type DownloadModelPayload, type DownloadModelResult } from "../catalog/modelDownload.js";
import { realDownloadDeps } from "../catalog/nodeDownloadDeps.js";
import {
  intakeModel,
  planCatalogIntake,
  type CatalogEntryInput,
  type IntakeDeps,
  type IntakeFs,
} from "../catalog/modelIntake.js";
import { readGgufHeaderMetadata, readGgufHeaderMetadataRemote } from "../discover/ggufMetadata.js";
import type { OpHandler } from "./contract.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function downloadFailure(reason: string): DownloadModelResult {
  return { ok: false, action: "restart", bytes: 0, expectedBytes: 0, sha: null, verified: false, reason };
}

// catalog.download: no upfront payload validation in the original either -
// a malformed payload flows straight into downloadModel() and whatever it
// throws is caught below, exactly as before.
async function catalogDownloadOp(payload: unknown): Promise<unknown> {
  let result: DownloadModelResult;
  try {
    process.stdout.write("[phase] downloading\n");
    result = await downloadModel(payload as DownloadModelPayload, realDownloadDeps());
    if (result.ok && result.action !== "skip" && result.action !== "user-owned-mismatch") {
      process.stdout.write(`[dldone] bytes=${result.bytes}\n`);
    }
  } catch (error) {
    result = downloadFailure(error instanceof Error ? error.message : String(error));
  }
  return result;
}

function pickMmproj(dir: string): string | null {
  try {
    const files = readdirSync(dir).filter((f) => /^mmproj-.*\.gguf$/i.test(f));
    if (!files.length) return null;
    const rank = (n: string) => (/BF16/i.test(n) ? 1 : /F32/i.test(n) ? 2 : /F16/i.test(n) ? 0 : 3);
    files.sort((a, b) => rank(a) - rank(b));
    return join(dir, files[0]);
  } catch {
    return null;
  }
}

const realFs: IntakeFs = {
  exists: (p) => existsSync(p),
  sizeBytes: (p) => statSync(p).size,
  pickMmproj,
  join: (...parts) => join(...parts),
  baseName: (p) => basename(p),
  dirName: (p) => dirname(p),
  stripGgufExt: (n) => n.replace(/\.gguf$/i, ""),
};

function realIntakeDeps(calibrOwned: boolean, telemetry: boolean): IntakeDeps {
  const deps: IntakeDeps = {
    fs: realFs,
    async ensurePresent(path, entry) {
      process.stdout.write("[phase] downloading\n");
      const result = await downloadModel(
        { repo: entry.hf_repo, file: entry.hf_file, destPath: path, calibrOwned },
        realDownloadDeps(),
      );
      if (result.ok) process.stdout.write(`[dldone] bytes=${result.bytes}\n`);
      return { ok: result.ok, reason: result.reason };
    },
    readLocalHeader: (path) => readGgufHeaderMetadata(path),
    onWarn: (message) => process.stdout.write(`[warn] ${message}\n`),
  };
  // Remote signature check is the telemetry-only path; otherwise it's omitted
  // (not "failed") so a normal run does no network and emits no warning.
  if (telemetry) {
    deps.readRemoteHeader = async (entry) => {
      try {
        const info = await fileDownloadInfo({ repo: entry.hf_repo, path: entry.hf_file });
        if (!info) return null;
        return await readGgufHeaderMetadataRemote(info.url, info.size);
      } catch {
        return null;
      }
    };
  }
  return deps;
}

// catalog.intake: the old CLI's --mode plan|intake flag becomes
// payload.mode, mirroring today's flag exactly rather than inventing a
// second op name (flagged for S3 back in the S0 commit). Both modes
// preserve the old CLI's own outer try/catch, converting any exception
// (including an unknown mode) into the same generic {ok:false, error}
// shape as a normal returned value - never a bridge-level error - since
// neither PS call site (Invoke-TsCatalogPlan / Invoke-TsCatalogIntake) ever
// inspected anything but "is there parseable JSON at all".
async function catalogIntakeOp(payload: unknown): Promise<unknown> {
  try {
    if (!isRecord(payload)) throw new Error("catalog.intake requires an object payload");
    if (payload.mode === "plan") {
      const entries = (payload.entries ?? []) as CatalogEntryInput[];
      return planCatalogIntake(entries, String(payload.destRoot ?? ""), realFs);
    }
    if (payload.mode === "intake") {
      return await intakeModel(
        { entry: payload.entry as CatalogEntryInput, destRoot: String(payload.destRoot ?? "") },
        realIntakeDeps(Boolean(payload.calibrOwned), Boolean(payload.telemetry)),
      );
    }
    throw new Error(`unknown mode '${String(payload.mode)}' (expected plan|intake)`);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export const catalogOpsRegistry: Record<string, OpHandler> = {
  "catalog.download": catalogDownloadOp,
  "catalog.intake": catalogIntakeOp,
};
