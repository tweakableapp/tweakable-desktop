// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license-headers.mjs - the license header at the top of every core source
// file: an SPDX identifier (read by license scanners) and a copyright line
// with the license's address, so a file copied out of the repo still says
// whose it is and under which terms.
//
// The identifier carries no version: the LICENSE file beside the core says
// which one applies, so a new license version touches no source file.
//
// Not headed: the vendored Microsoft Detours sources (MIT, native/detours/),
// eslint.comment-rules.mjs + eslint.i18n-rules.mjs (byte-identical to the
// starters' copies, and the starters carry no header: they become the user's
// own app), config and data
// files. The header goes on line 1 (after a shebang, after an HTML doctype),
// right above a `//====` banner, else followed by a blank line. A UTF-8 byte
// order mark stays at offset 0, in front of the header: Windows PowerShell 5.1
// reads a .ps1 without one in the ANSI code page, and a BOM moved mid-file is
// inert.
//
//   node tools/license-headers.mjs          list the files missing it (exit 1)
//   node tools/license-headers.mjs --fix    add it (or update an older one)
//
// Guarded by test/license-headers.test.ts.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The two header lines, without their comment markers.
 */
export const HEADER_TEXT = [
  'SPDX-License-Identifier: LicenseRef-Tweakable',
  'Copyright (c) Tweakable - https://tweakable.app/license',
];

/**
 * The comment form of each headed extension: [before, after] the text.
 */
const STYLES = {
  ts: ['// ', ''],
  mts: ['// ', ''],
  cts: ['// ', ''],
  js: ['// ', ''],
  mjs: ['// ', ''],
  cjs: ['// ', ''],
  c: ['// ', ''],
  cpp: ['// ', ''],
  h: ['// ', ''],
  sh: ['# ', ''],
  ps1: ['# ', ''],
  nsh: ['# ', ''],
  css: ['/* ', ' */'],
  svelte: ['<!-- ', ' -->'],
  html: ['<!-- ', ' -->'],
};

/**
 * Paths (relative to the core, `/`-separated) never headed.
 */
const EXCLUDED = [/^native\/detours\//, /^eslint\.(comment|i18n)-rules\.mjs$/];

/**
 * The header lines of `file`, or null when its kind is not headed.
 */
export function headerLines(file) {
  const style = STYLES[path.extname(file).slice(1)];
  if (!style) return null;
  return HEADER_TEXT.map((t) => style[0] + t + style[1]);
}

/**
 * The UTF-8 byte order mark, as `readFileSync(file, 'utf8')` returns it.
 */
const BOM = '\uFEFF';

/**
 * `text` split into its byte order mark ('' when none) and the rest.
 */
function splitBom(text) {
  return text.startsWith(BOM) ? [BOM, text.slice(BOM.length)] : ['', text];
}

/**
 * Where the header goes: the index of the first line after a shebang or an
 * HTML doctype.
 */
function insertAt(lines) {
  return /^(#!|<!doctype\s)/i.test(lines[0] ?? '') ? 1 : 0;
}

/**
 * True when `text` already starts with the header (where it belongs).
 */
export function hasHeader(file, text) {
  const header = headerLines(file);
  const lines = splitBom(text)[1].split('\n');
  const at = insertAt(lines);
  return header.every((h, i) => lines[at + i] === h);
}

/**
 * `text` with the header added (unchanged when it is already there). An older
 * header (another identifier or copyright line) is replaced, not stacked. A
 * byte order mark stays first, in front of the header.
 */
export function withHeader(file, text) {
  if (hasHeader(file, text)) return text;
  const [bom, body] = splitBom(text);
  const lines = body.split('\n');
  const at = insertAt(lines);
  const header = headerLines(file);
  const open = STYLES[path.extname(file).slice(1)][0];
  if ((lines[at] ?? '').startsWith(`${open}SPDX-License-Identifier:`)) {
    const old = (lines[at + 1] ?? '').startsWith(`${open}Copyright`) ? 2 : 1;
    lines.splice(at, old, ...header);
    return bom + lines.join('\n');
  }
  const next = lines[at] ?? '';
  const block = [...headerLines(file)];
  if (!/^\s*\/\/={10,}\s*$/.test(next)) block.push('');
  lines.splice(at, 0, ...block);
  return bom + lines.join('\n');
}

/**
 * The core's headed source files (relative, `/`-separated, sorted): the files
 * git tracks plus the new ones it does not ignore, so a file not committed yet
 * is checked too.
 */
export function headedFiles(coreDir) {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: coreDir,
    encoding: 'utf8',
  });
  return [...new Set(out.split('\0').filter(Boolean))]
    .filter((f) => headerLines(f) && !EXCLUDED.some((re) => re.test(f)))
    .filter((f) => fs.existsSync(path.join(coreDir, f)))
    .sort();
}

/**
 * The headed files of the core that miss the header.
 */
export function missingHeaders(coreDir) {
  return headedFiles(coreDir).filter(
    (f) => !hasHeader(f, fs.readFileSync(path.join(coreDir, f), 'utf8')),
  );
}

if (path.basename(process.argv[1] ?? '') === 'license-headers.mjs') {
  const coreDir = path.join(import.meta.dirname, '..');
  const missing = missingHeaders(coreDir);
  if (process.argv.includes('--fix')) {
    for (const f of missing) {
      const file = path.join(coreDir, f);
      fs.writeFileSync(file, withHeader(f, fs.readFileSync(file, 'utf8')));
    }
    console.log(`>> license header added to ${missing.length} file(s)`);
  } else if (missing.length) {
    console.log(`>> ${missing.length} file(s) miss the license header:`);
    for (const f of missing) console.log(`  ${f}`);
    console.log('>> add it with: node tools/license-headers.mjs --fix');
    process.exit(1);
  } else {
    console.log('>> every core source file has the license header');
  }
}
