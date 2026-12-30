// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the core's languages and its translation function
// (src/i18n.ts): one text per language in the call, the `{name}` slots.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LANGS,
  OFFERED_LANGS,
  dateLocale,
  isNoAnswer,
  isYesAnswer,
  labelParts,
  langFromLocale,
  normalizeLang,
  offeredLangs,
  translate,
  translator,
} from '../src/i18n';

const SETTINGS = ['Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定'] as const;

test('each offered language comes from its own text in the call', () => {
  assert.equal(translate('en', ...SETTINGS), 'Settings');
  assert.equal(translate('fr', ...SETTINGS), 'Paramètres');
  assert.equal(translate('de', ...SETTINGS), 'Einstellungen');
  assert.equal(translate('es', ...SETTINGS), 'Ajustes');
  assert.equal(translate('ja', ...SETTINGS), '設定');
});

test('a {name} slot is shown as written, for labelParts to cut', () => {
  assert.equal(
    translate(
      'en',
      'Use {folder}',
      'Utiliser {folder}',
      '{folder} verwenden',
      'Usar {folder}',
      '{folder}を使用',
    ),
    'Use {folder}',
  );
});

test('normalizeLang: an offered language, else English', () => {
  assert.deepEqual([...OFFERED_LANGS].sort(), ['de', 'en', 'es', 'fr', 'ja']);
  for (const lang of OFFERED_LANGS) assert.equal(normalizeLang(lang), lang);
  assert.equal(normalizeLang('it'), 'en', 'not offered');
  assert.equal(normalizeLang('xx'), 'en');
  assert.equal(normalizeLang(undefined), 'en');
  assert.equal(normalizeLang(42), 'en');
});

test('the OS locale: its primary language when offered', () => {
  assert.equal(langFromLocale('fr-CA'), 'fr');
  assert.equal(langFromLocale('FR'), 'fr');
  assert.equal(langFromLocale('fr_FR.UTF-8'), 'fr');
  assert.equal(langFromLocale('en-US'), 'en');
  assert.equal(langFromLocale('de-DE'), 'de');
  assert.equal(langFromLocale('es-MX'), 'es');
  assert.equal(langFromLocale('ja-JP'), 'ja');
  assert.equal(langFromLocale('it-IT'), 'en', 'not offered');
  assert.equal(langFromLocale(''), 'en');
  assert.equal(langFromLocale(null), 'en');
});

test('every language has a name, an English name, a date locale and its yes', () => {
  assert.deepEqual(
    LANGS.map((l) => l.code),
    ['en', 'fr', 'de', 'es', 'ja'],
  );
  for (const l of LANGS) {
    assert.ok(l.name && l.englishName && l.yes.length, l.code);
    assert.doesNotThrow(() => new Intl.DateTimeFormat(l.dateLocale), l.code);
  }
  assert.equal(dateLocale('fr'), 'fr-CA');
  assert.equal(dateLocale('ja'), 'ja-JP');
  assert.deepEqual(
    offeredLangs().map((l) => l.name),
    ['English', 'Français', 'Deutsch', 'Español', '日本語'],
  );
});

test('isYesAnswer: the yes of every language, case and spaces ignored', () => {
  for (const a of ['y', 'Yes', ' o ', 'OUI', 'j', 'ja', 's', 'sí', 'はい'])
    assert.ok(isYesAnswer(a), a);
  for (const a of ['n', 'no', 'non', 'nein', '', 'maybe']) assert.ok(!isYesAnswer(a), a);
});

test('isNoAnswer: the no of every language, case and spaces ignored', () => {
  for (const a of ['n', 'No', ' non ', 'NEIN', 'いいえ']) assert.ok(isNoAnswer(a), a);
  for (const a of ['y', 'oui', 'ja', '', 'maybe']) assert.ok(!isNoAnswer(a), a);
});

test('translator: a plain { t, getCurrentLang } fixed to one language', () => {
  const fr = translator('fr');
  assert.equal(fr.getCurrentLang(), 'fr');
  const n = 2;
  assert.equal(fr.t(`${n} rows`, `${n} lignes`, `${n} Zeilen`, `${n} filas`, `${n}行`), '2 lignes');
});

test('labelParts: a label cut at its placeholders, where markup goes', () => {
  assert.deepEqual(labelParts('Read the {docs} or the {guide}.'), [
    { text: 'Read the ', slot: null },
    { text: '', slot: 'docs' },
    { text: ' or the ', slot: null },
    { text: '', slot: 'guide' },
    { text: '.', slot: null },
  ]);
  assert.deepEqual(labelParts('{host}を許可します。'), [
    { text: '', slot: 'host' },
    { text: 'を許可します。', slot: null },
  ]);
  assert.deepEqual(labelParts('No slot'), [{ text: 'No slot', slot: null }]);
});
