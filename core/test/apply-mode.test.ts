// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The apply-mode model (apply-mode.ts). Pure, no Electron - the human approval
// gate that bounds "agent writes powerful backend code, the app runs it". The
// safety-critical invariant is that an unknown/corrupt stored value never
// silently opens the gate to auto-apply: it must fall back to 'manual'.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_APPLY_MODE, normalizeApplyMode } from '../src/apply-mode.ts';

test('the default apply mode is the safe manual gate', () => {
  assert.equal(DEFAULT_APPLY_MODE, 'manual');
});

test('normalizeApplyMode passes through the two valid modes', () => {
  assert.equal(normalizeApplyMode('hot'), 'hot');
  assert.equal(normalizeApplyMode('manual'), 'manual');
});

test('normalizeApplyMode fails safe: anything unknown/corrupt becomes manual', () => {
  for (const bad of ['auto', 'HOT', '', null, undefined, 0, 1, {}, [], 'apply']) {
    assert.equal(normalizeApplyMode(bad), 'manual', `"${String(bad)}" must not open the gate`);
  }
});
