// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: "the core was updated while it was running" (install-swap.ts). A
// Kit install over a running core swaps in a NEW folder at the same path
// (install.sh: stage, delete, rename) - the swap the Linux cage cannot follow
// (the caged Claude Code's hooks then fail with "Permission denied"). Checks
// that exactly that swap is detected, on a real folder, and that an absent
// folder never is.
//==============================================================================

import assert from 'node:assert/strict';
import { test, fs, path, os } from './helpers.ts';
import { dirIdentity, installDirReplaced } from '../src/install-swap.ts';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'install-swap-'));
}

test('the same folder is not a swap, even with its files rewritten', () => {
  const root = tmpRoot();
  const dir = path.join(root, 'resources');
  fs.mkdirSync(dir);
  const baseline = dirIdentity(dir);
  assert.ok(baseline);
  fs.writeFileSync(path.join(dir, 'node'), 'new bytes');
  assert.equal(installDirReplaced(baseline, dirIdentity(dir)), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("install.sh's stage + delete + rename is a swap", () => {
  const root = tmpRoot();
  const dir = path.join(root, 'resources');
  fs.mkdirSync(dir);
  const baseline = dirIdentity(dir);
  const staging = `${dir}.new.1`;
  fs.mkdirSync(staging);
  // Keep the old folder alive (like the running core's open files) so its inode
  // cannot be reused.
  const old = `${dir}.old`;
  fs.renameSync(dir, old);
  assert.equal(
    installDirReplaced(baseline, dirIdentity(dir)),
    false,
    'mid-swap: nothing there yet',
  );
  fs.renameSync(staging, dir);
  assert.equal(installDirReplaced(baseline, dirIdentity(dir)), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('an unreadable baseline or a missing folder is never a swap', () => {
  const root = tmpRoot();
  assert.equal(dirIdentity(path.join(root, 'absent')), null);
  fs.writeFileSync(path.join(root, 'file'), '');
  assert.equal(dirIdentity(path.join(root, 'file')), null, 'a file is not an install folder');
  assert.equal(installDirReplaced(null, { dev: 1, ino: 2 }), false);
  assert.equal(installDirReplaced({ dev: 1, ino: 2 }, null), false);
  assert.equal(installDirReplaced({ dev: 1, ino: 2 }, { dev: 1, ino: 3 }), true);
  assert.equal(installDirReplaced({ dev: 1, ino: 2 }, { dev: 4, ino: 2 }), true);
  fs.rmSync(root, { recursive: true, force: true });
});
