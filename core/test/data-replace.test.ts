// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Replace restores the data too (data-replace.ts): the file's data checked,
// staged in the copy's core-owned store, then swapped into the copy folder -
// the database's stale -wal / -shm never replayed onto the new file, a file
// without app-prefs.json removing the copy's, never writing through a link the
// caged agent planted, window-state.json untouched.
//==============================================================================

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  clearPendingData,
  dataDbProblem,
  dataFilesIn,
  fileDataProblem,
  PENDING_DATA_INFO,
  pendingDataDir,
  readPendingData,
  stagePendingData,
  swapInPendingData,
} from '../src/data-replace.ts';
import { test, fs, path, os, CAN_SYMLINK } from './helpers.ts';
import { translator } from '../src/i18n.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-datareplace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDb(file: string, note: string): void {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO notes (title) VALUES (?)').run(note);
  db.close();
}

function noteIn(file: string): string {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare('SELECT title FROM notes').get() as { title: string }).title;
  } finally {
    db.close();
  }
}

/**
 * An extracted payload's app/ source "with my data", a copy folder with its own
 * data, and its store.
 */
function setup(t: { after: (fn: () => void) => void }, filePrefs = true) {
  const root = tmpDir(t);
  const source = path.join(root, 'payload-app');
  const copy = path.join(root, 'copy');
  const store = path.join(root, 'store');
  fs.mkdirSync(source);
  fs.mkdirSync(copy);
  makeDb(path.join(source, 'data.db'), 'from the file');
  if (filePrefs) fs.writeFileSync(path.join(source, 'app-prefs.json'), '{"theme":"dark"}\n');
  makeDb(path.join(copy, 'data.db'), 'current');
  fs.writeFileSync(path.join(copy, 'data.db-wal'), 'stale wal');
  fs.writeFileSync(path.join(copy, 'data.db-shm'), 'stale shm');
  fs.writeFileSync(path.join(copy, 'app-prefs.json'), '{"theme":"light"}\n');
  fs.writeFileSync(path.join(copy, 'window-state.json'), '{"x":1}');
  return { root, source, copy, store };
}

const INFO = {
  savedAt: '2026-10-31T12:00:00.000Z',
  safetyExport: '/exports/app-data-before-restore.twk',
};

test('dataFilesIn / dataDbProblem / fileDataProblem: what a file carries, and whether it is usable', (t) => {
  const { root, source } = setup(t);
  assert.deepEqual(dataFilesIn(source), ['data.db', 'app-prefs.json']);
  assert.equal(dataDbProblem(path.join(source, 'data.db'), translator('en')), null);
  assert.equal(fileDataProblem(source, translator('en')), null);

  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  assert.deepEqual(dataFilesIn(empty), []);
  assert.match(fileDataProblem(empty, translator('en'))!, /no data/);

  fs.writeFileSync(path.join(source, 'data.db'), 'not a database at all, just text');
  assert.match(
    dataDbProblem(path.join(source, 'data.db'), translator('en'))!,
    /cannot be read|integrity/,
  );
  assert.match(fileDataProblem(source, translator('en'))!, /cannot be used/);

  const prefsOnly = path.join(root, 'prefs-only');
  fs.mkdirSync(prefsOnly);
  fs.writeFileSync(path.join(prefsOnly, 'app-prefs.json'), '{oops');
  assert.match(fileDataProblem(prefsOnly, translator('en'))!, /app-prefs\.json/);
  // In the user's language: the "Data not replaced" dialog shows it.
  assert.equal(fileDataProblem(empty, translator('es')), 'el archivo no contiene datos');
  assert.match(
    fileDataProblem(source, translator('de'))!,
    /^die Daten der Datei sind nicht verwendbar: die Datenbank/,
  );
});

