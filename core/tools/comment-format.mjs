#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// comment-format.mjs - lay out the Kit's comments the standard way, without
// changing their text:
//   - a comment directly above (or at the end of the line of) something a
//     developer can hover - a top-level declaration, a class / interface / type
//     / enum member, a property of a top-level object constant - is a JSDoc
//     block (`/** ... */`, never on one line), so the editor shows it;
//   - the file's own header (top of the file, not attached to a declaration)
//     sits between two `//====` banner lines;
//   - every other comment keeps its form (`//` inside functions, section
//     comments separated from the code by a blank line);
//   - a comment line is at most 80 characters (code stays at Prettier's 100);
//     a comment at the end of a code line moves above it only when that line
//     is over 100.
// Paragraph breaks, lists, indented examples and aligned columns are kept; a
// line break after a sentence that ends a line is kept too.
//
//   node tools/comment-format.mjs [--check] [path ...]  (= npm run comments)
//
// path     files or folders (default: the whole Kit, core + starter app): the
//          git-tracked .ts .tsx .mts .cts .js .mjs .cjs .svelte .css .scss
//          .html files in them, or a file named explicitly. An app folder in
//          its own repo works too.
// --check  report only, write nothing (exit 1 when a file would change).
//
// Every changed file is verified before it is written: its comments must hold
// the same words in the same order, and a second pass must change nothing.
// Prove the code itself did not change with tools/comment-only-check.mjs.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The folder the file names are shown relative to: where the tool is run.
 */
const ROOT = process.cwd();
/**
 * The Kit's root: the folder above core/, the default path.
 */
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const coreRequire = createRequire(path.join(KIT, 'core', 'package.json'));
const ts = coreRequire('typescript');

const MAX = 80;
const CODE_MAX = 100;
const SCRIPT_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ALL_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|svelte|css|scss|html)$/;
const SKIP_FILE =
  /(^|\/)(node_modules|dist|build|release|vendor|\.svelte-kit)\/|\.bundle\.(js|css)$/;

/**
 * Comments that are instructions to a tool: never touched, never merged.
 */
const DIRECTIVE =
  /^\s*(eslint[- ]|eslint$|@ts-|prettier-ignore|svelte-ignore|istanbul\s|c8\s|v8\s|biome-ignore|\/\s*<reference|SPDX-License-Identifier:|Copyright \(c\) Tweakable )/;
/**
 * Block-comment-only directives (`global x`, `#__PURE__`... in a block
 * comment).
 */
const BLOCK_DIRECTIVE = /^\s*(global\s|globals\s|exported\s|jshint|#__|@__|@vite-ignore|webpack)/;
/**
 * A one-line JSDoc that is only a type annotation (a JS cast or `@type` line).
 */
const TAG_ONLY_JSDOC = /^\/\*\*\s*@(type|satisfies|typedef|import|lends|template)\b.*\*\/$/s;
/**
 * A list item: "- x", "* x", "+ x", "1. x", "a) x", "(1) x".
 */
const LIST_MARKER = /^([-*+•]|\d+[a-z]?(\.\d+)*[.)]|[a-z][.)]|\(\w{1,3}\))( +)(?=\S)/;
/**
 * A word that must not start a continuation line (it would read as a list item
 * or a JSDoc tag).
 */
const BAD_LINE_START = /^([-*+•]|\d+[a-z]?(\.\d+)*[.)]|[a-z]\)|\(\w{1,3}\)|@.*)$/;
/**
 * A section title line: `--- Title ---`, `==== Title ====`.
 */
