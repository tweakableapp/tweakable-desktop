// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: node-pty's macOS spawn-helper can ship without its execute bit
// (mode 0644 in the npm tarball), which makes every terminal spawn fail with
// "posix_spawnp failed." on a Mac. The core's postinstall and the macOS Kit
// build restore / check it (tools/kit-packaging/node-pty-spawn-helper.mjs).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ensureSpawnHelpersExecutable,
  findSpawnHelpers,
  nonExecutableSpawnHelpers,
} from '../tools/kit-packaging/node-pty-spawn-helper.mjs';

/**
 * A fake node-pty folder: darwin prebuilds with a 0644 helper, a win32 prebuild
 * (no helper), a source build.
 */
function makeNodePty(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pty-'));
  for (const [sub, mode] of [
    ['prebuilds/darwin-arm64', 0o644],
    ['prebuilds/darwin-x64', 0o755],
    ['build/Release', 0o600],
  ] as const) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
    const helper = path.join(dir, sub, 'spawn-helper');
    fs.writeFileSync(helper, 'x');
    fs.chmodSync(helper, mode);
  }
  fs.mkdirSync(path.join(dir, 'prebuilds/win32-x64'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'prebuilds/win32-x64/pty.node'), 'x');
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('findSpawnHelpers: the darwin prebuilds + a source build, nothing else', () => {
  const t = makeNodePty();
  try {
    const rel = findSpawnHelpers(t.dir).map((h) =>
      path.relative(t.dir, h).split(path.sep).join('/'),
    );
    assert.deepEqual(rel.sort(), [
      'build/Release/spawn-helper',
      'prebuilds/darwin-arm64/spawn-helper',
      'prebuilds/darwin-x64/spawn-helper',
    ]);
  } finally {
    t.cleanup();
  }
});

test('ensureSpawnHelpersExecutable: adds execute where read is granted, leaves good ones alone', () => {
  if (process.platform === 'win32') return; // no POSIX modes on Windows
  const t = makeNodePty();
  try {
    assert.equal(nonExecutableSpawnHelpers(t.dir).length, 2);
    const changed = ensureSpawnHelpersExecutable(t.dir).map((h) =>
      path.relative(t.dir, h).split(path.sep).join('/'),
    );
    assert.deepEqual(changed.sort(), [
      'build/Release/spawn-helper',
      'prebuilds/darwin-arm64/spawn-helper',
    ]);
    const mode = (sub: string) => fs.statSync(path.join(t.dir, sub, 'spawn-helper')).mode & 0o777;
    assert.equal(mode('prebuilds/darwin-arm64'), 0o755);
    assert.equal(mode('prebuilds/darwin-x64'), 0o755);
    assert.equal(mode('build/Release'), 0o700);
    assert.deepEqual(nonExecutableSpawnHelpers(t.dir), []);
    assert.deepEqual(ensureSpawnHelpersExecutable(t.dir), []);
  } finally {
    t.cleanup();
  }
});

test('ensureSpawnHelpersExecutable: a folder without helpers is fine', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pty-empty-'));
  try {
    assert.deepEqual(ensureSpawnHelpersExecutable(dir), []);
    assert.deepEqual(nonExecutableSpawnHelpers(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
