// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The app-data text dump and its reverse (data-dump.ts): a database ->
// tweakable-data/ (schema.sql, one .sql per table, meta.json) -> a NEW
// database, compared value by value (storage class + exact value, rowids,
// AUTOINCREMENT counters, pragmas, schema), the same bytes on a second dump,
// and the loader's refusals of untrusted input. Real SQLite (node:sqlite) over
// temp folders.
//==============================================================================

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  DATA_DUMP_FORMAT,
  DataDumpError,
  hashDataDump,
  isValidDataLine,
  oneLineText,
  quoteIdent,
  readDataDumpMeta,
  restoreDataDump,
  schemaStatementProblem,
  tableFileBase,
  tableFiles,
  writeDataDump,
} from '../src/data-dump.ts';
import { test, fs, path, os, CAN_SYMLINK } from './helpers.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-datadump-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withDb(file: string, fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

/**
 * A notes-app-like database (the starters' `_migrations` + AUTOINCREMENT) plus
 * every hard case.
 */
function buildFixture(file: string): void {
  withDb(file, (db) => {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA user_version = 7;
      PRAGMA application_id = 1234;
      CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
      INSERT INTO _migrations VALUES (1, 'notes', 1730000000000), (2, 'tags', 1730000000001);
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        body TEXT,
        score REAL,
        big INTEGER,
        data BLOB,
        anything
      );
      CREATE TABLE note_tags (
        note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (note_id, tag)
      ) WITHOUT ROWID;
      CREATE INDEX idx_notes_title ON notes(title);
      CREATE UNIQUE INDEX idx_notes_big ON notes(big) WHERE big IS NOT NULL;
      CREATE VIEW note_titles AS SELECT id, title FROM notes;
      CREATE TABLE log (msg TEXT);
      CREATE TRIGGER notes_log AFTER INSERT ON notes BEGIN
        INSERT INTO log(msg) VALUES (CASE WHEN NEW.title = '' THEN 'empty' ELSE 'note' END);
      END;
      CREATE TABLE empty_table (a TEXT, b INTEGER);
      CREATE TABLE plain (v TEXT);
      CREATE TABLE shapes (w REAL, h REAL, area REAL GENERATED ALWAYS AS (w * h) STORED, half AS (w / 2));
      CREATE TABLE "odd ""name"".x/y" (k TEXT PRIMARY KEY, v);
      CREATE TABLE CON (v);
    `);
    const ins = db.prepare(
      'INSERT INTO notes (title, body, score, big, data, anything) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const allBytes = new Uint8Array(256).map((_, i) => i);
    ins.run('first', 'line 1\nline 2\r\nline 3\rend', 1 / 3, 9223372036854775807n, allBytes, 42);
    ins.run(
      'it\'s "quoted" 🎉 é',
      'tab\there',
      0.1,
      -9223372036854775808n,
      new Uint8Array(0),
      'text',
    );
    ins.run('nul', 'a\0b\0c', 1e300, 9007199254740993n, null, 1.5);
    ins.run('inf', null, Infinity, null, null, new Uint8Array([1, 2, 3]));
    ins.run('', "'||char(10)||' and ); ATTACH", -Infinity, 5, null, null);
    ins.run('deleted', null, null, null, null, null);
    db.exec("DELETE FROM notes WHERE title = 'deleted'"); // sqlite_sequence stays above MAX(id)
    db.exec(`
      INSERT INTO note_tags VALUES (1, 'b'), (1, 'a'), (2, 'z');
      INSERT INTO plain(rowid, v) VALUES (9, 'nine'), (1, 'one'), (5, 'five');
      INSERT INTO shapes(w, h) VALUES (2, 3), (0.5, 4);
      INSERT INTO "odd ""name"".x/y" VALUES ('k1', X'00'), ('k0', NULL);
      INSERT INTO CON VALUES ('reserved name');
    `);
  });
}

/**
 * Every table's content, exactly: storage class + value (text as hex, so a NUL
 * or a newline shows; the rest via quote(), exact for a REAL), with the rowid
 * of every rowid table.
 */
function contentOf(file: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  withDb(file, (db) => {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const cols = db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(name) as {
        name: string;
      }[];
      const wr = (db.prepare('SELECT wr FROM pragma_table_list(?)').get(name) as { wr: number }).wr;
      const exprs = cols.map(
        ({ name: c }) =>
          `typeof(${quoteIdent(c)})||':'||CASE typeof(${quoteIdent(c)}) WHEN 'text' THEN hex(${quoteIdent(c)}) ELSE quote(${quoteIdent(c)}) END`,
      );
      if (!wr) exprs.unshift(`'rowid='||rowid`);
      const rows = db
        .prepare(`SELECT ${exprs.join(`||' | '||`)} AS r FROM ${quoteIdent(name)}`)
        .all() as { r: string }[];
      out[name] = rows.map((r) => r.r).sort();
    }
  });
  return out;
}

function schemaOf(file: string): string[] {
  let rows: string[] = [];
  withDb(file, (db) => {
    rows = (
      db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema').all() as Record<
        string,
        unknown
      >[]
    )
      .map((r) => JSON.stringify(r))
      .sort();
  });
  return rows;
}

function pragmasOf(file: string): unknown[] {
  let v: unknown[] = [];
  withDb(file, (db) => {
    v = ['user_version', 'application_id', 'auto_vacuum'].map(
      (p) => Object.values(db.prepare(`SELECT * FROM pragma_${p}`).get() as object)[0],
    );
  });
  return v;
}

function readDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

async function dumpFixture(t: { after: (fn: () => void) => void }) {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  buildFixture(db);
  const out = path.join(dir, 'tweakable-data');
  const meta = await writeDataDump(db, out, {
    context: en,
    appVersion: '1.2.3',
    appliedCommit: 'abc123',
    machine: 'test-machine',
    now: new Date('2026-10-31T12:00:00Z'),
  });
  assert.ok(meta);
  return { dir, db, out, meta };
}

test('an app with no data.db: nothing is written, null is returned', async (t) => {
  const dir = tmpDir(t);
  const out = path.join(dir, 'tweakable-data');
  assert.equal(await writeDataDump(path.join(dir, 'data.db'), out, { context: en }), null);
  assert.equal(fs.existsSync(out), false);
});

test('round trip: every value, rowid, counter, pragma and schema object comes back exactly', async (t) => {
  const { dir, db, out, meta } = await dumpFixture(t);
  const restored = path.join(dir, 'restored.db');
  const result = await restoreDataDump(out, restored, en);
  assert.deepEqual(contentOf(restored), contentOf(db));
  assert.deepEqual(schemaOf(restored), schemaOf(db));
  assert.deepEqual(pragmasOf(restored), pragmasOf(db));
  assert.equal(result.hash, meta.hash);
  assert.equal(result.appPrefs, null);

  // The values a JS reader gets back, directly (not only through quote()).
  withDb(restored, (rdb) => {
    const stmt = rdb.prepare('SELECT title, body, score, big, data FROM notes ORDER BY id');
    stmt.setReadBigInts(true);
    const rows = stmt.all() as Record<string, unknown>[];
    assert.equal(rows.length, 5);
    assert.equal(rows[0].body, 'line 1\nline 2\r\nline 3\rend');
    assert.equal(rows[0].score, 1 / 3);
    assert.equal(rows[0].big, 9223372036854775807n);
    assert.deepEqual([...(rows[0].data as Uint8Array)], [...Array(256).keys()]);
    assert.equal(rows[1].title, 'it\'s "quoted" 🎉 é');
    assert.equal(rows[1].big, -9223372036854775808n);
    assert.equal((rows[1].data as Uint8Array).length, 0);
    // (node:sqlite cuts a text at a NUL when it reads it into JS: compare the
    // stored bytes instead.)
    assert.equal(
      (rdb.prepare("SELECT hex(body) AS h FROM notes WHERE title = 'nul'").get() as { h: string })
        .h,
      '6100620063',
    );
    assert.equal(rows[2].big, 9007199254740993n);
    assert.equal(rows[3].score, Infinity);
    assert.equal(rows[4].body, "'||char(10)||' and ); ATTACH");
    // The trigger did not fire on the restore's own inserts: log holds what the
    // original had (5 + 1 deleted).
    assert.equal((rdb.prepare('SELECT count(*) AS n FROM log').get() as { n: number }).n, 6);
    // The AUTOINCREMENT counter kept the deleted row's id.
    assert.equal(
      (rdb.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'notes'").get() as { seq: number })
        .seq,
      6,
    );
    // The view and the generated columns work.
    assert.equal(
      (rdb.prepare('SELECT count(*) AS n FROM note_titles').get() as { n: number }).n,
      5,
    );
    assert.deepEqual(
      (rdb.prepare('SELECT area, half FROM shapes ORDER BY w').all() as object[]).map((r) => ({
        ...r,
      })),
      [
        { area: 2, half: 0.25 },
        { area: 6, half: 1 },
      ],
    );
  });
});

test('a second dump of the restored database gives the same bytes (stable diffs)', async (t) => {
  const { dir, out, meta } = await dumpFixture(t);
  const restored = path.join(dir, 'restored.db');
  await restoreDataDump(out, restored, en);
  const out2 = path.join(dir, 'tweakable-data-2');
  const meta2 = await writeDataDump(restored, out2, {
    context: en,
    appVersion: '1.2.3',
    appliedCommit: 'abc123',
    machine: 'test-machine',
    now: new Date('2026-10-31T12:00:00Z'),
  });
  assert.deepEqual(readDir(out2), readDir(out));
  assert.equal(meta2?.hash, meta.hash);
});

test('the files: readable, one row per line in key order, meta.json filled', async (t) => {
  const { out, meta } = await dumpFixture(t);
  assert.deepEqual(meta, readDataDumpMeta(out, en));
  assert.equal(meta.format, DATA_DUMP_FORMAT);
  assert.equal(meta.lastMigrationId, 2);
  assert.equal(meta.appVersion, '1.2.3');
  assert.equal(meta.appliedCommit, 'abc123');
  assert.equal(meta.machine, 'test-machine');
  assert.equal(meta.writtenAt, '2026-10-31T12:00:00.000Z');
  assert.deepEqual(meta.pragmas, { userVersion: 7, applicationId: 1234, autoVacuum: 0 });
  assert.equal(meta.foreignKeyViolations, 0);
  assert.match(meta.hash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(
    meta.tables.map((x) => [x.name, x.rows, x.parts]),
    [
      ['_migrations', 2, 1],
      ['notes', 5, 1],
      ['note_tags', 3, 1],
      ['log', 6, 1],
      ['empty_table', 0, 1],
      ['plain', 3, 1],
      ['shapes', 2, 1],
      ['odd "name".x/y', 2, 1],
      ['CON', 1, 1],
      ['sqlite_sequence', 1, 1],
    ],
  );
  const files = readDir(out);
  assert.equal(files['tables/empty_table.sql'], '');
  assert.ok(files['tables/odd%20%22name%22%2Ex%2Fy.sql']);
  assert.ok(files['tables/%43ON.sql']);
  // The hidden rowid is kept (plain has no INTEGER PRIMARY KEY), rows in rowid
  // order.
  assert.equal(
    files['tables/plain.sql'],
    [
      `INSERT INTO "plain"("rowid","v") VALUES(1,'one');`,
      `INSERT INTO "plain"("rowid","v") VALUES(5,'five');`,
      `INSERT INTO "plain"("rowid","v") VALUES(9,'nine');`,
      '',
    ].join('\n'),
  );
  // WITHOUT ROWID: primary-key order; generated columns are not written.
  assert.match(
    files['tables/note_tags.sql'],
    /^INSERT INTO "note_tags"\("note_id","tag"\) VALUES\(1,'a'\);\n/,
  );
  assert.match(
    files['tables/shapes.sql'],
    /^INSERT INTO "shapes"\("rowid","w","h"\) VALUES\(1,2\.0,3\.0\);/,
  );
  // A line break inside a text stays on one line; a NUL text is hex.
  const notes = files['tables/notes.sql'].split('\n');
  assert.equal(notes.length, 6); // 5 rows + the final newline
  assert.ok(
    notes[0].includes(
      `replace(replace('line 1\\nline 2\\r\\nline 3\\rend','\\r',char(13)),'\\n',char(10))`,
    ),
  );
  assert.ok(notes[2].includes(`CAST(X'6100620063' AS TEXT)`));
  // A REAL keeps all its digits, but quote()'s spelling depends on the SQLite
  // version: an older one (such as the core's better-sqlite3) writes
  // 3.333333333333333148e-01, a newer one (such as node:sqlite here) the
  // shortest exact 0.33333333333333332. Both read back as 1 / 3 (checked
  // above).
  assert.match(notes[0], /,(3\.333333333333333148e-01|0\.33333333333333332),/);
  for (const line of Object.values(files)
    .filter((c) => c.includes('INSERT'))
    .flatMap((c) => c.split('\n')))
    if (line) assert.ok(!line.includes('\r'));
  // schema.sql: tables first, then indexes / views / triggers, each under its
  // header line.
  const schema = files['schema.sql'];
  assert.ok(schema.startsWith('-- table: "_migrations"\nCREATE TABLE _migrations'));
  assert.ok(schema.indexOf('-- trigger: "notes_log"') > schema.indexOf('-- table: "CON"'));
});

test('a big table is split into parts below the size limit, and still restores', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  withDb(db, (d) => {
    d.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT)');
    const ins = d.prepare('INSERT INTO items (text) VALUES (?)');
    for (let i = 0; i < 300; i++) ins.run(`item ${i} `.padEnd(100, 'x'));
  });
  const out = path.join(dir, 'tweakable-data');
  const meta = await writeDataDump(db, out, { context: en, maxFileBytes: 4096 });
  const items = meta!.tables.find((x) => x.name === 'items')!;
  assert.ok(items.parts > 5, `parts = ${items.parts}`);
  for (const rel of tableFiles('items', items.parts, en))
    assert.ok(fs.statSync(path.join(out, rel)).size <= 4096, rel);
  assert.ok(fs.existsSync(path.join(out, 'tables/items.2.sql')));
  const restored = path.join(dir, 'restored.db');
  await restoreDataDump(out, restored, en);
  assert.deepEqual(contentOf(restored), contentOf(db));
});

test('a new dump replaces the folder: a dropped table leaves no stale file', async (t) => {
  const { db, out } = await dumpFixture(t);
  assert.ok(fs.existsSync(path.join(out, 'tables/plain.sql')));
  withDb(db, (d) => d.exec('DROP TABLE plain'));
  await writeDataDump(db, out, { context: en });
  assert.equal(fs.existsSync(path.join(out, 'tables/plain.sql')), false);
  assert.deepEqual(
    fs.readdirSync(path.dirname(out)).filter((n) => n.includes('.tmp-')),
    [],
    'no staging folder left behind',
  );
});

test('app-prefs.json travels as is, and must be JSON on restore', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  withDb(db, (d) => d.exec('CREATE TABLE a (v)'));
  const prefs = path.join(dir, 'app-prefs.json');
  fs.writeFileSync(prefs, '{"theme":"dark","lang":"fr"}\n');
  const out = path.join(dir, 'tweakable-data');
  const meta = await writeDataDump(db, out, { context: en, appPrefsPath: prefs });
  assert.equal(meta!.appPrefs, true);
  const r = await restoreDataDump(out, path.join(dir, 'r1.db'), en);
  assert.equal(r.appPrefs?.toString('utf8'), '{"theme":"dark","lang":"fr"}\n');
  fs.writeFileSync(path.join(out, 'app-prefs.json'), '{not json');
  await assert.rejects(restoreDataDump(out, path.join(dir, 'r2.db'), en), {
    code: 'bad-file',
  });
  assert.equal(fs.existsSync(path.join(dir, 'r2.db')), false);
});

test('a virtual table (FTS) is refused, and the previous dump stays untouched', async (t) => {
  const { db, out } = await dumpFixture(t);
  const before = readDir(out);
  withDb(db, (d) => d.exec('CREATE VIRTUAL TABLE search USING fts5(body)'));
  await assert.rejects(writeDataDump(db, out, { context: en }), (err: unknown) => {
    assert.ok(err instanceof DataDumpError);
    assert.equal(err.code, 'virtual-table');
    assert.match(err.message, /"search"/);
    return true;
  });
  assert.deepEqual(readDir(out), before);
});

test('a Git checkout with CRLF line endings restores the same data, with the same hash', async (t) => {
  const { dir, db, out, meta } = await dumpFixture(t);
  for (const [rel, content] of Object.entries(readDir(out)))
    fs.writeFileSync(path.join(out, rel), content.replaceAll('\n', '\r\n'));
  const restored = path.join(dir, 'restored.db');
  const r = await restoreDataDump(out, restored, en);
  assert.equal(r.hash, meta.hash);
  assert.deepEqual(contentOf(restored), contentOf(db));
});

test('foreign keys: violations the original had are kept, new ones are refused', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  withDb(db, (d) =>
    d.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE p (id INTEGER PRIMARY KEY);
      CREATE TABLE c (pid INTEGER REFERENCES p(id));
      INSERT INTO p VALUES (1), (2);
      INSERT INTO c VALUES (1), (2), (99);
    `),
  );
  const out = path.join(dir, 'tweakable-data');
  const meta = await writeDataDump(db, out, { context: en });
  assert.equal(meta!.foreignKeyViolations, 1);
  await restoreDataDump(out, path.join(dir, 'ok.db'), en); // faithful: the one violation it had

  // A hand-edited dump that drops parent 2 (row count adjusted) now breaks a
  // reference: refused.
  fs.writeFileSync(path.join(out, 'tables/p.sql'), 'INSERT INTO "p"("id") VALUES(1);\n');
  const m = readDataDumpMeta(out, en);
  m.tables.find((x) => x.name === 'p')!.rows = 1;
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(m));
  await assert.rejects(restoreDataDump(out, path.join(dir, 'bad.db'), en), {
    code: 'foreign-key',
  });
  assert.equal(fs.existsSync(path.join(dir, 'bad.db')), false);
});

