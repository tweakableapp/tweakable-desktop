// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// i18n-lib.mjs - the pure part of tools/i18n.mjs: find every translation call
// of a repo, check that each one has all its languages, add a language to
// every call.
//
// A translation call is `t(en, fr, de, es, ja)`, `tt(lang, ...)` or
// `translate(lang, ...)`, called bare or as a method (`context.t(...)`): one
// text per language, in LANG_ORDER. A value is written inline in each text,
// each language with its own logic: `t(`Saved ${n} files`, `${n} fichiers
// enregistrés`, ...)`. A `{name}` slot is for markup in the middle of a
// sentence (labelParts() cuts a label at them).
//
// A label table's item counts as a call too: an object literal with an `en`
// text and another language's key ({ id: 'red', en: 'Red', fr: 'Rouge', de:
// 'Rot', es: 'Rojo', ja: '赤' }), shown with t(item.en, item.fr, item.de,
// item.es, item.ja).
//
// A language file (`export`, `apply`) is keyed by the English text: {
// "English text": "translation" }, or, when the same English has two French
// texts, { "English text": { "French 1": "...", "French 2": "..." } }.
//
// Source files: TypeScript / JavaScript parsed by TypeScript, Svelte by
// Svelte's own parser (its script blocks and every template expression).
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { LANGS, OFFERED_LANGS } from '../src/i18n.ts';

const coreRequire = createRequire(new URL('../package.json', import.meta.url));
const ts = coreRequire('typescript');

/**
 * The order of a label's texts in a call: t(en, fr, de, es, ja), the order of
 * the core's languages (src/i18n.ts).
 */
export const LANG_ORDER = LANGS.map((l) => l.code);

/**
 * A language's English name, for the messages (its code when it is none of
 * the core's).
 */
function langName(code) {
  return LANGS.find((l) => l.code === code)?.englishName ?? code;
}

const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|svelte)$/;
/**
 * Not the app's interface: dependencies, build output, tests.
 */
const SKIP_PATH =
  /(^|\/)(node_modules|dist|build|release|vendor|out|coverage|test|tests|e2e|test-results|\.svelte-kit)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.bundle\.js$|\.d\.ts$/;
/**
 * The translation functions: t(en, fr, de, es, ja); tt(lang, ...) and
 * translate(lang, ...) take the language first.
 */
const CALL_NAMES = new Set(['t', 'tt', 'translate']);
const PLACEHOLDER = /(?<!\$)\{(\w+)\}/g;

/**
 * The files of `root` (relative paths): git-tracked + untracked-not-ignored
 * when `root` is in a git work tree, else every file under it.
 */
export function listFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024,
    });
    return out
      .split('\0')
      .filter(Boolean)
      .filter((f) => fs.existsSync(path.join(root, f)));
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (e.name !== 'node_modules' && e.name !== '.git') walk(rel);
        } else if (e.isFile()) files.push(rel);
      }
    };
    walk('');
    return files;
  }
}

/**
 * The source files whose labels count (relative paths, sorted).
 */
export function sourceFiles(files) {
  return files.filter((f) => SOURCE_EXT.test(f) && !SKIP_PATH.test(f)).sort();
}

// ---------------------------------------------------------------------------
// Finding the calls.

/**
 * The placeholder names of a label, sorted.
 */
export function placeholders(text) {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))].sort();
}

/**
 * What one argument is: a plain text (`literal`, with its value), an
 * interpolated template (`template`, with its parts) or anything else
 * (`dynamic`). `start` / `end` are offsets in the file.
 */
function argInfo(node, sf, base) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  const pos = { start: base + node.getStart(sf), end: base + node.getEnd() };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { kind: 'literal', value: node.text, ...pos };
  }
  if (ts.isTemplateExpression(node)) {
    return withText({
      kind: 'template',
      head: node.head.text,
      spans: node.templateSpans.map((s) => ({
        expr: s.expression.getText(sf),
        node: s.expression,
        text: s.literal.text,
      })),
      ...pos,
    });
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const parts = concatParts(node);
    if (parts) {
      const exprs = parts.filter((p) => p.node);
      if (!exprs.length)
        return { kind: 'literal', value: parts.map((p) => p.text).join(''), ...pos };
      // As a template: the text before the first value, then each value with
      // the text after it.
      let head = '';
      const spans = [];
      for (const p of parts) {
        if (p.node) spans.push({ expr: p.node.getText(sf), node: p.node, text: '' });
        else if (spans.length) spans[spans.length - 1].text += p.text;
        else head += p.text;
      }
      return withText({ kind: 'template', head, spans, ...pos });
    }
  }
  return { kind: 'dynamic', text: node.getText(sf), ...pos };
}

