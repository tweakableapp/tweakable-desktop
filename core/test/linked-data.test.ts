// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// "Commit the data too" (linked-data.ts): the folder's tweakable-data/ follows
// the option - written from a snapshot when the data changed (or forced), left
// alone when it did not, removed when the option is off; nothing for an app
// without data.db; the size guard. Real SQLite (node:sqlite) over temp folders;
// the "snapshot" is a plain file copy here (the Core uses the backup API).
//==============================================================================

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readDataDumpMeta, restoreDataDump } from '../src/data-dump.ts';
import { translator } from '../src/i18n.ts';
import {
  clearPendingData,
  pendingDataDir,
  readPendingData,
  stagePendingData,
  swapInPendingData,
} from '../src/data-replace.ts';
import {
  localDataInfo,
  planDataImport,
  readFolderData,
  stageFolderData,
  DATA_MAX_FILE_BYTES,
  DATA_MAX_TOTAL_BYTES,
  DATA_WARN_FILE_BYTES,
  DATA_WARN_TOTAL_BYTES,
  dataDumpDirOf,
  dataFingerprint,
  dataSizeCheck,
  dataSizeVerdict,
  linkedDataPending,
  syncLinkedData,
} from '../src/linked-data.ts';
import { test, fs, path, os } from './helpers.ts';

const en = translator('en');

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linkeddata-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The app folder (its manifest) and, apart from it, the copy's data folder
  // (app-data-dir.ts): the data is never looked for in the app folder.
  const appDir = path.join(root, 'app');
  const dataDir = path.join(root, 'store', 'data');
  const folder = path.join(root, 'linked');
  fs.mkdirSync(appDir);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(folder);
  return { root, appDir, dataDir, folder };
}

function write(dataDir: string, title: string): void {
  const db = new DatabaseSync(path.join(dataDir, 'data.db'));
  db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO notes (title) VALUES (?)').run(title);
  db.close();
}

let snapshots = 0;
const copySnapshot = async (dbPath: string): Promise<string | null> => {
  snapshots++;
  const dest = path.join(os.tmpdir(), `tw-linkeddata-snap-${process.pid}-${snapshots}.db`);
  fs.copyFileSync(dbPath, dest);
  return dest;
};
const INFO = { appVersion: '1.2.3', appliedCommit: 'abc', machine: 'box' };

test('on: written, then left alone until the data changes; forced always writes', async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  write(dataDir, 'first');
  fs.writeFileSync(path.join(dataDir, 'app-prefs.json'), '{"theme":"dark"}');
  const base = { appDir, dataDir, folder, enabled: true, snapshot: copySnapshot, info: INFO };

  const r1 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: null,
    knownHash: null,
  });
  assert.equal(r1.action, 'written');
  assert.equal(r1.fingerprint, dataFingerprint(appDir, dataDir));
  const out = dataDumpDirOf(folder);
  const meta = readDataDumpMeta(out, en);
  assert.equal(meta.appVersion, '1.2.3');
  assert.equal(meta.machine, 'box');
  assert.equal(meta.appPrefs, true);
  assert.ok(r1.sizes && r1.sizes.total > 0 && r1.sizes.largest);
  assert.ok(
    fs.readFileSync(path.join(out, '.gitattributes'), 'utf8').includes('* -text merge=binary'),
  );
  assert.deepEqual(
    fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`tw-linkeddata-snap-${process.pid}-`)),
    [],
    'the snapshot is deleted',
  );

  const known = (r: { meta?: { hash: string } }) => r.meta!.hash;
  const r2 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r1.fingerprint!,
    knownHash: known(r1),
  });
  assert.equal(r2.action, 'unchanged');

  write(dataDir, 'second');
  const r3 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r1.fingerprint!,
    knownHash: known(r1),
  });
  assert.equal(r3.action, 'written');
  const restored = path.join(appDir, '..', 'restored.db');
  await restoreDataDump(out, restored, en);
  const db = new DatabaseSync(restored, { readOnly: true });
  assert.equal((db.prepare('SELECT count(*) AS n FROM notes').get() as { n: number }).n, 2);
  db.close();

  const r4 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r3.fingerprint!,
    knownHash: known(r3),
    force: true,
  });
  assert.equal(r4.action, 'written', '"Write data now" always writes');

  // The dump went missing from the folder (deleted by hand, another branch):
  // written again.
  fs.rmSync(out, { recursive: true });
  const r5 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r4.fingerprint!,
    knownHash: known(r4),
  });
  assert.equal(r5.action, 'written');

  // Another computer's data arrives with a pull (a hash this app never wrote):
  // never overwritten automatically, even when this app's data changed - Import
  // asks first; "Write data now" (forced) overwrites on purpose.
  const theirs = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
  fs.writeFileSync(
    path.join(out, 'meta.json'),
    JSON.stringify({ ...theirs, hash: 'sha256:theirs' }),
  );
  write(dataDir, 'third');
  const r6 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r5.fingerprint!,
    knownHash: known(r5),
  });
  assert.equal(r6.action, 'foreign');
  assert.equal(readDataDumpMeta(out, en).hash, 'sha256:theirs');
  const r7 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r5.fingerprint!,
    knownHash: known(r5),
    force: true,
  });
  assert.equal(r7.action, 'written');
});

