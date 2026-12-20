// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: which core of the Kit holds the global summon shortcut
// (shortcut-holder.ts). macOS accepts the same shortcut from every open app's
// core, so one key press would summon every assistant. The cores agree through
// a claim file; these are its rules.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  claimShortcutHolder,
  clearShortcutRecording,
  clearShortcutStatus,
  formatShortcutSignal,
  isPidAlive,
  markShortcutRecording,
  parseShortcutSignal,
  readShortcutHolder,
  readShortcutPublished,
  releaseShortcutHolder,
  shortcutRecordingByOther,
  writeShortcutStatus,
  SHORTCUT_HOLDER_FILE,
  SHORTCUT_STATUS_FILE,
} from '../src/shortcut-holder.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-shortcut-holder-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const alive = (live: number[]) => (pid: number) => live.includes(pid);

test('the first core claims the shortcut; a second LIVE core cannot', (t) => {
  const dir = tmpDir(t);
  assert.equal(claimShortcutHolder(dir, 100, alive([100, 200])), true);
  assert.equal(readShortcutHolder(dir), 100);
  assert.equal(claimShortcutHolder(dir, 200, alive([100, 200])), false, 'held by a live core');
  assert.equal(readShortcutHolder(dir), 100, 'the claim is untouched');
});

test('the holder re-applying (a changed combo) keeps its claim', (t) => {
  const dir = tmpDir(t);
  assert.equal(claimShortcutHolder(dir, 100, alive([100])), true);
  assert.equal(claimShortcutHolder(dir, 100, alive([100])), true);
  assert.equal(readShortcutHolder(dir), 100);
});

test("a crashed holder's claim is taken over", (t) => {
  const dir = tmpDir(t);
  assert.equal(claimShortcutHolder(dir, 100, alive([100])), true);
  // 100 died without releasing (no signal): the next core to look takes it.
  assert.equal(claimShortcutHolder(dir, 200, alive([200])), true);
  assert.equal(readShortcutHolder(dir), 200);
});

test('only the holder releases; then another core can claim', (t) => {
  const dir = tmpDir(t);
  claimShortcutHolder(dir, 100, alive([100, 200]));
  assert.equal(releaseShortcutHolder(dir, 200), false, 'not the holder: nothing released');
  assert.equal(readShortcutHolder(dir), 100);
  assert.equal(releaseShortcutHolder(dir, 100), true);
  assert.equal(readShortcutHolder(dir), null);
  assert.equal(claimShortcutHolder(dir, 200, alive([100, 200])), true);
});

test('a garbage claim file counts as free', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, SHORTCUT_HOLDER_FILE), 'not a pid\n');
  assert.equal(readShortcutHolder(dir), null);
  assert.equal(claimShortcutHolder(dir, 300, alive([300])), true);
  assert.equal(readShortcutHolder(dir), 300);
});

test('isPidAlive: this process is alive, an impossible pid is not', () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-5), false);
  assert.equal(isPidAlive(2 ** 31 - 2), false);
});

test("another live core's recording makes the holder stand aside until it ends or expires", (t) => {
  const dir = tmpDir(t);
  const live = alive([100, 200]);
  assert.equal(shortcutRecordingByOther(dir, 100, 1000, live), false, 'no recording');
  markShortcutRecording(dir, 200, 61_000);
  assert.equal(
    shortcutRecordingByOther(dir, 100, 1000, live),
    true,
    'core 200 records: 100 stands aside',
  );
  assert.equal(
    shortcutRecordingByOther(dir, 200, 1000, live),
    false,
    'its own recording is not "another"',
  );
  assert.equal(shortcutRecordingByOther(dir, 100, 61_001, live), false, 'expired');
  assert.equal(shortcutRecordingByOther(dir, 100, 1000, alive([100])), false, 'the recorder died');
  clearShortcutRecording(dir, 100);
  assert.equal(shortcutRecordingByOther(dir, 100, 1000, live), true, 'only the recorder clears it');
  clearShortcutRecording(dir, 200);
  assert.equal(shortcutRecordingByOther(dir, 100, 1000, live), false, 'cleared');
});

