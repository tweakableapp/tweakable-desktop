#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// comment-only-check.mjs - prove that a change touched COMMENTS only: each
// changed file is compared with its version at a git ref, both with their
// comments removed (after tools/comment-format.mjs, or a comment rewrite).
//
//   node tools/comment-only-check.mjs [--base <ref>] [path ...]
//   (= npm run comments:verify)
//
// path    files or folders (default: the whole Kit, core + starter app); only
//         the files that differ from <ref> are checked. An app folder in its
//         own repo works too.
// --base  the git ref to compare with (default: HEAD, i.e. the uncommitted
//         changes).
//
// How each kind of file is compared (identical = OK):
//   .ts .mts .cts .js .mjs .cjs .tsx .jsx - the TypeScript token stream (types
//       included; template literals and regexes re-scanned) AND esbuild's
//       output (what runs: strings, templates, JSX text). Both must match.
//   .svelte - the Svelte compiler's output (markup comments dropped, then
//       esbuild drops the JS ones; a constant CSS hash, as the real one hashes
//       the CSS text, comments included) + each <script>'s token stream; a
//       SCSS <style> is compared apart (comments removed, whitespace
//       collapsed).
//   .css .scss .html .plist .svg - comments removed (a SCSS `//` one too),
//       whitespace collapsed.
//   shell, YAML, PowerShell, NSIS, ignore files, extension-less scripts -
//       comment lines and quote-aware trailing comments removed (PowerShell
//       <# #> blocks too), blank lines dropped. A `#` line inside a heredoc
//       counts as a comment: read those diffs by hand.
//   .c .cpp .h .rs - comments removed (string / char literal aware),
//       whitespace collapsed.
//   .json - parsed and compared (a top-level "version", and package-lock's
//       root one, are ignored: version bumps).
//   .md .txt and binaries - not code: listed, not compared.
// Exit 1 when any file changed beyond its comments (each one is shown with its
// first difference).
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The core's folder (this tool's parent): its node_modules hold the parsers.
 */
const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * The Kit's root: the folder above core/, the default path.
 */
const KIT = path.dirname(CORE);
const coreRequire = createRequire(path.join(CORE, 'package.json'));
const ts = coreRequire('typescript');
const esbuild = coreRequire('esbuild');
/**
 * `svelte/compiler` resolves to its CommonJS build here: `compile` sits on the
 * default export.
 */
const svelteModule = await import(pathToFileURL(coreRequire.resolve('svelte/compiler')).href);
const svelte = typeof svelteModule.compile === 'function' ? svelteModule : svelteModule.default;
if (typeof svelte?.compile !== 'function') throw new Error('the Svelte compiler did not load');
/**
 * A parser error is a FAILURE, never a match: two identical errors would
 * otherwise compare equal.
 */
const ERROR_UNIT = /^<(esbuild|svelte) error: /;

const args = process.argv.slice(2);
let base = 'HEAD';
const paths = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--base') base = args[++i];
  else paths.push(args[i]);
}
if (paths.length === 0) paths.push(KIT);

const git = (cwd, gitArgs, opts = {}) =>
  execFileSync('git', gitArgs, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
const topOf = (p) =>
  git(fs.statSync(p).isDirectory() ? p : path.dirname(p), ['rev-parse', '--show-toplevel']).trim();

// ---- normalizers: each returns an array of "units" (tokens or lines) ----

const JS_EXT = /\.(ts|mts|cts|js|mjs|cjs|tsx|jsx)$/;
const NOT_REGEX_AFTER = new Set([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
]);

function tsTokens(text, jsx) {
  const sc = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    jsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    text,
  );
  const out = [];
  const braces = [];
  let prev = null;
  for (;;) {
    let k = sc.scan();
    if (k === ts.SyntaxKind.EndOfFileToken) break;
    if (
      (k === ts.SyntaxKind.SlashToken || k === ts.SyntaxKind.SlashEqualsToken) &&
      !NOT_REGEX_AFTER.has(prev)
    ) {
      k = sc.reScanSlashToken();
    }
    if (k === ts.SyntaxKind.TemplateHead) braces.push('t');
    else if (k === ts.SyntaxKind.OpenBraceToken) braces.push('{');
    else if (k === ts.SyntaxKind.CloseBraceToken && braces.pop() === 't') {
      k = sc.reScanTemplateToken(false);
      if (k === ts.SyntaxKind.TemplateMiddle) braces.push('t');
    }
    out.push(sc.getTokenText());
    prev = k;
  }
  return out;
}