test('off: tweakable-data/ is removed (once), nothing is written', async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  write(dataDir, 'x');
  await syncLinkedData({
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: true,
    lastFingerprint: null,
    knownHash: null,
    snapshot: copySnapshot,
    info: INFO,
  });
  const off = {
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: false,
    lastFingerprint: null,
    knownHash: null,
    snapshot: copySnapshot,
    info: INFO,
  };
  assert.equal((await syncLinkedData(off)).action, 'removed');
  assert.equal(fs.existsSync(dataDumpDirOf(folder)), false);
  assert.equal((await syncLinkedData(off)).action, 'none');
});

test('an app without data.db: nothing is written (SQLite is never forced)', async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  fs.writeFileSync(path.join(dataDir, 'app-prefs.json'), '{}');
  const r = await syncLinkedData({
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: true,
    lastFingerprint: null,
    knownHash: null,
    snapshot: copySnapshot,
    info: INFO,
  });
  assert.equal(r.action, 'no-db');
  assert.equal(fs.existsSync(dataDumpDirOf(folder)), false);
});

test('a failed dump (a virtual table) throws and leaves the previous data as it was', async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  write(dataDir, 'x');
  const base = { appDir, dataDir, folder, enabled: true, snapshot: copySnapshot, info: INFO };
  const first = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: null,
    knownHash: null,
  });
  const before = fs.readFileSync(path.join(dataDumpDirOf(folder), 'meta.json'), 'utf8');
  const db = new DatabaseSync(path.join(dataDir, 'data.db'));
  db.exec('CREATE VIRTUAL TABLE search USING fts5(body)');
  db.close();
  await assert.rejects(
    syncLinkedData({
      context: en,
      ...base,
      lastFingerprint: null,
      knownHash: first.meta!.hash,
    }),
    {
      code: 'virtual-table',
    },
  );
  assert.equal(fs.readFileSync(path.join(dataDumpDirOf(folder), 'meta.json'), 'utf8'), before);
});