const TITLE = /^([-=])\1{2,} .*\S \1{3,}$/;
const SENTENCE_END = /[.:!?]["')`\]]*$/;

const report = {
  changedFiles: [],
  overLong: [],
  skipped: [],
  merged: [],
  headers: [],
  detached: [],
  errors: [],
  manual: [],
};

// ---------------------------------------------------------------------------
// Text paragraphs: parse a comment's text lines, then lay them out at a width.

/**
 * A definition line: "TERM  description" or (indented) "TERM - description".
 */
const DEFINITION = /^(\S+(?: \S+){0,3}?( {2,}(?:(?:[-:]|=>|->) +)?)|\S+ +- +)(?=\S)/;
const DEFINITION_WIDE = /^(\S+(?: \S+){0,3}?)( {2,}(?:(?:[-:]|=>|->) +)?)(?=\S)/;

function parseParagraphs(textLines, tags = true) {
  const items = [];
  let cur = null; // the open paragraph
  let verb = null; // the open verbatim run's indent
  for (let li = 0; li < textLines.length; li++) {
    const raw = textLines[li];
    const line = raw.replace(/\s+$/, '');
    if (line === '') {
      items.push({ kind: 'blank' });
      cur = null;
      verb = null;
      continue;
    }
    const ind = line.length - line.trimStart().length;
    const rest = line.trimStart();
    const marker = LIST_MARKER.exec(rest);
    const afterMarker = marker ? rest.slice(marker[0].length) : rest;
    // A definition: "TERM  text" (any line), "TERM - text" (an indented line,
    //                      not a list item).
    const def = marker
      ? DEFINITION_WIDE.exec(afterMarker)
      : ind >= 2
        ? DEFINITION.exec(rest)
        : DEFINITION_WIDE.exec(rest);
    const headLen = (marker ? marker[0].length : 0) + (def ? def[0].length : 0);
    // Columns: another gap of 2+ spaces after the head (a table, an aligned
    // example).
    const columns = /\S {2,}\S/.test(rest.slice(headLen));
    const decorative = !/[A-Za-z0-9]/.test(rest) || /^[-=*#~_]{4,}/.test(rest);
    // A divider: "----", "---- Title ----" (the dash run shrinks to fit), "----
    // Title" (wraps).
    const divider = /^(-{3,}|={3,})( (.*?))?( (-{3,}|={3,}))?$/.exec(rest);
    if (divider && (divider[3] === undefined || /[A-Za-z0-9]/.test(divider[3]))) {
      if (divider[3] !== undefined && divider[4] === undefined && !/^[-=]+$/.test(divider[3])) {
        const head = ' '.repeat(ind) + divider[1] + ' ';
        cur = {
          kind: 'para',
          first: head,
          contIndent: head.length,
          hanging: true,
          markIndent: ind - 1,
          divider: true,
          lines: [divider[3]],
        };
        items.push(cur);
        verb = null;
        continue;
      }
      items.push({
        kind: 'divider',
        ind,
        lead: divider[1],
        title: divider[3],
        tail: divider[5],
        text: line,
      });
      cur = null;
      verb = null;
      continue;
    }
    // A command / usage line (an example to copy): kept as it is, with its
    // continuation.
    const hardCode =
      /\\$/.test(rest) ||
      /^(\$ |[│├└])/.test(rest) ||
      /\[--|^\| --/.test(rest) ||
      (verb !== null && ind > verb && /^(\[|--)/.test(rest));
    const softCode =
      ind >= 2 &&
      /^(node |npm |npx |\.\/|\.\\|tweakable |env |git |xvfb-run |[A-Z_]+='|\[--|\| --)/.test(rest);
    if (decorative || DIRECTIVE.test(rest) || columns || hardCode) {
      items.push({ kind: 'verbatim', text: line });
      cur = null;
      verb = ind;
      continue;
    }
    // A continuation of the open paragraph: no new item, no kept sentence
    // break, and the paragraph's indent (a list / definition item: anything
    // deeper than its marker).
    const continues =
      cur &&
      !marker &&
      !(tags && rest.startsWith('@')) &&
      (cur.hanging ? ind > cur.markIndent : ind === cur.contIndent && !def) &&
      !(SENTENCE_END.test(cur.lines[cur.lines.length - 1]) && /^[A-Z]/.test(rest));
    if (continues) {
      cur.lines.push(rest);
      continue;
    }
    if (softCode) {
      items.push({ kind: 'verbatim', text: line });
      cur = null;
      verb = ind;
      continue;
    }
    if (marker || def) {
      const head = ' '.repeat(ind) + rest.slice(0, headLen);
      // Continuation lines keep the author's indent (under the text, or under
      // the marker).
      const next = (textLines[li + 1] || '').replace(/\s+$/, '');
      const nextInd = next.length - next.trimStart().length;
      const nextIsItem =
        LIST_MARKER.test(next.trimStart()) ||
        (def && DEFINITION_WIDE.test(next.trimStart()) && nextInd === ind);
      let contIndent = head.length <= 40 ? head.length : ind + 4;
      if (next.trim() !== '' && !nextIsItem && nextInd > ind && nextInd <= head.length)
        contIndent = nextInd;
      cur = {
        kind: 'para',
        first: head,
        contIndent,
        hanging: true,
        markIndent: ind,
        lines: [rest.slice(headLen)],
      };
      items.push(cur);
      verb = null;
      continue;
    }
    if (tags && rest.startsWith('@')) {
      cur = {
        kind: 'para',
        first: ' '.repeat(ind),
        contIndent: ind + 2,
        hanging: true,
        markIndent: ind,
        lines: [rest],
      };
      items.push(cur);
      verb = null;
      continue;
    }
    if (verb !== null && ind >= verb && ind > 0 && (ind > verb || !cur)) {
      items.push({ kind: 'verbatim', text: line });
      cur = null;
      continue;
    }
    // An indented line followed by deeper lines: one item, its text hanging at
    // their indent.
    {
      const next = (textLines[li + 1] || '').replace(/\s+$/, '');
      const nextInd = next.length - next.trimStart().length;
      if (ind >= 1 && next.trim() !== '' && nextInd > ind && !LIST_MARKER.test(next.trimStart())) {
        cur = {
          kind: 'para',
          first: ' '.repeat(ind),
          contIndent: nextInd,
          hanging: true,
          markIndent: ind,
          lines: [rest],
        };
        items.push(cur);
        verb = null;
        continue;
      }
    }
    // A new indented line that is not a list item or a continuation: an
    // example, kept as is.
    const prevPara = cur || [...items].reverse().find((i) => i.kind === 'para');
    if (ind >= 2 && !(prevPara && ind <= prevPara.contIndent)) {
      items.push({ kind: 'verbatim', text: line });
      cur = null;
      verb = ind;
      continue;
    }
    cur = {
      kind: 'para',
      first: ' '.repeat(ind),
      contIndent: ind,
      hanging: false,
      markIndent: ind,
      lines: [rest],
    };
    items.push(cur);
    verb = null;
  }
  return items;
}

/**
 * Greedy fill of `words` into lines of at most `width` columns (`first` /
 * `cont` prefixes included), never starting a continuation line with a word
 * that reads as a list marker.
 */
function fill(words, first, cont, width) {
  const out = [];
  let line = first + words[0];
  let lineWords = [words[0]];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (line.length + 1 + w.length <= width) {
      line += ' ' + w;
      lineWords.push(w);
      continue;
    }
    // Break before w; if w would start the next line badly, take more words
    // down with it.
    const carry = [w];
    while (BAD_LINE_START.test(carry[0]) && lineWords.length > 1) {
      carry.unshift(lineWords.pop());
    }
    const prefix = out.length === 0 ? first : cont;
    out.push(prefix + lineWords.join(' '));
    lineWords = carry;
    line = cont + carry.join(' ');
  }
  out.push((out.length === 0 ? first : cont) + lineWords.join(' '));
  return out;
}

/**
 * Lay paragraphs out; `width` = what is left for the text after the comment's
 * prefix.
 * A paragraph is re-flowed only when one of its lines is too long, or when
 * `reflowAll`.
 */
function layout(items, width, reflowAll) {
  const out = [];
  for (const it of items) {
    if (it.kind === 'blank') out.push('');
    else if (it.kind === 'verbatim') out.push(it.text);
    else if (it.kind === 'divider') {
      if (it.text.length <= width) out.push(it.text);
      else if (it.title === undefined) out.push(it.text.slice(0, width));
      else {
        const head = ' '.repeat(it.ind) + it.lead + ' ' + it.title + ' ';
        const ch = (it.tail || it.lead)[0];
        if (head.length + 4 <= width) out.push(head + ch.repeat(width - head.length));
        else {
          // The title itself is too long: wrap it (no closing run).
          const words = it.title.split(' ').filter((w) => w !== '');
          const pre = ' '.repeat(it.ind) + it.lead + ' ';
          out.push(...fill(words, pre, ' '.repeat(pre.length), width));
        }
      }
    } else {
      const cont = ' '.repeat(it.contIndent);
      const orig = it.lines.map((l, i) => (i === 0 ? it.first : cont) + l);
      if (!reflowAll && orig.every((l) => l.length <= width)) {
        out.push(...orig);
        continue;
      }
      const words = it.lines
        .join(' ')
        .split(' ')
        .filter((w) => w !== '');
      if (it.divider)
        while (words.length > 1 && /^[-=]{3,}$/.test(words[words.length - 1])) words.pop();
      out.push(...fill(words, it.first, cont, width));
    }
  }
  // No trailing / leading blank lines.
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

/**
 * Render text lines as a comment of the given form at the given indent.
 */
function render(form, indent, items, reflowAll = false) {
  const width = Math.max(MAX - indent.length - 3, 24);
  const lines = layout(items, width, reflowAll);
  const pre = (p) => (l) => (l === '' ? indent + p.trimEnd() : indent + p + l);
  if (form === 'line') return lines.map(pre('// '));
  if (form === 'jsdoc') return [indent + '/**', ...lines.map(pre(' * ')), indent + ' */'];
  if (form === 'block') return [indent + '/*', ...lines.map(pre(' * ')), indent + ' */'];
  if (form === 'header') {
    const bar = indent + '//' + '='.repeat(Math.max(MAX - indent.length - 2, 10));
    return [bar, ...lines.map(pre('// ')), bar];
  }
  throw new Error('unknown form ' + form);
}

// ---------------------------------------------------------------------------
// Comment text extraction.

function lineCommentText(raw) {
  // raw = "// text" or "//text"
  const t = raw.slice(2);
  return t.startsWith(' ') ? t.slice(1) : t;
}

/**
 * The text lines of a block comment (plain, JSDoc, `/*****` banners, hanging
 * style).
 */
function blockCommentLines(raw, column) {
  let lines = raw.split('\n');
  const banner = /^\/\*{3,}\s*$/.test(lines[0]);
  lines[0] = lines[0].replace(/^\/\*+/, '');
  const last = lines.length - 1;
  lines[last] = lines[last].replace(/\s*\*+\/$/, '');
  const starred = lines.slice(1).every((l) => l.trim() === '' || /^\s*\*/.test(l));
  lines = lines.map((l, i) => {
    if (i === 0) return l.replace(/^ /, '');
    if (starred) return l.replace(/^\s*\*( |$)/, '');
    // Hanging style: strip the comment's column + "/* " alignment (or less,
    // when shallower).
    const strip = Math.min(column + 3, l.length - l.trimStart().length);
    return l.slice(strip);
  });
  if (banner) lines = lines.filter((l) => !/^\*+$/.test(l.trim()));
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  // A common extra indent is not meaningful. When the text starts on the
  // opening line (`/** text` + ` *  more`), the other lines are aligned to it:
  // their own common indent goes.
  const indentOf = (l) => l.length - l.trimStart().length;
  const textStartsOnFirst =
    !banner &&
    raw
      .split('\n')[0]
      .replace(/^\/\*+/, '')
      .trim() !== '';
  const rest = textStartsOnFirst ? lines.slice(1) : lines;
  const common = Math.min(...rest.filter((l) => l.trim() !== '').map(indentOf));
  if (Number.isFinite(common) && common > 0) {
    lines = lines.map((l, i) =>
      textStartsOnFirst && i === 0 ? l : l.slice(Math.min(common, indentOf(l))),
    );
  }
  return lines;
}

/**
 * The words of a comment (markers and banners removed), to prove the text did
 * not change.
 */
function commentWords(raw) {
  let t = raw;
  if (t.startsWith('//')) t = t.slice(2);
  else if (t.startsWith('<!--')) t = t.slice(4, -3);
  else t = t.replace(/^\/\*+/, '').replace(/\*+\/$/, '');
  return t
    .split('\n')
    .map((l) => l.replace(/^\s*(\/\/|\*+(?!\S))/, ''))
    .join(' ')
    .split(/\s+/)
    .filter((w) => w !== '' && !/^=+$/.test(w) && !/^\*+$/.test(w) && !/^-{2,}$/.test(w));
}

// ---------------------------------------------------------------------------
// Scripts (TS / JS, and a Svelte <script>'s content).

function scriptKind(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const FUNCTION_LIKE = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);

function insideFunctionBody(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (FUNCTION_LIKE.has(p.kind) && p.body && node.pos >= p.body.pos && node.end <= p.body.end) {
      return true;
    }
    if (p.kind === ts.SyntaxKind.ClassStaticBlockDeclaration) return true;
  }
  return false;
}

function unwrapUp(node) {
  // From an expression, climb through parentheses / `as` / `satisfies` /
  // Object.freeze(...).
  let n = node;
  for (;;) {
    const p = n.parent;
    if (!p) return n;
    if (
      p.kind === ts.SyntaxKind.ParenthesizedExpression ||
      p.kind === ts.SyntaxKind.AsExpression ||
      p.kind === ts.SyntaxKind.SatisfiesExpression ||
      p.kind === ts.SyntaxKind.TypeAssertionExpression
    ) {
      n = p;
      continue;
    }
    if (
      p.kind === ts.SyntaxKind.CallExpression &&
      /^Object\.freeze$/.test(p.expression.getText()) &&
      p.arguments[0] === n
    ) {
      n = p;
      continue;
    }
    return n;
  }
}

function isDocumentable(node) {
  const k = ts.SyntaxKind;
  const p = node.parent;
  if (!p) return false;
  switch (node.kind) {
    case k.VariableStatement:
    case k.FunctionDeclaration:
    case k.ClassDeclaration:
    case k.InterfaceDeclaration:
    case k.TypeAliasDeclaration:
    case k.EnumDeclaration:
    case k.ModuleDeclaration:
      return (p.kind === k.SourceFile || p.kind === k.ModuleBlock) && !insideFunctionBody(node);
    case k.PropertyDeclaration:
    case k.Constructor:
    case k.IndexSignature:
    case k.GetAccessor:
    case k.SetAccessor:
    case k.MethodDeclaration:
      if (p.kind === k.ClassDeclaration || p.kind === k.ClassExpression) {
        return !insideFunctionBody(p);
      }
      if (p.kind === k.ObjectLiteralExpression) return isDocObject(p);
      if (p.kind === k.InterfaceDeclaration || p.kind === k.TypeLiteral) {
        return !insideFunctionBody(node);
      }
      return false;
    case k.PropertySignature:
    case k.MethodSignature:
    case k.CallSignature:
    case k.ConstructSignature:
      return !insideFunctionBody(node);
    case k.EnumMember:
      return true;
    case k.PropertyAssignment:
    case k.ShorthandPropertyAssignment:
      return p.kind === k.ObjectLiteralExpression && isDocObject(p);
    default:
      return false;
  }
}

function isDocObject(obj) {
  const k = ts.SyntaxKind;
  const top = unwrapUp(obj);
  const p = top.parent;
  if (!p) return false;
  if (p.kind === k.VariableDeclaration && p.initializer === top) {
    const stmt = p.parent?.parent;
    return !!stmt && stmt.kind === k.VariableStatement && isDocumentable(stmt);
  }
  if (p.kind === k.PropertyAssignment && p.initializer === top) return isDocumentable(p);
  return false;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineOf(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * All comments of a script, with every token's start, from the syntax tree.
 */
function scanScript(text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const comments = new Map();
  const tokens = []; // [start, node]
  const opaque = []; // spans where a "//" is not a comment (JSX text, strings, templates, regexes)
  const docNodes = [];
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return;
    if (
      node.kind === ts.SyntaxKind.JsxText ||
      node.kind === ts.SyntaxKind.StringLiteral ||
      node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
      node.kind === ts.SyntaxKind.TemplateHead ||
      node.kind === ts.SyntaxKind.TemplateMiddle ||
      node.kind === ts.SyntaxKind.TemplateTail ||
      node.kind === ts.SyntaxKind.RegularExpressionLiteral
    ) {
      opaque.push([node.getStart(sf), node.end]);
    }
    if (isDocumentable(node)) docNodes.push(node);
    const children = node.getChildren(sf);
    if (children.length === 0 || node.kind === ts.SyntaxKind.JsxText) {
      if (node.kind !== ts.SyntaxKind.JsxText) {
        for (const r of ts.getLeadingCommentRanges(text, node.pos) || []) comments.set(r.pos, r);
        for (const r of ts.getTrailingCommentRanges(text, node.end) || []) comments.set(r.pos, r);
      }
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) tokens.push(node.getStart(sf));
      return;
    }
    for (const c of children) visit(c);
  };
  visit(sf);
  const inOpaque = (pos) => opaque.some(([a, b]) => pos > a && pos < b);
  const list = [...comments.values()].filter((r) => !inOpaque(r.pos)).sort((a, b) => a.pos - b.pos);
  tokens.sort((a, b) => a - b);
  if (sf.parseDiagnostics?.length) {
    throw new Error(
      'parse error: ' + ts.flattenDiagnosticMessageText(sf.parseDiagnostics[0].messageText, ' '),
    );
  }
  return { sf, comments: list, tokens, docNodes };
}

/**
 * Format a script's text. `file` gives the parser's language; `isWholeFile`
 * allows a header.
 */
function formatScript(text, file, isWholeFile) {
  const { sf, comments, tokens, docNodes } = scanScript(text, file);
  const starts = lineStarts(text);
  const lines = text.split('\n');
  const lineEnd = (ln) => starts[ln] + lines[ln].length;
  const indentOf = (ln) => /^\s*/.exec(lines[ln])[0];
  const nodeByStart = new Map();
  for (const n of docNodes) {
    const s = n.getStart(sf);
    if (!nodeByStart.has(s)) nodeByStart.set(s, n);
  }
  const nodeByEnd = new Map();
  for (const n of docNodes) nodeByEnd.set(n.end, n);

  const C = comments.map((r) => {
    const raw = text.slice(r.pos, r.end);
    const sl = lineOf(starts, r.pos);
    const el = lineOf(starts, r.end);
    const before = text.slice(starts[sl], r.pos);
    const after = text.slice(r.end, lineEnd(el));
    const isLine = r.kind === ts.SyntaxKind.SingleLineCommentTrivia;
    const body = isLine ? lineCommentText(raw) : raw.replace(/^\/\*+\s?/, '');
    return {
      pos: r.pos,
      end: r.end,
      raw,
      isLine,
      sl,
      el,
      col: before.length,
      ownLine: before.trim() === '' && after.trim() === '',
      trailing: before.trim() !== '',
      directive: DIRECTIVE.test(body) || (!isLine && BLOCK_DIRECTIVE.test(body)),
    };
  });
  for (const c of C) {
    if (c.isLine && c.raw.startsWith('///')) c.directive = true;
    if (c.raw.startsWith('#!')) c.directive = true;
  }

  // Groups: consecutive own-line "//" comments at one column; a block comment
  // alone.
  const groups = [];
  for (const c of C) {
    if (!c.ownLine || c.directive) continue;
    const g = groups[groups.length - 1];
    // A `//====` line that closes a banner block (`//====` / text / `//====`)
    // ends its group.
    const closed =
      g &&
      g.items.length >= 2 &&
      /^=+$/.test(lineCommentText(g.items[0].raw)) &&
      /^=+$/.test(lineCommentText(g.items.at(-1).raw));
    if (
      c.isLine &&
      g &&
      g.isLine &&
      !closed &&
      g.el === c.sl - 1 &&
      g.col === c.col &&
      g.items.at(-1).isLine
    ) {
      g.items.push(c);
      g.el = c.sl;
      g.end = c.end;
      continue;
    }
    groups.push({
      isLine: c.isLine,
      items: [c],
      sl: c.sl,
      el: c.el,
      col: c.col,
      pos: c.pos,
      end: c.end,
    });
  }

  const directiveLines = new Set(C.filter((c) => c.directive && c.ownLine).map((c) => c.sl));
  const nextTokenAfter = (pos) => {
    let lo = 0;
    let hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tokens[mid] >= pos) hi = mid;
      else lo = mid + 1;
    }
    return tokens[lo];
  };
  // The documentable node right below a group (no blank line; directive lines
  // may sit between).
  const attachedNode = (g) => {
    const t = nextTokenAfter(g.end);
    if (t === undefined) return null;
    const tl = lineOf(starts, t);
    for (let ln = g.el + 1; ln < tl; ln++) if (!directiveLines.has(ln)) return null;
    return nodeByStart.get(t) || null;
  };

  const edits = []; // { from, to (inclusive lines), lines }
  const fileBase = path.basename(file);

  const BANNER = /^=+$/;
  const isBannered = (g) =>
    g.isLine &&
    g.items.length >= 2 &&
    BANNER.test(lineCommentText(g.items[0].raw)) &&
    BANNER.test(lineCommentText(g.items.at(-1).raw));
  const textLinesOf = (g) => {
    if (!g.isLine) return blockCommentLines(g.items[0].raw, g.col);
    const t = g.items.map((c) => lineCommentText(c.raw));
    return isBannered(g) ? t.slice(1, -1) : t;
  };

  // The header: the comment blocks at the top (after a shebang), before any
  // code and not documenting a declaration - merged into one, between two
  // banner lines. At the code's own indent: column 0 in a file, the indented
  // top of a Svelte component's <script>.
  const headerGroups = [];
  if (isWholeFile && groups.length) {
    const firstCode = tokens.find((t) => t > 0);
    const baseCol = firstCode === undefined ? 0 : firstCode - starts[lineOf(starts, firstCode)];
    // A shebang and the license header (core/tools/license-headers.mjs) may
    // sit above the header.
    const onlyShebangAbove = lines
      .slice(0, groups[0].sl)
      .every((l, i) => l.trim() === '' || l.startsWith('#!') || directiveLines.has(i));
    for (const g of groups) {
      if (!onlyShebangAbove || g.col !== baseCol) break;
      if (firstCode !== undefined && g.end > firstCode) break;
      const node = attachedNode(g);
      const firstText = textLinesOf(g)[0] || '';
      const named =
        isBannered(g) ||
        firstText.startsWith(fileBase) ||
        firstText.startsWith(fileBase.replace(/\.[^.]+$/, ''));
      if (node && !(headerGroups.length === 0 && named)) break;
      headerGroups.push(g);
      if (node)
        report.headers.push(`${file}:${g.sl + 1} header kept as a header above a declaration`);
    }
  }
  const headerGroup = headerGroups[0] || null;

  const formOf = (g) => {
    if (g.isLine) return 'line';
    if (/^\/\*\*(?!\*)/.test(g.items[0].raw)) return 'jsdoc';
    return 'block';
  };

  const handledTrailing = new Set();
  const sectionGroups = new Set();
  // A trailing comment's continuation: the own-line "//" lines right below it,
  // at its column.
  const continuationOf = new Map();
  const consumed = new Set();
  for (const c of C) {
    if (!c.trailing || !c.isLine || c.directive) continue;
    const g = groups.find((x) => x.isLine && x.sl === c.sl + 1 && x.col === c.col);
    if (g) {
      continuationOf.set(c, g);
      consumed.add(g);
    }
  }

  for (const g of groups) {
    if (consumed.has(g)) continue;
    const indent = ' '.repeat(g.col);
    const orig = lines.slice(g.sl, g.el + 1);
    const raw0 = g.items[0].raw;
    if (!g.isLine && TAG_ONLY_JSDOC.test(raw0)) continue;
    const form = formOf(g);
    let target = form;
    let textLines = textLinesOf(g);
    let node = null;
    if (headerGroups.includes(g) && g !== headerGroup) continue; // merged into the first
    if (g === headerGroup) {
      target = 'header';
      report.headers.push(`${file}:${g.sl + 1}`);
      if (headerGroups.length > 1) {
        textLines = headerGroups.flatMap((h, i) =>
          i === 0 ? textLinesOf(h) : ['', ...textLinesOf(h)],
        );
        const last = headerGroups[headerGroups.length - 1];
        const items = parseParagraphs(textLines, false);
        const out = render('header', indent, items);
        if (lines[last.el + 1] !== undefined && lines[last.el + 1].trim() !== '') out.push('');
        edits.push({ from: g.sl, to: last.el, lines: out });
        continue;
      }
    } else {
      node = attachedNode(g);
      if (node) target = 'jsdoc';
      else if (form === 'block' && /^\/\*{3,}\s*$/.test(raw0.split('\n')[0])) {
        target = 'line';
        report.detached.push(`${file}:${g.sl + 1} banner block not above a declaration -> //`);
      }
    }
    // A comment that opens with a section title (`--- Title ---`) above a
    // declaration: the title stays a `//` line, the rest is the JSDoc.
    if (node && target === 'jsdoc' && TITLE.test((textLines[0] || '').trim())) {
      const rest = textLines.slice(1);
      while (rest.length && rest[0].trim() === '') rest.shift();
      if (rest.length && !rest.join('\n').includes('*/')) {
        const title = render('line', indent, parseParagraphs([textLines[0].trim()], false));
        const doc = render('jsdoc', indent, parseParagraphs(rest, form === 'jsdoc'));
        edits.push({ from: g.sl, to: g.el, lines: [...title, ...doc] });
        continue;
      }
    }
    // A `//` group that opens with a bare divider line (`// ====`) is a
    // section: never a JSDoc. When its last lines document the declaration
    // below, split it by hand.
    if (
      node &&
      target === 'jsdoc' &&
      form === 'line' &&
      /^[-=]{3,}$/.test((textLines[0] || '').trim())
    ) {
      report.manual.push(
        `${file}:${g.sl + 1} a section divider right above a declaration: split by hand`,
      );
      target = form;
      node = null;
    }
    // Above a run of declarations that each carry a trailing comment: a section
    // comment.
    if (node && target === 'jsdoc' && form === 'line') {
      const nl = lineOf(starts, node.getStart(sf));
      const trailingOn = (ln) =>
        C.find((c) => c.trailing && c.isLine && c.sl === ln && !c.directive);
      const t1 = trailingOn(nl);
      const t2 = trailingOn(nl + 1);
      if (t1 && t2 && trailingNode(t1) && trailingNode(t2)) {
        target = 'line';
        node = null;
        sectionGroups.add(g);
      }
    }
    // A trailing comment on the attached node's single line joins the JSDoc.
    if (node && target === 'jsdoc') {
      const nl = lineOf(starts, node.getStart(sf));
      const tc = C.find(
        (c) =>
          c.trailing && c.isLine && c.sl === nl && !c.directive && lineOf(starts, node.end) === nl,
      );
      if (tc && trailingBelongsTo(tc, node)) {
        textLines = [...textLines, '', lineCommentText(tc.raw)];
        handledTrailing.add(tc);
        report.merged.push(`${file}:${nl + 1}`);
        const jsText = textLines.join('\n');
        if (jsText.includes('*/')) {
          report.skipped.push(`${file}:${g.sl + 1} "*/" in the text: kept as //`);
          handledTrailing.delete(tc);
          target = form;
          textLines = textLinesOf(g);
        } else {
          const items = parseParagraphs(textLines);
          const out = render('jsdoc', indent, items);
          const codeLine = lines[nl].slice(0, tc.col).replace(/\s+$/, '');
          edits.push({
            from: g.sl,
            to: nl,
            lines: [...out, ...lines.slice(g.el + 1, nl), codeLine],
          });
          continue;
        }
      }
    }
    if (target === 'jsdoc' && textLines.join('\n').includes('*/')) {
      report.skipped.push(`${file}:${g.sl + 1} "*/" in the text: kept as //`);
      target = form;
    }
    const items = parseParagraphs(textLines, form === 'jsdoc');
    // Converted to JSDoc, a line starting with "@" would read as a tag: re-flow
    // so it does not.
    let reflowAll = false;
    if (target === 'jsdoc' && form !== 'jsdoc') {
      const startsAt = (ls) => ls.slice(1, -1).some((l) => /^\s*\*\s+@/.test(l));
      if (startsAt(render('jsdoc', indent, items))) {
        reflowAll = true;
        if (startsAt(render('jsdoc', indent, items, true))) {
          report.skipped.push(
            `${file}:${g.sl + 1} a paragraph starts with "@" (a JSDoc tag): kept as ${form}`,
          );
          target = form;
          reflowAll = false;
        }
      }
    }
    // Unchanged form, every line fits: leave the comment exactly as it is.
    const tooLong = orig.some((l) => l.length > MAX);
    const oneLineBlock = !g.isLine && g.sl === g.el && target !== 'block';
    if (target === 'header' && isBannered(g) && !tooLong) continue;
    // A JSDoc whose text starts on its `/**` line is re-laid (text from the
    // next line on).
    const textOnOpening = form === 'jsdoc' && /^\/\*\*[ \t]*\S/.test(raw0);
    if (target === form && !tooLong && !oneLineBlock && !textOnOpening) {
      if (form !== 'block' || !/\n\s*[^\s*]/.test(raw0)) continue; // hanging-style block -> starred
    }
    if (target === 'block' && g.sl === g.el && !tooLong) continue;
    edits.push({ from: g.sl, to: g.el, lines: render(target, indent, items, reflowAll) });
    if (target === 'header' && lines[g.el + 1] !== undefined && lines[g.el + 1].trim() !== '') {
      edits[edits.length - 1].lines.push('');
    }
  }

  // Trailing "//" comments.
  for (const c of C) {
    if (!c.trailing || !c.isLine || c.directive || handledTrailing.has(c)) continue;
    const codeLine = lines[c.sl].slice(0, c.col).replace(/\s+$/, '');
    const codeTrim = codeLine.trim();
    const indent = indentOf(c.sl);
    const cont = continuationOf.get(c);
    const texts = [lineCommentText(c.raw), ...(cont ? textLinesOf(cont) : [])];
    const endLine = cont ? cont.el : c.sl;
    const unitTooLong =
      lines[c.sl].length > CODE_MAX ||
      (cont && lines.slice(cont.sl, cont.el + 1).some((l) => l.length > MAX));
    // On a documentable one-line member / declaration: a JSDoc above it.
    const node = trailingNode(c);
    if (node && !texts.join('\n').includes('*/') && !/^\s*@/.test(texts[0])) {
      const nl = lineOf(starts, node.getStart(sf));
      const hasDoc = C.some(
        (d) =>
          d.ownLine &&
          d.el === nl - 1 &&
          !d.directive &&
          ![...sectionGroups].some((g) => g.items.includes(d)),
      );
      if (!hasDoc) {
        const items = parseParagraphs(texts, false);
        let out = render('jsdoc', indent, items);
        if (out.slice(1, -1).some((l) => /^\s*\*\s+@/.test(l)))
          out = render('jsdoc', indent, items, true);
        edits.push({ from: c.sl, to: endLine, lines: [...out, codeLine] });
        continue;
      }
      report.skipped.push(
        `${file}:${c.sl + 1} trailing comment on a member that already has a comment above`,
      );
    }
    if (!unitTooLong) continue;
    // A ternary branch's comment (`? // ...`, `: // ...`) or a line that fits:
    // wrapped in place.
    if (/^[?:]$/.test(codeTrim) || lines[c.sl].length <= CODE_MAX) {
      const width = Math.max(MAX - c.col - 3, 24);
      const laid = layout(parseParagraphs(texts, false), width, false);
      const pad = ' '.repeat(c.col);
      const out = laid.map((l, i) =>
        i === 0 ? lines[c.sl].slice(0, c.col) + '// ' + l : l === '' ? pad + '//' : pad + '// ' + l,
      );
      edits.push({ from: c.sl, to: endLine, lines: out });
      continue;
    }
    // Above a closing "}" / ")" line it would land in the block before: left
    // for a hand edit.
    if (/^[}\])]/.test(codeTrim)) {
      report.manual.push(
        `${file}:${c.sl + 1} trailing comment over ${CODE_MAX} after a closing bracket`,
      );
      continue;
    }
    edits.push({
      from: c.sl,
      to: endLine,
      lines: [...render('line', indent, parseParagraphs(texts, false)), codeLine],
    });
  }

  function trailingBelongsTo(c, node) {
    const between = text.slice(node.end, c.pos);
    return /^[\s,;]*$/.test(between);
  }

  function trailingNode(c) {
    // The documentable node ending just before the comment (after an optional
    // "," / ";") on its line.
    let q = c.pos;
    while (q > 0 && /\s/.test(text[q - 1])) q--;
    const cands = [q];
    if (text[q - 1] === ',' || text[q - 1] === ';') {
      let r = q - 1;
      while (r > 0 && /\s/.test(text[r - 1])) r--;
      cands.push(r);
    }
    for (const e of cands) {
      const n = nodeByEnd.get(e);
      if (n && lineOf(starts, n.getStart(sf)) === c.sl) return n;
    }
    return null;
  }

  if (!edits.length) return text;
  edits.sort((a, b) => a.from - b.from);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].from <= edits[i - 1].to) {
      throw new Error(`overlapping edits at line ${edits[i].from + 1}`);
    }
  }
  const out = [];
  let ln = 0;
  for (const e of edits) {
    out.push(...lines.slice(ln, e.from), ...e.lines);
    ln = e.to + 1;
  }
  out.push(...lines.slice(ln));
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// CSS (a .css / .scss file, a Svelte <style>) and HTML comments.

