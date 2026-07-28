#!/usr/bin/env node
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const sourceRoot = join(repoRoot, 'templates', 'reports', 'v2', 'src');
const outputPath = join(repoRoot, 'templates', 'reports', 'v2', 'generated-template.html');
const checkOnly = process.argv.includes('--check');

const INTERNAL_MARKERS = [
  '%%REPORT_V2_STYLES%%',
  '%%REPORT_V2_APP%%',
  '%%CALIBR_MARK_DATA_URI%%',
  '%%CALIBR_WORDMARK_DATA_URI%%',
];
const PAYLOAD_MARKERS = ['%%DATA%%', '%%WINNERS%%', '%%CFG%%', '%%POLICY%%', '%%NOW%%'];

function normalizeNewlines(value) {
  return value.replace(/\r\n?/g, '\n');
}

function replaceOnce(source, marker, value) {
  const first = source.indexOf(marker);
  if (first < 0 || source.indexOf(marker, first + marker.length) >= 0) {
    throw new Error(`expected exactly one ${marker} marker`);
  }
  return source.slice(0, first) + value + source.slice(first + marker.length);
}

function count(source, token) {
  return source.split(token).length - 1;
}

async function dataUri(fileName) {
  const bytes = await readFile(join(repoRoot, 'assets', 'branding', fileName));
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

async function renderTemplate() {
  const [shell, styles, mark, wordmark, bundle] = await Promise.all([
    readFile(join(sourceRoot, 'shell.html'), 'utf8'),
    readFile(join(sourceRoot, 'styles.css'), 'utf8'),
    dataUri('calibr-markv2.png'),
    dataUri('calibr-wordmarkv2.png'),
    build({
      absWorkingDir: repoRoot,
      entryPoints: [join(sourceRoot, 'app.ts')],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      charset: 'utf8',
      minify: false,
      sourcemap: false,
      legalComments: 'none',
      logLevel: 'silent',
    }),
  ]);
  const script = normalizeNewlines(bundle.outputFiles[0].text).trimEnd();
  if (script.toLowerCase().includes('</script')) {
    throw new Error('bundled Report V2 script contains a closing script tag');
  }
  let output = normalizeNewlines(shell);
  output = replaceOnce(output, INTERNAL_MARKERS[0], normalizeNewlines(styles).trimEnd());
  output = replaceOnce(output, INTERNAL_MARKERS[1], script);
  output = replaceOnce(output, INTERNAL_MARKERS[2], mark);
  output = replaceOnce(output, INTERNAL_MARKERS[3], wordmark);
  for (const marker of INTERNAL_MARKERS) {
    if (output.includes(marker)) throw new Error(`unresolved internal marker ${marker}`);
  }
  for (const marker of PAYLOAD_MARKERS) {
    if (count(output, marker) !== 1) throw new Error(`expected exactly one payload marker ${marker}`);
  }
  if (count(output, '<script>') !== 1 || count(output, '</script>') !== 1) {
    throw new Error('Report V2 must contain exactly one inline script');
  }
  return output.trimEnd() + '\n';
}

const rendered = await renderTemplate();
if (checkOnly) {
  let current = '';
  try {
    current = normalizeNewlines(await readFile(outputPath, 'utf8'));
  } catch {
    // The equality check below emits the actionable error.
  }
  if (current !== rendered) {
    console.error('templates/reports/v2/generated-template.html is stale; run npm run build:report-v2');
    process.exit(1);
  }
  console.error('report-v2: generated template is current');
} else {
  await writeFile(outputPath, rendered, 'utf8');
  console.error(`report-v2: wrote ${outputPath}`);
}
