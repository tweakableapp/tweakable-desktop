// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: what an agent may ask about the app's data (data-request.ts), the
// `schema` action. The shape it answers is the database's own (tables first, no
// SQLite table, no shadow table); the empty database it writes in the agent's
// scratch holds NO row of the user's - only the `_migrations` rows, exactly -
// and says what it could not make (a virtual table, an index on a function the
// app registers itself); a link the agent planted at its name is replaced,
// never written through; an app without a database is told so. Then the two
// ways in: the built-in agent's `data_request` tool (agent-tools.ts) and the
// REAL `tweakable-data` program (data-cli.ts, through the launcher the core
// writes on the agent's PATH) against a real hook server (agent-hooks.ts, event
// "Data") - a change request's SQL read from a file and carried whole, its
// answer the user's decision - and the terminal agents' prompt block. The
// change request itself is tested in data-change.test.ts.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  cmdLauncherScript,
  DATA_EVENT,
  HOOK_SOCKET_ENV,
  HOOK_TOKEN_ENV,
  launcherScript,
  parseHookMessage,
  startHookServer,
} from '../src/agent-hooks.ts';
import { agentToolSpecs } from '../src/agent-tools.ts';
import { claudeCodeSystemPrompt } from '../src/claude-code.ts';
import { runChangeJob, runReadJob } from '../src/data-change-runner.ts';
import { parseArgs, withSqlFile } from '../src/data-cli.ts';
import { createDataRequestFlow, type DataRequestFlow } from '../src/data-request-flow.ts';
import {
  buildEmptyDatabase,
  DATA_CLI_NAME,
  dataPrompt,
  EMPTY_DB_FILENAME,
  parseDataRequest,
  readDataSchema,
  runDataSchema,
} from '../src/data-request.ts';
import { startPipeBridgeForProfile, winGuiCageUsable } from '../src/sandbox.ts';
import { plainProgram, SYMLINK_TEST } from './helpers.ts';

const CLI = plainProgram('data-cli');
const coreRoot = path.join(import.meta.dirname, '..');
const WIN = process.platform === 'win32';
const lf = (s: string): string => s.replace(/\r\n/g, '\n');

async function pollUntil(done: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (done()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return done();
}

/**
 * A text no answer may ever carry: the user's own rows.
 */
const SECRET = 'my private note about the worms';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-request-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A copy's data folder with a notes database (as the starter app makes it: a
 * migration record, a table with an AUTOINCREMENT id, an index, a view, a
 * trigger) holding rows of the user's, and the agent's scratch beside it.
 */
