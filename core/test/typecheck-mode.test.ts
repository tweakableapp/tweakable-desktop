// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the type-check-mode model. Pure, no Electron. 'never' / 'ask'
// (default) / 'automatic' = the cadence of the check-and-fix routine.
// The invariant: an unknown/corrupt stored value falls back to 'ask' (the
// default) - the mode is a pure UI-cadence preference, so failing to the
// default just restores the normal behaviour.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_TYPECHECK_MODE, normalizeTypeCheckMode } from '../src/typecheck-mode.ts';

test('the default type-check mode is ask', () => {
  assert.equal(DEFAULT_TYPECHECK_MODE, 'ask');
});

test('normalizeTypeCheckMode passes through the three valid modes', () => {
  assert.equal(normalizeTypeCheckMode('never'), 'never');
  assert.equal(normalizeTypeCheckMode('ask'), 'ask');
  assert.equal(normalizeTypeCheckMode('automatic'), 'automatic');
});

test('normalizeTypeCheckMode falls back to ask for anything unknown/corrupt', () => {
  for (const bad of ['auto', 'Ask', 'always', '', null, undefined, 0, 1, {}, [], true]) {
    assert.equal(normalizeTypeCheckMode(bad), 'ask', `"${String(bad)}" must fall back to ask`);
  }
});