/**
 * A template label with its `value`: its text, each value written `${expr}`
 * (the key of a language file, what a translator sees).
 */
function withText(a) {
  a.value = a.head + a.spans.map((s) => `\${${s.expr}}${s.text}`).join('');
  return a;
}

/**
 * Whether an argument is a text: plain, or with inline values.
 */
function isText(a) {
  return a?.kind === 'literal' || a?.kind === 'template';
}

/**
 * A `+` chain as its parts - { text } or { node } (a value) - or null when it
 * is not a string concatenation for sure: it must hold a text, and must not
 * start with two values (`a + b + 'x'` adds a and b first when they are
 * numbers).
 */
function concatParts(node) {
  const parts = [];
  const add = (n) => {
    while (ts.isParenthesizedExpression(n) && isTextNode(n.expression)) n = n.expression;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      add(n.left);
      add(n.right);
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      parts.push({ text: n.text });
    } else if (ts.isTemplateExpression(n)) {
      parts.push({ text: n.head.text });
      for (const s of n.templateSpans) {
        parts.push({ node: s.expression });
        parts.push({ text: s.literal.text });
      }
    } else parts.push({ node: n });
  };
  add(node);
  if (!parts.some((p) => !p.node)) return null;
  if (parts.length > 1 && parts[0].node && parts[1].node) return null;
  return parts;
}

function isTextNode(n) {
  return (
    ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)
  );
}

/**
 * One translation call, or null when `node` is not one. `labels` holds the
 * texts of `langs` the call has (a language it lacks is not a key); `en` and
 * `fr` are its first two.
 */
function callInfo(node, sf, base, file, lineOf, langs) {
  const callee = node.expression;
  let name = null;
  if (ts.isIdentifier(callee)) name = callee.text;
  else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
    name = callee.name.text;
  }
  if (!CALL_NAMES.has(name)) return null;
  const first = name === 't' ? 0 : 1;
  const args = node.arguments;
  if (args.length < first + 2) return null;
  const labels = {};
  langs.forEach((lang, i) => {
    if (args[first + i]) labels[lang] = argInfo(args[first + i], sf, base);
  });
  const start = base + node.getStart(sf);
  return {
    file,
    line: lineOf(start),
    start,
    end: base + node.getEnd(),
    fn: name,
    labels,
    en: labels.en,
    fr: labels.fr,
    extra: Math.max(0, args.length - first - langs.length),
  };
}

function scriptKind(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineCounter(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/**
 * Whether an object literal's keys make it a label table's item: an `en` and
 * another language's.
 */
function isTableKeys(keys) {
  return keys.includes('en') && LANG_ORDER.some((l) => l !== 'en' && keys.includes(l));
}

/**
 * A label table's item - an object literal with an `en` text and another
 * language's key, `{ id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot', es: 'Rojo',
 * ja: '赤' }`, shown with t(item.en, item.fr, item.de, item.es, item.ja) - as a
 * call of its own (fn 'table'), or null when `node` is not one. `propRanges`:
 * where its label properties are, in `langs` order (a new language's goes
 * after the last).
 */
function tableInfo(node, sf, base, file, lineOf, langs) {
  const props = {};
  for (const p of node.properties) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      props[p.name.text] = p;
    }
  }
  if (!isTableKeys(Object.keys(props))) return null;
  if (argInfo(props.en.initializer, sf, base).kind === 'dynamic') return null;
  const labels = {};
  const propRanges = [];
  for (const lang of langs) {
    if (!props[lang]) continue;
    labels[lang] = argInfo(props[lang].initializer, sf, base);
    propRanges.push({ start: base + props[lang].getStart(sf), end: base + props[lang].getEnd() });
  }
  const start = base + node.getStart(sf);
  return {
    file,
    line: lineOf(start),
    start,
    end: base + node.getEnd(),
    fn: 'table',
    labels,
    en: labels.en,
    fr: labels.fr,
    propRanges,
    extra: 0,
  };
}