test('untrusted input: anything but a plain row or a single CREATE is refused, nothing left behind', async (t) => {
  const cases: [string, (out: string) => void, string][] = [
    [
      'a second statement on a data line',
      (out) =>
        fs.appendFileSync(
          path.join(out, 'tables/plain.sql'),
          `INSERT INTO "plain"("rowid","v") VALUES(10,'x'); ATTACH '/tmp/x.db' AS x;\n`,
        ),
      'bad-file',
    ],
    [
      'a row aimed at another table',
      (out) =>
        fs.appendFileSync(
          path.join(out, 'tables/plain.sql'),
          `INSERT INTO "notes"("title") VALUES('x');\n`,
        ),
      'bad-file',
    ],
    [
      'a function call as a value',
      (out) =>
        fs.appendFileSync(
          path.join(out, 'tables/plain.sql'),
          `INSERT INTO "plain"("rowid","v") VALUES(10,load_extension('x'));\n`,
        ),
      'bad-file',
    ],
    [
      'ATTACH in schema.sql',
      (out) =>
        fs.appendFileSync(
          path.join(out, 'schema.sql'),
          `\n-- index: "x"\nATTACH '/tmp/x.db' AS x;\n`,
        ),
      'unsupported-schema',
    ],
    [
      'two statements under one header',
      (out) =>
        fs.appendFileSync(
          path.join(out, 'schema.sql'),
          `\n-- index: "x"\nCREATE INDEX x ON plain(v); CREATE TABLE evil(a);\n`,
        ),
      'unsupported-schema',
    ],
    [
      'VACUUM INTO hidden after a trigger body',
      (out) =>
        fs.appendFileSync(
          path.join(out, 'schema.sql'),
          `\n-- trigger: "t"\nCREATE TRIGGER t AFTER INSERT ON plain BEGIN SELECT 1; END; VACUUM INTO '/tmp/x.db';\n`,
        ),
      'unsupported-schema',
    ],
    [
      'a missing row (truncated file)',
      (out) => {
        const f = path.join(out, 'tables/plain.sql');
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').slice(1).join('\n'));
      },
      'row-count',
    ],
    ['a missing table file', (out) => fs.rmSync(path.join(out, 'tables/plain.sql')), 'bad-file'],
    [
      'a dump from a newer Core',
      (out) => {
        const m = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
        m.format = DATA_DUMP_FORMAT + 1;
        fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(m));
      },
      'newer-format',
    ],
    [
      'a malformed meta.json',
      (out) => fs.writeFileSync(path.join(out, 'meta.json'), '{"format":1}'),
      'bad-meta',
    ],
  ];
  for (const [label, tamper, code] of cases) {
    const { dir, out } = await dumpFixture(t);
    tamper(out);
    const dest = path.join(dir, 'restored.db');
    await assert.rejects(restoreDataDump(out, dest, en), { code }, label);
    assert.equal(fs.existsSync(dest), false, `${label}: no partial database`);
    assert.equal(fs.existsSync('/tmp/x.db'), false, `${label}: nothing written outside`);
  }
});

