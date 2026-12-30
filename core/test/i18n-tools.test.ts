// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the label tools (tools/i18n-lib.mjs, behind `npm run i18n`):
// finding the translation calls in TypeScript and Svelte, checking that each
// has all its languages, exporting one language and setting it in every call.
// Plus the core's own labels: every one has a text in each language.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import {
  applyLang,
  checkCalls,
  exportLang,
  findCalls,
  formatLangFile,
  placeholders,
  quote,
  quoteText,
  scanRoot,
  withoutStyles,
} from '../tools/i18n-lib.mjs';

const CORE = path.resolve(import.meta.dirname, '..');

/**
 * The snippets below carry English, French and German.
 */
const DE3 = ['en', 'fr', 'de'];

test('findCalls: t, tt and translate, bare or as a method, in TypeScript', () => {
  const src = [
    "const a = context.t('Save', 'Enregistrer', 'Speichern');",
    "const b = tt(lang, 'Open', 'Ouvrir', 'Öffnen');",
    "const c = translate('de', 'Close', 'Fermer', 'Schließen');",
    "const d = t('A' + 'B', 'C' + 'D', 'E');",
    "const e = other('x', 'y');",
    "const f = t('Old', 'Ancien');",
    "const g = t('a', 'b', 'c', 'd', 'e', { n });",
  ].join('\n');
  const calls = findCalls('a.ts', src);
  assert.deepEqual(
    calls.map((c) => [c.fn, c.line, c.en.value, c.fr.value, c.labels.de?.value ?? null, c.extra]),
    [
      ['t', 1, 'Save', 'Enregistrer', 'Speichern', 0],
      ['tt', 2, 'Open', 'Ouvrir', 'Öffnen', 0],
      ['translate', 3, 'Close', 'Fermer', 'Schließen', 0],
      ['t', 4, 'AB', 'CD', 'E', 0],
      ['t', 6, 'Old', 'Ancien', null, 0],
      ['t', 7, 'a', 'b', 'c', 1],
    ],
  );
});

test('findCalls: a Svelte file, its script and its markup', () => {
  const src = [
    '<script lang="ts">',
    "  const title: string = context.t('Title', 'Titre', 'Titel');",
    '</script>',
    "<p title={context.t('Tip', 'Astuce', 'Tipp')}>{context.t('Hello {name}', 'Bonjour {name}', 'Hallo {name}')}</p>",
    "<p>Don't {count} t('not a call', 'x')</p>",
  ].join('\n');
  const calls = findCalls('a.svelte', src);
  assert.deepEqual(
    calls.map((c) => [c.line, c.en.value]),
    [
      [2, 'Title'],
      [4, 'Tip'],
      [4, 'Hello {name}'],
    ],
  );
  assert.equal(
    src.slice(calls[2].start, calls[2].end),
    "context.t('Hello {name}', 'Bonjour {name}', 'Hallo {name}')",
  );
});

test('checkCalls: a missing language, non-text, values, slots, extra arguments; wrappers pass', () => {
  const src = [
    "t('Save', 'Enregistrer');",
    't(`Saved ${n} files`, `${n} fichiers enregistrés`, `${n} Dateien gespeichert`);',
    "t(label, 'Libellé', 'Bezeichnung');",
    "t('{a} and {b}', '{a} et {b}', '{a} und {b}', { a });",
    't(`${n} file${n > 1 ? "s" : ""}`, `${n} fichier${n > 1 ? "s" : ""}`, `${n} Datei${n > 1 ? "en" : ""}`);',
    't(en, fr, de);',
    't(en, fr, de, vars);',
    't(`Saved ${n} in ${dir.path}`, `${n} dans ${dir.path}`, `${n} gespeichert`);',
    't(`Of ${x}`, `${frOf(x)}`, `Von ${x}`);',
    "t(`${n} MB`, `${n.replace('.', ',')} Mo`, `${n.replace('.', ',')} MB`);",
    "t('{n} notes', 'notes', '{n} Notizen in {dir}', { n, dir });",
  ].join('\n');
  const problems = checkCalls(findCalls('a.ts', src, DE3), DE3);
  const ARGUMENT = 'an argument after the texts: write the value inline in each text';
  assert.deepEqual(
    problems.map((p) => [p.at, p.kind, p.message]),
    [
      ['a.ts:1', 'missing', 'no German label'],
      ['a.ts:3', 'dynamic', 'the English label is not a text (label)'],
      ['a.ts:4', 'argument', ARGUMENT],
      ['a.ts:7', 'argument', ARGUMENT],
      ['a.ts:8', 'value', 'the German label does not use dir'],
      ['a.ts:11', 'argument', ARGUMENT],
      ['a.ts:11', 'placeholder', 'the French label lacks {n}'],
      ['a.ts:11', 'placeholder', 'the German label has {dir}, which the English does not'],
    ],
    'each language its own logic (a plural, a helper of its own) over the English variables',
  );
});

