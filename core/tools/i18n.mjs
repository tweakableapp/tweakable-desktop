#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// i18n.mjs - the labels of a repo (the core, an app): every
// `context.t('English', 'Français', 'Deutsch', 'Español', '日本語')` has one
// text per language, values inline (`${n}`) (tools/i18n-lib.mjs).
//
//   node tools/i18n.mjs scan [root]          (= npm run i18n -- scan)
//   node tools/i18n.mjs check [root] [--langs en,fr,de,es,ja]
//   node tools/i18n.mjs export <lang> [root] [--out file.json]
//   node tools/i18n.mjs apply <lang> <file.json> [root] [--write]
//
// root          the repo or app folder (default: this core).
// --langs       the languages every label must have (default: the core's
//               offered ones, src/i18n.ts).
// scan          a survey, not a gate: counts the calls, the files and the
//               distinct English texts, the labels with inline values; lists
//               the labels that are not texts and the files that do not
//               parse (exit 1 when one does not).
// check         fails (exit 1) on a call that lacks a language, a label that
//               is not a text, a translation whose inline values do not use
//               the English's variables, a `{name}` placeholder with no value
//               or one a translation lacks or adds.
// export        one language's texts, keyed by the English (split by the
//               French when one English has several; a value written
//               `${expr}`): for a review, or, for a language no call has
//               yet, the list to translate.
// apply         sets that language's text of every call from such a file:
//               adds it where the call lacks it, replaces it where it differs
//               (prints what it would change; --write writes it). Run
//               Prettier after.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFERED_LANGS } from '../src/i18n.ts';
import {
  LANG_ORDER,
  applyLang,
  checkCalls,
  exportLang,
  formatLangFile,
  listFiles,
  scanRoot,
  sourceFiles,
} from './i18n-lib.mjs';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    cmd: argv[0],
    root: CORE,
    langs: OFFERED_LANGS,
    lang: null,
    file: null,
    out: null,
    write: false,
  };
  const rest = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--langs') opts.langs = argv[++i].split(',').filter(Boolean);
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--write') opts.write = true;
    else rest.push(a);
  }
  if (opts.cmd === 'export' || opts.cmd === 'apply') opts.lang = rest.shift() ?? null;
  if (opts.cmd === 'apply') {
    const file = rest.shift();
    opts.file = file ? path.resolve(file) : null;
  }
  if (rest.length) opts.root = path.resolve(rest[0]);
  return opts;
}

function scan(root) {
  const { calls, errors } = scanRoot(root);
  const files = new Set(calls.map((c) => c.file));
  const labels = (c) => Object.values(c.labels);
  const interp = calls.filter((c) => labels(c).some((a) => a.kind === 'template'));
  const dynamic = calls.filter((c) => labels(c).some((a) => a.kind === 'dynamic'));
  const english = new Set(calls.filter((c) => c.en.kind === 'literal').map((c) => c.en.value));
  console.log(
    `${calls.length} calls in ${files.size} files, ${english.size} distinct English texts`,
  );
  console.log(`${interp.length} interpolated, ${dynamic.length} not plain texts`);
  for (const c of dynamic) {
    const a = labels(c).find((x) => x.kind === 'dynamic');
    console.log(`  dynamic  ${c.file}:${c.line}  ${a.text.slice(0, 70)}`);
  }
  for (const e of errors) console.log(`  PARSE ERROR ${e.file}: ${e.message}`);
  return errors.length ? 1 : 0;
}

function check(root, langs) {
  const { calls, errors } = scanRoot(root, listFiles(root), langs);
  const problems = checkCalls(calls, langs).map((p) => `${p.at}  ${p.message}`);
  for (const e of errors) problems.push(`${e.file}  does not parse: ${e.message}`);
  for (const p of problems) console.log(p);
  console.log(problems.length ? `${problems.length} problem(s)` : 'i18n: OK');
  return problems.length ? 1 : 0;
}

function validLang(lang) {
  if (LANG_ORDER.indexOf(lang) >= 2) return true;
  console.error(`not a language: ${lang} (${LANG_ORDER.slice(2).join(', ')})`);
  return false;
}

function exportCmd(root, lang, out) {
  if (!validLang(lang)) return 2;
  const langs = LANG_ORDER.slice(0, LANG_ORDER.indexOf(lang) + 1);
  const { calls, errors } = scanRoot(root, listFiles(root), langs);
  for (const e of errors) console.error(`${e.file}  does not parse: ${e.message}`);
  const text = formatLangFile(exportLang(calls, lang));
  if (out) fs.writeFileSync(out, text);
  else process.stdout.write(text);
  return errors.length ? 1 : 0;
}

function applyCmd(root, lang, file, write) {
  if (!validLang(lang)) return 2;
  if (!file || !fs.existsSync(file)) {
    console.error(`no such language file: ${file}`);
    return 2;
  }
  const langFile = JSON.parse(fs.readFileSync(file, 'utf8'));
  let changed = 0;
  let skipped = 0;
  for (const f of sourceFiles(listFiles(root))) {
    const abs = path.join(root, f);
    const text = fs.readFileSync(abs, 'utf8');
    const r = applyLang(f, text, lang, langFile);
    for (const s of r.skipped) console.log(`  by hand  ${s.at}  ${s.reason}`);
    skipped += r.skipped.length;
    if (r.changed) {
      changed += r.changed;
      console.log(`${f}: ${r.changed} label(s)`);
      if (write) fs.writeFileSync(abs, r.text);
    }
  }
  console.log(`${changed} set${write ? '' : ' (dry run: --write to write)'}, ${skipped} by hand`);
  return 0;
}

const opts = parseArgs(process.argv.slice(2));
if (!fs.existsSync(opts.root)) {
  console.error(`no such folder: ${opts.root}`);
  process.exit(2);
}
const codes = {
  scan: () => scan(opts.root),
  check: () => check(opts.root, opts.langs),
  export: () => exportCmd(opts.root, opts.lang, opts.out),
  apply: () => applyCmd(opts.root, opts.lang, opts.file, opts.write),
};
if (!codes[opts.cmd]) {
  console.error('usage: node tools/i18n.mjs scan|check|export|apply [args]');
  process.exit(2);
}
process.exit(codes[opts.cmd]());
