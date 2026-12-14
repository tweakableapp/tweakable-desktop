// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The copy of an app's data kept from before its last update
// (update-data-save.ts): ONE file per app - its record, the path the next save
// takes, and the swap that removes the previous one. Temp folders, no Electron.
//==============================================================================

import assert from 'node:assert/strict';
import {
  placeUpdateDataSave,
  readUpdateDataSave,
  updateDataSavePath,
  UPDATE_DATA_SAVE_FILE,
} from '../src/update-data-save.ts';
import { test, fs, path, os } from './helpers.ts';

const EXT = '.tweakable-desktop';

/**
 * A temp folder holding a copy's store dir and two export folders, removed
 * with the test.
 */
function folders(t: { after: (fn: () => void) => void }): {
  store: string;
  exports: string;
  other: string;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-upd-save-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirs = {
    store: path.join(base, 'store'),
    exports: path.join(base, 'exports'),
    other: path.join(base, 'other'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  return dirs;
}

/**
 * Save `content` as the copy's data before an update, the way main.ts does:
 * written beside its final place, then put in place.
 */
function save(store: string, dir: string, content: string, version: string | null): string {
  const final = updateDataSavePath(
    dir,
    'notes-data-before-update',
    EXT,
    readUpdateDataSave(store)?.path ?? null,
  );
  fs.writeFileSync(`${final}.part`, content);
  return placeUpdateDataSave(store, `${final}.part`, final, version, new Date(0)).path;
}

test('the record: none at first, written by a save, a corrupt one is none', (t) => {
  const { store, exports } = folders(t);
  assert.equal(readUpdateDataSave(store), null);
  const file = save(store, exports, 'v1 data', '1.4.0');
  assert.deepEqual(readUpdateDataSave(store), {
    path: file,
    savedAt: '1970-01-01T00:00:00.000Z',
    version: '1.4.0',
  });
  // The version may be unknown.
  save(store, exports, 'v1 data', null);
  assert.equal(readUpdateDataSave(store)?.version, null);
  fs.writeFileSync(path.join(store, UPDATE_DATA_SAVE_FILE), '{ not json');
  assert.equal(readUpdateDataSave(store), null);
  fs.writeFileSync(path.join(store, UPDATE_DATA_SAVE_FILE), '{"savedAt":"x"}');
  assert.equal(readUpdateDataSave(store), null, 'a record without a path is none');
});

test('one file per app: the next update replaces the file of the one before', (t) => {
  const { store, exports } = folders(t);
  const first = save(store, exports, 'data before 1.4.0', '1.4.0');
  assert.equal(first, path.join(exports, `notes-data-before-update${EXT}`));
  const second = save(store, exports, 'data before 1.5.0', '1.5.0');
  assert.equal(second, first, 'the same file');
  assert.equal(fs.readFileSync(second, 'utf8'), 'data before 1.5.0');
  assert.deepEqual(fs.readdirSync(exports), [`notes-data-before-update${EXT}`], 'one file only');
});

test('the exports folder changed: the save moves there, the previous file is removed', (t) => {
  const { store, exports, other } = folders(t);
  const first = save(store, exports, 'data before 1.4.0', '1.4.0');
  const second = save(store, other, 'data before 1.5.0', '1.5.0');
  assert.equal(path.dirname(second), other);
  assert.equal(fs.existsSync(first), false, 'the previous one is gone');
  assert.equal(readUpdateDataSave(store)?.path, second);
});

test("a file of that name that is not this app's own save is never written over", (t) => {
  const { store, exports } = folders(t);
  // Another app of the same name saved here first (its own store names it).
  const theirs = path.join(exports, `notes-data-before-update${EXT}`);
  fs.writeFileSync(theirs, 'another app');
  const mine = save(store, exports, 'my data', '1.4.0');
  assert.equal(mine, path.join(exports, `notes-data-before-update-2${EXT}`));
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'another app');
  // This app's next save replaces its OWN file, still not theirs.
  assert.equal(save(store, exports, 'my newer data', '1.5.0'), mine);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'my newer data');
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'another app');
});

test('a previous save the user moved or deleted: the new one is just written', (t) => {
  const { store, exports } = folders(t);
  const first = save(store, exports, 'data before 1.4.0', '1.4.0');
  fs.rmSync(first);
  const second = save(store, exports, 'data before 1.5.0', '1.5.0');
  assert.equal(second, first);
  assert.equal(fs.readFileSync(second, 'utf8'), 'data before 1.5.0');
});

test('a save that fails before it is placed leaves the previous one as it was', (t) => {
  const { store, exports } = folders(t);
  const first = save(store, exports, 'data before 1.4.0', '1.4.0');
  // The new file was never written: placing it throws, nothing else changed.
  assert.throws(() =>
    placeUpdateDataSave(store, path.join(exports, 'missing.part'), first, '1.5.0'),
  );
  assert.equal(fs.readFileSync(first, 'utf8'), 'data before 1.4.0');
  assert.equal(readUpdateDataSave(store)?.version, '1.4.0');
});
