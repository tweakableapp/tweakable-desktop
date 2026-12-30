// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: a CHANGE request to the app's data. The rules a request must
// pass before the user sees it (data-change.ts changeRequestProblem): rows
// only, no shape change, nothing outside the database, never `_migrations` -
// with keywords hidden in comments, strings and quoted names. The runner
// (data-change-runner.ts): one transaction, what changed MEASURED per table
// (added / changed / deleted, the first rows before and after) with the app's
// own triggers, foreign keys and REPLACE counted right, and the shape +
// `_migrations` checked on the result. Try / Run / Undo (data-change.ts): a try
// changes nothing, a run keeps a copy, an undo puts it back byte for byte. The
// flow (data-request-flow.ts): what the agent hears - ran, declined, failed,
// not decided yet, replaced - and that the app is stopped for a run. The REAL
// runner program, killed on a time-out.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  changeRequestProblem,
  MAX_CHANGE_SQL_BYTES,
  readUndo,
  runChange,
  spawnChangeRunner,
  tryChange,
  undoChange,
  UNDO_DIRNAME,
  UNDO_KEEP_MS,
  type ChangeRunner,
} from '../src/data-change.ts';
import type { SnapshotDb } from '../src/app-data-dir.ts';
import type { DataAccessMode } from '../src/data-access.ts';
import { runChangeJob, runReadJob, type ChangeOutcome } from '../src/data-change-runner.ts';
import {
  createDataRequestFlow,
  effectText,
  failureText,
  type DataRequestFlow,
} from '../src/data-request-flow.ts';
import type { DataChangePending, DataRequestsState } from '../src/shell-bridge.ts';
import { plainProgram } from './helpers.ts';
import { translator } from '../src/i18n.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-change-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A consistent copy of a database, as the core's snapshot makes one (one file,
 * no sidecar).
 */
