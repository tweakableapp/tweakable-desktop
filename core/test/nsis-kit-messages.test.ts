// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Windows Kit installer's and uninstaller's own texts come in
// our 5 languages, one LangString per language, their NSIS variables left for
// NSIS to fill in, and the template shows them through their ids.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  INSTALLER_MESSAGES,
  INSTALLER_WIZARD_TEXTS,
  UNINSTALLER_MESSAGES,
  UNINSTALLER_WIZARD_TEXTS,
  kitMessageLangStrings,
  kitMessageQuoted,
  kitMessagesNsh,
  wizardTextLangStrings,
} from '../tools/kit-packaging/nsis-kit-messages.mjs';

const CORE = path.resolve(import.meta.dirname, '..');
const TEMPLATE = fs.readFileSync(
  path.join(CORE, 'tools/kit-packaging/templates/win-installer.nsh'),
  'utf8',
);
/**
 * Every message of the installer and the uninstaller, by id (typed here: the
 * .mjs carries no types).
 */
const ALL: Record<string, Record<'en' | 'fr' | 'de' | 'es' | 'ja', string>> = {
  ...INSTALLER_MESSAGES,
  ...UNINSTALLER_MESSAGES,
};

test('every message has its 5 texts, with the same NSIS variables', () => {
  for (const [id, text] of Object.entries(ALL)) {
    const vars = (s: string) => (s.match(/\{\$[^}]*\}+/g) ?? []).sort().join(' ');
    for (const lang of ['en', 'fr', 'de', 'es', 'ja'] as const) {
      assert.equal(typeof text[lang], 'string', `${id} ${lang}`);
      assert.equal(vars(text[lang]), vars(text.en), `${id} ${lang}`);
      assert.doesNotMatch(text[lang], /[\u2013\u2014]/, `${id} ${lang}: no en / em dash`);
    }
  }
});

test('kitMessageQuoted: text quoted, variables and defines left to NSIS', () => {
  assert.equal(kitMessageQuoted('a "b" $5 (exit {$1})\nc'), 'a $\\"b$\\" $$5 (exit $1)$\\r$\\nc');
  assert.equal(kitMessageQuoted('{${PRODUCT_NAME}} app {$R0}'), '${PRODUCT_NAME} app $R0');
  assert.equal(kitMessageQuoted('Bitte warte: {$(^NameDA)}'), 'Bitte warte: $(^NameDA)');
});

test('the wizard texts: German "du", Spanish "tú", the titles naming the product', () => {
  const all = { ...INSTALLER_WIZARD_TEXTS, ...UNINSTALLER_WIZARD_TEXTS };
  for (const [id, byLang] of Object.entries(all)) {
    for (const [lang, text] of Object.entries(byLang as Record<string, string>)) {
      assert.ok(['fr', 'de', 'es', 'ja'].includes(lang), `${id} ${lang}`);
      if (id.endsWith('_TITLE')) assert.match(text, /\{\$\(\^NameDA\)\}/, `${id} ${lang}`);
      assert.doesNotMatch(text, /[\u2013\u2014]/, `${id} ${lang}: no en / em dash`);
      if (lang === 'de') assert.doesNotMatch(text, /\b(Sie|Ihr\w*)\b/, `${id}: du`);
      if (lang === 'es') assert.doesNotMatch(text, /\b(usted|su|desea|presione)\b/i, `${id}: tú`);
    }
  }
  // The welcome title that cut its version in German: short wherever it
  // overflowed.
  assert.deepEqual(Object.keys(UNINSTALLER_WIZARD_TEXTS.MUI_UNTEXT_WELCOME_INFO_TITLE), [
    'fr',
    'de',
    'es',
  ]);
});

test('wizardTextLangStrings: one line per language an entry has', () => {
  const lines = wizardTextLangStrings({
    texts: UNINSTALLER_WIZARD_TEXTS,
    lcid: { fr_FR: 1036, de_DE: 1031, es_ES: 3082, ja_JP: 1041 },
  });
  assert.ok(
    lines.includes('LangString MUI_UNTEXT_WELCOME_INFO_TITLE 1031 "Deinstallation von $(^NameDA)"'),
  );
  assert.ok(
    !lines.some((l: string) => l.startsWith('LangString MUI_UNTEXT_FINISH_INFO_TEXT 1036 ')),
  );
  assert.throws(() => wizardTextLangStrings({ texts: INSTALLER_WIZARD_TEXTS, lcid: {} }), /LANGID/);
});

test('kitMessageLangStrings: our 5 languages, English for the others', () => {
  const lines = kitMessageLangStrings({
    messages: UNINSTALLER_MESSAGES,
    langs: ['en_US', 'fr_FR', 'de_DE', 'es_ES', 'ja_JP', 'it_IT'],
    lcid: { en_US: 1033, fr_FR: 1036, de_DE: 1031, es_ES: 1034, ja_JP: 1041, it_IT: 1040 },
  });
  assert.equal(lines.length, Object.keys(UNINSTALLER_MESSAGES).length * 6);
  const kept = (lcid: number) =>
    lines.find((l: string) => l.startsWith(`LangString tweakableAppsKept ${lcid} `)) ?? '';
  assert.match(kept(1031), /BLEIBEN hier ERHALTEN/);
  assert.match(kept(1041), /ここに残ります/);
  assert.match(kept(1041), /\$\\r\$\\n {4}\$0\$\\r\$\\n/);
  assert.equal(kept(1040), kept(1033).replace(' 1033 ', ' 1040 '));
  assert.throws(
    () => kitMessageLangStrings({ messages: ALL, langs: ['xx_XX'], lcid: {} }),
    /xx_XX/,
  );
});

test('kitMessagesNsh: the uninstaller its own, the installer its own', () => {
  const lines = kitMessagesNsh().split('\n');
  assert.equal(lines[0].trim(), '!ifdef BUILD_UNINSTALLER');
  const otherwise = lines.findIndex((l: string) => l.trim() === '!else');
  assert.equal(lines.at(-1)?.trim(), '!endif');
  assert.ok(lines.slice(0, otherwise).some((l: string) => l.includes('tweakableAppsKept 1041 ')));
  assert.ok(
    lines.slice(otherwise).some((l: string) => l.includes('tweakablePayloadMissing 1041 ')),
  );
  assert.ok(!lines.slice(otherwise).some((l: string) => l.includes('tweakableAppsKept')));
  // The wizard texts redefine stock ones: the warning off around them only.
  assert.ok(
    lines
      .slice(0, otherwise)
      .some((l: string) => l.includes('MUI_UNTEXT_WELCOME_INFO_TITLE 1031 ')),
  );
  assert.ok(
    lines.slice(otherwise).some((l: string) => l.includes('MUI_TEXT_LICENSE_SUBTITLE 1031 ')),
  );
  assert.ok(!lines.slice(otherwise).some((l: string) => l.includes('MUI_UNTEXT_')));
  assert.equal(lines.filter((l: string) => l.trim() === '!pragma warning disable 6030').length, 2);
});

test('the template shows each message through its id, and generates them', () => {
  assert.match(TEMPLATE, /\n@@KIT_MESSAGES@@\n/);
  for (const id of Object.keys(ALL)) assert.ok(TEMPLATE.includes(`"$(${id})"`), id);
  assert.ok(!TEMPLATE.includes('Malleable applications development'));
  assert.ok(!TEMPLATE.includes('STOP WORKING'));
});
