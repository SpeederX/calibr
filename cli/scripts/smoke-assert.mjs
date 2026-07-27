// Assertions run from inside a temp dir where `calibr` is installed via
// the tarball produced by `npm pack`. Imported by smoke-install.js;
// can also be run directly: `cd <tempdir> && node smoke-assert.mjs`.
//
// Asserts that the bundled install path is fully wired:
//   - findEngineLocation() picks the bundled engine, not a walk-up match
//   - doctor.ps1 + its retained engine modules + config.default.json exist
//   - the data dir resolves to the platform user data directory
//   - readStatus() loads the bundled default config (catalog/plan empty)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok  ${name}`);
  } else {
    failures.push(`${name}${detail ? " — " + detail : ""}`);
    console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`);
  }
}

const mod = await import("calibr/dist/engine.js");

check("CALIBR_BUNDLED is true", mod.CALIBR_BUNDLED === true, `got ${mod.CALIBR_BUNDLED}`);

check(
  "engine root is inside node_modules/calibr/engine",
  mod.CALIBR_ROOT.replace(/\\/g, "/").endsWith("node_modules/calibr/engine"),
  mod.CALIBR_ROOT,
);

check("doctor.ps1 exists at engine root", existsSync(mod.CALIBR_DOCTOR_PS1), mod.CALIBR_DOCTOR_PS1);
check("retired calibr.ps1 is absent", !existsSync(join(mod.CALIBR_ROOT, "calibr.ps1")));
const expectedEngineEntries = [
  "config.default.json",
  "default_bench_presets.json",
  "doctor.ps1",
  "engine",
  "models_catalog.json",
  "report.template.html",
  "report.v2.template.html",
].sort();
const actualEngineEntries = readdirSync(mod.CALIBR_ROOT).sort();
check(
  "engine package staging contains only the declared allowlist",
  JSON.stringify(actualEngineEntries) === JSON.stringify(expectedEngineEntries),
  `got ${actualEngineEntries.join(", ")}`,
);
check(
  "doctor.ps1 looks non-trivial (>1 KB)",
  existsSync(mod.CALIBR_DOCTOR_PS1) && statSync(mod.CALIBR_DOCTOR_PS1).size > 1024,
);
const engineModulesDir = resolve(mod.CALIBR_ROOT, "engine");
const requiredEngineModules = [
  "config.ps1",
  "doctor.ps1",
  "llama.ps1",
  "platform.ps1",
];
const bundledEngineModules = existsSync(engineModulesDir)
  ? readdirSync(engineModulesDir).filter((f) => f.endsWith(".ps1")).sort()
  : [];
check(
  "Doctor modules are bundled",
  requiredEngineModules.every((f) => bundledEngineModules.includes(f)),
  `got ${bundledEngineModules.join(", ") || "(none)"}`,
);
check("config.default.json exists", existsSync(mod.CALIBR_DEFAULT_CFG), mod.CALIBR_DEFAULT_CFG);

const nativeHelper = resolve("node_modules", "calibr", "bin", "win32-x64", "calibr-win-metrics.exe");
const nativeHelperChecksum = `${nativeHelper}.sha256`;
check("native Windows metrics helper is bundled", existsSync(nativeHelper), nativeHelper);
check("native Windows metrics helper checksum is bundled", existsSync(nativeHelperChecksum), nativeHelperChecksum);
if (existsSync(nativeHelper) && existsSync(nativeHelperChecksum)) {
  const actual = createHash("sha256").update(readFileSync(nativeHelper)).digest("hex");
  const declared = readFileSync(nativeHelperChecksum, "utf8").trim()
    .match(/^([a-f0-9]{64})\s{2}calibr-win-metrics\.exe$/i)?.[1]?.toLowerCase();
  check(
    "native Windows metrics helper checksum matches",
    Boolean(declared) && declared === actual,
    `declared=${declared || "invalid"} actual=${actual}`,
  );
}

// Report publication needs both templates in a fresh install.
const tplPath = resolve(mod.CALIBR_ROOT, "report.template.html");
check("report.template.html is bundled", existsSync(tplPath), tplPath);
const tplV2Path = resolve(mod.CALIBR_ROOT, "report.v2.template.html");
check("report.v2.template.html is bundled", existsSync(tplV2Path), tplV2Path);

// models_catalog.json drives the pre-bench download-footprint gate;
// bundling it is part of the engine contract.
const catalog = mod.readModelCatalog();
check(
  "models_catalog.json is bundled and parseable",
  Array.isArray(catalog) && catalog.length > 0,
  `got ${Array.isArray(catalog) ? catalog.length + " entries" : typeof catalog}`,
);
if (catalog.length > 0) {
  const fp = mod.downloadFootprintBytes(catalog);
  check(
    "downloadFootprintBytes returns sensible numbers",
    fp.totalBytes > 0 && fp.maxFileBytes > 0 && fp.maxFileBytes <= fp.totalBytes,
    `total=${fp.totalBytes} max=${fp.maxFileBytes}`,
  );
}

const presets = mod.readPresetCatalog();
check(
  "default bench presets are bundled and parseable",
  ["all", "low", "middle", "high", "ultra"].every((name) => Boolean(presets[name])),
  `got ${Object.keys(presets).join(", ") || "(none)"}`,
);

const expectedDataRoot = process.platform === "win32"
  ? (process.env.LOCALAPPDATA || process.env.APPDATA || process.env.USERPROFILE || "")
  : (process.env.XDG_DATA_HOME || (process.env.HOME ? join(process.env.HOME, ".local", "share") : ""));
check(
  "data dir resolves under the platform user data directory",
  expectedDataRoot.length > 0 && mod.CALIBR_DATA_DIR.startsWith(expectedDataRoot),
  `dataDir=${mod.CALIBR_DATA_DIR} expected prefix=${expectedDataRoot}`,
);
check(
  "data dir ends with 'calibr'",
  mod.CALIBR_DATA_DIR.replace(/[\\/]+$/, "").endsWith(`${sep}calibr`),
  mod.CALIBR_DATA_DIR,
);
check(
  "data dir was created by the engine module",
  existsSync(mod.CALIBR_DATA_DIR),
  mod.CALIBR_DATA_DIR,
);
check(
  "default download destination is under the data dir",
  mod.downloadDestination({}).startsWith(mod.CALIBR_DATA_DIR),
  mod.downloadDestination({}),
);

const status = mod.readStatus();
check("status reports bundled: true", status.bundled === true);
check(
  "status.dataDir matches CALIBR_DATA_DIR",
  status.dataDir === mod.CALIBR_DATA_DIR,
  `status=${status.dataDir} const=${mod.CALIBR_DATA_DIR}`,
);
check(
  "status.config loaded from the bundled default",
  status.config && typeof status.config === "object" && status.config.$schema_version === 1,
  `schema_version=${status.config?.$schema_version}`,
);
check(
  "catalog and plan are empty for a fresh install",
  status.catalogCount === 0 && status.planCount === 0,
  `catalog=${status.catalogCount} plan=${status.planCount}`,
);

if (failures.length > 0) {
  console.error(`\nsmoke-assert: ${failures.length} failure(s)`);
  for (const f of failures) console.error("  - " + f);
  process.exit(1);
}
console.log(`\nsmoke-assert: all checks passed`);
