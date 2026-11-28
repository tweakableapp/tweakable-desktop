// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: a version's shown label in Settings > Changes history
// (shell/src/history-text.ts).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { versionLabel } from '../shell/src/history-text.ts';

const en = { t: (enLabel: string) => enLabel };
const fr = { t: (_enLabel: string, frLabel: string) => frLabel };

test('versionLabel: the custom name first, then "Original version" for the base, else the title', () => {
  const v = { name: '', base: false, title: 'Add a dark theme' };
  assert.equal(versionLabel(en, v), 'Add a dark theme');
  assert.equal(versionLabel(en, { ...v, name: 'Before the redesign' }), 'Before the redesign');
  assert.equal(
    versionLabel(en, { ...v, name: '   ' }),
    'Add a dark theme',
    'a blank name is no name',
  );
  assert.equal(versionLabel(en, { ...v, base: true }), 'Original version');
  assert.equal(versionLabel(fr, { ...v, base: true }), "Version d'origine");
  assert.equal(versionLabel(fr, { ...v, base: true, name: 'Mine' }), 'Mine');
});

test('versionLabel: "First installed version" for the base of an official copy, "Official version X" for the official row', () => {
  const base = { name: '', base: true, title: 'Original version', installedVersion: '1.0.101' };
  assert.equal(versionLabel(en, base), 'First installed version');
  assert.equal(versionLabel(fr, base), 'Première version installée');
  assert.equal(
    versionLabel(en, { ...base, installedVersion: '' }),
    'First installed version',
    'an unreadable version is still a first install',
  );
  assert.equal(versionLabel(en, { ...base, name: 'Day one' }), 'Day one');
  const official = {
    name: '',
    base: false,
    title: 'Official version 1.0.199',
    official: '1.0.199',
  };
  assert.equal(versionLabel(en, official), 'Official version 1.0.199');
  assert.equal(versionLabel(fr, official), 'Version officielle 1.0.199');
});
