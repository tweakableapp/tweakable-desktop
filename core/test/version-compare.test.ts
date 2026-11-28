// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: version-compare.ts - numeric dotted-version comparison.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareVersions } from '../src/version-compare.ts';

test('compareVersions: numeric dotted compare, tolerant of ragged and non-numeric parts', () => {
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('1.2.0', '1.3.0'), -1);
  assert.equal(compareVersions('1.3.0', '1.2.0'), 1);
  // Numeric, not lexical: 10 > 9.
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  // Ragged lengths: missing trailing parts count as 0.
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('2', '1.9.9'), 1);
  // Pre-release / build suffix on a part is ignored (compares the numeric
  // lead).
  assert.equal(compareVersions('1.2.0-rc.1', '1.2.0'), 0);
  // Junk / empty are treated as 0.0.0.
  assert.equal(compareVersions('', '0.0.0'), 0);
  assert.equal(compareVersions('nope', '0.0.1'), -1);
});

test('compareVersions orders real x.y.z versions by number', () => {
  assert.ok(compareVersions('2.1.289', '2.1.285') > 0);
  assert.ok(compareVersions('2.10.0', '2.9.99') > 0);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
});
