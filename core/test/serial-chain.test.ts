// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the serial chain main.ts runs every work-tree snapshot AND the
// Apply's milestone commit on (serial-chain.ts). The Apply's "read HEAD + move
// the branch to its milestone" must never interleave with a snapshot commit, or
// an edit made mid-Apply is overwritten and never shows as pending - so jobs
// must run strictly one at a time, in call order, and a failing job must not
// stall the rest.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSerialChain } from '../src/serial-chain.ts';

const tick = () => new Promise((r) => setTimeout(r, 5));

test('jobs run one at a time, in call order, even when an earlier job is slower', async () => {
  const chain = createSerialChain();
  const log: string[] = [];
  let running = 0;
  const job = (name: string, waits: number) => async () => {
    running++;
    assert.equal(running, 1, `${name} overlapped another job`);
    log.push(`start ${name}`);
    for (let i = 0; i < waits; i++) await tick();
    log.push(`end ${name}`);
    running--;
    return name;
  };
  const results = await Promise.all([
    chain.run(job('milestone', 4)),
    chain.run(job('snapshot', 0)),
    chain.run(job('snapshot2', 1)),
  ]);
  assert.deepEqual(results, ['milestone', 'snapshot', 'snapshot2']);
  assert.deepEqual(log, [
    'start milestone',
    'end milestone',
    'start snapshot',
    'end snapshot',
    'start snapshot2',
    'end snapshot2',
  ]);
});

test('a failing job rejects its own caller and the chain keeps going', async () => {
  const chain = createSerialChain();
  const failed = chain.run(async () => {
    await tick();
    throw new Error('boom');
  });
  const after = chain.run(async () => 'still runs');
  await assert.rejects(failed, /boom/);
  assert.equal(await after, 'still runs');
});