/**
 * The comments of a stylesheet: `[start, end, isLine]`. SCSS also has `//` line
 * comments (a `//` not right after a `:`, so `url(http://...)` stays code); an
 * apostrophe inside one opens no string.
 */
function cssComments(text, scss = false) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i++;
      while (i < text.length && text[i] !== ch && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      out.push([i, e + 2, false]);
      i = e + 2;
    } else if (scss && ch === '/' && text[i + 1] === '/' && text[i - 1] !== ':') {
      let e = text.indexOf('\n', i);
      if (e < 0) e = text.length;
      out.push([i, e, true]);
      i = e;
    } else i++;
  }
  return out;
}

function formatCss(text, file, scss = false) {
  const starts = lineStarts(text);
  const lines = text.split('\n');
  const edits = [];
  const all = cssComments(text, scss);
  // SCSS `//` comments: own-line groups (one column, consecutive lines) re-laid
  // as `//`; one at the end of a line over 100 moves above it.
  const ownLine = all.filter(
    ([a, , isLine]) => isLine && text.slice(starts[lineOf(starts, a)], a).trim() === '',
  );
  for (let k = 0; k < ownLine.length;) {
    const sl = lineOf(starts, ownLine[k][0]);
    const col = ownLine[k][0] - starts[sl];
    let el = sl;
    const texts = [lineCommentText(text.slice(ownLine[k][0], ownLine[k][1]))];
    k++;
    while (
      k < ownLine.length &&
      lineOf(starts, ownLine[k][0]) === el + 1 &&
      ownLine[k][0] - starts[el + 1] === col
    ) {
      el++;
      texts.push(lineCommentText(text.slice(ownLine[k][0], ownLine[k][1])));
      k++;
    }
    if (DIRECTIVE.test(texts[0])) continue;
    if (!lines.slice(sl, el + 1).some((l) => l.length > MAX)) continue;
    edits.push({
      from: sl,
      to: el,
      lines: render('line', ' '.repeat(col), parseParagraphs(texts, false)),
    });
  }
  for (const [a, b, isLine] of all) {
    if (!isLine) continue;
    const sl = lineOf(starts, a);
    const before = text.slice(starts[sl], a);
    if (before.trim() === '' || lines[sl].length <= CODE_MAX) continue;
    const indent = /^\s*/.exec(lines[sl])[0];
    const items = parseParagraphs([lineCommentText(text.slice(a, b))], false);
    edits.push({
      from: sl,
      to: sl,
      lines: [...render('line', indent, items), before.replace(/\s+$/, '')],
    });
  }
  for (const [a, b, isLine] of all) {
    if (isLine) continue;
    const sl = lineOf(starts, a);
    const el = lineOf(starts, b);
    const before = text.slice(starts[sl], a);
    const after = lines[el].slice(b - starts[el]);
    const raw = text.slice(a, b);
    if (DIRECTIVE.test(raw.slice(2)) || BLOCK_DIRECTIVE.test(raw.slice(2))) continue;
    const indent = before.trim() === '' ? before : /^\s*/.exec(lines[sl])[0];
    const items = parseParagraphs(blockCommentLines(raw, before.length));
    if (before.trim() === '' && after.trim() === '') {
      const tooLong = lines.slice(sl, el + 1).some((l) => l.length > MAX);
      const hanging = sl !== el && /\n\s*[^\s*]/.test(raw);
      if (!tooLong && !hanging) continue;
      edits.push({ from: sl, to: el, lines: render('block', indent, items) });
    } else if (
      before.trim() !== '' &&
      after.trim() === '' &&
      sl === el &&
      lines[sl].length > CODE_MAX
    ) {
      edits.push({
        from: sl,
        to: sl,
        lines: [...render('block', indent, items), before.replace(/\s+$/, '')],
      });
    }
  }
  return applyEdits(lines, edits, file);
}

