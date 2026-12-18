// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// A copy's data lives in its core-owned store, outside the app folder the
// caged agent reads and writes (app-data-dir.ts): the adoption at launch (the
// database copied through a snapshot and checked, the originals kept in a
// safety folder), nothing in the app folder ever taken as data once adopted
// (the agent could plant a database), links never followed, a failure leaving
// everything where it was, the safety copies' 30 days, and the app's Chromium
// storage following the data folder's new key.
//==============================================================================

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  adoptAppData,
  APP_DATA_DIRNAME,
  appDataDirOf,
  cleanDataBeforeMove,
  copyStorageKey,
  DATA_BEFORE_MOVE_DIRNAME,
  DATA_BEFORE_MOVE_KEEP_MS,
  isAppDataAdopted,
  moveCopyStorage,
  resolveAppDataDir,
  type SnapshotDb,
} from '../src/app-data-dir.ts';
import { test, fs, path, os, CAN_SYMLINK } from './helpers.ts';

type T = { after: (fn: () => void) => void };

/**
 * A copy: its app folder (the work tree) and its store.
 */
function setup(t: T): { root: string; appDir: string; storeDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-appdata-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'user-apps', 'main');
  const storeDir = path.join(root, 'store');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'tweakable.json'), '{"name":"App"}\n');
  return { root, appDir, storeDir };
}

function makeDb(file: string, notes: string[], wal = false): void {
  const db = new DatabaseSync(file);
  if (wal) db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)');
  db.exec('CREATE TABLE _migrations (id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO _migrations (id) VALUES (?)').run('20260101000000');
  for (const n of notes) db.prepare('INSERT INTO notes (title) VALUES (?)').run(n);
  db.close();
}

function notesIn(file: string): string[] {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare('SELECT title FROM notes ORDER BY id').all() as { title: string }[]).map(
      (r) => r.title,
    );
  } finally {
    db.close();
  }
}

/**
 * The unit stand-in for SQLite's backup: with no writer, a checkpointed file
 * copy is the same database.
 */
const snapshot: SnapshotDb = async (src, dest) => {
  const db = new DatabaseSync(src);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
};

const NOW = new Date(Date.UTC(2026, 11, 17, 15, 30, 45, 123));
const STAMP = '20261217-153045-123';

test('the data folder is <store>/data, and a copy is adopted once it exists', (t) => {
  const { appDir, storeDir } = setup(t);
  assert.equal(appDataDirOf(storeDir), path.join(storeDir, APP_DATA_DIRNAME));
  assert.equal(isAppDataAdopted(storeDir), false);
  assert.equal(resolveAppDataDir(appDir, storeDir), appDir);
  fs.mkdirSync(appDataDirOf(storeDir), { recursive: true });
  assert.equal(isAppDataAdopted(storeDir), true);
  assert.equal(resolveAppDataDir(appDir, storeDir), appDataDirOf(storeDir));
});

test('a FILE at the data folder name is not an adoption', (t) => {
  const { appDir, storeDir } = setup(t);
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(appDataDirOf(storeDir), 'not a folder');
  assert.equal(isAppDataAdopted(storeDir), false);
  assert.equal(resolveAppDataDir(appDir, storeDir), appDir);
});

test('adoption: the three data files go to the store, the originals to the safety folder', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['first', 'second']);
  fs.writeFileSync(path.join(appDir, 'app-prefs.json'), '{"theme":"dark"}\n');
  fs.writeFileSync(path.join(appDir, 'window-state.json'), '{"width":900}\n');

  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });

  const dataDir = appDataDirOf(storeDir);
  assert.equal(res.status, 'adopted');
  assert.equal(res.dataDir, dataDir);
  assert.deepEqual(res.files, ['data.db', 'app-prefs.json', 'window-state.json']);
  assert.equal(res.error, null);
  assert.deepEqual(notesIn(path.join(dataDir, 'data.db')), ['first', 'second']);
  assert.equal(fs.readFileSync(path.join(dataDir, 'app-prefs.json'), 'utf8'), '{"theme":"dark"}\n');
  assert.equal(fs.readFileSync(path.join(dataDir, 'window-state.json'), 'utf8'), '{"width":900}\n');
  // Nothing of the data is left where the agent reads.
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
  // The originals, kept.
  const safety = path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME, STAMP);
  assert.equal(res.setAsideDir, safety);
  assert.deepEqual(res.setAside, ['data.db', 'app-prefs.json', 'window-state.json']);
  assert.deepEqual(notesIn(path.join(safety, 'data.db')), ['first', 'second']);
  assert.deepEqual(res.leftBehind, []);
});

