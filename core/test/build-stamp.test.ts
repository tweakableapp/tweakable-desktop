// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The launch build skip (build-stamp.ts). Launch re-materializes the approved
// commit into the dist tree; the prod build is skipped only when dist already
// holds a successful build of exactly that commit, by this core, with nothing
// healed by the launch walk. Every other case must still build.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILD_STAMP_FILENAME,
  canSkipLaunchBuild,
  clearBuildStamp,
  manifestServerEntry,
  readBuildStamp,
  writeBuildStamp,
} from '../src/build-stamp.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-stamp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the stamp round-trips, clears, and a malformed one reads as none', (t) => {
  const dir = tmpDir(t);
  assert.equal(readBuildStamp(dir), null);
  writeBuildStamp(dir, { oid: 'abc123', core: '1.0.130' });
  assert.deepEqual(readBuildStamp(dir), { oid: 'abc123', core: '1.0.130' });
  clearBuildStamp(dir);
  assert.equal(readBuildStamp(dir), null);
  clearBuildStamp(dir); // clearing twice is fine
  fs.writeFileSync(path.join(dir, BUILD_STAMP_FILENAME), '{ not json');
  assert.equal(readBuildStamp(dir), null);
  fs.writeFileSync(path.join(dir, BUILD_STAMP_FILENAME), JSON.stringify({ oid: '', core: 'x' }));
  assert.equal(readBuildStamp(dir), null);
});

test('manifestServerEntry: the declared relative entry, never one escaping the dist tree', (t) => {
  const dir = tmpDir(t);
  assert.equal(manifestServerEntry(dir), null, 'no manifest');
  const write = (entry: unknown) =>
    fs.writeFileSync(path.join(dir, 'tweakable.json'), JSON.stringify({ server: { entry } }));
  write('build/index.js');
  assert.equal(manifestServerEntry(dir), 'build/index.js');
  write('../outside.js');
  assert.equal(manifestServerEntry(dir), null);
  write('/etc/passwd');
  assert.equal(manifestServerEntry(dir), null);
  write(42);
  assert.equal(manifestServerEntry(dir), null);
});

test('canSkipLaunchBuild: only an exact, untouched, same-core prod build is skipped', () => {
  const ok = {
    stamp: { oid: 'abc', core: '1.0.130' },
    distOid: 'abc',
    coreVersion: '1.0.130',
    runtimeMode: 'prod' as const,
    promoteWrites: 0,
    hasNodeModules: true,
    hasServerEntry: true,
  };
  assert.equal(canSkipLaunchBuild(ok), true);
  // Every single condition failing => build.
  assert.equal(canSkipLaunchBuild({ ...ok, stamp: null }), false, 'no stamp');
  assert.equal(canSkipLaunchBuild({ ...ok, distOid: 'def' }), false, 'another commit');
  assert.equal(canSkipLaunchBuild({ ...ok, distOid: null }), false, 'nothing promoted');
  assert.equal(canSkipLaunchBuild({ ...ok, coreVersion: '1.0.131' }), false, 'core updated');
  assert.equal(canSkipLaunchBuild({ ...ok, coreVersion: '' }), false, 'unknown core version');
  assert.equal(canSkipLaunchBuild({ ...ok, runtimeMode: 'dev' }), false, 'edit-mode');
  assert.equal(canSkipLaunchBuild({ ...ok, promoteWrites: 1 }), false, 'dist source healed');
  assert.equal(canSkipLaunchBuild({ ...ok, hasNodeModules: false }), false, 'never installed');
  assert.equal(canSkipLaunchBuild({ ...ok, hasServerEntry: false }), false, 'output missing');
});
