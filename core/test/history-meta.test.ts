// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// history-meta.ts unit tests: the user-owned star/name side table for change
// history. Pure fs, no Electron - a temp file per test.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readHistoryMeta, writeHistoryMeta, setVersionMeta } from '../src/history-meta.ts';

function tmpFile(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-hmeta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'history-meta.json');
}

test('readHistoryMeta returns an empty table for a missing or corrupt file', (t) => {
  const file = tmpFile(t);
  assert.deepEqual(readHistoryMeta(file), {}, 'absent file -> empty');
  fs.writeFileSync(file, '{ not valid json');
  assert.deepEqual(readHistoryMeta(file), {}, 'corrupt file -> empty (never throws)');
});

test('setVersionMeta stars, names, and clears - and prunes empty entries', (t) => {
  const file = tmpFile(t);
  setVersionMeta(file, 'oid1', { starred: true });
  setVersionMeta(file, 'oid1', { name: 'Known good' });
  let meta = readHistoryMeta(file);
  assert.deepEqual(meta.oid1, { starred: true, name: 'Known good' }, 'star + name merge');

  // Clearing both removes the entry entirely (kept small).
  setVersionMeta(file, 'oid1', { starred: false, name: '' });
  meta = readHistoryMeta(file);
  assert.equal(meta.oid1, undefined, 'an entry with neither star nor name is pruned');
});

test('writeHistoryMeta trims + caps the custom name', (t) => {
  const file = tmpFile(t);
  writeHistoryMeta(file, { oid: { name: '  ' + 'x'.repeat(200) + '  ' } });
  const meta = readHistoryMeta(file);
  assert.equal(meta.oid.name?.length, 120, 'name is trimmed and capped at 120 chars');
});

// The deferred AI change-title: backfilled after an apply, stored separately
// from the user's `name` so the two never overwrite each other.
test('setVersionMeta backfills aiTitle without touching star/name, and clears it', (t) => {
  const file = tmpFile(t);
  setVersionMeta(file, 'oid1', { starred: true, name: 'Known good' });
  setVersionMeta(file, 'oid1', { aiTitle: 'Add a dark theme toggle' });
  let meta = readHistoryMeta(file);
  assert.deepEqual(
    meta.oid1,
    { starred: true, name: 'Known good', aiTitle: 'Add a dark theme toggle' },
    'aiTitle backfills alongside the user star/name, overwriting neither',
  );

  // The aiTitle alone keeps an entry alive (it is not user metadata but must
  // still persist).
  setVersionMeta(file, 'oid2', { aiTitle: 'Rename the header' });
  meta = readHistoryMeta(file);
  assert.deepEqual(meta.oid2, { aiTitle: 'Rename the header' }, 'an aiTitle-only entry is kept');

  // Clearing everything (incl. aiTitle) prunes the entry.
  setVersionMeta(file, 'oid2', { aiTitle: '' });
  meta = readHistoryMeta(file);
  assert.equal(meta.oid2, undefined, 'an entry with only a cleared aiTitle is pruned');
});

test('writeHistoryMeta trims + caps the aiTitle', (t) => {
  const file = tmpFile(t);
  writeHistoryMeta(file, { oid: { aiTitle: '  ' + 'y'.repeat(200) + '  ' } });
  const meta = readHistoryMeta(file);
  assert.equal(meta.oid.aiTitle?.length, 120, 'aiTitle is trimmed and capped at 120 chars');
});
