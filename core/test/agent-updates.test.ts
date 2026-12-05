// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-updates.ts installThenNotify: the consent card's install tells the
// assistant panel the agent changed (Settings reads its status again) only
// when the install succeeded.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installThenNotify } from '../src/agent-updates';

test('installThenNotify: a successful install notifies once, after it finished', async () => {
  const order: string[] = [];
  const result = await installThenNotify(
    async () => {
      order.push('install');
      return { ok: true, version: '1.0.97' };
    },
    () => order.push('notify'),
  );
  assert.deepEqual(result, { ok: true, version: '1.0.97' });
  assert.deepEqual(order, ['install', 'notify']);
});

test('installThenNotify: a failed or thrown install notifies nothing', async () => {
  let notified = 0;
  const notify = () => notified++;
  const failed = await installThenNotify(async () => ({ ok: false, error: 'HTTP 503' }), notify);
  assert.deepEqual(failed, { ok: false, error: 'HTTP 503' });
  await assert.rejects(
    installThenNotify(async () => {
      throw new Error('disk full');
    }, notify),
    /disk full/,
  );
  assert.equal(notified, 0);
});
