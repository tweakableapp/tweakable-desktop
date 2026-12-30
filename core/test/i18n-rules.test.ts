// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the label lint rule (eslint.i18n-rules.mjs, the same in the core
// and in every app), run through ESLint itself on TypeScript snippets.
//==============================================================================

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import i18nRules from '../eslint.i18n-rules.mjs';

/**
 * The snippets below carry English, French and German.
 */
const DE3 = ['en', 'fr', 'de'];

/**
 * The rule's messages for `code`, every label in each language of `langs`.
 */
async function lint(code: string, langs?: string[]): Promise<string[]> {
  const cwd = import.meta.dirname;
  const eslint = new ESLint({
    cwd,
    overrideConfigFile: true,
    overrideConfig: [
      { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
      ...i18nRules(langs ? { langs } : {}),
    ],
  });
  const [result] = await eslint.lintText(code, { filePath: path.join(cwd, 'a.ts') });
  return result.messages.map((m) => `${m.line}: ${m.message}`);
}

test('plain labels, a wrapper, a table item, a markup slot: nothing to say', async () => {
  const code = [
    "t('Save', 'Enregistrer', 'Speichern');",
    'context.t(`${n} notes`, `${n} notes`, `${n} Notizen`);',
    "tt(lang, 'Open', 'Ouvrir', 'Öffnen');",
    "translate('de', 'Close' + ' all', 'Tout ' + 'fermer', 'Alle ' + 'schließen');",
    'const w = (en: string, fr: string, de: string) => context.t(en, fr, de);',
    'context.t(color.en, color.fr, color.de);',
    "context.t('Use {folder}', 'Utiliser {folder}', '{folder} verwenden');",
    "other('x', `${y}`);",
  ].join('\n');
  assert.deepEqual(await lint(code, DE3), []);
});

test('a missing language, in a call and in a label table', async () => {
  const code = [
    "t('Save', 'Enregistrer');",
    "const COLORS = [{ id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot' }, { en: 'Blue', fr: 'Bleu' }];",
    "const NOT_LABELS = { en: lang, fr: 'x' };",
    't(color.en, color.fr);',
    "const GREEN = { en: 'Green', de: 'Grün' };",
  ].join('\n');
  assert.deepEqual(await lint(code, DE3), [
    '1: This label has no German text.',
    '2: This label has no German text.',
    '4: This label has no German text.',
    '5: This label has no French text.',
  ]);
});

test('inline values: each language its own logic over the English variables; non-text', async () => {
  const code = [
    't(`Saved ${n}`, `${n} enregistrés`, `${n} gespeichert`);',
    't(`${n} file${n > 1 ? "s" : ""}`, `${n} fichier${n > 1 ? "s" : ""}`, `${n} Datei${n > 1 ? "en" : ""}`);',
    't(`Of ${x}`, `${frOf(x)}`, `Von ${x}`);',
    't(`In ${dir.path}`, `Dans ${dir.path}`, `Drin`);',
    "t(label, 'Libellé', 'Bezeichnung');",
  ].join('\n');
  assert.deepEqual(await lint(code, DE3), [
    '4: The German text of this label does not use dir, which the English does.',
    '5: This label is not a text, so its languages cannot be checked: write the text itself in the call.',
  ]);
});

test("a translation's markup slots: the English's, none of its own", async () => {
  const code = [
    "t('{n} notes', '{n} notes', 'Notizen');",
    "t('{n} files', '{n} fichiers', '{n} Dateien in {dir}');",
    "t('{n} files', '{n} fichiers de {who}', '{n} Dateien von {who}');",
    "t('{n} notes', 'notes', '{n} Notizen');",
  ].join('\n');
  assert.deepEqual(await lint(code, DE3), [
    '1: The German text of this label lacks {n}.',
    '2: The German text of this label has {dir}, which the English does not.',
    '3: The French text of this label has {who}, which the English does not.',
    '3: The German text of this label has {who}, which the English does not.',
    '4: The French text of this label lacks {n}.',
  ]);
});

test('an argument after the texts: values go inline, never in a vars argument', async () => {
  const code = [
    "context.t('{n} notes', '{n} notes', '{n} Notizen', { n });",
    'const v = (en: string, fr: string, de: string, vars: object) => context.t(en, fr, de, vars);',
    "translate('de', 'A', 'B', 'C', extra);",
  ].join('\n');
  const ARGUMENT =
    'A label takes one text per language and nothing else: write the value inline in each text (`${n}`).';
  assert.deepEqual(await lint(code, DE3), [`1: ${ARGUMENT}`, `2: ${ARGUMENT}`, `3: ${ARGUMENT}`]);
});

test('the default: all five languages', async () => {
  assert.deepEqual(await lint("t('Save', 'Enregistrer', 'Speichern', 'Guardar', '保存');"), []);
  assert.deepEqual(await lint("t('Save', 'Enregistrer', 'Speichern');"), [
    '1: This label has no Spanish, Japanese text.',
  ]);
});

test('the languages come from the config: each listed one is required, no other', async () => {
  const code = [
    "t('Save', 'Enregistrer', 'Speichern');",
    "t('Save', 'Enregistrer', 'Speichern', 'Guardar', '保存');",
  ].join('\n');
  assert.deepEqual(await lint(code, ['en', 'fr', 'de', 'es', 'ja']), [
    '1: This label has no Spanish, Japanese text.',
  ]);
  assert.deepEqual(await lint("t('Save', 'Enregistrer');", ['en', 'fr']), []);
});