function walkTs(sf, base, file, lineOf, langs, out) {
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const c = callInfo(node, sf, base, file, lineOf, langs);
      if (c) out.push(c);
    } else if (ts.isObjectLiteralExpression(node)) {
      const c = tableInfo(node, sf, base, file, lineOf, langs);
      if (c) out.push(c);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/**
 * A Svelte file with the content of its <style> blocks blanked (spaces, the
 * line breaks kept): labels are never there, and a preprocessed style (SCSS)
 * does not parse as CSS. The offsets stay those of the file. Only a block
 * whose tags start a line (a component's own), not "<style>" in a comment.
 */
export function withoutStyles(text) {
  return text.replace(
    /^(<style\b[^>]*>)([\s\S]*?)(^<\/style>)/gm,
    (whole, open, body, close) => open + body.replace(/[^\n]/g, ' ') + close,
  );
}

/**
 * Where a Svelte file may hold labels, as [start, end] offsets: its calls of
 * `t` / `tt` / `translate` (bare or a method) and its object literals with
 * label table keys (tableInfo then tells).
 */
function svelteCallRanges(text) {
  const { parse } = coreRequire('svelte/compiler');
  const ast = parse(withoutStyles(text), { modern: true });
  const ranges = [];
  const seen = new WeakSet();
  const visit = (v) => {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) visit(x);
      return;
    }
    if (v.type === 'CallExpression' && typeof v.start === 'number') {
      const c = v.callee;
      const name =
        c?.type === 'Identifier'
          ? c.name
          : c?.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier'
            ? c.property.name
            : null;
      if (CALL_NAMES.has(name)) ranges.push([v.start, v.end]);
    }
    if (v.type === 'ObjectExpression' && typeof v.start === 'number') {
      const keys = (v.properties ?? []).map((p) => p.key?.name ?? p.key?.value);
      if (isTableKeys(keys)) ranges.push([v.start, v.end]);
    }
    for (const k of Object.keys(v)) {
      if (k !== 'parent' && k !== 'metadata' && k !== 'loc') visit(v[k]);
    }
  };
  visit(ast);
  return ranges;
}

/**
 * Every translation call of one file, its labels read in `langs`.
 */