function formatHtmlComments(text, file, ranges) {
  // `ranges`: the [from, to) spans that are markup (not <script> / <style>).
  const starts = lineStarts(text);
  const lines = text.split('\n');
  const edits = [];
  const re = /<!--([\s\S]*?)-->/g;
  let m;
  while ((m = re.exec(text))) {
    const a = m.index;
    const b = a + m[0].length;
    if (!ranges.some(([x, y]) => a >= x && b <= y)) continue;
    const body = m[1];
    if (/^\s*(svelte-ignore|prettier-ignore)/.test(body)) continue;
    const sl = lineOf(starts, a);
    const el = lineOf(starts, b);
    const before = text.slice(starts[sl], a);
    const after = lines[el].slice(b - starts[el]);
    if (before.trim() !== '' || after.trim() !== '') {
      continue;
    }
    const col = before.length;
    // A banner header (`<!--====` ... `====-->`): kept a banner, 80 wide.
    const banner = /^=+[ \t]*\n([\s\S]*?)\n[ \t]*=+$/.exec(body);
    if (banner && col === 0) {
      const items = parseParagraphs(banner[1].split('\n'), false);
      const out = [
        '<!--' + '='.repeat(MAX - 4),
        ...layout(items, MAX, false),
        '='.repeat(MAX - 3) + '-->',
      ];
      if (out.join('\n') !== lines.slice(sl, el + 1).join('\n'))
        edits.push({ from: sl, to: el, lines: out });
      continue;
    }
    if (!lines.slice(sl, el + 1).some((l) => l.length > MAX)) continue;
    // `<!--` alone on its line: the text indented below it, `-->` alone too.
    if (/^[ \t]*\n/.test(body)) {
      const inner = body
        .replace(/^[ \t]*\n/, '')
        .replace(/\n[ \t]*$/, '')
        .split('\n');
      const items = parseParagraphs(blockIndentStrip(inner), false);
      const pad = before + '  ';
      const laid = layout(items, Math.max(MAX - pad.length, 24), false);
      const out = [before + '<!--', ...laid.map((l) => (l === '' ? '' : pad + l)), before + '-->'];
      edits.push({ from: sl, to: el, lines: out });
      continue;
    }
    const textLines = body
      .split('\n')
      .map((l, i) =>
        i === 0 ? l.replace(/^ /, '') : l.slice(Math.min(col + 5, l.length - l.trimStart().length)),
      );
    while (textLines.length && textLines[textLines.length - 1].trim() === '') textLines.pop();
    textLines[textLines.length - 1] = textLines[textLines.length - 1].replace(/\s+$/, '');
    const items = parseParagraphs(textLines);
    const width = Math.max(MAX - col - 5, 24);
    const laid = layout(items, width, false);
    const pad = ' '.repeat(col + 5);
    const out = laid.map((l, i) => (i === 0 ? before + '<!-- ' + l : l === '' ? '' : pad + l));
    // Close on the last line when it fits, else on a line of its own.
    if (out[out.length - 1].length + 4 <= MAX) out[out.length - 1] += ' -->';
    else out.push(before + '-->');
    edits.push({ from: sl, to: el, lines: out });
  }
  return applyEdits(lines, edits, file);
}

