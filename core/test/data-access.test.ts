// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: what the assistant gets of an app's data without asking
// (data-access.ts) - an unknown value is the safe level, and only a WIDER level
// is one the user must confirm.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeDataAccess, widensDataAccess } from '../src/data-access.ts';

test('a stored or received value: the three levels, anything else is "ask"', () => {
  assert.equal(normalizeDataAccess('ask'), 'ask');
  assert.equal(normalizeDataAccess('read'), 'read');
  assert.equal(normalizeDataAccess('all'), 'all');
  for (const other of [undefined, null, '', 'ALL', 'write', true, 1, {}, ['all']])
    assert.equal(normalizeDataAccess(other), 'ask', JSON.stringify(other));
});

test('wider = more without asking: that, and only that, needs the confirmation', () => {
  assert.equal(widensDataAccess('ask', 'read'), true);
  assert.equal(widensDataAccess('ask', 'all'), true);
  assert.equal(widensDataAccess('read', 'all'), true);
  assert.equal(widensDataAccess('all', 'read'), false);
  assert.equal(widensDataAccess('all', 'ask'), false);
  assert.equal(widensDataAccess('read', 'ask'), false);
  assert.equal(widensDataAccess('read', 'read'), false);
});