test('findCalls: a Svelte file with an SCSS style block', () => {
  const src = [
    '<script>',
    '  // Not a style block: <style> in a comment.',
    "  const a = t('Save', 'Enregistrer', 'Speichern');",
    '</script>',
    '<p>{t("Open", "Ouvrir", "Öffnen")}</p>',
    '<style lang="scss">',
    '  // a section',
    '  .a { .b { color: red; } }',
    '</style>',
  ].join('\n');
  const calls = findCalls('a.svelte', src, DE3);
  assert.deepEqual(
    calls.map((c) => c.labels.en.value),
    ['Save', 'Open'],
  );
  // The blanked text keeps every offset and line.
  assert.equal(withoutStyles(src).length, src.length);
  assert.equal(withoutStyles(src).split('\n').length, src.split('\n').length);
});

test('a label table: its items are calls, t(item.en, item.fr, item.de) is fine', () => {
  const src = [
    "const COLORS = [{ id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot' }, { en: 'Blue', fr: 'Bleu' }];",
    "const NOT_LABELS = { en: lang, fr: 'x' };",
    'context.t(color.en, color.fr, color.de);',
    'context.t(color?.en, color?.fr, color?.de);',
    "const GREEN = { en: 'Green', de: 'Grün' };",
  ].join('\n');
  const calls = findCalls('a.ts', src, DE3);
  assert.deepEqual(
    checkCalls(calls, DE3).map((p) => [p.at, p.message]),
    [
      ['a.ts:1', 'no German label'],
      ['a.ts:5', 'no French label'],
    ],
  );
  assert.equal(calls[0].fn, 'table');
  // In a Svelte script too.
  const svelte = findCalls(
    'a.svelte',
    "<script>const c = { en: 'Blue', fr: 'Bleu', de: 'Blau' };</script>",
  );
  assert.equal(svelte[0].labels.de.value, 'Blau');
});

test('exportLang: one language keyed by the English, split by French, null = lacking', () => {
  const calls = findCalls(
    'a.ts',
    [
      "t('Zoom', 'Zoom', 'Zoom');",
      "t('Open', 'Ouvrir', 'Öffnen');",
      "t('Open', 'Ouvert', 'Geöffnet');",
      "t('Save', 'Enregistrer');",
      "const C = { en: 'Red', fr: 'Rouge', de: 'Rot' };",
    ].join('\n'),
  );
  const de = exportLang(calls, 'de');
  assert.deepEqual(de, {
    Open: { Ouvert: 'Geöffnet', Ouvrir: 'Öffnen' },
    Red: 'Rot',
    Save: null,
    Zoom: 'Zoom',
  });
  assert.deepEqual(Object.keys(de), ['Open', 'Red', 'Save', 'Zoom']);
  assert.equal(formatLangFile({ a: 'b' }), '{\n  "a": "b"\n}\n');
});