test("the manifest's dataDump.skipTables: left out of the dump, and a changed list means a new dump", async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  write(dataDir, 'first');
  const db = new DatabaseSync(path.join(dataDir, 'data.db'));
  db.exec(
    "CREATE TABLE messages (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO messages (body) VALUES ('mail')",
  );
  db.close();
  const manifest = (skip?: unknown) =>
    fs.writeFileSync(
      path.join(appDir, 'tweakable.json'),
      JSON.stringify({
        name: 'Mail',
        ...(skip === undefined ? {} : { dataDump: { skipTables: skip } }),
      }),
    );
  manifest();
  const plain = dataFingerprint(appDir, dataDir);
  manifest(['messages', 'no_such_table']);
  const withSkip = dataFingerprint(appDir, dataDir);
  assert.notEqual(withSkip, plain, 'the list is part of the fingerprint');
  assert.ok(withSkip.startsWith(plain), 'an app without the list keeps its fingerprint as before');

  const base = {
    appDir,
    dataDir,
    folder,
    enabled: true,
    snapshot: copySnapshot,
    info: INFO,
    knownHash: null,
  };
  const r1 = await syncLinkedData({ context: en, ...base, lastFingerprint: null });
  assert.equal(r1.action, 'written');
  const meta = readDataDumpMeta(dataDumpDirOf(folder), en);
  assert.deepEqual(
    meta.tables.find((x) => x.name === 'messages'),
    { name: 'messages', rows: 0, parts: 1, skipped: true },
  );
  assert.equal(meta.tables.find((x) => x.name === 'notes')?.rows, 1);
  // Same data, same list: unchanged. The list dropped: the fingerprint differs,
  // so the next sync writes again.
  const r2 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r1.fingerprint ?? null,
    knownHash: meta.hash,
  });
  assert.equal(r2.action, 'unchanged');
  manifest([42, '', 'messages', 'MESSAGES']); // malformed entries are dropped: the same list
  assert.equal(dataFingerprint(appDir, dataDir), withSkip.replace(',"no_such_table"', ''));
  manifest();
  const r3 = await syncLinkedData({
    context: en,
    ...base,
    lastFingerprint: r1.fingerprint ?? null,
    knownHash: meta.hash,
  });
  assert.equal(r3.action, 'written');
  assert.equal(
    readDataDumpMeta(dataDumpDirOf(folder), en).tables.find((x) => x.name === 'messages')?.rows,
    1,
  );
});

test('dataFingerprint: changes with data.db, its WAL and app-prefs.json, not with window state', (t) => {
  const { appDir, dataDir } = setup(t);
  const a = dataFingerprint(appDir, dataDir);
  fs.writeFileSync(path.join(dataDir, 'window-state.json'), '{}');
  assert.equal(dataFingerprint(appDir, dataDir), a);
  fs.writeFileSync(path.join(dataDir, 'app-prefs.json'), '{}');
  const b = dataFingerprint(appDir, dataDir);
  assert.notEqual(b, a);
  fs.writeFileSync(path.join(dataDir, 'data.db-wal'), 'x');
  assert.notEqual(dataFingerprint(appDir, dataDir), b);
});

test('linkedDataPending: on when the data changed since the write (or never written), never writes', async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  const out = dataDumpDirOf(folder);
  const ask = (rec: { lastFingerprint: string | null; knownHash: string | null }, enabled = true) =>
    linkedDataPending({ appDir, dataDir, folder, enabled, ...rec });
  const none = { lastFingerprint: null, knownHash: null };

  assert.equal(ask(none), false, 'no data.db: nothing to write');
  write(dataDir, 'first');
  assert.equal(ask(none, false), false, 'option off');
  assert.equal(ask(none), true, 'never written');
  assert.equal(fs.existsSync(out), false, 'the check writes nothing');

  const r = await syncLinkedData({
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: true,
    snapshot: copySnapshot,
    info: INFO,
    ...none,
  });
  const rec = { lastFingerprint: r.fingerprint!, knownHash: r.meta!.hash };
  assert.equal(ask(rec), false, 'just written: nothing new');

  write(dataDir, 'second'); // the app (or a migration after an Apply) changed the data
  assert.equal(ask(rec), true, 'changed since the write');
  assert.equal(readDataDumpMeta(out, en).hash, rec.knownHash, 'the folder data is left as it was');

  assert.equal(
    ask({ ...rec, knownHash: 'another-computer' }),
    false,
    "foreign folder data: Import offers it, the commit offer doesn't",
  );
  fs.writeFileSync(path.join(out, 'meta.json'), '{broken');
  assert.equal(ask(rec), false, 'unreadable folder data: left to Import');
});

test('dataSizeCheck: per file, warn above 50 MB and refuse above 100 MB', () => {
  // A file checked on its own (a total of 0 keeps the total limit out of it).
  const file = (bytes: number) => dataSizeVerdict({ total: 0, largest: { file: 'f', bytes } });
  assert.equal(dataSizeVerdict(null), 'ok');
  assert.deepEqual(dataSizeCheck(null), { verdict: 'ok', limit: null });
  assert.equal(file(DATA_WARN_FILE_BYTES), 'ok');
  assert.equal(file(DATA_WARN_FILE_BYTES + 1), 'warn');
  assert.equal(file(DATA_MAX_FILE_BYTES), 'warn');
  assert.equal(file(DATA_MAX_FILE_BYTES + 1), 'refuse');
});

