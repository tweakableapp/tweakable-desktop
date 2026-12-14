// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Windows Kit installer's messages about the RUNNING Kit name
// it `<Kit name> v<major>`, never the productName with the new full version
// (an update said "Tweakable Desktop v1.0.463 is running" while 1.0.462 ran).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  RUNNING_MESSAGE_IDS,
  nsisQuoted,
  runningMessageLangStrings,
  runningMessagesNsh,
} from '../tools/kit-packaging/nsis-running-messages.mjs';

const CORE = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

test('nsisQuoted: $ doubled, quotes and line breaks escaped', () => {
  assert.equal(nsisQuoted('a "b" $c\nd'), 'a $\\"b$\\" $$c$\\r$\\nd');
});

test('runningMessageLangStrings: every language, its own translation or English, the name in place', () => {
  const lines = runningMessageLangStrings({
    messages: {
      appRunning: { en: '${PRODUCT_NAME} is running.\nClick OK.', fr: '${PRODUCT_NAME} tourne.' },
      appCannotBeClosed: { en: '${PRODUCT_NAME} cannot be closed.' },
      appClosing: { en: 'Closing running ${PRODUCT_NAME}...' },
    },
    langs: ['en_US', 'fr_FR', 'de_DE'],
    lcid: { en_US: 1033, fr_FR: 1036, de_DE: 1031 },
    toLangWithRegion: (k: string) => ({ en: 'en_US', fr: 'fr_FR', de: 'de_DE' })[k] ?? k,
    name: 'My Kit v1',
  });
  assert.equal(lines.length, 9);
  assert.ok(lines.includes('LangString appRunning 1033 "My Kit v1 is running.$\\r$\\nClick OK."'));
  assert.ok(lines.includes('LangString appRunning 1036 "My Kit v1 tourne."'));
  assert.ok(lines.includes('LangString appRunning 1031 "My Kit v1 is running.$\\r$\\nClick OK."'));
  assert.ok(lines.includes('LangString appClosing 1036 "Closing running My Kit v1..."'));
  assert.throws(
    () =>
      runningMessageLangStrings({
        messages: { appRunning: { en: '${PRODUCT_NAME} is running.' } },
        langs: ['en_US'],
        lcid: { en_US: 1033 },
        toLangWithRegion: () => 'en_US',
        name: 'x',
      }),
    /appCannotBeClosed/,
  );
});

test("runningMessagesNsh: from electron-builder's own messages, all its languages, the warning off around them", () => {
  const nsh = runningMessagesNsh('Tweakable Desktop v1');
  const { bundledLanguages } = require('app-builder-lib/out/util/langs.js');
  const langStrings = nsh.split('\n').filter((l) => l.trim().startsWith('LangString '));
  assert.equal(langStrings.length, RUNNING_MESSAGE_IDS.length * bundledLanguages.length);
  assert.doesNotMatch(nsh, /PRODUCT_NAME/);
  assert.match(nsh, /LangString appRunning 1033 "Tweakable Desktop v1 is running\.\$\\r\$\\n/);
  assert.match(nsh, /LangString appRunning 1036 "[^"]*Tweakable Desktop v1/);
  assert.match(nsh, /^ {2}!pragma warning push\n {2}!pragma warning disable 6030\n/);
  assert.match(nsh, /\n {2}!pragma warning pop$/);
});

test('the installer redefines them in customHeader, which electron-builder inserts after its messages', () => {
  const tmpl = fs.readFileSync(
    path.join(CORE, 'tools', 'kit-packaging', 'templates', 'win-installer.nsh'),
    'utf8',
  );
  assert.match(
    tmpl,
    /\n!macro customHeader\n@@RUNNING_APP_MESSAGES@@\n(@@[A-Z_]+@@\n)*!macroend\n/,
  );
  const build = fs.readFileSync(
    path.join(CORE, 'tools', 'kit-packaging', 'build-windows-kit.mjs'),
    'utf8',
  );
  assert.match(build, /'@@RUNNING_APP_MESSAGES@@': runningMessagesNsh\(SHORTCUT_NAME\)/);
  assert.match(build, /const SHORTCUT_NAME = `\$\{KIT_NAME\} v\$\{CORE_MAJOR\}`;/);
  // The messages header is prepended to installer.nsi, whose customHeader comes
  // after it: the later LangString wins.
  const libRoot = path.dirname(require.resolve('app-builder-lib/package.json'));
  const nsi = fs.readFileSync(path.join(libRoot, 'templates', 'nsis', 'installer.nsi'), 'utf8');
  assert.match(nsi, /!ifmacrodef customHeader\s+!insertmacro customHeader/);
});
