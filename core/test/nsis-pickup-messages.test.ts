// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Windows Kit installer's messages about an app beside it come
// in English, French and German, one LangString per language, with the two
// versions left for NSIS to fill in, and the template shows them through their
// ids.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  PICKUP_MESSAGES,
  pickupMessageLangStrings,
  pickupMessagesNsh,
} from '../tools/kit-packaging/nsis-pickup-messages.mjs';

const CORE = path.resolve(import.meta.dirname, '..');
const TEMPLATE = fs.readFileSync(
  path.join(CORE, 'tools/kit-packaging/templates/win-installer.nsh'),
  'utf8',
);

test('pickupMessageLangStrings: our 5 languages, English for the others, versions for NSIS', () => {
  const lines = pickupMessageLangStrings({
    langs: ['en_US', 'fr_FR', 'de_DE', 'es_ES', 'ja_JP', 'it_IT'],
    lcid: { en_US: 1033, fr_FR: 1036, de_DE: 1031, es_ES: 1034, ja_JP: 1041, it_IT: 1040 },
    kitName: 'My "Kit" $1',
  });
  const ids = Object.keys(PICKUP_MESSAGES);
  assert.equal(lines.length, ids.length * 6);
  const newer = (lcid: number) =>
    lines.find((l: string) => l.startsWith(`LangString tweakableKitNewer ${lcid} `)) ?? '';
  assert.match(newer(1036), /est déjà installé/);
  assert.match(newer(1031), /ist auf diesem Computer bereits installiert/);
  assert.match(newer(1031), /\(\$\{VERSION\}\)/);
  assert.match(newer(1034), /ya está instalado/);
  assert.match(newer(1041), /既にインストールされています/);
  assert.equal(newer(1040), newer(1033).replace(' 1033 ', ' 1040 '));
  // The name is text (quotes escaped, `$` doubled); the versions are NSIS's.
  assert.match(newer(1033), /^LangString tweakableKitNewer 1033 "My \$\\"Kit\$\\" \$\$1 \$R0 /);
  assert.match(newer(1033), /\(\$\{VERSION\}\)/);
  assert.ok(!newer(1033).includes('{INSTALLED}'));
  assert.doesNotMatch(newer(1033), /[^$]\{VERSION\}/);
  assert.ok(!newer(1033).includes('\n'), 'line breaks written as $\\r$\\n');
  assert.throws(
    () => pickupMessageLangStrings({ langs: ['xx_XX'], lcid: {}, kitName: 'K' }),
    /xx_XX/,
  );
});

test('pickupMessagesNsh: every language of the installer, in the installer only', () => {
  const nsh = pickupMessagesNsh('Tweakable Desktop');
  const lines = nsh.split('\n');
  assert.equal(lines[0].trim(), '!ifndef BUILD_UNINSTALLER');
  assert.equal(lines.at(-1)?.trim(), '!endif');
  assert.ok(lines.some((l: string) => l.includes('tweakableAppComing 1036 ')));
});

test('the template shows each message through its id, and generates them', () => {
  assert.match(TEMPLATE, /\n@@PICKUP_MESSAGES@@\n/);
  for (const id of Object.keys(PICKUP_MESSAGES)) {
    assert.ok(TEMPLATE.includes(`"$(${id})"`), id);
  }
  assert.ok(!TEMPLATE.includes('is already installed on this computer'));
});