function appWithData(t: { after: (fn: () => void) => void }): {
  dbPath: string;
  scratchDir: string;
} {
  const dir = tmpDir(t);
  const dataDir = path.join(dir, 'data');
  const scratchDir = path.join(dir, 'run-scratch');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(scratchDir);
  const dbPath = path.join(dataDir, 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    );
    CREATE TABLE "odd ""name" (k TEXT);
    CREATE INDEX notes_by_title ON notes (title);
    CREATE VIEW recent_notes AS SELECT id, title FROM notes ORDER BY updated_at DESC;
    CREATE TRIGGER notes_touch AFTER UPDATE ON notes BEGIN
      UPDATE notes SET updated_at = 'now' WHERE id = NEW.id;
    END;
    INSERT INTO _migrations VALUES (20261201093000, 'create notes', '2026-12-01T09:30:00Z');
    INSERT INTO _migrations VALUES (20261214101500, 'it''s; DROP TABLE notes; --', '2026-12-14');
    INSERT INTO notes (title, body) VALUES ('Worms', '${SECRET}');
    INSERT INTO notes (title, body) VALUES ('Guitar', '${SECRET} 2');
    INSERT INTO "odd ""name" VALUES ('${SECRET}');
  `);
  db.close();
  return { dbPath, scratchDir };
}

/**
 * The flow over a copy's database, as main.ts builds it, with the runner in
 * this process and no app to stop.
 */
function flowOver(app: { dbPath: string; scratchDir: string }): DataRequestFlow {
  return createDataRequestFlow({
    dbPath: () => app.dbPath,
    storeDir: () => path.dirname(app.scratchDir),
    scratchDir: () => app.scratchDir,
    snapshot: async (src, dest) => {
      const db = new DatabaseSync(src);
      try {
        db.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
      } finally {
        db.close();
      }
    },
    runner: async (job) => runChangeJob(job),
    reader: async (job) => runReadJob(job),
    withAppStopped: (fn) => fn(),
    notify: () => {},
  });
}

const ASK = { agent: 'Test agent', waitMs: 30_000 };

const rows = (file: string, sql: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(file);
  try {
    // Plain objects (node:sqlite's rows have no prototype), so they compare.
    return (db.prepare(sql).all() as Record<string, unknown>[]).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};

// ---------- the request ----------

test('parseDataRequest: an action it knows, and nothing it does not take', () => {
  assert.deepEqual(parseDataRequest({ action: 'schema' }), { action: 'schema' });
  assert.deepEqual(parseDataRequest({ action: 'status' }), { action: 'status' });
  assert.deepEqual(
    parseDataRequest({
      action: 'change',
      title: ' T ',
      explanation: ' why ',
      sql: ' DELETE FROM t ',
    }),
    { action: 'change', title: 'T', explanation: 'why', sql: 'DELETE FROM t' },
  );
  assert.deepEqual(
    parseDataRequest({ action: 'read', title: 'T', explanation: 'why', sql: 'SELECT 1' }),
    { action: 'read', title: 'T', explanation: 'why', sql: 'SELECT 1' },
  );
  assert.match(
    (parseDataRequest({ action: 'read', title: 'T', explanation: 'why' }) as { error: string })
      .error,
    /"read" needs a "sql"/,
  );
  assert.match(
    (
      parseDataRequest({ action: 'read', title: 'T\nU', explanation: 'w', sql: 'SELECT 1' }) as {
        error: string;
      }
    ).error,
    /one line/,
  );
  for (const bad of [
    null,
    'schema',
    ['schema'],
    {},
    { action: '' },
    { action: 7 },
    { action: 'dump' },
    { action: 'SCHEMA' },
    { action: 'schema', table: 'notes' },
  ]) {
    const r = parseDataRequest(bad);
    assert.ok('error' in r, JSON.stringify(bad));
  }
  assert.match((parseDataRequest({ action: 'dump' }) as { error: string }).error, /"schema"/);
  assert.match(
    (parseDataRequest({ action: 'schema', table: 'notes' }) as { error: string }).error,
    /takes no "table" \(it takes nothing\)/,
  );
  assert.match(
    (parseDataRequest({ action: 'change', title: 'T', sql: 'x', why: 'y' }) as { error: string })
      .error,
    /"change" takes no "why" \(it takes "title", "explanation", "sql"\)/,
  );
  assert.match(
    (parseDataRequest({ action: 'change', title: 'T', sql: 'x' }) as { error: string }).error,
    /"change" needs a "explanation"/,
  );
});

// ---------- schema ----------

test('schema: the shape is the database own - tables first, no SQLite table', (t) => {
  const { dbPath } = appWithData(t);
  const schema = readDataSchema(dbPath);
  assert.deepEqual(
    schema.objects.map((o) => `${o.type} ${o.name}`),
    [
      'table _migrations',
      'table notes',
      'table odd "name',
      'index notes_by_title',
      'view recent_notes',
      'trigger notes_touch',
    ],
    'sqlite_sequence (AUTOINCREMENT) is not the app shape',
  );
  const notes = schema.objects.find((o) => o.name === 'notes');
  assert.match(
    notes?.sql ?? '',
    /^CREATE TABLE notes \(\n\s+id INTEGER PRIMARY KEY AUTOINCREMENT,/,
  );
  assert.ok(schema.objects.every((o) => o.sql.endsWith(';') && !o.virtual));
  assert.equal(schema.migrationRows.length, 2);
  assert.equal(schema.migrationsLeftOut, null);
});

test('schema: the answer shows every statement and the empty database, never a row', (t) => {
  const app = appWithData(t);
  const r = runDataSchema(app);
  assert.equal(r.ok, true);
  const file = path.join(app.scratchDir, EMPTY_DB_FILENAME);
  assert.ok(r.text.includes(file), 'the path of the empty database is in the answer');
  assert.match(r.text, /-- table: "notes"\nCREATE TABLE notes \(/);
  assert.match(r.text, /-- table: "odd \\"name"\nCREATE TABLE "odd ""name" \(k TEXT\);/);
  assert.match(r.text, /-- trigger: "notes_touch"\nCREATE TRIGGER notes_touch AFTER UPDATE/);
  assert.match(r.text, /no row of the user's data; only the 2 _migrations rows/);
  assert.match(r.text, /NOT a check against the real rows/);
  assert.ok(!r.text.includes(SECRET), 'no row of the user reaches the agent');
  assert.ok(!r.text.includes('Not in the empty database'));
  // Nothing of the user is in the file either, byte for byte.
  assert.ok(!fs.readFileSync(file).includes(SECRET));
  assert.deepEqual(fs.readdirSync(app.scratchDir), [EMPTY_DB_FILENAME], 'one file, no sidecar');
});

test('schema: the empty database has the shape, the migration record, and no other row', (t) => {
  const app = appWithData(t);
  runDataSchema(app);
  const file = path.join(app.scratchDir, EMPTY_DB_FILENAME);
  const shape = (f: string) =>
    rows(
      f,
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
    );
  assert.deepEqual(shape(file), shape(app.dbPath));
  assert.deepEqual(rows(file, 'SELECT count(*) AS n FROM notes'), [{ n: 0 }]);
  assert.deepEqual(rows(file, 'SELECT count(*) AS n FROM "odd ""name"'), [{ n: 0 }]);
  // The next id starts over: no trace of how many rows the user has.
  assert.deepEqual(rows(file, "SELECT count(*) AS n FROM sqlite_sequence WHERE name = 'notes'"), [
    { n: 0 },
  ]);
  // The migration record is exact, a name that looks like SQL included.
  const migrations = 'SELECT id, name, applied_at FROM _migrations ORDER BY id';
  assert.deepEqual(rows(file, migrations), rows(app.dbPath, migrations));
  assert.equal(rows(file, migrations)[1].name, "it's; DROP TABLE notes; --");
  assert.deepEqual(rows(file, 'PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
  // It works as a database: the app's trigger and view run on what is entered.
  const db = new DatabaseSync(file);
  db.exec("INSERT INTO notes (title) VALUES ('a'); UPDATE notes SET title = 'b'");
  assert.equal((db.prepare('SELECT title AS t FROM recent_notes').get() as { t: string }).t, 'b');
  assert.equal((db.prepare('SELECT updated_at AS u FROM notes').get() as { u: string }).u, 'now');
  db.close();
});

test('schema: asked again, the empty database is a fresh one; the real one is never changed', (t) => {
  const app = appWithData(t);
  const before = fs.readFileSync(app.dbPath);
  runDataSchema(app);
  const file = path.join(app.scratchDir, EMPTY_DB_FILENAME);
  const db = new DatabaseSync(file);
  db.exec("INSERT INTO notes (title) VALUES ('the agent tried something'); DROP VIEW recent_notes");
  db.close();
  assert.equal(runDataSchema(app).ok, true);
  assert.deepEqual(rows(file, 'SELECT count(*) AS n FROM notes'), [{ n: 0 }]);
  assert.deepEqual(rows(file, "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'view'"), [
    { n: 1 },
  ]);
  assert.ok(before.equals(fs.readFileSync(app.dbPath)));
});

test('schema: read while the app holds the database open, with a write not yet committed', (t) => {
  const app = appWithData(t);
  const live = new DatabaseSync(app.dbPath);
  // Closed here, not in an after hook: those run in the order they were added,
  // so the folder would go first - and Windows deletes no open file.
  try {
    live.exec('PRAGMA journal_mode = WAL');
    live.exec("BEGIN; INSERT INTO notes (title) VALUES ('typing...')");
    const r = runDataSchema(app);
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /-- table: "notes"/);
    live.exec('COMMIT');
  } finally {
    live.close();
  }
});

test('schema: what the core cannot make is left out of the empty database, and said', (t) => {
  const app = appWithData(t);
  const db = new DatabaseSync(app.dbPath);
  // The email client's kind of index: on an SQL function the app registers on
  // its own connection (the core's SQLite does not have it).
  db.function('lower_unicode', { deterministic: true }, (s) => String(s).toLowerCase());
  db.exec(`
    CREATE INDEX notes_by_lower_title ON notes (lower_unicode(title));
    CREATE VIRTUAL TABLE notes_search USING fts5(title, body);
    INSERT INTO notes_search VALUES ('Worms', '${SECRET}');
  `);
  db.close();

  const schema = readDataSchema(app.dbPath);
  const names = schema.objects.map((o) => o.name);
  assert.ok(names.includes('notes_search'), 'the virtual table is part of the shape');
  assert.equal(schema.objects.find((o) => o.name === 'notes_search')?.virtual, true);
  assert.deepEqual(
    names.filter((n) => n.startsWith('notes_search_')),
    [],
    'its shadow tables are not',
  );

  const r = runDataSchema(app);
  assert.equal(r.ok, true);
  assert.match(r.text, /CREATE VIRTUAL TABLE notes_search USING fts5\(title, body\);/);
  assert.match(r.text, /Not in the empty database \(the real one has them\):/);
  assert.match(r.text, /- table "notes_search": a virtual table/);
  assert.match(r.text, /- index "notes_by_lower_title": .*lower_unicode/);
  assert.ok(!r.text.includes(SECRET));
  const file = path.join(app.scratchDir, EMPTY_DB_FILENAME);
  assert.deepEqual(
    rows(file, "SELECT name FROM sqlite_schema WHERE name LIKE 'notes_%' ORDER BY name").map(
      (o) => o.name,
    ),
    ['notes_by_title', 'notes_touch'],
  );
  assert.ok(!fs.readFileSync(file).includes(SECRET));
});

test('buildEmptyDatabase runs ONE plain CREATE per object, nothing else', (t) => {
  const dir = tmpDir(t);
  const outside = path.join(dir, 'outside.db');
  const file = path.join(dir, 'empty.db');
  // Statements no SQLite stores as a schema row - a tampered database file
  // could: none of them may run.
  const leftOut = buildEmptyDatabase(
    {
      objects: [
        { type: 'table', name: 'ok', sql: 'CREATE TABLE ok (a);', virtual: false },
        {
          type: 'table',
          name: 'two',
          sql: `CREATE TABLE two (a); ATTACH DATABASE '${outside}' AS o;`,
          virtual: false,
        },
        { type: 'table', name: 'drop', sql: 'DROP TABLE ok;', virtual: false },
        { type: 'index', name: 'vac', sql: `VACUUM INTO '${outside}';`, virtual: false },
        { type: 'index', name: 'orphan', sql: 'CREATE INDEX orphan ON two (a);', virtual: false },
      ],
      migrationRows: [],
      migrationsLeftOut: null,
    },
    file,
  );
  assert.deepEqual(
    leftOut.map((l) => l.name),
    ['two', 'drop', 'vac', 'orphan'],
  );
  assert.equal(fs.existsSync(outside), false);
  assert.deepEqual(
    rows(file, 'SELECT name FROM sqlite_schema').map((o) => o.name),
    ['ok'],
  );
});

test('schema: a migration record too long to be one stays where it is', (t) => {
  const app = appWithData(t);
  const db = new DatabaseSync(app.dbPath);
  db.exec(
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001) ' +
      "INSERT INTO _migrations SELECT i, 'x', 'y' FROM n",
  );
  db.close();
  const r = runDataSchema(app);
  assert.equal(r.ok, true);
  assert.match(r.text, /The _migrations rows are not in it \(it holds more than 10000 rows\)/);
  assert.deepEqual(
    rows(path.join(app.scratchDir, EMPTY_DB_FILENAME), 'SELECT count(*) AS n FROM _migrations'),
    [{ n: 0 }],
  );
});

test(
  'schema: a link planted at the empty database name is replaced, never written through',
  SYMLINK_TEST,
  (t) => {
    const app = appWithData(t);
    const victim = path.join(path.dirname(app.scratchDir), 'the-user-file.txt');
    fs.writeFileSync(victim, 'untouched');
    const file = path.join(app.scratchDir, EMPTY_DB_FILENAME);
    fs.symlinkSync(victim, file);
    assert.equal(runDataSchema(app).ok, true);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
    assert.deepEqual(rows(file, 'SELECT count(*) AS n FROM notes'), [{ n: 0 }]);
  },
);

test('schema: the shape is still answered when the empty database cannot be written', (t) => {
  const app = appWithData(t);
  for (const scratchDir of ['', path.join(app.scratchDir, 'missing')]) {
    const r = runDataSchema({ dbPath: app.dbPath, scratchDir });
    assert.equal(r.ok, true);
    assert.match(r.text, /-- table: "notes"/);
    assert.match(r.text, /The empty database could not be written \(/);
    assert.ok(!r.text.includes('An EMPTY database with this shape is in'));
  }
  assert.deepEqual(fs.readdirSync(app.scratchDir), []);
});

test('an app without a database, or with a file that is not one: a clear no', async (t) => {
  const dir = tmpDir(t);
  const scratchDir = path.join(dir, 'run-scratch');
  fs.mkdirSync(scratchDir);
  const dbPath = path.join(dir, 'data.db');
  const flow = flowOver({ dbPath, scratchDir });
  const none = await flow.handle({ action: 'schema' }, ASK);
  assert.equal(none.ok, false);
  assert.match(none.text, /This app has no database/);
  assert.equal(fs.existsSync(dbPath), false, 'asking never creates one');
  fs.writeFileSync(dbPath, 'this is not a database, it is a text file of some length\n');
  const bad = await flow.handle({ action: 'schema' }, ASK);
  assert.equal(bad.ok, false);
  assert.match(bad.text, /could not be read/);
  assert.deepEqual(fs.readdirSync(scratchDir), []);
  // A request the core does not know is refused before anything is read.
  const unknown = await flow.handle({ action: 'dump', sql: 'SELECT 1' }, ASK);
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /unknown action "dump"/);
});

test('a database with no table yet: an empty shape, an empty database', (t) => {
  const dir = tmpDir(t);
  const scratchDir = path.join(dir, 'run-scratch');
  fs.mkdirSync(scratchDir);
  const dbPath = path.join(dir, 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gone (a); DROP TABLE gone');
  db.close();
  const r = runDataSchema({ dbPath, scratchDir });
  assert.equal(r.ok, true);
  assert.match(r.text, /^The app's database has no table yet\./);
  assert.deepEqual(
    rows(path.join(scratchDir, EMPTY_DB_FILENAME), 'SELECT * FROM sqlite_schema'),
    [],
  );
});

// ---------- the built-in agent's tool ----------

test('data_request: offered only when injected; a refusal is a tool error', async (t) => {
  const dir = tmpDir(t);
  assert.equal(
    agentToolSpecs({ appDir: dir }).some((s) => s.name === 'data_request'),
    false,
    'an app without a database gets no such tool',
  );
  const calls: Record<string, unknown>[] = [];
  const spec = agentToolSpecs({
    appDir: dir,
    dataRequest: async (input) => {
      calls.push(input);
      return input.action === 'schema'
        ? { ok: true, text: 'THE SHAPE' }
        : { ok: false, text: 'data request: unknown action' };
    },
  }).find((s) => s.name === 'data_request');
  assert.ok(spec);
  assert.match(spec.description, /You cannot open the data yourself/);
  assert.match(spec.description, /shows no row of the user's data and asks the user nothing/);
  assert.match(
    spec.description,
    /A change to the STRUCTURE \(CREATE, ALTER, DROP\) is refused: that is a migration file/,
  );
  assert.match(spec.description, /The USER decides: they can try it on a copy, run it, or decline/);
  assert.match(spec.description, /never ask again for a request the user declined/);
  assert.match(spec.description, /`read` - asks to SEE rows .* The USER sees the rows first/);
  assert.deepEqual((spec.inputSchema.properties as { action: { enum: string[] } }).action.enum, [
    'schema',
    'change',
    'read',
    'status',
  ]);
  assert.deepEqual(Object.keys(spec.inputSchema.properties as object), [
    'action',
    'title',
    'explanation',
    'sql',
  ]);
  assert.equal(await spec.execute({ action: 'schema' }), 'THE SHAPE');
  await assert.rejects(spec.execute({ action: 'dump' }), /unknown action/);
  assert.deepEqual(calls, [{ action: 'schema' }, { action: 'dump' }]);
});

test('data_request -> the real handler: the shape, and the empty database in the scratch', async (t) => {
  const app = appWithData(t);
  const spec = agentToolSpecs({
    appDir: tmpDir(t),
    dataRequest: (input, signal) => flowOver(app).handle(input, { ...ASK, signal }),
  }).find((s) => s.name === 'data_request');
  assert.ok(spec);
  const out = await spec.execute({ action: 'schema' });
  assert.match(out, /-- table: "notes"/);
  assert.ok(out.includes(path.join(app.scratchDir, EMPTY_DB_FILENAME)));
  assert.ok(!out.includes(SECRET));
  await assert.rejects(spec.execute({ action: 'schema', table: 'notes' }), /takes no "table"/);
});

// ---------- the terminal agents' command ----------

test('tweakable-data parseArgs: the action + --name value pairs; usage on a bad line', () => {
  assert.deepEqual(parseArgs(['schema']), { action: 'schema' });
  assert.deepEqual(parseArgs(['schema', '--table', 'my notes', '--x=1']), {
    action: 'schema',
    table: 'my notes',
    x: '1',
  });
  for (const bad of [
    [],
    ['--help'],
    ['-h'],
    ['--schema'],
    ['schema', 'notes'],
    ['schema', '--x'],
  ]) {
    const r = parseArgs(bad);
    assert.ok('error' in r, JSON.stringify(bad));
  }
  assert.match((parseArgs([]) as { error: string }).error, /Usage: tweakable-data/);
  assert.match((parseArgs([]) as { error: string }).error, /change --title T --explanation E/);
});

test('tweakable-data --file: the SQL is read by the command, and becomes the request', () => {
  const req = { action: 'change', title: 'T', explanation: 'E', file: 'request.sql' };
  assert.deepEqual(
    withSqlFile(req, (file) => `-- from ${file}\nDELETE FROM notes;`),
    {
      action: 'change',
      title: 'T',
      explanation: 'E',
      sql: '-- from request.sql\nDELETE FROM notes;',
    },
  );
  assert.deepEqual(withSqlFile({ action: 'schema' }), { action: 'schema' });
  assert.match(
    (withSqlFile({ ...req, sql: 'DELETE FROM notes' }) as { error: string }).error,
    /give --file or --sql, not both/,
  );
  assert.match(
    (
      withSqlFile({ ...req, file: path.join(os.tmpdir(), 'tw-no-such-file.sql') }) as {
        error: string;
      }
    ).error,
    /^cannot read .*tw-no-such-file\.sql \(/,
  );
});

test('parseHookMessage accepts a Data request object only', () => {
  assert.deepEqual(parseHookMessage('{"token":"t","event":"Data","request":{"action":"schema"}}'), {
    token: 't',
    event: DATA_EVENT,
    request: { action: 'schema' },
  });
  assert.equal(parseHookMessage('{"token":"t","event":"Data"}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"Data","request":"schema"}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"Data","request":[1]}'), null);
});

// Windows: the hook server listens on loopback TCP and the core fronts it with
// the helper's pipe bridge (TWEAKABLE_HOOK_SOCKET = that pipe), and the
// launcher is a .cmd - as terminal-agents.ts getAgentHooks sets it up for the
// caged agent.
test(
  'tweakable-data: one request over the hook channel, the answer printed, exit = ok',
  { skip: WIN && !winGuiCageUsable(coreRoot) ? 'no prebuilt helper for this arch' : false },
  async (t) => {
    const app = appWithData(t);
    const flow = flowOver(app);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-'));
    const server = await startHookServer(dir, { tcp: WIN });
    const bridge = WIN
      ? await startPipeBridgeForProfile(coreRoot, 'Tweakable.Test.DataCli', server.port as number)
      : null;
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-bin-'));
    const launcher = path.join(binDir, WIN ? `${DATA_CLI_NAME}.cmd` : DATA_CLI_NAME);
    try {
      const inv = {
        file: process.execPath,
        prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', CLI],
        env: {},
      };
      if (WIN) fs.writeFileSync(launcher, cmdLauncherScript(inv));
      else fs.writeFileSync(launcher, launcherScript(inv), { mode: 0o755 });
      const requests: unknown[] = [];
      const reproRequests: unknown[] = [];
      const events: string[] = [];
      const reg = server.register(
        (e) => {
          events.push(e);
        },
        undefined,
        async (request) => {
          reproRequests.push(request);
          return { ok: true, text: 'repro' };
        },
        async (request) => {
          requests.push(request);
          return flow.handle(request, ASK);
        },
      );
      // A session with the app copy's command only: its Data requests are
      // refused.
      const noData = server.register(
        () => {},
        undefined,
        async () => ({ ok: true, text: 'repro' }),
      );
      // Windows: the pipe in front of the TCP server, where the core points the
      // caged agent.
      const channel = (env: Record<string, string>): Record<string, string> =>
        bridge ? { ...env, [HOOK_SOCKET_ENV]: bridge.pipePath } : env;
      const run = (env: Record<string, string>, args: string[]) =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const childEnv = {
            PATH: process.env.PATH ?? '',
            SystemRoot: process.env.SystemRoot ?? '',
            ...env,
          };
          // A .cmd only starts through the shell (node refuses it otherwise),
          // which takes ONE command line: each argument quoted, as an agent's
          // own shell hands them over (node joins them unquoted).
          const child = WIN
            ? spawn(`"${launcher}" ${args.map((a) => `"${a}"`).join(' ')}`, {
                env: childEnv,
                shell: true,
              })
            : spawn(launcher, args, { env: childEnv });
          let out = '';
          let err = '';
          child.stdout.on('data', (b: Buffer) => (out += b.toString()));
          child.stderr.on('data', (b: Buffer) => (err += b.toString()));
          child.on('close', (code) => resolve({ code, out, err }));
        });

      const ok = await run(channel(reg.env), ['schema']);
      assert.equal(ok.code, 0, ok.err);
      assert.match(lf(ok.out), /-- table: "notes"\nCREATE TABLE notes \(/);
      const file = path.join(app.scratchDir, EMPTY_DB_FILENAME);
      assert.ok(ok.out.includes(file));
      assert.ok(!ok.out.includes(SECRET));
      assert.deepEqual(rows(file, 'SELECT count(*) AS n FROM notes'), [{ n: 0 }]);
      assert.deepEqual(requests[0], { action: 'schema' });
      // What the core refuses is printed, with exit 1.
      const refused = await run(channel(reg.env), ['schema', '--table', 'notes']);
      assert.equal(refused.code, 1);
      assert.match(lf(refused.out), /^data request: "schema" takes no "table"/);

      // A change request: its SQL comes from a file the command reads, far
      // longer than any other hook message, and the command's answer is the
      // user's decision.
      const sqlFile = path.join(binDir, 'request.sql');
      const filler = `/* ${'padding '.repeat(4000)} */\n`;
      fs.writeFileSync(sqlFile, `${filler}DELETE FROM notes WHERE title = 'Guitar';\n`);
      assert.ok(fs.statSync(sqlFile).size > 30_000, 'longer than a hook line');
      const change = run(channel(reg.env), [
        'change',
        '--title',
        'Remove the Guitar note',
        '--explanation',
        'You asked to delete it.',
        '--file',
        sqlFile,
      ]);
      assert.ok(
        await pollUntil(() => flow.state().pending !== null),
        'the request reached the core',
      );
      const pending = flow.state().pending!;
      assert.equal(pending.title, 'Remove the Guitar note');
      assert.equal(pending.sql.length, fs.readFileSync(sqlFile, 'utf8').trim().length);
      assert.deepEqual(await flow.run(pending.id), { ok: true });
      const ran = await change;
      assert.equal(ran.code, 0, ran.err);
      assert.match(
        lf(ran.out),
        /^The user ran the data request "Remove the Guitar note"\. Rows: notes: 1 deleted\./,
      );
      assert.deepEqual(rows(app.dbPath, 'SELECT title FROM notes'), [{ title: 'Worms' }]);
      const status = await run(channel(reg.env), ['status']);
      assert.equal(status.code, 0);
      assert.equal(status.out, ran.out);
      // A read request: the user sees the rows first, then shares them - and
      // only then does the command print them.
      const read = run(channel(reg.env), [
        'read',
        '--title',
        'The notes left',
        '--explanation',
        'To check the delete.',
        '--sql',
        'SELECT id, title, body FROM notes',
      ]);
      assert.ok(await pollUntil(() => flow.state().pending?.kind === 'read'), 'the read arrived');
      const asked = flow.state().pending!;
      assert.deepEqual(await flow.tryIt(asked.id), { ok: true });
      assert.deepEqual(flow.share(asked.id), { ok: true });
      const shared = await read;
      assert.equal(shared.code, 0, shared.err);
      assert.match(
        lf(shared.out),
        /^The user SHARED the rows of the read request "The notes left"/,
      );
      assert.ok(
        lf(shared.out).includes(`Columns: ["id","title","body"]\n`) &&
          lf(shared.out).includes(`[1,"Worms","${SECRET}"]\n`),
        shared.out,
      );
      // Not shared: the command prints the decline, never a row.
      const notShared = run(channel(reg.env), [
        'read',
        '--title=Every note',
        '--explanation=x',
        '--sql=SELECT * FROM notes',
      ]);
      assert.ok(await pollUntil(() => flow.state().pending?.title === 'Every note'));
      const second = flow.state().pending!;
      await flow.tryIt(second.id);
      assert.deepEqual(flow.decline(second.id), { ok: true });
      const declined = await notShared;
      assert.equal(declined.code, 0);
      assert.match(lf(declined.out), /^The user did NOT share the rows/);
      assert.ok(!declined.out.includes(SECRET));
      const write = await run(channel(reg.env), [
        'read',
        '--title=x',
        '--explanation=x',
        '--sql',
        "UPDATE notes SET body = ''",
      ]);
      assert.equal(write.code, 1);
      assert.match(lf(write.out), /^Read request refused: a read request is one SELECT/);
      // Refused by the rules: printed, exit 1, and the user never sees it.
      const shape = await run(channel(reg.env), [
        'change',
        '--title=Add a column',
        '--explanation=x',
        '--sql',
        'ALTER TABLE notes ADD COLUMN pinned INTEGER',
      ]);
      assert.equal(shape.code, 1);
      assert.match(lf(shape.out), /^Data request refused: ALTER changes the SHAPE/);
      assert.equal(flow.state().pending, null);
      // A file that is not there: the command's own error, before any request.
      const noFile = await run(channel(reg.env), ['change', '--title', 'x', '--file', 'nope.sql']);
      assert.equal(noFile.code, 2);
      assert.match(noFile.err, /cannot read nope\.sql/);
      const unknown = await run(channel(reg.env), ['dump']);
      assert.equal(unknown.code, 1);
      assert.match(lf(unknown.out), /unknown action "dump"/);
      assert.deepEqual(events, [], 'a Data request is never a turn event');
      assert.deepEqual(reproRequests, [], 'nor a request to the app copy');
      // Refused: a session without onData, a forged token, no core env, a bad
      // command line.
      const denied = await run(channel(noData.env), ['schema']);
      assert.equal(denied.code, 1);
      assert.match(denied.err, /tweakable-data: Tweakable refused the request/);
      assert.equal(
        (await run(channel({ ...reg.env, [HOOK_TOKEN_ENV]: 'f'.repeat(64) }), ['schema'])).code,
        1,
      );
      const noCore = await run({}, ['schema']);
      assert.equal(noCore.code, 1);
      assert.match(noCore.err, /not started by Tweakable/);
      const usage = await run(channel(reg.env), ['schema', 'notes']);
      assert.equal(usage.code, 2);
      assert.match(usage.err, /Usage: tweakable-data/);
      assert.equal(requests.length, 9);
    } finally {
      bridge?.close();
      server.close();
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  },
);

test('a handler that throws answers the command with the error, exit 1', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-'));
  const server = await startHookServer(dir, { tcp: WIN });
  t.after(() => server.close());
  const reg = server.register(
    () => {},
    undefined,
    undefined,
    () => Promise.reject(new Error('the database is locked')),
  );
  const net = await import('node:net');
  const answer = await new Promise<string>((resolve, reject) => {
    const sock = server.socketPath
      ? net.connect(server.socketPath)
      : net.connect(server.port as number, '127.0.0.1');
    let got = '';
    sock.setEncoding('utf8');
    sock.on('connect', () =>
      sock.write(
        JSON.stringify({
          token: reg.env[HOOK_TOKEN_ENV],
          event: DATA_EVENT,
          request: { action: 'schema' },
        }) + '\n',
      ),
    );
    sock.on('data', (c: string) => (got += c));
    sock.on('end', () => resolve(got));
    sock.on('error', reject);
  });
  assert.equal(answer, 'ok\n{"ok":false,"text":"the database is locked"}\n');
});

// ---------- what the terminal agents are told ----------

test('the terminal prompt block: only for an app with a database, placed before AGENTS.md', () => {
  assert.equal(dataPrompt(false), '');
  const block = dataPrompt(true);
  assert.match(block, /^# The app's data\n/);
  assert.match(block, /You cannot open the app's data/);
  assert.match(block, /`tweakable-data schema`/);
  assert.match(block, /shows no row of the user's data and asks the user nothing/);
  assert.match(
    block,
    /`tweakable-data change --title "\.\.\." --explanation "\.\.\." --file request\.sql`/,
  );
  assert.match(block, /The USER decides in the Assistant window/);
  assert.match(
    block,
    /`tweakable-data read --title "\.\.\." --explanation "\.\.\." --file query\.sql`/,
  );
  assert.match(block, /The USER sees the rows first/);
  assert.match(block, /`tweakable-data status`/);
  assert.match(block, /never ask again for a request the user declined/);
  const prompt = claudeCodeSystemPrompt({
    builtIn: 'B',
    applyMode: 'M',
    audience: 'A',
    shared: '',
    appLog: 'LOGBLOCK',
    repro: 'REPROBLOCK',
    data: block,
    appInstructions: 'APP',
  });
  assert.ok(prompt.indexOf(block) > prompt.indexOf('LOGBLOCK'));
  assert.ok(prompt.indexOf(block) < prompt.indexOf('REPROBLOCK'));
  assert.ok(prompt.indexOf(block) < prompt.indexOf('APP'));
  // Without it, the prompt is what it was.
  const without = claudeCodeSystemPrompt({
    builtIn: 'B',
    applyMode: 'M',
    audience: 'A',
    shared: '',
    appInstructions: 'APP',
  });
  assert.ok(!without.includes("The app's data"));
});

test("the agents' instructions: no access to the data, and what replaces it", () => {
  const asset = (name: string): string =>
    fs.readFileSync(path.join(import.meta.dirname, '..', 'assets', name), 'utf8');
  const builtIn = asset('built-in-agents.md');
  const cli = asset('agent-cli-instructions.md');
  // The built-in Assistant asks with its tool, a terminal with its command.
  const asks: [string, (action: string) => string][] = [
    [builtIn, (action) => `\`data_request\` \`${action}\``],
    [cli, (action) => `\`${DATA_CLI_NAME} ${action}\``],
  ];
  for (const [text, ask] of asks) {
    assert.match(text, /kept by Tweakable OUTSIDE/);
    assert.match(text, /`TWEAKABLE_APP_DIR`/);
    assert.match(text, /`TWEAKABLE_APP_SOURCE_DIR`/);
    for (const action of ['schema', 'change', 'read'])
      assert.ok(text.includes(ask(action)), ask(action));
    assert.match(text, /new migration/);
    assert.match(text, /throwaway database/);
  }
  // The terminals' own section never takes the title of the prompt block.
  assert.ok(!cli.includes("## The app's data\n"));
  assert.ok(cli.includes('"The app\'s data" below'));
});
