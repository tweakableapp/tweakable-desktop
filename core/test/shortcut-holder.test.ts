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
  isPidAlive,
  markShortcutRecording,
  readShortcutHolder,
  releaseShortcutHolder,
  shortcutRecordingByOther,
  SHORTCUT_HOLDER_FILE,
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