test('the destination must be a fresh path', async (t) => {
  const { dir, out } = await dumpFixture(t);
  const dest = path.join(dir, 'exists.db');
  fs.writeFileSync(dest, 'keep me');
  await assert.rejects(restoreDataDump(out, dest, en), {
    code: 'destination-exists',
  });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'keep me');
});

test('a symlinked data file is refused', { skip: !CAN_SYMLINK }, async (t) => {
  const { dir, out } = await dumpFixture(t);
  const secret = path.join(dir, 'secret.txt');
  fs.writeFileSync(secret, 'INSERT INTO "plain"("rowid","v") VALUES(1,\'one\');\n');
  const f = path.join(out, 'tables/plain.sql');
  fs.rmSync(f);
  fs.symlinkSync(secret, f);
  await assert.rejects(restoreDataDump(out, path.join(dir, 'r.db'), en), {
    code: 'bad-file',
  });
});

test('hashDataDump changes with the data, not with meta.json', async (t) => {
  const { out, meta } = await dumpFixture(t);
  const m = readDataDumpMeta(out, en);
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify({ ...m, machine: 'other' }));
  assert.equal(hashDataDump(out, m, en), meta.hash);
  fs.appendFileSync(
    path.join(out, 'tables/plain.sql'),
    `INSERT INTO "plain"("rowid","v") VALUES(10,'x');\n`,
  );
  assert.notEqual(hashDataDump(out, m, en), meta.hash);
});