function esbuildOut(text, loader) {
  try {
    return (
      esbuild
        // minifyWhitespace: esbuild otherwise KEEPS some comments (in object
        // literals, class bodies, arrays...). Names and syntax stay as written;
        // the one-line output is cut at ; { } for a readable first difference.
        .transformSync(text, {
          loader,
          legalComments: 'none',
          minifyWhitespace: true,
          target: 'esnext',
          charset: 'utf8',
        })
        .code.split(/(?<=[;{}])/)
    );
  } catch (e) {
    return [`<esbuild error: ${e.message.split('\n')[0]}>`];
  }
}

const loaderOf = (f) => {
  const ext = path.extname(f).slice(1);
  return { mts: 'ts', cts: 'ts', mjs: 'js', cjs: 'js' }[ext] ?? ext;
};

function stripBlock(text, open, close) {
  let out = '';
  let i = 0;
  for (;;) {
    const a = text.indexOf(open, i);
    if (a < 0) return out + text.slice(i);
    out += text.slice(i, a) + ' ';
    const b = text.indexOf(close, a + open.length);
    if (b < 0) return out;
    i = b + close.length;
  }
}
const collapse = (s) => s.replace(/\s+/g, ' ').trim().split(' ');

function svelteUnits(text, file) {
  const units = [];
  for (const m of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g))
    units.push('<script>', ...tsTokens(m[1]));
  // A SCSS <style> (the compiler takes plain CSS only): compared on its own,
  // without its `/* */` and `//` comments (a `//` after whitespace or at a line
  // start, so `url(http://...)` stays), then left out of the compile.
  text = text.replace(
    /(<style\b[^>]*\blang=["'](?:scss|sass)["'][^>]*>)([\s\S]*?)(<\/style>)/g,
    (_, open, css, close) => {
      units.push(
        '<scss>',
        ...collapse(stripBlock(css, '/*', '*/').replace(/(^|\s)\/\/.*$/gm, '$1')),
      );
      return open.replace(/\s*\blang=["'](?:scss|sass)["']/, '') + close;
    },
  );
  try {
    const r = svelte.compile(text, {
      filename: path.basename(file),
      generate: 'client',
      dev: false,
      css: 'external',
      cssHash: () => 'svelte-hash',
    });
    // A removed markup comment can leave two spaces where there was one: HTML
    // collapses them, so compare as one.
    const js = esbuildOut(r.js.code, 'js').map((u) => u.replace(/ {2,}/g, ' '));
    units.push('<js>', ...js, '<css>', ...collapse(stripBlock(r.css?.code ?? '', '/*', '*/')));
  } catch (e) {
    units.push(`<svelte error: ${String(e.message).split('\n')[0]}>`);
  }
  return units;
}

/**
 * Remove a `#` comment from a line, outside quotes (sh / yaml / ps1 / nsh). `#`
 * must start the line or follow whitespace (so `${#arr[@]}`, `$#`, a URL
 * fragment stay).
 */
function stripHashComment(line, alsoSemicolon) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\' && q === '"') i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if ((c === '#' || (alsoSemicolon && c === ';')) && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function hashUnits(text, kind) {
  let t = text;
  if (kind === 'ps1') t = stripBlock(t, '<#', '#>');
  if (kind === 'nsh') t = stripBlock(t, '/*', '*/');
  const lines = t.split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (i === 0 && line.startsWith('#!')) return out.push(line);
    const l = stripHashComment(line, kind === 'nsh').replace(/\s+$/, '');
    if (l.trim()) out.push(l);
  });
  return out;
}