test("the holder's state is published for the other cores, and only the holder's counts", (t) => {
  const dir = tmpDir(t);
  assert.equal(readShortcutPublished(dir, 100).system, null, 'nothing published');
  const shared = { status: 'shared' as const, key: '', canConfigure: false };
  writeShortcutStatus(dir, 100, shared);
  assert.deepEqual(readShortcutPublished(dir, 100).system, shared);
  assert.equal(
    readShortcutPublished(dir, 200).system,
    null,
    "another core's state is not the holder's",
  );

  const ok = { status: 'ok' as const, key: 'Ctrl+Alt+Shift+A', canConfigure: true };
  assert.equal(writeShortcutStatus(dir, 100, ok), true, 'a change is written');
  assert.deepEqual(readShortcutPublished(dir, 100).system, ok);
  // The same state again is not written again (no change to tell the others).
  const file = path.join(dir, SHORTCUT_STATUS_FILE);
  const before = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, new Date(1000), new Date(1000));
  assert.equal(writeShortcutStatus(dir, 100, ok), false);
  assert.equal(fs.statSync(file).mtimeMs, 1000);
  assert.notEqual(before, 1000);

  // The desktop has no part in it: null.
  writeShortcutStatus(dir, 100, null);
  assert.equal(readShortcutPublished(dir, 100).system, null);

  writeShortcutStatus(dir, 100, ok);
  clearShortcutStatus(dir, 200);
  assert.deepEqual(readShortcutPublished(dir, 100).system, ok, 'only the holder clears it');
  clearShortcutStatus(dir, 100);
  assert.equal(fs.existsSync(file), false);
  clearShortcutStatus(dir, 100);
});

test('the holder also says when the desktop cannot hold the key', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, SHORTCUT_STATUS_FILE);
  assert.equal(readShortcutPublished(dir, 100).waylandFallback, false, 'nothing published');
  // The desktop can hold it, or has no part in it: no fallback.
  writeShortcutStatus(dir, 100, { status: 'shared', key: '', canConfigure: false });
  assert.equal(readShortcutPublished(dir, 100).waylandFallback, false);
  writeShortcutStatus(dir, 100, null);
  assert.equal(readShortcutPublished(dir, 100).waylandFallback, false);

  // The holder's own grab in a Wayland session without a usable portal.
  writeShortcutStatus(dir, 100, null, true);
  assert.equal(readShortcutPublished(dir, 100).waylandFallback, true);
  assert.equal(readShortcutPublished(dir, 100).system, null, 'the desktop still has no part in it');
  assert.equal(
    readShortcutPublished(dir, 200).waylandFallback,
    false,
    "another core's state is not the holder's",
  );

  // Only a real `true` of the holder counts.
  const read = (data: unknown) => {
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return readShortcutPublished(dir, 100).waylandFallback;
  };
  assert.equal(read('not json'), false);
  assert.equal(read({ pid: 100 }), false);
  assert.equal(read({ pid: 100, system: null, waylandFallback: 'true' }), false);
  assert.equal(read({ pid: '100', system: null, waylandFallback: true }), false);
  assert.equal(read({ pid: 100, system: null, waylandFallback: true }), true);

  clearShortcutStatus(dir, 100);
  assert.equal(readShortcutPublished(dir, 100).waylandFallback, false);
});

test('a published state that is not one is ignored', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, SHORTCUT_STATUS_FILE);
  const read = (data: unknown) => {
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return readShortcutPublished(dir, 100).system;
  };
  assert.equal(read('not json'), null);
  assert.equal(read({ pid: 100 }), null);
  assert.equal(read({ pid: 100, system: 'ok' }), null);
  assert.equal(read({ pid: 100, system: { status: 'held' } }), null);
  assert.equal(read({ pid: '100', system: { status: 'ok' } }), null);
  assert.deepEqual(read({ pid: 100, system: { status: 'pending', key: 7, canConfigure: 1 } }), {
    status: 'pending',
    key: '',
    canConfigure: false,
  });
  assert.equal(read({ pid: 100, system: { status: 'ok', key: 'x'.repeat(500) } })?.key.length, 100);
});

test('the signal line says who signalled and what it asks of the holder', () => {
  assert.equal(formatShortcutSignal(42, 1000), '42:1000\n');
  assert.equal(formatShortcutSignal(42, 1000, 'ask'), '42:1000:ask\n');
  assert.deepEqual(parseShortcutSignal('42:1000\n'), { from: 42, request: '' });
  assert.deepEqual(parseShortcutSignal(formatShortcutSignal(42, 1000, 'ask')), {
    from: 42,
    request: 'ask',
  });
  assert.deepEqual(parseShortcutSignal('42:1000:configure'), { from: 42, request: 'configure' });
  // Anything else asks for nothing more than a re-read.
  assert.deepEqual(parseShortcutSignal('42:1000:quit'), { from: 42, request: '' });
  assert.deepEqual(parseShortcutSignal('42'), { from: 42, request: '' });
  assert.equal(parseShortcutSignal(''), null);
  assert.equal(parseShortcutSignal('abc:1000:ask'), null);
  assert.equal(parseShortcutSignal('-3:1000'), null);
});