test('tableFileBase: safe on every file system, never two tables on one file', () => {
  assert.equal(tableFileBase('notes', en), 'notes');
  assert.equal(tableFileBase('note_tags-2', en), 'note_tags-2');
  assert.equal(tableFileBase('a.b/c\\d', en), 'a%2Eb%2Fc%5Cd');
  assert.equal(tableFileBase('100%', en), '100%25');
  assert.equal(tableFileBase('été', en), '%C3%A9t%C3%A9');
  assert.equal(tableFileBase('nul', en), '%6Eul');
  assert.equal(tableFileBase('COM1', en), '%43OM1');
  assert.equal(tableFileBase('console', en), 'console');
  assert.notEqual(tableFileBase('nul', en), tableFileBase('%6Eul', en));
  assert.throws(() => tableFileBase('x'.repeat(200), en), { code: 'name-too-long' });
  assert.deepEqual(tableFiles('notes', 3, en), [
    'tables/notes.sql',
    'tables/notes.2.sql',
    'tables/notes.3.sql',
  ]);
});

test('isValidDataLine: the strict row grammar', () => {
  const ok = [
    `INSERT INTO "t"("a") VALUES(NULL);`,
    `INSERT INTO "t"("a","b") VALUES(-12,3.5e-07);`,
    `INSERT INTO "t"("a","b") VALUES(X'00FF',CAST(X'610062' AS TEXT));`,
    `INSERT INTO "t"("a") VALUES('it''s'||char(10)||''||char(13)||'x');`,
    `INSERT INTO "t"("a") VALUES(replace('a\\nb','\\n',char(10)));`,
    `INSERT INTO "t"("a","b") VALUES(replace(replace('a\\r\\nb','\\r',char(13)),'\\n',char(10)),1);`,
    `INSERT INTO "t"("a") VALUES(replace('it''s\\012','\\012',char(10)));`,
    `INSERT INTO "t"("we""ird") VALUES(9.0e+999);`,
  ];
  for (const line of ok) assert.ok(isValidDataLine(line, '"t"'), line);
  const bad = [
    `INSERT INTO "u"("a") VALUES(1);`, // another table
    `INSERT INTO "t"("a","b") VALUES(1);`, // fewer values than columns
    `INSERT INTO "t"("a") VALUES(1); DROP TABLE t;`,
    `INSERT INTO "t"("a") VALUES(abs(1));`,
    `INSERT INTO "t"("a") VALUES((SELECT 1));`,
    `INSERT INTO "t"("a") VALUES('x'||upper('y'));`,
    `INSERT INTO "t"("a") VALUES('unterminated);`,
    `INSERT INTO "t"("a") VALUES(X'0');`,
    `insert into "t"("a") values(1);`,
    `INSERT INTO "t"("a") VALUES(replace('a','',char(10)));`, // an empty marker
    `INSERT INTO "t"("a") VALUES(replace('a','b','c'));`, // not a line break
    `INSERT INTO "t"("a") VALUES(replace('a','b',char(65)));`,
    `INSERT INTO "t"("a") VALUES(replace('a'||upper('b'),'b',char(10)));`,
    // too deep
    `INSERT INTO "t"("a") VALUES(replace(replace(replace('a','x',char(10)),'y',char(10)),'z',char(10)));`,
    `INSERT INTO "t"("a") VALUES(replace('a','b',char(10));`, // unbalanced
    `INSERT INTO "t"("a") VALUES(REPLACE('a','b',char(10)));`,
  ];
  for (const line of bad) assert.equal(isValidDataLine(line, '"t"'), false, line);
});

