// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the app manifest readers (manifest.ts). readManifest throws (the
// launch needs a manifest); the two fail-soft readers return {} instead, and
// the agent-editable one never follows a link out of the folder.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { readAppManifestSafe, readCoreOwnedManifest, readManifest } from '../src/manifest.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-manifest-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const folder = (name: string, manifest?: string): string => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  if (manifest !== undefined) fs.writeFileSync(path.join(dir, 'tweakable.json'), manifest);
  return dir;
};

test('all three read a valid manifest', () => {
  const dir = folder('valid', '{"name":"Notes","version":"1.2.3"}');
  for (const read of [readManifest, readCoreOwnedManifest, readAppManifestSafe]) {
    assert.deepEqual(read(dir), { name: 'Notes', version: '1.2.3' });
  }
});

test('a missing or broken manifest: readManifest throws, the fail-soft readers give {}', () => {
  for (const dir of [folder('missing'), folder('broken', '{ not json')]) {
    assert.throws(() => readManifest(dir));
    assert.deepEqual(readCoreOwnedManifest(dir), {});
    assert.deepEqual(readAppManifestSafe(dir), {});
  }
});

test(
  'an agent-editable folder whose manifest links outside it reads as {}',
  { skip: process.platform === 'win32' },
  () => {
    const outside = folder('outside', '{"name":"Not yours"}');
    const app = folder('linked');
    fs.symlinkSync(path.join(outside, 'tweakable.json'), path.join(app, 'tweakable.json'));
    assert.deepEqual(readAppManifestSafe(app), {});
    assert.throws(() => readManifest(app));
  },
);
