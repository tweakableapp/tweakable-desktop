// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Grok Build's release channel (grok-updates.ts): xAI's `stable` pointer has no
// dates, so a version becomes the channel's once the core has seen it stay the
// pointer for a week; a newer pointer restarts the week while the last soaked
// version stays; a pointer going back drops it; nothing soaked = the pin. The
// record survives in its own file, and a hand-edited one never breaks a check.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GROK_CHANNEL_FILE,
  GROK_SOAK_MS,
  GROK_STABLE_URL,
  checkGrokChannel,
  emptyGrokChannel,
  fetchGrokPointer,
  grokChannelVersion,
  nextGrokChannel,
  readGrokChannel,
  writeGrokChannel,
} from '../src/grok-updates.ts';
import { GROK_VERSION } from '../src/grok.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');

test('the channel: x.ai/cli/stable, a week', () => {
  assert.equal(GROK_STABLE_URL, 'https://x.ai/cli/stable');
  assert.equal(GROK_SOAK_MS, 7 * DAY);
});

test('a pointer becomes the channel version after a week of being seen, not before', () => {
  let r = nextGrokChannel(emptyGrokChannel(), '1.0.98', T0);
  assert.deepEqual(r, { seen: '1.0.98', since: '2026-12-01T00:00:00.000Z', soaked: null });
  assert.equal(grokChannelVersion(r), GROK_VERSION, 'nothing soaked: the pin');
  r = nextGrokChannel(r, '1.0.98', T0 + 7 * DAY - 1);
  assert.equal(r.soaked, null);
  r = nextGrokChannel(r, '1.0.98', T0 + 7 * DAY);
  assert.equal(r.soaked, '1.0.98');
  assert.equal(r.since, '2026-12-01T00:00:00.000Z', 'the first sighting stays');
  assert.equal(grokChannelVersion(r), '1.0.98');
});

test('a newer pointer restarts the week; the last soaked version stays meanwhile', () => {
  let r = { seen: '1.0.98', since: new Date(T0).toISOString(), soaked: '1.0.98' };
  r = nextGrokChannel(r, '1.0.99', T0 + 9 * DAY);
  assert.deepEqual(r, {
    seen: '1.0.99',
    since: new Date(T0 + 9 * DAY).toISOString(),
    soaked: '1.0.98',
  });
  assert.equal(grokChannelVersion(r), '1.0.98');
  r = nextGrokChannel(r, '1.0.99', T0 + 16 * DAY);
  assert.equal(grokChannelVersion(r), '1.0.99');
});

test('a pointer that flips back and forth never soaks; one that goes back drops the soaked one', () => {
  let r = nextGrokChannel(emptyGrokChannel(), '1.0.98', T0);
  r = nextGrokChannel(r, '1.0.99', T0 + 3 * DAY);
  r = nextGrokChannel(r, '1.0.98', T0 + 6 * DAY);
  r = nextGrokChannel(r, '1.0.98', T0 + 10 * DAY);
  assert.equal(r.soaked, null, 'only 4 days since it came back');
  const soaked = { seen: '1.0.99', since: new Date(T0).toISOString(), soaked: '1.0.99' };
  const back = nextGrokChannel(soaked, '1.0.98', T0 + 20 * DAY);
  assert.equal(back.soaked, null, 'xAI withdrew 1.0.99: not a target any more');
  assert.equal(grokChannelVersion(back, '1.0.97'), '1.0.97');
});

test('the record: its own file, malformed fields dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-channel-'));
  try {
    assert.deepEqual(readGrokChannel(dir), emptyGrokChannel(), 'none yet');
    const r = { seen: '1.0.98', since: '2026-12-01T00:00:00.000Z', soaked: '1.0.97' };
    writeGrokChannel(dir, r);
    assert.equal(GROK_CHANNEL_FILE, 'channel.json');
    assert.deepEqual(readGrokChannel(dir), r);
    fs.writeFileSync(
      path.join(dir, GROK_CHANNEL_FILE),
      JSON.stringify({ seen: '../x', since: 'yesterday', soaked: '1.0.98-alpha' }),
    );
    assert.deepEqual(readGrokChannel(dir), emptyGrokChannel());
    fs.writeFileSync(path.join(dir, GROK_CHANNEL_FILE), '{');
    assert.deepEqual(readGrokChannel(dir), emptyGrokChannel());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const answering = (status: number, body: string) =>
  (async () => new Response(body, { status })) as unknown as typeof fetch;

test('fetchGrokPointer: one plain version line, anything else is an error', async () => {
  assert.equal(await fetchGrokPointer(en, answering(200, '1.0.97\n')), '1.0.97');
  await assert.rejects(fetchGrokPointer(en, answering(404, '')), /x\.ai answered 404/);
  await assert.rejects(fetchGrokPointer(en, answering(200, '<html>')), /does not name a version/);
  await assert.rejects(
    fetchGrokPointer(en, answering(200, '1.0.98-alpha')),
    /does not name a version/,
  );
});

test('checkGrokChannel: reads the pointer, records it, answers the soaked version or the pin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-channel-'));
  try {
    assert.equal(await checkGrokChannel(dir, en, answering(200, '1.0.99'), T0), GROK_VERSION);
    assert.equal(readGrokChannel(dir).seen, '1.0.99');
    assert.equal(await checkGrokChannel(dir, en, answering(200, '1.0.99'), T0 + 8 * DAY), '1.0.99');
    await assert.rejects(checkGrokChannel(dir, en, answering(500, ''), T0 + 9 * DAY));
    assert.equal(readGrokChannel(dir).soaked, '1.0.99', 'a failed read changes nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