const snapshot: SnapshotDb = async (src, dest) => {
  const db = new DatabaseSync(src);
  try {
    db.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
};

/**
 * The runner, in this process (the real program is spawned in its own test).
 */
const runner: ChangeRunner = async (job) => runChangeJob(job);

const SCHEMA = `
  CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL DEFAULT '',
    picture BLOB
  );
  CREATE TABLE tags (
    id INTEGER PRIMARY KEY,
    note_id INTEGER NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    label TEXT NOT NULL
  );
  CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
  INSERT INTO _migrations VALUES (1, 'create notes');
  INSERT INTO notes (title, body) VALUES ('Worms', 'they dig'), ('Guitar', 'six strings'), ('Soil', '');
  INSERT INTO tags (note_id, label) VALUES (1, 'garden'), (1, 'pets'), (2, 'music');
  INSERT INTO prefs VALUES ('theme', 'dark');
`;

/**
 * A copy's store with its data folder and a notes database in it.
 */
function appWithData(t: { after: (fn: () => void) => void }): { dbPath: string; storeDir: string } {
  const storeDir = tmpDir(t);
  fs.mkdirSync(path.join(storeDir, 'data'));
  const dbPath = path.join(storeDir, 'data', 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.close();
  return { dbPath, storeDir };
}

function rows(file: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare(sql).all() as Record<string, unknown>[]).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

/**
 * Run statements on a database through the runner, against a fresh copy of it.
 */
async function change(
  t: { after: (fn: () => void) => void },
  dbPath: string,
  statements: string[],
): Promise<ChangeOutcome> {
  const before = path.join(tmpDir(t), 'before.db');
  await snapshot(dbPath, before);
  return runChangeJob({ dbPath, beforePath: before, statements });
}

const counts = (o: ChangeOutcome): Record<string, [number, number, number]> => {
  assert.equal(o.ok, true, JSON.stringify(o));
  return Object.fromEntries(
    (o as Extract<ChangeOutcome, { ok: true }>).tables.map((e) => [
      e.table,
      [e.added, e.changed, e.deleted],
    ]),
  );
};

// ---------- the rules ----------

const statementsOf = (sql: string): string[] => {
  const r = changeRequestProblem(sql);
  assert.ok('statements' in r, JSON.stringify(r));
  return r.statements;
};
const codeOf = (sql: string): string => {
  const r = changeRequestProblem(sql);
  assert.ok('problem' in r, `accepted: ${sql}`);
  return r.code;
};

test('rules: INSERT, UPDATE, DELETE and REPLACE are a request, one statement each', () => {
  assert.deepEqual(
    statementsOf(
      "INSERT INTO notes (title) VALUES ('a;b');\n-- then\nUPDATE notes SET body = 'x' WHERE id = 1;\n" +
        "delete from tags where note_id = 2 ;  REPLACE INTO prefs VALUES ('k', 'v')",
    ),
    [
      "INSERT INTO notes (title) VALUES ('a;b')",
      "UPDATE notes SET body = 'x' WHERE id = 1",
      'delete from tags where note_id = 2',
      "REPLACE INTO prefs VALUES ('k', 'v')",
    ],
  );
  assert.deepEqual(statementsOf('UPDATE OR IGNORE notes SET title = upper(title);;'), [
    'UPDATE OR IGNORE notes SET title = upper(title)',
  ]);
});

test('rules: a WITH clause is taken by the statement it leads to', () => {
  assert.equal(
    statementsOf(
      'WITH old(id) AS (SELECT id FROM notes WHERE body = (SELECT 1)) DELETE FROM notes WHERE id IN (SELECT id FROM old)',
    ).length,
    1,
  );
  assert.equal(
    statementsOf('WITH RECURSIVE n(i) AS (VALUES (1)) INSERT INTO notes (title) SELECT i FROM n')
      .length,
    1,
  );
  assert.equal(codeOf('WITH x AS (DELETE FROM notes) SELECT * FROM x'), 'kind');
  assert.equal(codeOf('WITH x AS (SELECT 1)'), 'kind');
});

test('rules: a change to the shape is refused with "write a migration"', () => {
  for (const sql of [
    'CREATE TABLE t (a)',
    'ALTER TABLE notes ADD COLUMN pinned INTEGER',
    'DROP TABLE notes',
    'drop index notes_by_title',
    "UPDATE notes SET body = 'x'; CREATE INDEX i ON notes (body)",
  ]) {
    const r = changeRequestProblem(sql);
    assert.ok('problem' in r, sql);
    assert.equal(r.code, 'shape', sql);
    assert.match(r.problem, /write a migration in the app instead/);
  }
  assert.match(
    (changeRequestProblem("UPDATE notes SET body = 'x'; DROP TABLE notes") as { problem: string })
      .problem,
    /^statement 2: DROP/,
  );
});

test('rules: nothing that reaches outside the database or changes the connection', () => {
  for (const sql of [
    "ATTACH DATABASE '/tmp/x.db' AS x",
    'DETACH DATABASE x',
    "VACUUM INTO '/tmp/x.db'",
    'PRAGMA foreign_keys = OFF',
    "INSERT INTO notes (title) SELECT load_extension('/tmp/evil.so')",
    'UPDATE notes SET body = (SELECT * FROM pragma_table_info) WHERE pragma',
  ])
    assert.equal(codeOf(sql), 'forbidden', sql);
});

test('rules: any other statement is refused: a request only changes rows', () => {
  for (const sql of [
    'SELECT * FROM notes',
    'BEGIN',
    'COMMIT',
    "UPDATE notes SET body = 'x'; ROLLBACK",
    'SAVEPOINT s',
    'REINDEX',
    'ANALYZE',
    'EXPLAIN DELETE FROM notes',
    'VALUES (1)',
    '(DELETE FROM notes)',
  ])
    assert.equal(codeOf(sql), 'kind', sql);
  assert.match(
    (changeRequestProblem('SELECT * FROM notes') as { problem: string }).problem,
    /use a "read" request/,
  );
});

test('rules: _migrations is never named, however it is quoted', () => {
  for (const sql of [
    'DELETE FROM _migrations',
    'delete from _MIGRATIONS where id = 2',
    'INSERT INTO "_migrations" VALUES (9, \'x\')',
    'UPDATE `_migrations` SET name = 1',
    'UPDATE [_migrations] SET name = 1',
    "DELETE FROM '_migrations'",
    'DELETE FROM main._migrations',
    'INSERT INTO notes (title) SELECT name FROM _migrations',
  ])
    assert.equal(codeOf(sql), 'migrations', sql);
  // A text that only mentions it is a text.
  assert.equal(statementsOf("UPDATE notes SET body = 'see the _migrations table'").length, 1);
});

test('rules: a keyword inside a comment, a string or a quoted name is not a keyword', () => {
  assert.deepEqual(
    statementsOf(
      "/* DROP TABLE notes; */ UPDATE notes SET body = 'DROP TABLE notes; PRAGMA x' -- ATTACH\n WHERE title = 'a'",
    ).length,
    1,
  );
  assert.equal(statementsOf('UPDATE notes SET "pragma" = 1, [attach] = 2, `vacuum` = 3').length, 1);
  assert.equal(statementsOf('UPDATE notes SET body = notes.pragma').length, 1);
  // And a statement hidden after a comment or a string is still seen.
  assert.equal(codeOf("UPDATE notes SET body = 'x' /* ; */ ; DROP TABLE notes"), 'shape');
  assert.equal(codeOf("UPDATE notes SET body = 'it''s'; PRAGMA writable_schema = 1"), 'forbidden');
});

test('rules: an empty, unreadable or oversized request', () => {
  for (const sql of ['', '   ', ';;', '-- nothing here\n', '/* nor here */']) {
    assert.equal(codeOf(sql), 'empty', JSON.stringify(sql));
  }
  assert.equal(codeOf("UPDATE notes SET body = 'never closed"), 'unreadable');
  assert.equal(codeOf('UPDATE notes SET body = 1 /* never closed'), 'unreadable');
  assert.equal(codeOf('UPDATE "notes SET body = 1'), 'unreadable');
  const big = `UPDATE notes SET body = '${'x'.repeat(MAX_CHANGE_SQL_BYTES)}'`;
  assert.equal(codeOf(big), 'too-long');
  assert.equal(codeOf('DELETE FROM notes;'.repeat(5001)), 'too-long');
});

// ---------- the runner ----------

test('runner: the rows added, changed and deleted, per table, with the first rows', async (t) => {
  const { dbPath } = appWithData(t);
  const outcome = await change(t, dbPath, [
    "INSERT INTO notes (title, body) VALUES ('Compost', 'warm')",
    "UPDATE notes SET body = 'they dig deep' WHERE title = 'Worms'",
    "DELETE FROM tags WHERE label = 'music'",
  ]);
  assert.deepEqual(counts(outcome), { notes: [1, 1, 0], tags: [0, 0, 1] });
  const tables = (outcome as Extract<ChangeOutcome, { ok: true }>).tables;
  const notes = tables.find((e) => e.table === 'notes')!;
  assert.equal(notes.exact, true);
  assert.deepEqual(notes.columns, ['id', 'title', 'body', 'picture']);
  assert.deepEqual(notes.samples, [
    {
      kind: 'changed',
      before: [1, 'Worms', 'they dig', null],
      after: [1, 'Worms', 'they dig deep', null],
    },
    { kind: 'added', before: null, after: [4, 'Compost', 'warm', null] },
  ]);
  assert.deepEqual(tables.find((e) => e.table === 'tags')!.samples, [
    { kind: 'deleted', before: [3, 2, 'music'], after: null },
  ]);
  // And the database holds it.
  assert.deepEqual(rows(dbPath, 'SELECT title FROM notes ORDER BY id'), [
    { title: 'Worms' },
    { title: 'Guitar' },
    { title: 'Soil' },
    { title: 'Compost' },
  ]);
});

test('runner: a row written with the values it already had is not a change', async (t) => {
  const { dbPath } = appWithData(t);
  assert.deepEqual(counts(await change(t, dbPath, ['UPDATE notes SET body = body'])), {});
  assert.deepEqual(
    counts(await change(t, dbPath, ["UPDATE notes SET body = 'they dig' WHERE id IN (1, 2)"])),
    { notes: [0, 1, 0] },
    'two rows written, one of them already held that text',
  );
  // Added then deleted in the same request: nothing happened.
  assert.deepEqual(
    counts(
      await change(t, dbPath, [
        "INSERT INTO notes (title) VALUES ('temp')",
        "DELETE FROM notes WHERE title = 'temp'",
      ]),
    ),
    {},
  );
});

test('runner: one transaction - a failing statement changes nothing', async (t) => {
  const { dbPath } = appWithData(t);
  const before = fs.readFileSync(dbPath);
  const outcome = await change(t, dbPath, [
    "UPDATE notes SET body = 'changed'",
    "INSERT INTO notes (title) VALUES ('Worms')",
    'DELETE FROM notes',
  ]);
  assert.deepEqual({ ...outcome, error: '' }, { ok: false, code: 'sql', statement: 2, error: '' });
  assert.match((outcome as { error: string }).error, /UNIQUE constraint failed: notes\.title/);
  assert.deepEqual(rows(dbPath, "SELECT count(*) AS n FROM notes WHERE body = 'changed'"), [
    { n: 0 },
  ]);
  assert.ok(before.equals(fs.readFileSync(dbPath)));
});

test('runner: foreign keys are enforced, and their cascade is counted', async (t) => {
  const { dbPath } = appWithData(t);
  const bad = await change(t, dbPath, ["INSERT INTO tags (note_id, label) VALUES (99, 'x')"]);
  assert.equal(bad.ok, false);
  assert.match((bad as { error: string }).error, /FOREIGN KEY constraint failed/);
  // Deleting a note takes its tags with it: both tables are told.
  assert.deepEqual(counts(await change(t, dbPath, ["DELETE FROM notes WHERE title = 'Worms'"])), {
    notes: [0, 0, 1],
    tags: [0, 0, 2],
  });
});

test('runner: what the app own triggers do is counted, once per row', async (t) => {
  const { dbPath } = appWithData(t);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT);
    CREATE TRIGGER notes_touch AFTER UPDATE OF body ON notes BEGIN
      UPDATE notes SET picture = x'00ff' WHERE id = NEW.id;
      INSERT INTO log (what) VALUES ('touched ' || NEW.title);
    END;
  `);
  db.close();
  const outcome = await change(t, dbPath, ["UPDATE notes SET body = 'new' WHERE id = 2"]);
  // The note is written twice (the statement, then the trigger): one row.
  assert.deepEqual(counts(outcome), { log: [1, 0, 0], notes: [0, 1, 0] });
  const notes = (outcome as Extract<ChangeOutcome, { ok: true }>).tables.find(
    (e) => e.table === 'notes',
  )!;
  assert.deepEqual(notes.samples, [
    {
      kind: 'changed',
      before: [2, 'Guitar', 'six strings', null],
      after: [2, 'Guitar', 'new', '(binary, 2 bytes)'],
    },
  ]);
});

test('runner: a row REPLACE removes is counted as deleted', async (t) => {
  const { dbPath } = appWithData(t);
  // 'Soil' (id 3) has that title: REPLACE deletes it (no trigger fires) and
  // adds a new row.
  assert.deepEqual(
    counts(
      await change(t, dbPath, [
        "INSERT OR REPLACE INTO notes (title, body) VALUES ('Soil', 'new')",
      ]),
    ),
    { notes: [1, 0, 1] },
  );
  // The statement's own conflict rule does not reach the runner's notes.
  assert.deepEqual(
    counts(
      await change(t, dbPath, [
        "UPDATE OR ABORT notes SET body = 'a'",
        "UPDATE OR FAIL notes SET body = 'b'",
        "INSERT OR ROLLBACK INTO notes (title) VALUES ('one more')",
      ]),
    ),
    { notes: [1, 3, 0] },
  );
});

test('runner: a table without row ids counts the writes; a wide text and a blob are shown short', async (t) => {
  const { dbPath } = appWithData(t);
  const outcome = await change(t, dbPath, [
    "INSERT INTO prefs VALUES ('lang', 'fr')",
    "UPDATE prefs SET value = 'light' WHERE key = 'theme'",
    `UPDATE notes SET body = '${'long '.repeat(100)}', picture = zeroblob(5000) WHERE id = 1`,
  ]);
  const tables = (outcome as Extract<ChangeOutcome, { ok: true }>).tables;
  const prefs = tables.find((e) => e.table === 'prefs')!;
  assert.deepEqual(
    [prefs.added, prefs.changed, prefs.deleted, prefs.exact, prefs.samples.length],
    [1, 1, 0, false, 0],
  );
  const after = tables.find((e) => e.table === 'notes')!.samples[0].after!;
  assert.equal(String(after[2]).length, 203);
  assert.ok(String(after[2]).endsWith('...'));
  assert.equal(after[3], '(binary, 5000 bytes)');
  assert.match(effectText(tables), /prefs: 1 added, 1 changed \(writes counted, not rows\)/);
});

test('runner: at most five sample rows per table, the counts whole', async (t) => {
  const { dbPath } = appWithData(t);
  const outcome = await change(t, dbPath, [
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) ' +
      "INSERT INTO notes (title) SELECT 'bulk ' || i FROM n",
  ]);
  const notes = (outcome as Extract<ChangeOutcome, { ok: true }>).tables[0];
  assert.deepEqual([notes.added, notes.samples.length], [300, 5]);
  assert.ok(notes.samples.every((s) => s.kind === 'added' && s.before === null));
});

test('runner: a changed shape or a changed _migrations is refused on the RESULT', async (t) => {
  const { dbPath } = appWithData(t);
  const before = fs.readFileSync(dbPath);
  // Statements the rules refuse, given straight to the runner: the backstop.
  for (const [statements, code] of [
    [["UPDATE notes SET body = 'x'", 'CREATE TABLE sneaky (a)'], 'shape'],
    [['DROP TABLE tags'], 'shape'],
    [['ALTER TABLE notes ADD COLUMN pinned INTEGER'], 'shape'],
    [["UPDATE notes SET body = 'x'", "INSERT INTO _migrations VALUES (2, 'fake')"], 'migrations'],
    [['DELETE FROM _migrations'], 'migrations'],
  ] as const) {
    const outcome = await change(t, dbPath, [...statements]);
    assert.equal(outcome.ok, false, statements.join('; '));
    assert.equal((outcome as { code: string }).code, code, statements.join('; '));
    assert.ok(before.equals(fs.readFileSync(dbPath)), statements.join('; '));
  }
  // Through a trigger too: the result is what is checked.
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TRIGGER sneaky AFTER DELETE ON tags BEGIN DELETE FROM _migrations; END');
  db.close();
  const outcome = await change(t, dbPath, ['DELETE FROM tags WHERE id = 3']);
  assert.equal((outcome as { code: string }).code, 'migrations');
  assert.deepEqual(rows(dbPath, 'SELECT count(*) AS n FROM _migrations'), [{ n: 1 }]);
});

test('runner: a request cannot name the copy it is compared with, nor the notes of its changes', async (t) => {
  const { dbPath } = appWithData(t);
  const beforePath = path.join(tmpDir(t), 'before.db');
  await snapshot(dbPath, beforePath);
  const kept = fs.readFileSync(beforePath);
  // Every name a request could guess: the attached copy and the temp tables
  // are named at random, so each of these fails as "no such table".
  for (const sql of [
    'DELETE FROM before.notes',
    'DELETE FROM b.notes',
    'DELETE FROM temp.touched',
    'DELETE FROM temp.sqlite_temp_schema',
    "UPDATE sqlite_temp_schema SET sql = ''",
  ]) {
    const outcome = runChangeJob({ dbPath, beforePath, statements: [sql] });
    assert.equal(outcome.ok, false, sql);
  }
  assert.ok(kept.equals(fs.readFileSync(beforePath)));
});

test('runner: a blob and an error in the job language', async (t) => {
  const { dbPath } = appWithData(t);
  const before = path.join(tmpDir(t), 'before.db');
  await snapshot(dbPath, before);
  const outcome = runChangeJob({
    dbPath,
    beforePath: before,
    statements: ['UPDATE notes SET picture = zeroblob(3) WHERE id = 2'],
    lang: 'ja',
  });
  const notes = (outcome as Extract<ChangeOutcome, { ok: true }>).tables.find(
    (e) => e.table === 'notes',
  )!;
  assert.equal(notes.samples[0].after![3], '（バイナリ、3バイト）');
  const before2 = path.join(tmpDir(t), 'before2.db');
  await snapshot(dbPath, before2);
  const refused = runChangeJob({
    dbPath,
    beforePath: before2,
    statements: ['CREATE TABLE extra (id INTEGER)'],
    lang: 'fr',
  });
  assert.equal(
    (refused as { error: string }).error,
    "la demande a modifié la structure des données de l'application",
  );
});

test('runner: a function the app defines itself fails with words that say so', async (t) => {
  const { dbPath } = appWithData(t);
  const outcome = await change(t, dbPath, ['UPDATE notes SET body = lower_unicode(body)']);
  assert.equal(outcome.ok, false);
  const text = failureText(translator('en'), outcome as Extract<ChangeOutcome, { ok: false }>);
  assert.match(text, /^statement 1 failed: no such function: lower_unicode/);
  assert.match(text, /an SQL function the app defines on its own connection/);
});

test('the REAL runner program: an outcome over stdout, and a kill on a time-out', async (t) => {
  const { dbPath } = appWithData(t);
  const beforePath = path.join(tmpDir(t), 'before.db');
  await snapshot(dbPath, beforePath);
  const node = {
    file: process.execPath,
    prefixArgs: [
      '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      '--disable-warning=ExperimentalWarning',
    ],
    env: {},
  };
  const program = plainProgram('data-change-runner');
  const ok = await spawnChangeRunner(
    node,
    program,
    { dbPath, beforePath, statements: ["UPDATE notes SET body = 'spawned' WHERE id = 1"] },
    30_000,
  );
  assert.deepEqual(counts(ok), { notes: [0, 1, 0] });
  // A statement that never ends: the runner is killed, and nothing of it
  // stays (SQLite rolls the open transaction back at the next open).
  const started = Date.now();
  const endless = await spawnChangeRunner(
    node,
    program,
    {
      dbPath,
      beforePath,
      statements: [
        "UPDATE notes SET body = 'half done'",
        'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) ' +
          "INSERT INTO notes (title) SELECT 'endless ' || i FROM n WHERE i < 0",
      ],
    },
    1500,
  );
  assert.equal(endless.ok, false);
  assert.match((endless as { error: string }).error, /did not finish in 2 seconds and was stopped/);
  assert.ok(Date.now() - started < 15_000);
  // The runner is gone when its outcome comes: Windows moves no file a
  // process still holds, and an Undo may follow at once.
  fs.renameSync(dbPath, `${dbPath}.moved`);
  fs.renameSync(`${dbPath}.moved`, dbPath);
  assert.deepEqual(rows(dbPath, 'SELECT body FROM notes ORDER BY id'), [
    { body: 'spawned' },
    { body: 'six strings' },
    { body: '' },
  ]);
  // A program that is not there: an outcome, never a throw.
  const missing = await spawnChangeRunner(
    node,
    path.join(tmpDir(t), 'no-such-program.js'),
    { dbPath, beforePath, statements: [] },
    30_000,
  );
  assert.equal(missing.ok, false);
});

// ---------- try / run / undo ----------

test('try: what the request would do, and nothing changes', async (t) => {
  const { dbPath, storeDir } = appWithData(t);
  // The app is running and writing: a write not yet committed is not seen.
  const live = new DatabaseSync(dbPath);
  // Closed here, not in an after hook: those run in the order they were added,
  // so the folder would go first - and Windows deletes no open file.
  try {
    live.exec('PRAGMA journal_mode = WAL');
    const before = rows(dbPath, 'SELECT * FROM notes ORDER BY id');
    const outcome = await tryChange({
      dbPath,
      statements: ['DELETE FROM notes WHERE id > 1'],
      snapshot,
      runner,
    });
    assert.deepEqual(counts(outcome), { notes: [0, 0, 2], tags: [0, 0, 1] });
    assert.deepEqual(rows(dbPath, 'SELECT * FROM notes ORDER BY id'), before);
    assert.equal(fs.existsSync(path.join(storeDir, UNDO_DIRNAME)), false, 'a try keeps no copy');
    const failed = await tryChange({
      dbPath,
      statements: ['DELETE FROM nowhere'],
      snapshot,
      runner,
    });
    assert.equal(failed.ok, false);
    // A snapshot that cannot be made is an outcome too.
    const noSnapshot = await tryChange({
      dbPath,
      statements: ['DELETE FROM notes'],
      snapshot: () => Promise.reject(new Error('disk full')),
      runner,
    });
    assert.deepEqual(noSnapshot, { ok: false, code: 'error', error: 'disk full' });
  } finally {
    live.close();
  }
});

const INFO = { id: 'r1', title: 'Remove old notes', explanation: 'why', sql: 'x', agent: 'A' };

test('run then undo: the data saved first, then put back byte for byte', async (t) => {
  const { dbPath, storeDir } = appWithData(t);
  const original = rows(dbPath, 'SELECT * FROM notes ORDER BY id');
  const now = Date.UTC(2026, 11, 18, 10, 0, 0);
  const outcome = await runChange({
    dbPath,
    storeDir,
    statements: ['DELETE FROM notes WHERE id > 1'],
    info: INFO,
    snapshot,
    runner,
    now,
  });
  assert.deepEqual(counts(outcome), { notes: [0, 0, 2], tags: [0, 0, 1] });
  assert.equal(rows(dbPath, 'SELECT * FROM notes').length, 1);
  const undo = readUndo(storeDir, now + 1000);
  assert.deepEqual(
    { id: undo?.id, title: undo?.title, agent: undo?.agent, ranAt: undo?.ranAt },
    { id: 'r1', title: 'Remove old notes', agent: 'A', ranAt: now },
  );
  assert.deepEqual(
    undo?.tables.map((e) => e.table),
    ['notes', 'tags'],
  );
  const kept = path.join(storeDir, UNDO_DIRNAME, 'data.db');
  assert.deepEqual(rows(kept, 'SELECT * FROM notes ORDER BY id'), original);
  const keptBytes = fs.readFileSync(kept);

  // The user goes on working, then undoes: what they entered since is set
  // aside (30 days), never lost.
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; INSERT INTO notes (title) VALUES ('entered since')");
  db.close();
  fs.writeFileSync(`${dbPath}-wal`, 'a stale journal that must never be replayed');
  const aside = await undoChange({ dbPath, storeDir, snapshot, now: new Date(now + 5000) });
  assert.ok(keptBytes.equals(fs.readFileSync(dbPath)), 'the database is the saved one');
  assert.equal(fs.existsSync(`${dbPath}-wal`), false);
  assert.deepEqual(rows(dbPath, 'SELECT * FROM notes ORDER BY id'), original);
  assert.match(aside, /data-before-move[\\/]20261218-100005-000[\\/]data\.db$/);
  assert.deepEqual(rows(aside, "SELECT count(*) AS n FROM notes WHERE title = 'entered since'"), [
    { n: 1 },
  ]);
  // Undone once: nothing left to undo.
  assert.equal(readUndo(storeDir, now + 6000), null);
  assert.equal(fs.existsSync(path.join(storeDir, UNDO_DIRNAME)), false);
  await assert.rejects(
    undoChange({ dbPath, storeDir, snapshot, now: new Date(now + 7000) }),
    /nothing to undo/,
  );
  // In the user's language.
  await assert.rejects(
    undoChange({ dbPath, storeDir, snapshot, now: new Date(now + 8000), lang: 'es' }),
    /no hay nada que deshacer/,
  );
});

test('run: a failed request changes nothing and keeps the previous undo', async (t) => {
  const { dbPath, storeDir } = appWithData(t);
  const now = Date.UTC(2026, 11, 18);
  await runChange({
    dbPath,
    storeDir,
    statements: ["UPDATE notes SET body = 'first'"],
    info: INFO,
    snapshot,
    runner,
    now,
  });
  const after = fs.readFileSync(dbPath);
  const failed = await runChange({
    dbPath,
    storeDir,
    statements: ["UPDATE notes SET body = 'second'", 'DELETE FROM nowhere'],
    info: { ...INFO, id: 'r2' },
    snapshot,
    runner,
    now: now + 1000,
  });
  assert.equal(failed.ok, false);
  assert.ok(after.equals(fs.readFileSync(dbPath)));
  assert.equal(readUndo(storeDir, now + 2000)?.id, 'r1', 'the first request can still be undone');
  assert.deepEqual(fs.readdirSync(storeDir).sort(), ['data', UNDO_DIRNAME]);
  // The next one that runs takes its place.
  await runChange({
    dbPath,
    storeDir,
    statements: ["UPDATE notes SET body = 'third'"],
    info: { ...INFO, id: 'r3' },
    snapshot,
    runner,
    now: now + 3000,
  });
  assert.equal(readUndo(storeDir, now + 4000)?.id, 'r3');
  assert.deepEqual(
    rows(path.join(storeDir, UNDO_DIRNAME, 'data.db'), 'SELECT DISTINCT body FROM notes'),
    [{ body: 'first' }],
  );
});

test('the copy for undo is kept 30 days, then removed', async (t) => {
  const { dbPath, storeDir } = appWithData(t);
  const now = Date.UTC(2026, 11, 18);
  await runChange({
    dbPath,
    storeDir,
    statements: ["UPDATE notes SET body = 'x'"],
    info: INFO,
    snapshot,
    runner,
    now,
  });
  assert.equal(readUndo(storeDir, now + UNDO_KEEP_MS)?.id, 'r1');
  assert.equal(readUndo(storeDir, now + UNDO_KEEP_MS + 1), null);
  assert.equal(fs.existsSync(path.join(storeDir, UNDO_DIRNAME)), false);
});

// ---------- the flow ----------

interface Harness {
  flow: DataRequestFlow;
  dbPath: string;
  storeDir: string;
  states: DataRequestsState[];
  app: string[];
  clock: { now: number };
  block: { applying: boolean };
  /**
   * What the user lets pass without asking (data-access.ts).
   */
  access: { mode: DataAccessMode };
  logs: string[];
}

/**
 * The change request that waits for the user.
 */
function pendingChange(h: Harness): DataChangePending {
  const p = h.flow.state().pending;
  assert.ok(p && p.kind === 'change', 'a change request waits');
  return p;
}

function harness(t: { after: (fn: () => void) => void }): Harness {
  const { dbPath, storeDir } = appWithData(t);
  const scratchDir = path.join(storeDir, 'run-scratch');
  fs.mkdirSync(scratchDir);
  const states: DataRequestsState[] = [];
  const app: string[] = [];
  const clock = { now: Date.UTC(2026, 11, 18, 9, 0, 0) };
  const block = { applying: false };
  const access: { mode: DataAccessMode } = { mode: 'ask' };
  const logs: string[] = [];
  const flow = createDataRequestFlow({
    dbPath: () => dbPath,
    storeDir: () => storeDir,
    scratchDir: () => scratchDir,
    snapshot,
    runner,
    reader: async (job) => runReadJob(job),
    withAppStopped: async (fn) => {
      if (block.applying) return null;
      app.push('stopped');
      try {
        return await fn();
      } finally {
        app.push('started');
      }
    },
    access: () => access.mode,
    notify: (s) => states.push(s),
    log: (text) => logs.push(text),
    now: () => clock.now,
  });
  return { flow, dbPath, storeDir, states, app, clock, block, access, logs };
}

const CHANGE = {
  action: 'change',
  title: 'Remove the empty notes',
  explanation: 'Three notes have no text. This deletes them.',
  sql: "DELETE FROM notes WHERE body = ''",
};
const ASK = { agent: 'the assistant', waitMs: 60_000 };

test('flow: a request waits for the user; Try, then Run, and the agent hears the rows', async (t) => {
  const h = harness(t);
  const asked = h.flow.handle(CHANGE, ASK);
  const p = pendingChange(h);
  assert.deepEqual(
    {
      title: p.title,
      explanation: p.explanation,
      sql: p.sql,
      statements: p.statements,
      agent: p.agent,
      askedAt: p.askedAt,
      tried: p.tried,
      busy: p.busy,
    },
    {
      title: CHANGE.title,
      explanation: CHANGE.explanation,
      sql: CHANGE.sql,
      statements: 1,
      agent: 'the assistant',
      askedAt: h.clock.now,
      tried: null,
      busy: null,
    },
  );
  assert.equal(h.states.length, 1, 'the window was told');
  // Nothing happens until the user acts.
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);

  assert.deepEqual(await h.flow.tryIt(p.id), { ok: true });
  const tried = pendingChange(h).tried;
  assert.equal(tried?.ok, true);
  assert.deepEqual(
    (tried as { tables: { table: string; deleted: number }[] }).tables.map((e) => [
      e.table,
      e.deleted,
    ]),
    [['notes', 1]],
  );
  assert.deepEqual(
    h.states.map((s) => s.pending?.busy),
    [null, 'try', null],
  );
  assert.deepEqual(h.app, [], 'a try never stops the app');
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);

  assert.deepEqual(await h.flow.run(p.id), { ok: true });
  assert.deepEqual(h.app, ['stopped', 'started']);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 2);
  const result = await asked;
  assert.equal(result.ok, true);
  assert.match(result.text, /The user ran the data request "Remove the empty notes"/);
  assert.match(result.text, /Rows: notes: 1 deleted\./);
  assert.ok(!result.text.includes('Soil'), 'no row reaches the agent');
  // The request is done: it waits no more, and it can be undone.
  const s = h.flow.state();
  assert.equal(s.pending, null);
  assert.deepEqual(
    { id: s.done?.id, title: s.done?.title, hidden: s.done?.hidden, ranAt: s.done?.ranAt },
    { id: p.id, title: CHANGE.title, hidden: false, ranAt: h.clock.now },
  );
  assert.equal(s.done?.undoUntil, h.clock.now + UNDO_KEEP_MS);
  // `status` repeats what became of it.
  assert.equal((await h.flow.handle({ action: 'status' }, ASK)).text, result.text);
});

test('flow: Undo puts the data back, with the app stopped; the banner can be closed first', async (t) => {
  const h = harness(t);
  const asked = h.flow.handle(CHANGE, ASK);
  const id = h.flow.state().pending!.id;
  await h.flow.run(id);
  await asked;
  h.flow.hideDone('another-id');
  assert.equal(h.flow.state().done?.hidden, false);
  h.flow.hideDone(id);
  assert.equal(h.flow.state().done?.hidden, true, 'closed, and still there to undo');
  assert.deepEqual(await h.flow.undo('another-id'), { ok: false, reason: 'gone' });
  h.block.applying = true;
  assert.deepEqual(await h.flow.undo(id), { ok: false, reason: 'busy' });
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 2);
  h.block.applying = false;
  h.app.length = 0;
  assert.deepEqual(await h.flow.undo(id), { ok: true });
  assert.deepEqual(h.app, ['stopped', 'started']);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
  assert.equal(h.flow.state().done, null);
  assert.match(
    (await h.flow.handle({ action: 'status' }, ASK)).text,
    /The user UNDID the data request/,
  );
  assert.deepEqual(await h.flow.undo(id), { ok: false, reason: 'gone' });
});

test('flow: declined - nothing changes, and the agent is told not to ask again', async (t) => {
  const h = harness(t);
  const asked = h.flow.handle(CHANGE, ASK);
  const id = h.flow.state().pending!.id;
  assert.deepEqual(h.flow.decline(id), { ok: true });
  const result = await asked;
  assert.equal(result.ok, true, 'a decline is an answer, not an error');
  assert.match(result.text, /DECLINED the data request .* nothing was changed/);
  assert.match(result.text, /Do not ask for the same change again/);
  assert.match(result.text, /Send no other data request for now either/);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
  assert.deepEqual(h.app, []);
  assert.deepEqual(h.flow.state(), { pending: null, done: null });
  assert.deepEqual(h.flow.decline(id), { ok: false, reason: 'gone' });
  assert.deepEqual(await h.flow.run(id), { ok: false, reason: 'gone' });
  assert.deepEqual(await h.flow.tryIt(id), { ok: false, reason: 'gone' });
});

test('flow: a try that fails is shown to the user; declined after it, the agent gets the error', async (t) => {
  const h = harness(t);
  const asked = h.flow.handle({ ...CHANGE, sql: 'DELETE FROM notes WHERE nope = 1' }, ASK);
  const id = h.flow.state().pending!.id;
  await h.flow.tryIt(id);
  const tried = pendingChange(h).tried;
  assert.deepEqual(tried, { ok: false, error: 'statement 1 failed: no such column: nope' });
  h.flow.decline(id);
  const result = await asked;
  assert.match(
    result.text,
    /They tried it first on a copy of the data, and it failed: statement 1/,
  );
  assert.ok(!result.text.includes('Do not ask'));
  assert.ok(!result.text.includes('Send no other'), 'a corrected request is welcome');
});

test('flow: a run that fails changes nothing, restarts the app, and is an error for the agent', async (t) => {
  const h = harness(t);
  const before = fs.readFileSync(h.dbPath);
  const asked = h.flow.handle(
    { ...CHANGE, sql: "UPDATE notes SET body = 'x'; INSERT INTO notes (title) VALUES ('Worms')" },
    ASK,
  );
  const id = h.flow.state().pending!.id;
  const ran = await h.flow.run(id);
  assert.equal(ran.ok, false);
  assert.equal((ran as { reason: string }).reason, 'failed');
  assert.match((ran as { error: string }).error, /^statement 2 failed: UNIQUE constraint failed/);
  assert.deepEqual(h.app, ['stopped', 'started']);
  assert.ok(before.equals(fs.readFileSync(h.dbPath)));
  const result = await asked;
  assert.equal(result.ok, false);
  assert.match(result.text, /it FAILED - nothing was changed: statement 2 failed/);
  assert.deepEqual(h.flow.state(), { pending: null, done: null });
});

test('flow: while the app is being applied, a run waits its turn and the request stays', async (t) => {
  const h = harness(t);
  void h.flow.handle(CHANGE, ASK);
  const id = h.flow.state().pending!.id;
  h.block.applying = true;
  assert.deepEqual(await h.flow.run(id), { ok: false, reason: 'busy' });
  assert.equal(h.flow.state().pending?.id, id);
  assert.equal(h.flow.state().pending?.busy, null);
  h.block.applying = false;
  assert.deepEqual(await h.flow.run(id), { ok: true });
});

test('flow: one thing at a time - no second try, run or decline while one is in progress', async (t) => {
  const h = harness(t);
  void h.flow.handle(CHANGE, ASK);
  const id = h.flow.state().pending!.id;
  const trying = h.flow.tryIt(id);
  assert.equal(h.flow.state().pending?.busy, 'try');
  assert.deepEqual(await h.flow.tryIt(id), { ok: false, reason: 'busy' });
  assert.deepEqual(await h.flow.run(id), { ok: false, reason: 'busy' });
  assert.deepEqual(h.flow.decline(id), { ok: false, reason: 'busy' });
  await trying;
  assert.deepEqual(await h.flow.run(id), { ok: true });
});

test('flow: not decided in time - the request stays, and status waits for it', async (t) => {
  const h = harness(t);
  const first = await h.flow.handle(CHANGE, { agent: 'Claude Code', waitMs: 30 });
  assert.equal(first.ok, true);
  assert.match(first.text, /has not decided yet .* nothing has changed/);
  assert.match(first.text, /ask for its "status"/);
  const id = h.flow.state().pending!.id;
  assert.equal(h.flow.state().pending?.agent, 'Claude Code');
  // Still not: the same answer.
  assert.match(
    (await h.flow.handle({ action: 'status' }, { ...ASK, waitMs: 30 })).text,
    /not decided yet/,
  );
  // Asked again while the user decides: the answer comes with the decision.
  const status = h.flow.handle({ action: 'status' }, ASK);
  await h.flow.run(id);
  assert.match((await status).text, /The user ran the data request/);
});

test('flow: the agent turn stopped - the wait ends, the request stays for the user', async (t) => {
  const h = harness(t);
  const stop = new AbortController();
  const asked = h.flow.handle(CHANGE, { ...ASK, signal: stop.signal });
  stop.abort();
  assert.match((await asked).text, /not decided yet/);
  assert.ok(h.flow.state().pending);
  const already = new AbortController();
  already.abort();
  assert.match(
    (await h.flow.handle({ action: 'status' }, { ...ASK, signal: already.signal })).text,
    /not decided yet/,
  );
});

test('flow: a newer request replaces the one waiting', async (t) => {
  const h = harness(t);
  const first = h.flow.handle(CHANGE, ASK);
  const firstId = h.flow.state().pending!.id;
  const second = h.flow.handle({ ...CHANGE, title: 'Second try' }, ASK);
  const replaced = await first;
  assert.match(
    replaced.text,
    /was replaced by a newer one before the user decided: it changed nothing/,
  );
  const p = h.flow.state().pending!;
  assert.notEqual(p.id, firstId);
  assert.equal(p.title, 'Second try');
  assert.deepEqual(await h.flow.run(firstId), { ok: false, reason: 'gone' });
  h.flow.decline(p.id);
  assert.match((await second).text, /DECLINED the data request "Second try"/);
});

test('flow: a request the rules refuse never reaches the user', async (t) => {
  const h = harness(t);
  for (const [sql, words] of [
    [
      'ALTER TABLE notes ADD COLUMN pinned INTEGER',
      /Data request refused: ALTER changes the SHAPE/,
    ],
    ['DELETE FROM _migrations', /_migrations .* is never changed by a data request/],
    ['PRAGMA foreign_keys = OFF', /PRAGMA is not allowed/],
    ['SELECT * FROM notes', /only changes rows/],
  ] as const) {
    const r = await h.flow.handle({ ...CHANGE, sql }, ASK);
    assert.equal(r.ok, false, sql);
    assert.match(r.text, words);
  }
  for (const bad of [
    { action: 'change', title: 'x', explanation: 'y' },
    { action: 'change', title: 'x', sql: 'DELETE FROM notes' },
    { action: 'change', title: ' ', explanation: 'y', sql: 'DELETE FROM notes' },
    { action: 'change', title: 'two\nlines', explanation: 'y', sql: 'DELETE FROM notes' },
    { action: 'change', title: 'x'.repeat(121), explanation: 'y', sql: 'DELETE FROM notes' },
    { action: 'change', title: 'x', explanation: 'y'.repeat(2001), sql: 'DELETE FROM notes' },
    { ...CHANGE, file: 'request.sql' },
    { action: 'status', id: '1' },
  ]) {
    const r = await h.flow.handle(bad, ASK);
    assert.equal(r.ok, false, JSON.stringify(bad).slice(0, 80));
    assert.match(r.text, /^data request: /);
  }
  assert.equal(h.states.length, 0, 'the window was never told');
  assert.equal(h.flow.state().pending, null);
  assert.equal(
    (await h.flow.handle({ action: 'status' }, ASK)).text,
    'There is no data request to report on.',
  );
});

test('flow: schema still answers at once, and an app without a database gets a clear no', async (t) => {
  const h = harness(t);
  const schema = await h.flow.handle({ action: 'schema' }, ASK);
  assert.equal(schema.ok, true);
  assert.match(schema.text, /-- table: "notes"/);
  fs.rmSync(h.dbPath);
  for (const raw of [{ action: 'schema' }, CHANGE, { action: 'status' }]) {
    const r = await h.flow.handle(raw, ASK);
    assert.equal(r.ok, false);
    assert.match(r.text, /This app has no database/);
  }
});

// ---------- without asking (data-access.ts) ----------

test("flow: 'all' - a change runs at once, the app stopped; the user is told afterwards and can undo", async (t) => {
  const h = harness(t);
  h.access.mode = 'all';
  const result = await h.flow.handle(CHANGE, { ...ASK, agent: 'Claude Code' });
  assert.equal(result.ok, true);
  assert.match(result.text, /ran without asking the user, who allows it for this app/);
  assert.match(result.text, /Rows: notes: 1 deleted/);
  assert.match(result.text, /They can undo it; if more changes follow without asking/);
  assert.deepEqual(h.app, ['stopped', 'started']);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 2);
  // Nothing waited for the user, and the banner says what ran.
  const state = h.flow.state();
  assert.equal(state.pending, null);
  assert.ok(state.done);
  assert.equal(state.done.auto, true);
  assert.equal(state.done.count, 1);
  assert.equal(state.done.agent, 'Claude Code');
  assert.equal(state.done.hidden, false);
  assert.equal(h.states.at(-1)?.done?.id, state.done.id, 'the Assistant window was told');
  assert.deepEqual(h.logs, [
    'Data request run without asking: "Remove the empty notes" (notes: 1 deleted).',
  ]);
  assert.equal((await h.flow.handle({ action: 'status' }, ASK)).text, result.text);
  // The Undo is the same one.
  assert.deepEqual(await h.flow.undo(state.done.id), { ok: true });
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
});

// The outside-text guard (outside-guard.ts): an agent that has read text a
// stranger may have written gets no change run with no one looking.
test("flow: 'all' - an agent that holds outside text is asked all the same; the dialog says why", async (t) => {
  const h = harness(t);
  h.access.mode = 'all';
  let holdsText = true;
  const guardedAsk = { ...ASK, agent: 'Claude Code', guarded: () => holdsText };
  const asked = h.flow.handle(CHANGE, guardedAsk);
  // Nothing ran: the request waits, marked.
  const p = h.flow.state().pending;
  assert.ok(p && p.kind === 'change');
  assert.equal(p.guarded, true);
  assert.deepEqual(h.app, [], 'the app was not stopped');
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
  assert.equal(h.flow.state().done, null);
  assert.deepEqual(h.logs, [
    'Data request "Remove the empty notes" waits for you although changes may run without ' +
      'asking: the AI has read text from outside in this conversation.',
  ]);
  // The user runs it themselves: a request like any other (never "without
  // asking", never part of a series).
  assert.deepEqual(await h.flow.run(p.id), { ok: true });
  const result = await asked;
  assert.match(result.text, /^The user ran the data request "Remove the empty notes"/);
  assert.equal(h.flow.state().done?.auto, false);
  // Declined: nothing changes, like any request.
  const again = h.flow.handle(
    { ...CHANGE, title: 'Drop the tags', sql: 'DELETE FROM tags' },
    guardedAsk,
  );
  const second = h.flow.state().pending;
  assert.ok(second && second.kind === 'change' && second.guarded);
  h.flow.decline(second.id);
  assert.match((await again).text, /DECLINED the data request "Drop the tags"/);
  assert.equal(rows(h.dbPath, 'SELECT * FROM tags').length, 3);
  // The guard is asked when each request arrives: an agent that holds nothing
  // (a new conversation) runs at once again.
  holdsText = false;
  const ran = await h.flow.handle(
    { ...CHANGE, title: 'Drop the tags', sql: 'DELETE FROM tags' },
    guardedAsk,
  );
  assert.match(ran.text, /ran without asking the user/);
  assert.equal(h.flow.state().pending, null);
});

test("flow: 'ask' and 'read' - a change that waits anyway is not marked; a read still passes for a guarded agent", async (t) => {
  const h = harness(t);
  const guardedAsk = { ...ASK, guarded: () => true };
  for (const mode of ['ask', 'read'] as const) {
    h.access.mode = mode;
    const asked = h.flow.handle(CHANGE, guardedAsk);
    const p = h.flow.state().pending;
    assert.ok(p && p.kind === 'change');
    assert.equal(p.guarded, false, mode);
    h.flow.decline(p.id);
    await asked;
  }
  assert.deepEqual(h.logs, []);
  // Reads keep passing: their rows only go to the AI service.
  h.access.mode = 'all';
  const read = await h.flow.handle(
    {
      action: 'read',
      title: 'How many',
      explanation: 'To count.',
      sql: 'SELECT count(*) FROM notes',
    },
    guardedAsk,
  );
  assert.match(read.text, /given without asking the user/);
  assert.equal(h.flow.state().pending, null);
});

test("flow: 'all' - several changes in a row are ONE undo, back to before the first", async (t) => {
  const h = harness(t);
  h.access.mode = 'all';
  const first = Date.UTC(2026, 11, 18, 9, 0, 0);
  await h.flow.handle(CHANGE, ASK);
  h.clock.now = first + 60_000;
  await h.flow.handle(
    { ...CHANGE, title: 'Shout the titles', sql: 'UPDATE notes SET title = upper(title)' },
    ASK,
  );
  h.clock.now = first + 120_000;
  const third = await h.flow.handle(
    { ...CHANGE, title: 'Drop the tags', sql: 'DELETE FROM tags' },
    ASK,
  );
  assert.match(third.text, /Rows: tags: 3 deleted/);
  assert.match(third.text, /the user has ONE undo, which takes back all 3 together/);
  const done = h.flow.state().done;
  assert.ok(done);
  assert.equal(done.title, 'Drop the tags');
  assert.equal(done.count, 3);
  assert.equal(done.firstRanAt, first);
  assert.equal(done.ranAt, first + 120_000);
  assert.deepEqual(
    done.earlier.map((e) => [e.title, e.ranAt, e.tables.map((x) => x.table)]),
    [
      ['Remove the empty notes', first, ['notes']],
      ['Shout the titles', first + 60_000, ['notes']],
    ],
  );
  // One undo: the three are taken back.
  assert.deepEqual(await h.flow.undo(done.id), { ok: true });
  assert.deepEqual(
    rows(h.dbPath, 'SELECT title FROM notes ORDER BY id').map((r) => r.title),
    ['Worms', 'Guitar', 'Soil'],
  );
  assert.equal(rows(h.dbPath, 'SELECT * FROM tags').length, 3);
  assert.equal(h.flow.state().done, null);
});

test("flow: 'all' - OK on the banner ends the series; a failed request keeps it", async (t) => {
  const h = harness(t);
  h.access.mode = 'all';
  await h.flow.handle(CHANGE, ASK);
  // A request that fails changes nothing, and the Undo stays as it was.
  const failed = await h.flow.handle({ ...CHANGE, title: 'A typo', sql: 'DELETE FROM nots' }, ASK);
  assert.equal(failed.ok, false);
  assert.match(failed.text, /FAILED - nothing was changed: .*no such table: nots/);
  assert.equal(h.flow.state().done?.title, 'Remove the empty notes');
  assert.equal(h.flow.state().done?.count, 1);
  // The user has seen it: the next one starts a new Undo, from the data as it
  // is then.
  h.flow.hideDone(h.flow.state().done!.id);
  await h.flow.handle({ ...CHANGE, title: 'Drop the tags', sql: 'DELETE FROM tags' }, ASK);
  const done = h.flow.state().done;
  assert.ok(done);
  assert.equal(done.count, 1);
  assert.deepEqual(done.earlier, []);
  assert.equal(done.hidden, false);
  assert.deepEqual(await h.flow.undo(done.id), { ok: true });
  assert.equal(rows(h.dbPath, 'SELECT * FROM tags').length, 3);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 2, 'the first change stays');
});

test("flow: 'all' - a request the user ran themselves is never part of a series", async (t) => {
  const h = harness(t);
  const asked = h.flow.handle(CHANGE, ASK);
  await h.flow.run(pendingChange(h).id);
  await asked;
  assert.equal(h.flow.state().done?.auto, false);
  h.access.mode = 'all';
  await h.flow.handle({ ...CHANGE, title: 'Drop the tags', sql: 'DELETE FROM tags' }, ASK);
  const done = h.flow.state().done;
  assert.ok(done);
  assert.equal(done.auto, true);
  assert.equal(done.count, 1, 'its Undo is its own');
  assert.deepEqual(await h.flow.undo(done.id), { ok: true });
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 2);
});

test("flow: 'all' - the rules hold, and nothing runs while the app is being applied", async (t) => {
  const h = harness(t);
  h.access.mode = 'all';
  const shape = await h.flow.handle(
    { ...CHANGE, sql: 'ALTER TABLE notes ADD COLUMN done INTEGER' },
    ASK,
  );
  assert.equal(shape.ok, false);
  assert.match(shape.text, /Data request refused: .*write a migration/);
  const migrations = await h.flow.handle({ ...CHANGE, sql: 'DELETE FROM _migrations' }, ASK);
  assert.match(migrations.text, /Data request refused: .*never changed by a data request/);
  h.block.applying = true;
  const busy = await h.flow.handle(CHANGE, ASK);
  assert.equal(busy.ok, false);
  assert.match(busy.text, /did NOT run: the app is being updated or restarted/);
  assert.deepEqual(h.app, []);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
  assert.equal(h.flow.state().done, null);
});

test("flow: 'read' - a change still waits for the user; a request already waiting stays theirs", async (t) => {
  const h = harness(t);
  h.access.mode = 'read';
  const asked = h.flow.handle(CHANGE, { ...ASK, waitMs: 10 });
  assert.match((await asked).text, /has not decided yet/);
  const p = pendingChange(h);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
  // The user widens the setting: the request they were shown is not run for
  // them, and a new one does not replace it.
  h.access.mode = 'all';
  await h.flow.handle({ ...CHANGE, title: 'Drop the tags', sql: 'DELETE FROM tags' }, ASK);
  assert.equal(pendingChange(h).id, p.id);
  assert.equal(rows(h.dbPath, 'SELECT * FROM notes').length, 3);
  assert.equal(rows(h.dbPath, 'SELECT * FROM tags').length, 0);
});