/**
 * Lines without their common indent.
 */
function blockIndentStrip(lines) {
  const ind = lines.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length);
  const common = ind.length ? Math.min(...ind) : 0;
  return lines.map((l) => l.slice(Math.min(common, l.length - l.trimStart().length)));
}

function applyEdits(lines, edits, file) {
  if (!edits.length) return lines.join('\n');
  edits.sort((a, b) => a.from - b.from);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].from <= edits[i - 1].to)
      throw new Error(`${file}: overlapping edits at line ${edits[i].from + 1}`);
  }
  const out = [];
  let ln = 0;
  for (const e of edits) {
    out.push(...lines.slice(ln, e.from), ...e.lines);
    ln = e.to + 1;
  }
  out.push(...lines.slice(ln));
  return out.join('\n');
}

/**
 * A Svelte / HTML file: its <script> and <style> blocks, the markup in between.
 */
function formatComponent(text, file) {
  const blocks = [];
  const re = /(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2>)/g;
  let m;
  while ((m = re.exec(text))) {
    const contentStart = m.index + m[1].length;
    blocks.push({ tag: m[2], attrs: m[1], start: contentStart, end: contentStart + m[3].length });
  }
  let out = '';
  let last = 0;
  const markup = [];
  for (const b of blocks) {
    markup.push([last, b.start]);
    out += text.slice(last, b.start);
    const content = text.slice(b.start, b.end);
    if (b.tag === 'style')
      out += formatCss(content, file, /lang=["'](scss|sass)["']/.test(b.attrs));
    else if (/\bsrc=/.test(b.attrs)) out += content;
    else {
      const lang = /lang=["']ts["']/.test(b.attrs) ? '.ts' : '.js';
      out += formatScript(content, file + lang, true).replace(/^/, '');
    }
    last = b.end;
  }
  out += text.slice(last);
  // HTML comments: recompute the markup spans on the new text.
  const spans = [];
  const re2 = /(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2>)/g;
  let p = 0;
  while ((m = re2.exec(out))) {
    spans.push([p, m.index + m[1].length]);
    p = m.index + m[0].length - m[4].length;
  }
  spans.push([p, out.length]);
  return formatHtmlComments(out, file, spans);
}

// ---------------------------------------------------------------------------
// Verification helpers.

function allCommentWords(text, file) {
  const words = [];
  const fromScript = (t, f) => {
    const { comments } = scanScript(t, f);
    for (const c of comments) words.push(...commentWords(t.slice(c.pos, c.end)));
  };
  if (SCRIPT_EXT.test(file)) fromScript(text, file);
  else if (/\.(css|scss)$/.test(file)) {
    for (const [a, b] of cssComments(text, /\.scss$/.test(file)))
      words.push(...commentWords(text.slice(a, b)));
  } else {
    const re = /(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2>)|<!--([\s\S]*?)-->/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[5] !== undefined) words.push(...commentWords(m[0]));
      else if (m[2] === 'style') {
        const scss = /lang=["'](scss|sass)["']/.test(m[1]);
        for (const [a, b] of cssComments(m[3], scss)) words.push(...commentWords(m[3].slice(a, b)));
      } else if (!/\bsrc=/.test(m[1]))
        fromScript(m[3], file + (/lang=["']ts["']/.test(m[1]) ? '.ts' : '.js'));
    }
  }
  return words;
}

function formatFile(text, file) {
  if (SCRIPT_EXT.test(file)) return formatScript(text, file, true);
  if (/\.s?css$/.test(file)) return formatCss(text, file, /\.scss$/.test(file));
  return formatComponent(text, file);
}

function overLongCommentLines(text, file) {
  // Comment-only lines still over MAX after formatting (an unbreakable word, a
  // kept table / example).
  const res = [];
  const lines = text.split('\n');
  lines.forEach((l, i) => {
    if (l.length <= MAX) return;
    const t = l.trim();
    if (/^(\/\/|\*|\/\*|<!--)/.test(t) && !/svelte-ignore|eslint-disable/.test(t)) {
      res.push(`${file}:${i + 1} (${l.length})`);
    } else if (l.length > CODE_MAX && /(\/\/|\/\*) /.test(l))
      res.push(`${file}:${i + 1} (${l.length}, code + comment?)`);
  });
  return res;
}

// ---------------------------------------------------------------------------

/**
 * The git-tracked files under `paths` (each listed by its own repository, so an
 * app repo works too), plus any file named explicitly (tracked or not).
 */
function trackedFiles(paths) {
  const listed = [];
  for (const p of paths) {
    const abs = path.join(ROOT, p);
    const dir = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
    const top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim();
    const rel = path.relative(top, abs) || '.';
    const out = execFileSync('git', ['-C', top, 'ls-files', '-z', '--', rel], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    });
    for (const f of out.split('\0')) if (f) listed.push(path.relative(ROOT, path.join(top, f)));
  }
  const named = paths.filter((p) =>
    fs.statSync(path.join(ROOT, p), { throwIfNoEntry: false })?.isFile(),
  );
  return [...new Set([...listed, ...named])]
    .filter((f) => f && ALL_EXT.test(f) && !SKIP_FILE.test(f))
    .filter((f) => fs.existsSync(path.join(ROOT, f)));
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const paths = args
    .filter((a) => !a.startsWith('--'))
    .map((p) => path.relative(ROOT, path.resolve(p)));
  const files = trackedFiles(paths.length ? paths : [path.relative(ROOT, KIT)]);
  let changed = 0;
  for (const f of files) {
    const abs = path.join(ROOT, f);
    const text = fs.readFileSync(abs, 'utf8');
    let next;
    try {
      next = formatFile(text, f);
      if (next !== text) {
        const a = allCommentWords(text, f).join(' ');
        const b = allCommentWords(next, f).join(' ');
        if (a !== b) {
          const i = [...a].findIndex((ch, k) => ch !== b[k]);
          throw new Error(
            `comment words differ near: "${a.slice(Math.max(0, i - 60), i + 60)}" vs "${b.slice(Math.max(0, i - 60), i + 60)}"`,
          );
        }
        const again = formatFile(next, f);
        if (again !== next && process.env.DEBUG_UNSTABLE) {
          fs.writeFileSync(process.env.DEBUG_UNSTABLE + '.1', next);
          fs.writeFileSync(process.env.DEBUG_UNSTABLE + '.2', again);
        }
        if (again !== next) {
          const la = again.split('\n');
          const ln = next.split('\n').findIndex((l, k) => l !== la[k]);
          throw new Error(`not stable: a second pass changes line ${ln + 1}`);
        }
      }
    } catch (e) {
      report.errors.push(`${f}: ${e.message}`);
      continue;
    }
    report.overLong.push(...overLongCommentLines(next, f));
    if (next !== text) {
      changed++;
      report.changedFiles.push(f);
      if (process.env.OUT_DIR) {
        const o = path.join(process.env.OUT_DIR, f);
        fs.mkdirSync(path.dirname(o), { recursive: true });
        fs.writeFileSync(o, next);
      } else if (!check) fs.writeFileSync(abs, next);
    }
  }
  const section = (title, all) => {
    const list = [...new Set(all)];
    if (!list.length) return;
    console.log(`>> ${title} (${list.length})`);
    for (const x of list) console.log('  ' + x);
  };
  section('Errors - file left unchanged', report.errors);
  section('Skipped conversions', report.skipped);
  section('To do by hand', report.manual);
  section('Detached banner blocks', report.detached);
  section('Headers', process.env.VERBOSE ? report.headers : []);
  section('Trailing comments merged into a JSDoc above', process.env.VERBOSE ? report.merged : []);
  section('Comment lines still over 80', report.overLong);
  console.log(`>> ${files.length} files, ${changed} ${check ? 'would change' : 'changed'}`);
  if (check && changed) process.exitCode = 1;
  if (report.errors.length) process.exitCode = 2;
}

main();
