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
import {
  copyFileAtomic,
  readFileBelow,
  removeFileBelow,
  writeFileAtomic,
  writeFileBelow,
} from '../src/atomic-file.ts';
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

/**
 * A folder the caged agent can write (`root`) and a folder of the user's
 * outside it, holding a file the core must never read, change or delete.
 */
function agentAndUser(t: { after: (fn: () => void) => void }) {
  const dir = tmpDir(t);
  const root = path.join(dir, 'agent-home');
  const user = path.join(dir, 'user');
  fs.mkdirSync(root);
  fs.mkdirSync(user);
  const secret = path.join(user, 'hooks.json');
  fs.writeFileSync(secret, '{"token":"secret"}');
  return { root, user, secret };
}

test('writeFileBelow makes the missing folders, then reads back with readFileBelow', (t) => {
  const { root } = agentAndUser(t);
  const file = path.join(root, '.gemini', 'config', 'hooks.json');
  assert.equal(readFileBelow(root, file), null, 'not there yet');
  writeFileBelow(root, file, '{"a":1}');
  assert.equal(readFileBelow(root, file), '{"a":1}');
  writeFileBelow(root, path.join(root, 'top.txt'), 'top');
  assert.equal(readFileBelow(root, path.join(root, 'top.txt')), 'top');
  removeFileBelow(root, file);
  assert.equal(readFileBelow(root, file), null);
  removeFileBelow(root, file);
  assert.throws(() => readFileBelow(root, path.join(root, '..', 'x')), /not inside/);
});

test('a linked folder on the way is refused: nothing outside is read, written or removed', (t) => {
  const { root, user, secret } = agentAndUser(t);
  fs.mkdirSync(path.join(root, '.gemini'));
  fs.symlinkSync(user, path.join(root, '.gemini', 'config'), 'junction');
  const file = path.join(root, '.gemini', 'config', 'hooks.json');
  assert.throws(() => readFileBelow(root, file), /is a link/);
  assert.throws(() => writeFileBelow(root, file, 'agent text'), /is a link/);
  assert.throws(() => removeFileBelow(root, file), /is a link/);
  assert.equal(fs.readFileSync(secret, 'utf8'), '{"token":"secret"}');
  assert.deepEqual(fs.readdirSync(user), ['hooks.json']);
});

test('a linked file is never read through; a write replaces the link itself', SYMLINK_TEST, (t) => {
  const { root, secret } = agentAndUser(t);
  const file = path.join(root, 'hooks.json');
  fs.symlinkSync(secret, file);
  assert.throws(() => readFileBelow(root, file), /is a link/);
  writeFileBelow(root, file, 'ours');
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'ours');
  assert.equal(fs.readFileSync(secret, 'utf8'), '{"token":"secret"}');
  fs.rmSync(file);
  fs.symlinkSync(secret, file);
  removeFileBelow(root, file);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(secret, 'utf8'), '{"token":"secret"}');
});

test('a file where a folder should be, or a folder where the file should be, is refused', (t) => {
  const { root } = agentAndUser(t);
  fs.writeFileSync(path.join(root, '.gemini'), 'not a folder');
  assert.throws(
    () => writeFileBelow(root, path.join(root, '.gemini', 'x.json'), '{}'),
    /not a folder/,
  );
  fs.mkdirSync(path.join(root, 'dir.json'));
  assert.throws(() => readFileBelow(root, path.join(root, 'dir.json')), /not a file/);
});