test('stage then swap: the file data replaces the copy data, stale sidecars go, window state stays', (t) => {
  const { source, copy, store } = setup(t);
  const staged = stagePendingData(store, source, INFO);
  assert.deepEqual(staged, { ...INFO, files: ['data.db', 'app-prefs.json'] });
  assert.deepEqual(readPendingData(store), staged);
  assert.equal(
    noteIn(path.join(copy, 'data.db')),
    'current',
    'staging touches nothing in the copy',
  );

  const res = swapInPendingData(store, copy);
  assert.deepEqual(res, { replaced: ['data.db', 'app-prefs.json'], removed: [], info: staged });
  assert.equal(noteIn(path.join(copy, 'data.db')), 'from the file');
  assert.equal(fs.readFileSync(path.join(copy, 'app-prefs.json'), 'utf8'), '{"theme":"dark"}\n');
  assert.equal(fs.existsSync(path.join(copy, 'data.db-wal')), false);
  assert.equal(fs.existsSync(path.join(copy, 'data.db-shm')), false);
  assert.equal(fs.readFileSync(path.join(copy, 'window-state.json'), 'utf8'), '{"x":1}');
  assert.equal(fs.existsSync(pendingDataDir(store)), false, 'staging cleared');
  assert.deepEqual(
    fs.readdirSync(copy).filter((n) => n.includes('.restore-')),
    [],
    'no temp file left',
  );
  assert.equal(swapInPendingData(store, copy), null, 'nothing staged any more');
});

test("a file without app-prefs.json removes the copy's (a faithful replace)", (t) => {
  const { source, copy, store } = setup(t, false);
  stagePendingData(store, source, INFO);
  const res = swapInPendingData(store, copy);
  assert.deepEqual(res?.replaced, ['data.db']);
  assert.deepEqual(res?.removed, ['app-prefs.json']);
  assert.equal(fs.existsSync(path.join(copy, 'app-prefs.json')), false);
});

test('a broken file is never staged, and a new staging replaces the previous one', (t) => {
  const { root, source, store } = setup(t);
  stagePendingData(store, source, INFO);
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  makeDb(path.join(other, 'data.db'), 'other');
  stagePendingData(store, other, { savedAt: null, safetyExport: null });
  assert.deepEqual(fs.readdirSync(pendingDataDir(store)).sort(), ['data.db', PENDING_DATA_INFO]);

  fs.writeFileSync(path.join(source, 'data.db'), 'garbage');
  clearPendingData(store);
  assert.throws(() => stagePendingData(store, source, INFO), /cannot be used/);
  assert.equal(fs.existsSync(pendingDataDir(store)), false);
});

test('an incomplete staging (no info file) is never swapped in', (t) => {
  const { source, copy, store } = setup(t);
  stagePendingData(store, source, INFO);
  fs.rmSync(path.join(pendingDataDir(store), PENDING_DATA_INFO));
  assert.equal(swapInPendingData(store, copy), null);
  assert.equal(noteIn(path.join(copy, 'data.db')), 'current');
  assert.equal(fs.existsSync(pendingDataDir(store)), false);
});

test('a staged file that went missing fails the swap and keeps the current data', (t) => {
  const { source, copy, store } = setup(t);
  stagePendingData(store, source, INFO);
  fs.rmSync(path.join(pendingDataDir(store), 'data.db'));
  assert.throws(() => swapInPendingData(store, copy), /incomplete/);
  assert.equal(noteIn(path.join(copy, 'data.db')), 'current');
});

test(
  'a data.db planted as a link is replaced, never written through',
  { skip: !CAN_SYMLINK },
  (t) => {
    const { root, source, copy, store } = setup(t);
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'must stay');
    fs.rmSync(path.join(copy, 'data.db'));
    fs.symlinkSync(outside, path.join(copy, 'data.db'));
    stagePendingData(store, source, INFO);
    swapInPendingData(store, copy);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'must stay');
    assert.equal(fs.lstatSync(path.join(copy, 'data.db')).isSymbolicLink(), false);
    assert.equal(noteIn(path.join(copy, 'data.db')), 'from the file');
  },
);