/**
 * A database with one table of texts (id, body), for the line-break cases.
 */
function textsDb(file: string, bodies: (string | null)[]): void {
  withDb(file, (db) => {
    db.exec('CREATE TABLE texts (id INTEGER PRIMARY KEY, body TEXT)');
    const ins = db.prepare('INSERT INTO texts (id, body) VALUES (?, ?)');
    bodies.forEach((b, i) => ins.run(i + 1, b));
  });
}

test('line breaks: 10,000 of them in one text, one line each, format 2, restored exactly', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  const many = Array.from({ length: 10_001 }, (_, i) => `line ${i}`).join('\n');
  textsDb(db, [
    many,
    'carriage\rreturn only',
    'a literal \\n, then a break\nhere', // the text holds `\n`: the marker becomes `\012`
    'every marker \\n \\012 \\x0a \\u000a\nhere', // all four taken: `\n1`
    "it's\r\nquoted",
    'no break at all',
  ]);
  const out = path.join(dir, 'tweakable-data');
  const meta = await writeDataDump(db, out, { context: en });
  assert.ok(meta);
  assert.equal(meta.format, DATA_DUMP_FORMAT);
  assert.equal(DATA_DUMP_FORMAT, 2);
  const lines = fs.readFileSync(path.join(out, 'tables/texts.sql'), 'utf8').split('\n');
  assert.equal(lines.length, 7); // 6 rows + the final newline
  assert.ok(
    lines[0].startsWith(
      `INSERT INTO "texts"("id","body") VALUES(1,replace('line 0\\nline 1\\nline 2`,
    ),
  );
  assert.ok(lines[0].endsWith(`line 10000','\\n',char(10)));`));
  assert.ok(lines[1].endsWith(`VALUES(2,replace('carriage\\rreturn only','\\r',char(13)));`));
  assert.ok(lines[2].endsWith(`'\\012',char(10)));`), lines[2]);
  assert.ok(lines[3].endsWith(`'\\n1',char(10)));`), lines[3]);
  assert.ok(
    lines[4].endsWith(
      `VALUES(5,replace(replace('it''s\\r\\nquoted','\\r',char(13)),'\\n',char(10)));`,
    ),
  );
  assert.ok(lines[5].endsWith(`VALUES(6,'no break at all');`));
  // SQLite itself evaluates the replace() form to the same text (what an older
  // reader would run).
  withDb(db, (d) => {
    const row = lines[2].slice(lines[2].indexOf('replace('), -2);
    assert.equal(
      (d.prepare(`SELECT ${row} AS v`).get() as { v: string }).v,
      'a literal \\n, then a break\nhere',
    );
  });
  const restored = path.join(dir, 'restored.db');
  await restoreDataDump(out, restored, en);
  assert.deepEqual(contentOf(restored), contentOf(db));
});