test('dataSizeCheck: in total, warn above 10 MB and refuse above 100 MB, whatever the file sizes', () => {
  // Many parts, each well under the per-file limits (how 270 MB of mail went
  // through before).
  const total = (bytes: number) =>
    dataSizeCheck({ total: bytes, largest: { file: 'messages.3.sql', bytes: 1024 } });
  assert.deepEqual(total(DATA_WARN_TOTAL_BYTES), { verdict: 'ok', limit: null });
  assert.deepEqual(total(DATA_WARN_TOTAL_BYTES + 1), { verdict: 'warn', limit: 'total' });
  assert.deepEqual(total(DATA_MAX_TOTAL_BYTES), { verdict: 'warn', limit: 'total' });
  assert.deepEqual(total(DATA_MAX_TOTAL_BYTES + 1), { verdict: 'refuse', limit: 'total' });
  assert.deepEqual(total(270 * 1024 * 1024), { verdict: 'refuse', limit: 'total' });
  // The stronger verdict wins; on a tie, the file limit is the one named.
  const both = (fileBytes: number, totalBytes: number) =>
    dataSizeCheck({ total: totalBytes, largest: { file: 'f', bytes: fileBytes } });
  assert.deepEqual(both(DATA_WARN_FILE_BYTES + 1, DATA_MAX_TOTAL_BYTES + 1), {
    verdict: 'refuse',
    limit: 'total',
  });
  assert.deepEqual(both(DATA_MAX_FILE_BYTES + 1, DATA_MAX_FILE_BYTES + 1), {
    verdict: 'refuse',
    limit: 'file',
  });
  assert.deepEqual(both(DATA_WARN_FILE_BYTES + 1, DATA_WARN_FILE_BYTES + 1), {
    verdict: 'warn',
    limit: 'file',
  });
});

// ---------- the way back: Import ----------

function migrated(dataDir: string, ids: [number, number][]): void {
  const db = new DatabaseSync(path.join(dataDir, 'data.db'));
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)',
  );
  for (const [id, at] of ids)
    db.prepare('INSERT INTO _migrations VALUES (?, ?, ?)').run(id, `m${id}`, at);
  db.close();
}

test('readFolderData: none, a readable one, a newer format, a broken one', async (t) => {
  const { appDir, dataDir, folder } = setup(t);
  assert.equal(readFolderData(folder, en), null);
  write(dataDir, 'x');
  const r = await syncLinkedData({
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: true,
    lastFingerprint: null,
    knownHash: null,
    snapshot: copySnapshot,
    info: INFO,
  });
  const ok = readFolderData(folder, en);
  assert.ok(ok?.ok && ok.meta.hash === r.meta!.hash);
  const metaFile = path.join(dataDumpDirOf(folder), 'meta.json');
  fs.writeFileSync(metaFile, JSON.stringify({ ...r.meta, format: 99 }));
  const problemOf = () => {
    const fd = readFolderData(folder, en);
    return fd && !fd.ok ? fd.problem : null;
  };
  assert.equal(problemOf(), 'newer-format');
  fs.writeFileSync(metaFile, '{oops');
  assert.equal(problemOf(), 'unreadable');
});

test("localDataInfo: no data.db; the starters' _migrations; a database without them", (t) => {
  const { dataDir } = setup(t);
  assert.deepEqual(localDataInfo(dataDir), {
    exists: false,
    lastMigrationId: null,
    createdAt: null,
  });
  write(dataDir, 'x');
  assert.deepEqual(localDataInfo(dataDir), {
    exists: true,
    lastMigrationId: null,
    createdAt: null,
  });
  migrated(dataDir, [
    [1, 1000],
    [3, 3000],
  ]);
  assert.deepEqual(localDataInfo(dataDir), { exists: true, lastMigrationId: 3, createdAt: 1000 });
});

