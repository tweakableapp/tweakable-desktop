// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-min-version.ts unit tests: the oldest Kit an app needs within its major
// (`targetKit.minVersion`), and when this core is too old for it.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kitTooOldFor, readMinKitVersion, withKitMinVersion } from '../src/kit-min-version.ts';

const target = (minVersion?: unknown, majorVersion = '1') => ({
  targetKit: { slug: 'tweakable-desktop', majorVersion, minVersion: minVersion as string },
});

test('no minVersion: any Kit of the major', () => {
  assert.equal(readMinKitVersion({}), null);
  assert.equal(readMinKitVersion({ targetKit: { majorVersion: '1' } }), null);
  assert.equal(kitTooOldFor({}, '1.0.0'), null);
});

test('reads "MAJOR.MINOR"', () => {
  assert.deepEqual(readMinKitVersion(target('1.5')), { major: 1, minor: 5 });
  assert.deepEqual(readMinKitVersion(target(' 1.12 ')), { major: 1, minor: 12 });
});

test('anything else is malformed, and refused', () => {
  for (const bad of ['1.5.4', '1', 'v1.5', '', 1.5, null, {}]) {
    assert.equal(readMinKitVersion(target(bad)), 'malformed', String(bad));
    assert.equal(kitTooOldFor(target(bad), '1.6.0'), 'malformed', String(bad));
  }
  // Another major than the one the app targets.
  assert.equal(readMinKitVersion(target('2.1', '1')), 'malformed');
});

test('an older minor is too old; the same or a newer one is not', () => {
  assert.deepEqual(kitTooOldFor(target('1.5'), '1.4.22'), { needs: '1.5' });
  assert.deepEqual(kitTooOldFor(target('1.5'), '1.2.30'), { needs: '1.5' });
  assert.equal(kitTooOldFor(target('1.5'), '1.5.0'), null);
  assert.equal(kitTooOldFor(target('1.5'), '1.6.0'), null);
  assert.equal(kitTooOldFor(target('1.5'), '1.10.0'), null, 'numeric, not text');
});

test('a minVersion of another major than this core is left to the major routing', () => {
  assert.equal(kitTooOldFor(target('2.3', '2'), '1.9.0'), null);
});

test("the agents' instructions name this core's MAJOR.MINOR", () => {
  assert.equal(
    withKitMinVersion('set "minVersion": "{{kitMinVersion}}" ({{kitMinVersion}})', '1.6.0'),
    'set "minVersion": "1.6" (1.6)',
  );
});