test('a value of several MB (an email body, an attachment) is written and read without a stack overflow', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  const big = "it's a line\n".repeat(500_000); // 6 MB, a quote and a break on every line
  withDb(db, (d) => {
    d.exec('CREATE TABLE mail (id INTEGER PRIMARY KEY, body TEXT, raw BLOB)');
    d.prepare('INSERT INTO mail VALUES (1, ?, ?)').run(
      big,
      new Uint8Array(6_000_000).map((_, i) => i % 251),
    );
  });
  const out = path.join(dir, 'tweakable-data');
  assert.ok(await writeDataDump(db, out, { context: en }));
  const restored = path.join(dir, 'restored.db');
  await restoreDataDump(out, restored, en);
  assert.deepEqual(contentOf(restored), contentOf(db));
});

test('a dump without any line break stays format 1 (an older core still reads it)', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  textsDb(db, ['one', null, "it's"]);
  const meta = await writeDataDump(db, path.join(dir, 'tweakable-data'), {
    context: en,
  });
  assert.equal(meta?.format, 1);
});

test('a format-1 dump joining 1,500 lines (deeper than SQLite allows) still restores', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  const body = Array.from({ length: 1_501 }, (_, i) => `l${i}`).join('\n');
  textsDb(db, [body, 'x\ny']);
  const out = path.join(dir, 'tweakable-data');
  const meta = await writeDataDump(db, out, { context: en });
  assert.ok(meta);
  // Rewrite the table file the way a format-1 core wrote it:
  // '..'||char(10)||'..'.
  const legacy = (id: number, text: string): string =>
    `INSERT INTO "texts"("id","body") VALUES(${id},'${text.replaceAll("'", "''").replaceAll('\n', "'||char(10)||'")}');`;
  const line1 = legacy(1, body);
  fs.writeFileSync(path.join(out, 'tables/texts.sql'), `${line1}\n${legacy(2, 'x\ny')}\n`);
  // SQLite alone refuses that line.
  withDb(path.join(dir, 'probe.db'), (d) => {
    d.exec('CREATE TABLE texts (id INTEGER PRIMARY KEY, body TEXT)');
    assert.throws(() => d.exec(line1), /too large|depth/i);
  });
  const m = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
  m.format = 1;
  m.hash = hashDataDump(out, m, en);
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(m, null, 2));
  const restored = path.join(dir, 'restored.db');
  await restoreDataDump(out, restored, en);
  assert.deepEqual(contentOf(restored), contentOf(db));
});