export function findCalls(file, text, langs = OFFERED_LANGS) {
  const lineOf = lineCounter(text);
  const out = [];
  if (file.endsWith('.svelte')) {
    for (const [start, end] of svelteCallRanges(text)) {
      // Re-parsed alone with TypeScript (the call's text in parentheses), its
      // offsets shifted back to the file's.
      const src = `(${text.slice(start, end)})`;
      const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const stmt = sf.statements[0];
      let node = stmt && ts.isExpressionStatement(stmt) ? stmt.expression : null;
      while (node && ts.isParenthesizedExpression(node)) node = node.expression;
      if (node && ts.isCallExpression(node)) {
        const c = callInfo(node, sf, start - 1, file, lineOf, langs);
        if (c) out.push(c);
      } else if (node && ts.isObjectLiteralExpression(node)) {
        const c = tableInfo(node, sf, start - 1, file, lineOf, langs);
        if (c) out.push(c);
      }
    }
    // A call nested in another's arguments shows up twice (its own range and
    // inside the outer one's re-parse): keep one of each.
    const seen = new Set();
    return out
      .filter((c) => !seen.has(c.start) && seen.add(c.start))
      .sort((a, b) => a.start - b.start);
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  walkTs(sf, 0, file, lineOf, langs, out);
  return out;
}

/**
 * Every translation call under `root`: { calls, errors } (a file that does not
 * parse is an error, not a crash).
 */
export function scanRoot(root, files = listFiles(root), langs = OFFERED_LANGS) {
  const calls = [];
  const errors = [];
  for (const f of sourceFiles(files)) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    if (!/\b(t|tt|translate)\s*\(|\ben\s*:/.test(text)) continue;
    try {
      calls.push(...findCalls(f, text, langs));
    } catch (e) {
      errors.push({ file: f, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return { calls, errors };
}

// ---------------------------------------------------------------------------
// Checking the calls.

/**
 * Whether a call's labels are `x.en`, `x.fr`, ... of the same `x` (a label
 * table's item shown).
 */
function isTablePair(labels) {
  const list = Object.entries(labels);
  if (list.some(([, a]) => a.kind !== 'dynamic')) return false;
  const m = /^(.+?)(\?\.|\.)en$/.exec(labels.en.text);
  return !!m && list.every(([lang, a]) => a.text === `${m[1]}${m[2]}${lang}`);
}

/**
 * The variables a template label's values use (`${n > 1 ? 's' : ''}` -> n,
 * `${dir.path}` -> dir), sorted; [] for a plain text. Each language writes its
 * own logic, but over the same variables.
 */
function variablesOf(a) {
  if (a.kind !== 'template') return [];
  const names = new Set();
  const visit = (n) => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isProp =
        (p && ts.isPropertyAccessExpression(p) && p.name === n) ||
        (p && ts.isPropertyAssignment(p) && p.name === n);
      if (!isProp && n.text !== 'undefined') names.add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  for (const sp of a.spans) visit(sp.node);
  return [...names].sort();
}

/**
 * What is wrong with the calls: a language missing, a label that is not a
 * text, a translation whose inline values do not use every variable of the
 * English's, a `{name}` slot a translation lacks or adds, an argument after
 * the texts (a value goes inline in each text). `langs`: the languages every
 * call must have.
 */
export function checkCalls(calls, langs = OFFERED_LANGS) {
  const problems = [];
  const isName = (a) => a.kind === 'dynamic' && /^[A-Za-z_$][\w$]*$/.test(a.text);
  for (const c of calls) {
    const at = `${c.file}:${c.line}`;
    if (c.extra) {
      problems.push({
        at,
        kind: 'argument',
        message: 'an argument after the texts: write the value inline in each text',
      });
    }
    const missing = langs.filter((l) => !c.labels[l]);
    if (missing.length) {
      problems.push({
        at,
        kind: 'missing',
        message: `no ${missing.map((l) => langName(l)).join(', ')} label`,
      });
      continue;
    }
    const present = langs.map((l) => [l, c.labels[l]]);
    // A wrapper that passes its own labels on (`(en, fr, de, es, ja) =>
    // context.t(en, fr, de, es, ja)`): its callers' labels are the ones that
    // count.
    if (present.every(([, a]) => isName(a))) continue;
    // A label table's item shown (t(item.en, item.fr, item.de, item.es,
    // item.ja)): the table's own texts are the labels (tableInfo).
    if (isTablePair(c.labels)) continue;
    for (const [lang, a] of present) {
      const which = langName(lang);
      if (a.kind === 'dynamic') {
        problems.push({
          at,
          kind: 'dynamic',
          message: `the ${which} label is not a text (${a.text.slice(0, 60)})`,
        });
      }
    }
    if (present.some(([, a]) => !isText(a))) continue;
    // Inline values: each language its own logic (a helper of its own is
    // fine), but every variable of the English.
    const enVars = variablesOf(c.labels.en);
    for (const [lang, a] of present) {
      if (lang === 'en') continue;
      const which = langName(lang);
      const has = variablesOf(a);
      for (const v of enVars) {
        if (!has.includes(v)) {
          problems.push({ at, kind: 'value', message: `the ${which} label does not use ${v}` });
        }
      }
    }
    // `{name}` slots (markup cut by labelParts): the English's in every
    // translation, and no other.
    const en = placeholders(c.labels.en.value);
    for (const [lang, a] of present) {
      if (lang === 'en') continue;
      const has = placeholders(a.value);
      const which = langName(lang);
      for (const p of en) {
        if (!has.includes(p)) {
          problems.push({ at, kind: 'placeholder', message: `the ${which} label lacks {${p}}` });
        }
      }
      for (const p of has) {
        if (!en.includes(p)) {
          problems.push({
            at,
            kind: 'placeholder',
            message: `the ${which} label has {${p}}, which the English does not`,
          });
        }
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Language files: one language's texts, keyed by the English.

function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The texts of `lang` in the calls, as a language file: English -> text, or,
 * when the same English has several French texts, English -> French -> text
 * (null: a call that lacks the language). Sorted. For a review, or for the
 * translation of a new language (`lang` absent from every call: all null).
 */
export function exportLang(calls, lang) {
  const map = new Map();
  for (const c of calls) {
    if (!isText(c.en) || !isText(c.fr)) continue;
    const a = c.labels[lang];
    const value = isText(a) ? a.value : null;
    if (!map.has(c.en.value)) map.set(c.en.value, new Map());
    const byFr = map.get(c.en.value);
    if (!byFr.has(c.fr.value) || byFr.get(c.fr.value) === null) byFr.set(c.fr.value, value);
  }
  const out = {};
  for (const en of [...map.keys()].sort(byCodeUnit)) {
    const byFr = map.get(en);
    if (byFr.size === 1) out[en] = [...byFr.values()][0];
    else {
      const split = {};
      for (const fr of [...byFr.keys()].sort(byCodeUnit)) split[fr] = byFr.get(fr);
      out[en] = split;
    }
  }
  return out;
}

/**
 * A language file's text for a label, or null when it has none.
 */
function lookup(file, en, fr) {
  const entry = file?.[en];
  if (typeof entry === 'string') return entry || null;
  if (entry && typeof entry === 'object') return entry[fr] || null;
  return null;
}

/**
 * The file with `lang`'s text of each call set from a language file: added
 * where the call lacks it (each language before it must be there), replaced
 * where it has a plain text. { text, changed, skipped } - skipped: the calls
 * with no text in the file, or whose labels are not plain texts (a wrapper, a
 * table's item shown: by hand).
 */
export function applyLang(file, text, lang, langFile) {
  const index = LANG_ORDER.indexOf(lang);
  if (index < 2) throw new Error(`not a language to apply: ${lang}`);
  const before = LANG_ORDER.slice(0, index);
  const edits = [];
  const skipped = [];
  for (const c of findCalls(file, text, LANG_ORDER.slice(0, index + 1))) {
    const at = `${file}:${c.line}`;
    if (before.some((l) => !c.labels[l])) {
      skipped.push({ at, reason: `lacks a language before ${lang}` });
      continue;
    }
    if (before.some((l) => !isText(c.labels[l]))) {
      if (!isTablePair(c.labels)) skipped.push({ at, reason: 'its labels are not plain texts' });
      continue;
    }
    const value = lookup(langFile, c.en.value, c.fr.value);
    if (value === null) {
      skipped.push({
        at,
        reason: `no ${lang} text for ${JSON.stringify(c.en.value).slice(0, 60)}`,
      });
      continue;
    }
    const own = c.labels[lang];
    if (own) {
      if (!isText(own)) skipped.push({ at, reason: `its ${lang} label is not a text` });
      else if (own.value !== value) {
        edits.push({ start: own.start, end: own.end, replacement: quoteText(value) });
      }
    } else {
      // After the last label, with the separator before it (on its own line
      // when the labels are).
      const ranges = c.fn === 'table' ? c.propRanges : before.map((l) => c.labels[l]);
      const [prev, last] = ranges.slice(-2);
      const sep = text.slice(prev.end, last.start);
      const added = c.fn === 'table' ? `${lang}: ${quoteText(value)}` : quoteText(value);
      edits.push({ start: last.end, end: last.end, replacement: `${sep}${added}` });
    }
  }
  // Nested calls (a call inside another's text) do not overlap: their edits
  // are at different offsets.
  edits.sort((x, y) => y.start - x.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return { text: out, changed: edits.length, skipped };
}

/**
 * A language file as written to disk: 2-space JSON, a final newline.
 */
export function formatLangFile(langFile) {
  return `${JSON.stringify(langFile, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// A text written as JavaScript (apply).

/**
 * A JavaScript single-quoted string for `s`.
 */
export function quote(s) {
  return `'${s
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}'`;
}

/**
 * The parts of a text with inline values: [{ text }, { expr }, ...] (`${expr}`,
 * its braces balanced).
 */
function splitValues(value) {
  const parts = [];
  let last = 0;
  for (let i = value.indexOf('${'); i !== -1; i = value.indexOf('${', last)) {
    let depth = 1;
    let j = i + 2;
    for (; j < value.length && depth; j++) {
      if (value[j] === '{') depth++;
      else if (value[j] === '}') depth--;
    }
    if (depth) break; // unbalanced: the rest is text
    if (i > last) parts.push({ text: value.slice(last, i) });
    parts.push({ expr: value.slice(i + 2, j - 1) });
    last = j;
  }
  if (last < value.length) parts.push({ text: value.slice(last) });
  return parts;
}

/**
 * A text as JavaScript: a single-quoted string, or a template literal when it
 * has inline values (`${expr}`).
 */
export function quoteText(value) {
  const parts = splitValues(value);
  if (!parts.some((p) => p.expr !== undefined)) return quote(value);
  const lit = (t) => t.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  return `\`${parts.map((p) => (p.expr !== undefined ? `\${${p.expr}}` : lit(p.text))).join('')}\``;
}