test('applyLang: a language added after the last one, replaced where it differs', () => {
  const src = [
    "t('Save', 'Enregistrer');",
    "context.t('Use {dir}', 'Utiliser {dir}');",
    "tt(lang, 'Open', 'Ouvrir');",
    "tt(lang, 'Open', 'Ouvert');",
    "const C = { id: 'red', en: 'Red', fr: 'Rouge' };",
    't(c.en, c.fr);',
    "t('Gone', 'Parti');",
  ].join('\n');
  const file = {
    Save: 'Speichern',
    'Use {dir}': '{dir} verwenden',
    Open: { Ouvrir: 'Öffnen', Ouvert: 'Geöffnet' },
    Red: 'Rot',
  };
  const r = applyLang('a.ts', src, 'de', file);
  assert.equal(
    r.text,
    [
      "t('Save', 'Enregistrer', 'Speichern');",
      "context.t('Use {dir}', 'Utiliser {dir}', '{dir} verwenden');",
      "tt(lang, 'Open', 'Ouvrir', 'Öffnen');",
      "tt(lang, 'Open', 'Ouvert', 'Geöffnet');",
      "const C = { id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot' };",
      't(c.en, c.fr);',
      "t('Gone', 'Parti');",
    ].join('\n'),
  );
  assert.equal(r.changed, 5);
  assert.deepEqual(
    r.skipped.map((x) => x.at),
    ['a.ts:7'],
    'the table shown is left to a person; a label with no text is listed',
  );
  // Again with a changed text: replaced, the others untouched.
  const again = applyLang('a.ts', r.text, 'de', { ...file, Save: 'Sichern' });
  assert.equal(again.changed, 1);
  assert.ok(again.text.startsWith("t('Save', 'Enregistrer', 'Sichern');"));
  // Labels on their own lines: the new one on its own line too.
  const lines = applyLang('a.svelte', "{t(\n  'Save',\n  'Enregistrer',\n)}", 'de', file);
  assert.equal(lines.text, "{t(\n  'Save',\n  'Enregistrer',\n  'Speichern',\n)}");
  const table = applyLang('a.ts', "const C = {\n  en: 'Red',\n  fr: 'Rouge',\n};", 'de', file);
  assert.equal(table.text, "const C = {\n  en: 'Red',\n  fr: 'Rouge',\n  de: 'Rot',\n};");
  // A text with inline values goes in as a template literal.
  const tpl = applyLang('a.ts', 't(`Saved ${n}`, `${n} enregistrés`);', 'de', {
    'Saved ${n}': '${n} gespeichert',
  });
  assert.equal(tpl.text, 't(`Saved ${n}`, `${n} enregistrés`, `${n} gespeichert`);');
  // A next language goes after the German.
  const es = applyLang('a.ts', "t('Save', 'Enregistrer', 'Speichern');", 'es', {
    Save: 'Guardar',
  });
  assert.equal(es.text, "t('Save', 'Enregistrer', 'Speichern', 'Guardar');");
  assert.deepEqual(
    applyLang('a.ts', "t('Save', 'Enregistrer');", 'es', { Save: 'G' }).skipped.length,
    1,
  );
});

test('placeholders: the names, sorted and once', () => {
  assert.deepEqual(placeholders('{b} {a} {b} {} {1}'), ['1', 'a', 'b']);
  // An inline value is not a slot.
  assert.deepEqual(placeholders('${n} files in {dir}'), ['dir']);
});

test('quoteText: a plain text quoted, a text with values as a template literal', () => {
  assert.equal(quoteText("it's"), "'it\\'s'");
  assert.equal(quoteText('the `x` of ${n}'), '`the \\`x\\` of ${n}`');
  assert.equal(quoteText('${f({ a })} b'), '`${f({ a })} b`');
});

test('quote: a single-quoted JavaScript string', () => {
  assert.equal(quote("it's \\ a\nb"), "'it\\'s \\\\ a\\nb'");
});

test('the core: every label has a text in each language, every value given', () => {
  const { calls, errors } = scanRoot(CORE);
  assert.deepEqual(errors, []);
  assert.ok(calls.length > 1000, `${calls.length} calls`);
  assert.deepEqual(
    checkCalls(calls).map((p) => `${p.at} ${p.message}`),
    [],
    'every language of every label, each using the English variables',
  );
});