/**
 * A mail-client-like database: accounts <- folders <- messages <- attachments,
 * and contacts.
 */
function mailDb(file: string): void {
  withDb(file, (db) => {
    db.exec(`
      CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
      INSERT INTO _migrations VALUES (1, 'init', 1730000000000);
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE folders (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), name TEXT, uid_next INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, folder_id INTEGER NOT NULL REFERENCES folders(id), body TEXT);
      CREATE TABLE attachments (id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id), name TEXT);
      CREATE TABLE contacts (id INTEGER PRIMARY KEY, email TEXT);
      CREATE INDEX idx_messages_folder ON messages(folder_id);
      INSERT INTO accounts VALUES (1, 'me');
      INSERT INTO folders VALUES (1, 1, 'INBOX', 42);
      INSERT INTO messages (folder_id, body) VALUES (1, 'hello'), (1, 'world');
      INSERT INTO attachments VALUES (1, 2, 'a.pdf');
      INSERT INTO contacts VALUES (1, 'bob@example.com');
    `);
  });
}

test('skipTables: the structure is kept, the rows are not, and a restore brings the tables back empty', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  mailDb(db);
  const out = path.join(dir, 'tweakable-data');
  // Any case; a name that is no table is ignored.
  const meta = await writeDataDump(db, out, {
    context: en,
    skipTables: ['Messages', 'attachments', 'FOLDERS', 'nope'],
  });
  assert.ok(meta);
  const byName = Object.fromEntries(meta.tables.map((x) => [x.name, x]));
  for (const n of ['messages', 'attachments', 'folders']) {
    assert.deepEqual(byName[n], { name: n, rows: 0, parts: 1, skipped: true });
    assert.equal(fs.readFileSync(path.join(out, 'tables', `${n}.sql`), 'utf8'), '');
  }
  assert.deepEqual(byName.contacts, { name: 'contacts', rows: 1, parts: 1 });
  assert.deepEqual(byName.accounts, { name: 'accounts', rows: 1, parts: 1 });
  const schema = fs.readFileSync(path.join(out, 'schema.sql'), 'utf8');
  assert.ok(
    schema.includes('CREATE TABLE messages') && schema.includes('CREATE INDEX idx_messages_folder'),
  );
  assert.deepEqual(readDataDumpMeta(out, en), meta);

  const restored = path.join(dir, 'restored.db');
  await restoreDataDump(out, restored, en);
  const count = (table: string): number => {
    let n = -1;
    withDb(restored, (d) => {
      n = (d.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    });
    return n;
  };
  assert.equal(count('messages'), 0);
  assert.equal(count('attachments'), 0);
  assert.equal(count('folders'), 0);
  assert.equal(count('contacts'), 1);
  assert.equal(count('accounts'), 1);
  assert.equal(count('_migrations'), 1);
  assert.deepEqual(schemaOf(restored), schemaOf(db));
});

