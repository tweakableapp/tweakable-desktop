// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The first-launch license window's words (license-window.ts): in the user's
// language whatever the text's, with a note when the text is English inside a
// window in another language.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { licenseWindowInfo } from '../src/license-window.ts';

test('a German user with the English text: the window in German, the note says the text is English', () => {
  const info = licenseWindowInfo('LICENSE TEXT', 'en', 'de');
  assert.equal(info.text, 'LICENSE TEXT');
  assert.equal(info.lang, 'de');
  assert.equal(info.textLang, 'en');
  assert.equal(info.t.agree, 'Zustimmen');
  assert.equal(info.t.decline, 'Ablehnen');
  assert.equal(info.t.heading, 'Lizenzvertrag');
  assert.match(info.t.note, /^Der Lizenztext ist auf Englisch/);
});

test('a Japanese user with the English text: Japanese words and note', () => {
  const info = licenseWindowInfo('LICENSE TEXT', 'en', 'ja');
  assert.equal(info.lang, 'ja');
  assert.equal(info.t.agree, '同意する');
  assert.match(info.t.note, /^ライセンス本文は英語です/);
});

test('the text in the window language (English, a translated French): no note', () => {
  assert.equal(licenseWindowInfo('LICENSE', 'en', 'en').t.note, '');
  const fr = licenseWindowInfo('LICENCE', 'fr', 'fr');
  assert.equal(fr.lang, 'fr');
  assert.equal(fr.textLang, 'fr');
  assert.equal(fr.t.agree, "J'accepte");
  assert.equal(fr.t.note, '');
});
