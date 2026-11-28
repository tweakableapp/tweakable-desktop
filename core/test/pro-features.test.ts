// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// pro-features.ts unit tests: the Tweakable Pro FEATURES table + isPro. A
// feature is unlocked when the day it became Pro is on or before the latest
// serial's updatesUntil; only the features in PRO_FEATURE_TRIALS have a trial
// (its clock: license-gate.test.ts evaluateFeatureTrial).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasProTrial, isPro, PRO_FEATURE_TRIALS, PRO_FEATURES } from '../src/pro-features.ts';
import type { SerialPayload } from '../src/serial-token.ts';

function serial(updatesUntil: string): SerialPayload {
  return { kid: 'k', sid: `sid-${updatesUntil}`, name: 'Ada', ed: 'pro', iat: 0, updatesUntil };
}

test('every Pro feature carries a YYYY-MM-DD day', () => {
  for (const [feature, since] of Object.entries(PRO_FEATURES)) {
    assert.match(since, /^\d{4}-\d{2}-\d{2}$/, feature);
  }
});

test('isPro: no serial = locked (a trial is decided apart, by the trial clock)', () => {
  assert.equal(isPro('git', []), false);
});

test('isPro: unlocked when the feature became Pro inside the window, on its last day included', () => {
  assert.equal(isPro('git', [serial('2099-01-01')]), true);
  assert.equal(isPro('git', [serial(PRO_FEATURES.git)]), true);
});

test('isPro: a window that ended before the feature became Pro does not unlock it; a renewal does', () => {
  const old = serial('2020-01-01');
  assert.equal(isPro('git', [old]), false);
  assert.equal(isPro('git', [old, serial('2099-01-01')]), true);
});

test('a lapsed Pro keeps every feature that was Pro inside its window, and locks every later one', () => {
  // Table-driven so a feature added later is covered too: a window that ended
  // the day before it became Pro does not include it (with no trial it is
  // simply unavailable; a trial is decided apart, evaluateFeatureTrial), a
  // window ending on that day does - for good, isPro reads no clock.
  for (const [name, since] of Object.entries(PRO_FEATURES)) {
    const feature = name as keyof typeof PRO_FEATURES;
    const dayBefore = new Date(Date.parse(`${since}T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    assert.equal(isPro(feature, [serial(dayBefore)]), false, `${feature} after ${dayBefore}`);
    assert.equal(isPro(feature, [serial(since)]), true, `${feature} on ${since}`);
  }
});

test('the Claude Code terminal is its own feature with a trial, on the day `ai` became Pro', () => {
  // Same day as `ai`, which held it before: every serial that unlocked it still
  // does.
  assert.equal(PRO_FEATURES.claudeCode, PRO_FEATURES.ai);
  assert.deepEqual(PRO_FEATURE_TRIALS, ['claudeCode']);
  assert.equal(hasProTrial('claudeCode'), true);
  for (const f of ['git', 'ai', 'sharedFolders'] as const) assert.equal(hasProTrial(f), false, f);
  assert.equal(isPro('claudeCode', [serial('2026-10-24')]), true);
  assert.equal(isPro('claudeCode', [serial('2026-10-23')]), false);
});