test('skipTables refused: a kept table referring to a skipped one, or the tables a restore needs', async (t) => {
  const dir = tmpDir(t);
  const db = path.join(dir, 'data.db');
  mailDb(db);
  const out = path.join(dir, 'tweakable-data');
  await assert.rejects(
    writeDataDump(db, out, { context: en, skipTables: ['folders'] }),
    (e: unknown) =>
      e instanceof DataDumpError &&
      e.code === 'unsupported-skip' &&
      e.message.includes('"messages" refers to "folders"'),
  );
  assert.equal(fs.existsSync(out), false, 'nothing written');
  for (const name of ['_migrations', 'SQLITE_SEQUENCE'])
    await assert.rejects(
      writeDataDump(db, out, { context: en, skipTables: [name] }),
      (e: unknown) => e instanceof DataDumpError && e.code === 'unsupported-skip',
    );
  // A skipped table that claims rows is a bad meta.json.
  const ok = await writeDataDump(db, out, {
    context: en,
    skipTables: ['attachments'],
  });
  assert.ok(ok);
  const m = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
  m.tables.find((x: { name: string }) => x.name === 'attachments').rows = 1;
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(m));
  assert.throws(
    () => readDataDumpMeta(out, en),
    (e: unknown) => e instanceof DataDumpError && e.code === 'bad-meta',
  );
});

test('oneLineText: unchanged without a break, the marker the text lacks, decodes back exactly', () => {
  assert.deepEqual(oneLineText(`'plain'`), { sql: `'plain'`, replaced: false });
  assert.deepEqual(oneLineText(`'a\nb'`), {
    sql: `replace('a\\nb','\\n',char(10))`,
    replaced: true,
  });
  assert.deepEqual(oneLineText(`'\\r\r'`), {
    sql: `replace('\\r\\015','\\015',char(13))`,
    replaced: true,
  });
});

test('schemaStatementProblem: one CREATE of the right type, trigger bodies understood', () => {
  assert.equal(schemaStatementProblem('table', 'CREATE TABLE t (a, "attach" TEXT);', en), null);
  assert.equal(schemaStatementProblem('index', 'CREATE UNIQUE INDEX i ON t(a);', en), null);
  assert.equal(
    schemaStatementProblem(
      'trigger',
      `CREATE TRIGGER g AFTER UPDATE ON t BEGIN UPDATE t SET a = CASE WHEN NEW.end > 0 THEN 1 ELSE 2 END; DELETE FROM t WHERE a = ';'; END;`,
      en,
    ),
    null,
  );
  assert.match(
    schemaStatementProblem('table', 'CREATE INDEX i ON t(a);', en)!,
    /not a CREATE TABLE/,
  );
  assert.match(
    schemaStatementProblem('table', 'CREATE TABLE t(a); CREATE TABLE u(b);', en)!,
    /more than one/,
  );
  assert.match(
    schemaStatementProblem('view', 'CREATE VIEW v AS SELECT 1; PRAGMA x;', en)!,
    /PRAGMA/,
  );
  assert.match(
    schemaStatementProblem('table', "CREATE TABLE t(a DEFAULT 'x);", en)!,
    /cannot be read/,
  );
  assert.match(schemaStatementProblem('table', 'CREATE TABLE t(a)', en)!, /does not end/);
});

test('the errors the user reads follow the given language', (t) => {
  const fr = translator('fr');
  assert.throws(
    () => tableFileBase('x'.repeat(200), fr),
    (err: unknown) =>
      err instanceof DataDumpError &&
      err.code === 'name-too-long' &&
      /^Le nom de table « x+ » est trop long/.test(err.message),
  );
  assert.equal(
    schemaStatementProblem('table', 'CREATE TABLE a (x); CREATE TABLE b (y);', translator('ja')),
    '複数の文が含まれています',
  );
  const empty = tmpDir(t);
  assert.throws(
    () => readDataDumpMeta(empty, translator('es')),
    /^DataDumpError: Falta el archivo de datos meta\.json\.$/,
  );
});
