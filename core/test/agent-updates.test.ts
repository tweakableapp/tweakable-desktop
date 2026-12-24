// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-updates.ts: installThenNotify (the consent card's install tells the
// assistant panel the agent changed - Settings reads its status again - only
// when the install succeeded); soakedRelease (the "newest soaked" channel
// rule of Codex and Mistral Vibe); the channel record's own file
// (readChannelFile / writeChannelFile).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHANNEL_FILE,
  installThenNotify,
  readChannelFile,
  soakedRelease,
  writeChannelFile,
} from '../src/agent-updates';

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

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

test('soakedRelease: the newest release out for the soak time', () => {
  const now = 100 * DAY;
  const items = [
    { version: '1.2.0', at: now - 30 * DAY },
    { version: '1.3.0', at: now - 8 * DAY },
    { version: '1.4.0', at: now - 2 * DAY },
  ];
  assert.equal(soakedRelease(items, now, WEEK)?.version, '1.3.0');
  assert.equal(soakedRelease(items, now, WEEK / 7)?.version, '1.4.0');
  assert.equal(soakedRelease(items, now, 60 * DAY), null, 'none out long enough');
  assert.equal(soakedRelease([], now, WEEK), null);
  // Exactly the soak time counts.
  assert.equal(soakedRelease([{ version: '1.0.0', at: now - WEEK }], now, WEEK)?.version, '1.0.0');
});

test('soakedRelease: a later patch of its line replaces a release, even one with no time', () => {
  const now = 100 * DAY;
  const old = now - 30 * DAY;
  // 1.3.0 had a quick patch that has not soaked yet: wait for it, 1.2.0
  // meanwhile.
  const patched = [
    { version: '1.2.0', at: old },
    { version: '1.3.0', at: old },
    { version: '1.3.1', at: now - DAY },
  ];
  assert.equal(soakedRelease(patched, now, WEEK)?.version, '1.2.0');
  // An item with no time (no adoptable build) is never picked, but it still
  // replaces the older patches of its line.
  const unbuilt = [
    { version: '1.2.0', at: old },
    { version: '1.3.0', at: old },
    { version: '1.3.1', at: null },
  ];
  assert.equal(soakedRelease(unbuilt, now, WEEK)?.version, '1.2.0');
  assert.equal(soakedRelease([{ version: '2.0.0', at: null }], now, WEEK), null);
  // Another line's newer release replaces nothing.
  const lines = [
    { version: '1.3.0', at: old },
    { version: '1.4.0', at: now - DAY },
  ];
  assert.equal(soakedRelease(lines, now, WEEK)?.version, '1.3.0');
});

test('soakedRelease: the item itself is returned, versions compared as numbers', () => {
  const now = 100 * DAY;
  const items = [
    { version: '1.10.0', at: now - 30 * DAY, tag: 'ten' },
    { version: '1.9.0', at: now - 30 * DAY, tag: 'nine' },
  ];
  assert.equal(soakedRelease(items, now, WEEK)?.tag, 'ten');
});

test('readChannelFile / writeChannelFile: a record of a known build round-trips; anything else is null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-channel-'));
  try {
    const builds = { 'linux-x86_64': 1, 'darwin-aarch64': 1 } as const;
    const toolsDir = path.join(dir, 'tools', 'agent');
    assert.equal(readChannelFile(toolsDir, builds), null, 'no file');
    const record = { build: 'linux-x86_64', soaked: { version: '1.2.3' } };
    writeChannelFile(toolsDir, record);
    const file = path.join(toolsDir, CHANNEL_FILE);
    assert.equal(CHANNEL_FILE, 'channel.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), record);
    assert.deepEqual(readChannelFile(toolsDir, builds), { build: 'linux-x86_64', raw: record });
    for (const text of [
      'not json',
      'null',
      '"linux-x86_64"',
      '{}',
      '{"build": 3}',
      '{"build": "windows-x86_64"}',
      '{"build": "toString"}',
    ]) {
      fs.writeFileSync(file, text);
      assert.equal(readChannelFile(toolsDir, builds), null, text);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
