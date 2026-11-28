// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// atomic-file.ts - replace a file in one step, never writing through a planted
// link.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { copyFileAtomic, writeFileAtomic } from '../src/atomic-file.ts';
import { SYMLINK_TEST } from './helpers.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('writeFileAtomic creates, then replaces, the file and leaves no temp file behind', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'state.json');
  writeFileAtomic(file, '{"a":1}');
  writeFileAtomic(file, '{"a":2}');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('writeFileAtomic applies the requested mode', { skip: process.platform === 'win32' }, (t) => {
  const file = path.join(tmpDir(t), 'run.sh');
  writeFileAtomic(file, '#!/bin/sh\n', 0o755);
  assert.equal(fs.statSync(file).mode & 0o111, 0o111);
});

test(
  'writeFileAtomic replaces a planted symlink instead of writing through it',
  SYMLINK_TEST,
  (t) => {
    const dir = tmpDir(t);
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'untouched');
    const file = path.join(dir, 'log.txt');
    fs.symlinkSync(outside, file);
    writeFileAtomic(file, 'new');
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  },
);

test('copyFileAtomic replaces the destination with a copy of the source', (t) => {
  const dir = tmpDir(t);
  const src = path.join(dir, 'src.bin');
  const dest = path.join(dir, 'dest.bin');
  fs.writeFileSync(src, 'payload');
  fs.writeFileSync(dest, 'old');
  copyFileAtomic(src, dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'payload');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['dest.bin', 'src.bin']);
});

test('a failed rename removes the temp file and throws', (t) => {
  const dir = tmpDir(t);
  const target = path.join(dir, 'occupied');
  fs.mkdirSync(path.join(target, 'child'), { recursive: true }); // a non-empty dir: rename fails
  assert.throws(() => writeFileAtomic(target, 'x'));
  assert.deepEqual(fs.readdirSync(dir), ['occupied']);
});
