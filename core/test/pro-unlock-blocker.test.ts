// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: why a registered Tweakable Pro does not unlock a paid item
// (pro-unlock-blocker.ts) - what Settings > License explains under the item
// instead of a bare "Trial" next to a valid license.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proUnlockBlocker } from '../src/pro-unlock-blocker.ts';

test('a paid item with no verified proSince (missing / unverifiable marker) cannot be unlocked by Pro', () => {
  assert.equal(proUnlockBlocker({ paid: true, state: 'trial' }, true), 'no-release-date');
  assert.equal(proUnlockBlocker({ paid: true, state: 'expired' }, true), 'no-release-date');
});

test('a paid item released after the included updates: a renewal unlocks it', () => {
  assert.equal(
    proUnlockBlocker({ paid: true, state: 'trial', proSince: '2028-01-01' }, true),
    'released-after-updates',
  );
});

test('nothing to explain: no Pro, a free item, or an item Pro already unlocks', () => {
  assert.equal(proUnlockBlocker({ paid: true, state: 'trial' }, false), null);
  assert.equal(proUnlockBlocker({ paid: false, state: 'unlocked-free' }, true), null);
  assert.equal(
    proUnlockBlocker({ paid: true, state: 'unlocked-serial', proSince: '2026-10-20' }, true),
    null,
  );
});