test('planDataImport: differs / newer / the preselected answer', () => {
  const meta = { hash: 'h2', writtenAt: '2026-10-31T12:00:00.000Z', lastMigrationId: 5 };
  const saved = Date.parse(meta.writtenAt);
  const local = (over: Partial<Parameters<typeof planDataImport>[0]['local']> = {}) => ({
    exists: true,
    lastMigrationId: 5,
    createdAt: saved - 86_400_000,
    ...over,
  });
  const plan = (o: Partial<Parameters<typeof planDataImport>[0]> = {}) =>
    planDataImport({ meta, knownHash: 'h1', local: local(), codeIncoming: false, ...o });

  assert.equal(
    plan({ knownHash: 'h2' }).differs,
    false,
    'what this app last wrote / took / declined',
  );
  assert.equal(plan().differs, true);
  // A new computer: no data yet, or a database made after the folder's data was
  // saved -> Replace.
  assert.equal(
    plan({ local: local({ exists: false, lastMigrationId: null, createdAt: null }) }).suggested,
    'replace',
  );
  assert.equal(
    plan({ knownHash: null, local: local({ createdAt: saved + 60_000 }) }).suggested,
    'replace',
  );
  // Data here from before, or this app already dealt with folder data -> Keep.
  assert.equal(plan({ knownHash: null }).suggested, 'keep');
  assert.equal(plan({ local: local({ createdAt: saved + 60_000 }) }).suggested, 'keep');
  assert.equal(plan({ knownHash: null, local: local({ createdAt: null }) }).suggested, 'keep');
  // Newer than the code: only a data-only import, only when both migrations are
  // known.
  assert.equal(plan({ local: local({ lastMigrationId: 4 }) }).newer, true);
  assert.equal(plan({ local: local({ lastMigrationId: 4 }), codeIncoming: true }).newer, false);
  assert.equal(plan({ local: local({ lastMigrationId: null }) }).newer, false);
  assert.equal(plan({ meta: { ...meta, lastMigrationId: null } }).newer, false);
  assert.equal(plan().newer, false, 'the same migration');
});

test('stageFolderData: the folder data rebuilt, checked and staged apart from an update; then swapped in', async (t) => {
  const { root, appDir, dataDir, folder } = setup(t);
  write(dataDir, 'theirs');
  fs.writeFileSync(path.join(dataDir, 'app-prefs.json'), '{"theme":"dark"}');
  await syncLinkedData({
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: true,
    lastFingerprint: null,
    knownHash: null,
    snapshot: copySnapshot,
    info: INFO,
  });
  // This copy's own data, and an unrelated update staging that must survive.
  const copy = path.join(root, 'copy');
  fs.mkdirSync(copy);
  write(copy, 'mine');
  const store = path.join(root, 'store');
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  write(other, 'update');
  stagePendingData(store, other, { savedAt: null, safetyExport: null });

  const r = await stageFolderData(folder, store, en);
  assert.equal(r.hash, r.meta.hash);
  assert.deepEqual(r.staged.files, ['data.db', 'app-prefs.json']);
  assert.ok(readPendingData(store, 'import'));
  assert.ok(readPendingData(store, 'update'), 'the update staging is untouched');
  assert.notEqual(pendingDataDir(store, 'import'), pendingDataDir(store, 'update'));

  swapInPendingData(store, copy, 'import');
  const db = new DatabaseSync(path.join(copy, 'data.db'), { readOnly: true });
  assert.equal((db.prepare('SELECT title FROM notes').get() as { title: string }).title, 'theirs');
  db.close();
  assert.equal(fs.readFileSync(path.join(copy, 'app-prefs.json'), 'utf8'), '{"theme":"dark"}');
  assert.equal(readPendingData(store, 'import'), null);
  assert.ok(readPendingData(store, 'update'));
  clearPendingData(store);
});

test('stageFolderData: a tampered folder is refused and nothing is staged', async (t) => {
  const { root, appDir, dataDir, folder } = setup(t);
  write(dataDir, 'x');
  await syncLinkedData({
    context: en,
    appDir,
    dataDir,
    folder,
    enabled: true,
    lastFingerprint: null,
    knownHash: null,
    snapshot: copySnapshot,
    info: INFO,
  });
  fs.appendFileSync(
    path.join(dataDumpDirOf(folder), 'tables', 'notes.sql'),
    `INSERT INTO "notes"("id","title") VALUES(9,'x'); ATTACH '/tmp/x.db' AS x;\n`,
  );
  const store = path.join(root, 'store');
  await assert.rejects(stageFolderData(folder, store, en), { code: 'bad-file' });
  assert.equal(readPendingData(store, 'import'), null);
});