test('adoption of a WAL database: its rows come across', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['in the wal'], true);
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'adopted');
  assert.deepEqual(notesIn(path.join(res.dataDir, 'data.db')), ['in the wal']);
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
});

test("the database's -wal / -shm / -journal leave the app folder with it", async (t) => {
  const { appDir, storeDir } = setup(t);
  const file = path.join(appDir, 'data.db');
  makeDb(file, ['one']);
  // What a stopped app can leave behind.
  for (const s of ['-wal', '-shm', '-journal']) fs.writeFileSync(`${file}${s}`, '');
  const copyOnly: SnapshotDb = async (src, dest) => {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  };

  const res = await adoptAppData({ appDir, storeDir, snapshot: copyOnly, now: NOW });

  assert.equal(res.status, 'adopted');
  // The store's database is one self-contained file.
  assert.deepEqual(fs.readdirSync(res.dataDir), ['data.db']);
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
  assert.deepEqual(res.setAside, ['data.db', 'data.db-wal', 'data.db-shm', 'data.db-journal']);
  assert.ok(res.setAsideDir);
  assert.deepEqual(fs.readdirSync(res.setAsideDir).sort(), [
    'data.db',
    'data.db-journal',
    'data.db-shm',
    'data.db-wal',
  ]);
});

test('adoption with only app-prefs.json (an app that never made a database)', async (t) => {
  const { appDir, storeDir } = setup(t);
  fs.writeFileSync(path.join(appDir, 'app-prefs.json'), '{}\n');
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'adopted');
  assert.deepEqual(res.files, ['app-prefs.json']);
  assert.deepEqual(fs.readdirSync(res.dataDir), ['app-prefs.json']);
});

test('adoption with no data at all: an empty data folder, no safety folder', async (t) => {
  const { appDir, storeDir } = setup(t);
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'adopted');
  assert.deepEqual(res.files, []);
  assert.equal(res.setAsideDir, null);
  assert.deepEqual(fs.readdirSync(appDataDirOf(storeDir)), []);
  assert.equal(fs.existsSync(path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME)), false);
});

test('a second run changes nothing', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['kept']);
  await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'already');
  assert.equal(res.dataDir, appDataDirOf(storeDir));
  assert.deepEqual(res.setAside, []);
  assert.deepEqual(notesIn(path.join(res.dataDir, 'data.db')), ['kept']);
});

test('once adopted, a database found in the app folder is NEVER taken: the store wins', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['the real data']);
  await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  // An older Kit ran the copy (a fresh database), or the agent planted one.
  makeDb(path.join(appDir, 'data.db'), ['planted']);
  fs.writeFileSync(path.join(appDir, 'app-prefs.json'), '{"planted":true}\n');
  const later = new Date(NOW.getTime() + 60_000);

  const res = await adoptAppData({ appDir, storeDir, snapshot, now: later });

  assert.equal(res.status, 'set-aside');
  assert.deepEqual(res.setAside, ['data.db', 'app-prefs.json']);
  assert.deepEqual(notesIn(path.join(res.dataDir, 'data.db')), ['the real data']);
  assert.equal(fs.existsSync(path.join(res.dataDir, 'app-prefs.json')), false);
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
  assert.ok(res.setAsideDir);
  assert.deepEqual(notesIn(path.join(res.setAsideDir, 'data.db')), ['planted']);
});

test('adopted with an EMPTY store: a planted database still does not become the data', async (t) => {
  const { appDir, storeDir } = setup(t);
  await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  makeDb(path.join(appDir, 'data.db'), ['planted']);
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'set-aside');
  assert.deepEqual(fs.readdirSync(res.dataDir), []);
});

test('a snapshot that fails leaves the old layout untouched', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['still here']);
  fs.writeFileSync(path.join(appDir, 'app-prefs.json'), '{}\n');
  const failing: SnapshotDb = async () => {
    throw new Error('disk full');
  };

  const res = await adoptAppData({ appDir, storeDir, snapshot: failing, now: NOW });

  assert.equal(res.status, 'failed');
  assert.equal(res.dataDir, appDir);
  assert.match(res.error ?? '', /disk full/);
  assert.equal(isAppDataAdopted(storeDir), false);
  assert.deepEqual(notesIn(path.join(appDir, 'data.db')), ['still here']);
  assert.ok(fs.existsSync(path.join(appDir, 'app-prefs.json')));
  // No staging folder left in the store.
  assert.deepEqual(fs.readdirSync(storeDir), []);
});

