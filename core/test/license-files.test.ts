// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the license FILE SET (license-files.ts). The license is one file
// per language - LICENSE (English, the default) + LICENSE.<lang> translations -
// and the first-launch gate must show exactly ONE of them: the user's language
// when that translation was placed, else English. Placement copies the set and
// drops translations a newer payload does not ship.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  copyLicenseSet,
  licenseFileForLang,
  licenseTranslations,
  primaryLang,
} from '../src/license-files.ts';

function tmpDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A license set in `dir`: LICENSE + one LICENSE.<lang> per entry of `langs`.
 */
function writeSet(dir: string, langs: string[]): string {
  fs.mkdirSync(dir, { recursive: true });
  const main = path.join(dir, 'LICENSE');
  fs.writeFileSync(main, 'English license\n');
  for (const lang of langs) fs.writeFileSync(`${main}.${lang}`, `License in ${lang}\n`);
  return main;
}

test('primaryLang: keeps only the lowercase primary subtag of a locale', () => {
  assert.equal(primaryLang('fr-CA'), 'fr');
  assert.equal(primaryLang('fr_FR'), 'fr');
  assert.equal(primaryLang('FR'), 'fr');
  assert.equal(primaryLang('en-US'), 'en');
  assert.equal(primaryLang('zh-Hans-CN'), 'zh');
  assert.equal(primaryLang(''), '');
  assert.equal(primaryLang(undefined), '');
  assert.equal(primaryLang('not a lang'), '');
});

test('licenseTranslations: lists only LICENSE.<lang> siblings, sorted', (t) => {
  const dir = tmpDir(t);
  const main = writeSet(dir, ['fr', 'de']);
  // Not translations: other files, a non-language suffix, a directory.
  fs.writeFileSync(path.join(dir, 'license-accepted.json'), '{}');
  fs.writeFileSync(path.join(dir, 'LICENSE.bak-2026'), 'x');
  fs.mkdirSync(path.join(dir, 'LICENSE.es'));
  assert.deepEqual(
    licenseTranslations(main).map((x) => x.lang),
    ['de', 'fr'],
  );
  assert.deepEqual(licenseTranslations(path.join(dir, 'missing', 'LICENSE')), []);
});

test('licenseFileForLang: the translation for its language, else the English LICENSE', (t) => {
  const dir = tmpDir(t);
  const main = writeSet(dir, ['fr']);
  // A French system (any region) gets ONLY the French file.
  assert.deepEqual(licenseFileForLang(main, 'fr'), { file: `${main}.fr`, lang: 'fr' });
  assert.deepEqual(licenseFileForLang(main, 'fr-CA'), { file: `${main}.fr`, lang: 'fr' });
  // English, an untranslated language, or no language at all: the English main
  // file.
  assert.deepEqual(licenseFileForLang(main, 'en-US'), { file: main, lang: 'en' });
  assert.deepEqual(licenseFileForLang(main, 'de-DE'), { file: main, lang: 'en' });
  assert.deepEqual(licenseFileForLang(main, ''), { file: main, lang: 'en' });
  assert.deepEqual(licenseFileForLang(main, undefined), { file: main, lang: 'en' });
});

test('licenseFileForLang: an English-only set always resolves to LICENSE', (t) => {
  const dir = tmpDir(t);
  const main = writeSet(dir, []);
  assert.deepEqual(licenseFileForLang(main, 'fr'), { file: main, lang: 'en' });
});

test('copyLicenseSet: copies LICENSE + every translation', (t) => {
  const base = tmpDir(t);
  const src = writeSet(path.join(base, 'payload', '.tweakable'), ['fr']);
  const dest = path.join(base, 'kitroot', '.tweakable', 'LICENSE');
  assert.deepEqual(copyLicenseSet(src, dest), ['en', 'fr']);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'English license\n');
  assert.equal(fs.readFileSync(`${dest}.fr`, 'utf8'), 'License in fr\n');
});

test('copyLicenseSet: removes translations the new set no longer ships', (t) => {
  const base = tmpDir(t);
  const dest = path.join(base, 'kitroot', '.tweakable', 'LICENSE');
  copyLicenseSet(writeSet(path.join(base, 'v1'), ['fr', 'de']), dest);
  assert.ok(fs.existsSync(`${dest}.de`));

  // v2 ships French only: the stale German text must not survive (nor be shown
  // to a German user).
  copyLicenseSet(writeSet(path.join(base, 'v2'), ['fr']), dest);
  assert.ok(fs.existsSync(`${dest}.fr`));
  assert.ok(!fs.existsSync(`${dest}.de`));
  // Other files beside the license (acceptance record, trial store) are never
  // touched.
  fs.writeFileSync(path.join(path.dirname(dest), 'licenses.json'), '{}');
  copyLicenseSet(writeSet(path.join(base, 'v3'), []), dest);
  assert.ok(!fs.existsSync(`${dest}.fr`));
  assert.ok(fs.existsSync(path.join(path.dirname(dest), 'licenses.json')));
});

test('copyLicenseSet: a missing source copies nothing', (t) => {
  const base = tmpDir(t);
  const dest = path.join(base, 'kitroot', '.tweakable', 'LICENSE');
  assert.deepEqual(copyLicenseSet(path.join(base, 'nope', 'LICENSE'), dest), []);
  assert.ok(!fs.existsSync(dest));
});