function cUnits(text, rust) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += ' ';
    } else if (c === '/' && n === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? text.length : e + 2;
      out += ' ';
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "'") {
      const m = /^'(\\.[^']*|[^\\'])'/.exec(text.slice(i, i + 12));
      if (m || !rust) {
        const len = m ? m[0].length : 1;
        out += text.slice(i, i + len);
        i += len;
      } else {
        out += c; // a Rust lifetime
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return collapse(out);
}

function jsonUnits(text, file) {
  try {
    const o = JSON.parse(text);
    const name = path.basename(file);
    if (['package.json', 'tweakable.json', 'package-lock.json'].includes(name)) {
      delete o.version;
      if (o.packages?.['']) delete o.packages[''].version;
    }
    return JSON.stringify(o, null, 1).split('\n');
  } catch {
    return text.split('\n');
  }
}

const HASH_NAMES = /(^|\/)(\.gitignore|\.gitattributes|\.prettierignore|\.npmrc|\.env[^/]*)$/;

function kindOf(file) {
  const f = file.toLowerCase();
  if (/\.(md|txt)$/.test(f)) return 'doc';
  if (f.endsWith('.svelte')) return 'svelte';
  if (JS_EXT.test(f)) return 'js';
  if (/\.(css)$/.test(f)) return 'css';
  if (/\.(scss|sass)$/.test(f)) return 'scss';
  if (/\.(html|plist|svg|xml)$/.test(f)) return 'markup';
  if (/\.(c|cpp|cc|h|hpp)$/.test(f)) return 'c';
  if (f.endsWith('.rs')) return 'rust';
  if (/\.json$/.test(f)) return 'json';
  if (f.endsWith('.ps1')) return 'ps1';
  if (f.endsWith('.nsh') || f.endsWith('.nsi')) return 'nsh';
  if (/\.(sh|bash|yml|yaml|tmpl|py|toml|desktop|ini|conf)$/.test(f) || HASH_NAMES.test(f))
    return 'hash';
  return 'other';
}

function units(text, file, kind) {
  switch (kind) {
    case 'js':
      return [
        '<tokens>',
        ...tsTokens(text, /x$/.test(file)),
        '<esbuild>',
        ...esbuildOut(text, loaderOf(file)),
      ];
    case 'svelte':
      return svelteUnits(text, file);
    case 'css':
      return collapse(stripBlock(text, '/*', '*/'));
    case 'scss':
      return collapse(stripBlock(text, '/*', '*/').replace(/(^|\s)\/\/.*$/gm, '$1'));
    case 'markup':
      return collapse(stripBlock(text, '<!--', '-->'));
    case 'c':
      return cUnits(text, false);
    case 'rust':
      return cUnits(text, true);
    case 'json':
      return jsonUnits(text, file);
    case 'ps1':
    case 'nsh':
    case 'hash':
      return hashUnits(text, kind);
    default:
      return text.split('\n');
  }
}

function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const show = (u) =>
    u
      .slice(Math.max(0, i - 3), i + 4)
      .join(' ')
      .slice(0, 160);
  return `before: ${show(a)}\n  after:  ${show(b)}`;
}

// ---- collect the changed files ----

/**
 * Every changed file: its absolute path -> { top, rel }.
 */
const files = new Map();
for (const p of paths) {
  const abs = path.resolve(p);
  const top = topOf(abs);
  const relPath = path.relative(top, abs) || '.';
  const changed = git(top, ['diff', '--name-only', base, '--', relPath])
    .split('\n')
    .filter(Boolean);
  const untracked = git(top, ['ls-files', '--others', '--exclude-standard', '--', relPath])
    .split('\n')
    .filter(Boolean);
  for (const rel of [...changed, ...untracked]) files.set(path.join(top, rel), { top, rel });
}

console.log(`>> Comments-only check against ${base}: ${files.size} changed file(s)`);
const tally = { ok: 0, changed: 0, other: 0 };
for (const [abs, { top, rel }] of [...files].sort()) {
  let kind = kindOf(rel);
  let before = null;
  try {
    before = git(top, ['show', `${base}:${rel}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    /* a new file */
  }
  const after = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  // An extension-less script (a `#!` first line): `#` comments.
  if (kind === 'other' && (after ?? before ?? '').startsWith('#!')) kind = 'hash';
  if (before === null || after === null) {
    console.log(`${before === null ? 'NEW    ' : 'DELETED'} ${rel}`);
    tally.other++;
    continue;
  }
  if (kind === 'doc' || kind === 'other') {
    console.log(
      `${kind === 'doc' ? 'DOC    ' : 'UNCHECKED'} ${rel}${kind === 'other' ? ' (unknown kind: read the diff)' : ''}`,
    );
    tally.other++;
    continue;
  }
  const a = units(before, rel, kind);
  const b = units(after, rel, kind);
  const err = [...a, ...b].find((u) => ERROR_UNIT.test(u));
  if (err) {
    console.log(`ERROR   ${rel}\n  ${err}`);
    tally.changed++;
    continue;
  }
  if (a.length === b.length && a.every((u, i) => u === b[i])) {
    console.log(`OK      ${rel}`);
    tally.ok++;
  } else {
    console.log(`CHANGED ${rel}\n  ${firstDiff(a, b)}`);
    tally.changed++;
  }
}
console.log(
  `>> ${tally.ok} comments-only, ${tally.changed} changed beyond comments (or not parsed), ${tally.other} not compared (new / deleted / docs)`,
);
process.exit(tally.changed ? 1 : 0);