test('a snapshot that lost rows is refused', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['one', 'two']);
  const lossy: SnapshotDb = async (_src, dest) => {
    makeDb(dest, ['one']);
  };
  const res = await adoptAppData({ appDir, storeDir, snapshot: lossy, now: NOW });
  assert.equal(res.status, 'failed');
  assert.match(res.error ?? '', /same rows \(notes\)/);
  assert.deepEqual(notesIn(path.join(appDir, 'data.db')), ['one', 'two']);
});

test('a snapshot with other tables is refused', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['one']);
  const other: SnapshotDb = async (_src, dest) => {
    const db = new DatabaseSync(dest);
    db.exec('CREATE TABLE something_else (id INTEGER)');
    db.close();
  };
  const res = await adoptAppData({ appDir, storeDir, snapshot: other, now: NOW });
  assert.equal(res.status, 'failed');
  assert.match(res.error ?? '', /same tables/);
});

test('a snapshot that is not a database is refused', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['one']);
  const garbage: SnapshotDb = async (_src, dest) => {
    fs.writeFileSync(dest, 'not a database at all, not a database at all');
  };
  const res = await adoptAppData({ appDir, storeDir, snapshot: garbage, now: NOW });
  assert.equal(res.status, 'failed');
  assert.match(res.error ?? '', /not usable/);
  assert.equal(isAppDataAdopted(storeDir), false);
});

test('the staging folder of a run that stopped before its rename is cleaned', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['one']);
  const leftover = path.join(storeDir, `${APP_DATA_DIRNAME}.new.abcdef123456`);
  fs.mkdirSync(leftover, { recursive: true });
  fs.writeFileSync(path.join(leftover, 'data.db'), 'half a copy');

  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });

  assert.equal(res.status, 'adopted');
  assert.equal(fs.existsSync(leftover), false);
  assert.deepEqual(notesIn(path.join(res.dataDir, 'data.db')), ['one']);
});

test('a run that stopped after the rename: the originals leave at the next launch', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['moved']);
  // The state right after the rename: the store holds the data, the app folder
  // still has the original.
  fs.mkdirSync(appDataDirOf(storeDir), { recursive: true });
  fs.copyFileSync(path.join(appDir, 'data.db'), path.join(appDataDirOf(storeDir), 'data.db'));

  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });

  assert.equal(res.status, 'set-aside');
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
  assert.deepEqual(notesIn(path.join(res.dataDir, 'data.db')), ['moved']);
});

test('a link named data.db is removed as a link, never followed or adopted', async (t) => {
  if (!CAN_SYMLINK) return t.skip('symlinks are not available here');
  const { root, appDir, storeDir } = setup(t);
  const secret = path.join(root, 'secret.db');
  makeDb(secret, ['a secret outside the cage']);
  fs.symlinkSync(secret, path.join(appDir, 'data.db'));
  fs.symlinkSync(secret, path.join(appDir, 'app-prefs.json'));

  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });

  assert.equal(res.status, 'adopted');
  assert.deepEqual(res.files, []);
  assert.deepEqual(fs.readdirSync(res.dataDir), []);
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
  // The link's target is untouched, and nothing of it was copied.
  assert.deepEqual(notesIn(secret), ['a secret outside the cage']);
  assert.equal(res.setAsideDir, null);
});

test('a folder named data.db is left alone', async (t) => {
  const { appDir, storeDir } = setup(t);
  fs.mkdirSync(path.join(appDir, 'data.db'));
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'adopted');
  assert.deepEqual(res.files, []);
  assert.ok(fs.statSync(path.join(appDir, 'data.db')).isDirectory());
});

test('something that is not a folder at the data folder name: failed, nothing moved', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['one']);
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(appDataDirOf(storeDir), 'in the way');
  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });
  assert.equal(res.status, 'failed');
  assert.equal(res.dataDir, appDir);
  assert.deepEqual(notesIn(path.join(appDir, 'data.db')), ['one']);
});

