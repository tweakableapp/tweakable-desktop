// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The core.db open path (db.ts / initDb). Runs headless via the
// node:sqlite-backed core.db (see core-db-fixture.ts).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { initDb, closeDb, getDbClient } from '../src/db.ts';

// The command-line modes (e.g. --reset-app) run before Electron creates
// userData: on a first-ever install initDb must create the directory rather
// than let better-sqlite3 throw "directory does not exist".
test('initDb creates a missing userData directory before opening core.db', (t) => {
  closeDb();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-coredb-mkdir-'));
  // A nested path that does NOT exist yet - the fresh-install case (userData
  // never created).
  const userDataDir = path.join(base, 'tweakable-desktop', 'cores', '1');
  t.after(() => {
    closeDb();
    fs.rmSync(base, { recursive: true, force: true });
  });

  assert.equal(fs.existsSync(userDataDir), false, 'precondition: dir absent');
  assert.doesNotThrow(() => initDb(userDataDir), 'initDb must not throw on a missing dir');
  assert.doesNotThrow(() => getDbClient(), 'db opened');
  assert.equal(
    fs.existsSync(path.join(userDataDir, 'core.db')),
    true,
    'core.db created in the new dir',
  );
});

const migrationIds = () =>
  (getDbClient().prepare('SELECT id FROM _migrations').all() as { id: number }[]).map((r) => r.id);
const storedConfig = () =>
  (getDbClient().prepare('SELECT data FROM core_config WHERE id = 1').get() as { data: string })
    .data;

test('initDb creates the whole schema in one migration and seeds an empty config', (t) => {
  closeDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-coredb-schema-'));
  t.after(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  initDb(dir);
  const db = getDbClient();
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
  for (const name of [
    '_migrations',
    'compose_history',
    'conversations',
    'core_config',
    'core_secrets',
  ]) {
    assert.ok(tables.includes(name), `table ${name}`);
  }
  assert.deepEqual(migrationIds(), [4]);
  assert.equal(storedConfig(), '{}');

  // Re-opening applies nothing and keeps the stored config.
  db.prepare('UPDATE core_config SET data = ? WHERE id = 1').run('{"zoom":1.1}');
  closeDb();
  initDb(dir);
  assert.deepEqual(migrationIds(), [4]);
  assert.equal(storedConfig(), '{"zoom":1.1}');
});