test('an original that cannot be taken out is reported, and leaves at a later launch', async (t) => {
  const { appDir, storeDir } = setup(t);
  makeDb(path.join(appDir, 'data.db'), ['one']);
  // The safety folder's stamp name is taken by a file: the safety copy fails.
  fs.mkdirSync(path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME), { recursive: true });
  fs.writeFileSync(path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME, STAMP), 'in the way');

  const res = await adoptAppData({ appDir, storeDir, snapshot, now: NOW });

  // Adopted all the same: the store's copy was checked before.
  assert.equal(res.status, 'adopted');
  assert.deepEqual(res.leftBehind, ['data.db']);
  assert.ok(fs.existsSync(path.join(appDir, 'data.db')));
  // A file never loses its only copy: it stays until a safety copy works.
  const later = new Date(NOW.getTime() + 1000);
  const again = await adoptAppData({ appDir, storeDir, snapshot, now: later });
  assert.equal(again.status, 'set-aside');
  assert.deepEqual(fs.readdirSync(appDir), ['tweakable.json']);
});

test('the safety copies are removed after 30 days, not before', (t) => {
  const { storeDir } = setup(t);
  const root = path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME);
  fs.mkdirSync(path.join(root, STAMP), { recursive: true });
  fs.writeFileSync(path.join(root, STAMP, 'data.db'), 'x');
  fs.mkdirSync(path.join(root, 'not-ours'));

  const day29 = new Date(NOW.getTime() + DATA_BEFORE_MOVE_KEEP_MS - 1000);
  assert.deepEqual(cleanDataBeforeMove(storeDir, day29), []);
  assert.ok(fs.existsSync(path.join(root, STAMP)));

  const day30 = new Date(NOW.getTime() + DATA_BEFORE_MOVE_KEEP_MS);
  assert.deepEqual(cleanDataBeforeMove(storeDir, day30), [STAMP]);
  assert.equal(fs.existsSync(path.join(root, STAMP)), false);
  // A folder this module did not name is never removed.
  assert.ok(fs.existsSync(path.join(root, 'not-ours')));
});

test('the emptied safety root is removed; a store without one is fine', (t) => {
  const { storeDir } = setup(t);
  assert.deepEqual(cleanDataBeforeMove(storeDir, NOW), []);
  const root = path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME);
  fs.mkdirSync(path.join(root, STAMP), { recursive: true });
  cleanDataBeforeMove(storeDir, new Date(NOW.getTime() + DATA_BEFORE_MOVE_KEEP_MS));
  assert.equal(fs.existsSync(root), false);
});

test('the copy storage key is the one the starters compute', () => {
  // electron/main.cjs: sha1(DATA_DIR) in hex, the first 12 characters.
  assert.equal(copyStorageKey('/home/u/apps/main'), '3ebddc2eebad');
  assert.notEqual(copyStorageKey('/a'), copyStorageKey('/b'));
});

test("the app's Chromium storage follows the data folder's new key, once", (t) => {
  const { root } = setup(t);
  const copies = path.join(root, 'App', 'copies');
  const oldDir = '/old/app/folder';
  const newDir = '/store/data';
  const from = path.join(copies, copyStorageKey(oldDir));
  const to = path.join(copies, copyStorageKey(newDir));
  fs.mkdirSync(path.join(from, 'Local Storage'), { recursive: true });

  assert.equal(moveCopyStorage(copies, oldDir, newDir), 'moved');
  assert.ok(fs.existsSync(path.join(to, 'Local Storage')));
  assert.equal(fs.existsSync(from), false);
  // Nothing left to move.
  assert.equal(moveCopyStorage(copies, oldDir, newDir), 'none');
});

test('a storage already at the new key is never replaced', (t) => {
  const { root } = setup(t);
  const copies = path.join(root, 'App', 'copies');
  const from = path.join(copies, copyStorageKey('/old'));
  const to = path.join(copies, copyStorageKey('/new'));
  fs.mkdirSync(from, { recursive: true });
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(to, 'current'), '1');
  assert.equal(moveCopyStorage(copies, '/old', '/new'), 'kept');
  assert.ok(fs.existsSync(path.join(to, 'current')));
  assert.ok(fs.existsSync(from));
});

test('the same data folder, or no storage yet: nothing to do', (t) => {
  const { root } = setup(t);
  const copies = path.join(root, 'App', 'copies');
  assert.equal(moveCopyStorage(copies, '/same', '/same'), 'none');
  assert.equal(moveCopyStorage(copies, '/old', '/new'), 'none');
});
