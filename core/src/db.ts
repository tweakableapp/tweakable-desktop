// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// db.ts - the core's own SQLite database (better-sqlite3),
// `<userData>/core.db`.
//
// Distinct from an app's own data.db: core.db holds core-owned state the agent
// must never reach (the settings, the assistant's conversations and compose
// history, the encrypted secret vault). It lives outside every app folder and
// outside the agent's write scope.
//
// getDbClient(context) is the single choke point every query goes through:
// inside runInTransaction the context carries the transaction's connection,
// otherwise the shared one is used (db-utils.ts).
//==============================================================================

import BetterSqlite3 from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { ContextServer } from './context-server';
import type { ShellConfig } from './shell-config';

let db: BetterSqlite3.Database | null = null;

/**
 * Numbered, forward-only migrations, each run once in order and recorded in
 * _migrations. A new migration takes the next id.
 */
const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 4,
    name: 'initial_schema',
    sql: `
      -- The whole settings document (shell-config.ts): small, read often, written rarely, so one JSON
      -- row with an atomic read-modify-write is all it needs.
      CREATE TABLE core_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data TEXT NOT NULL
      );

      -- The assistant's conversations (conversations.ts), per app; messages as JSON (attachment
      -- bytes stripped - the files live under uploads/<id>/).
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        messages TEXT NOT NULL
      );
      CREATE INDEX conversations_app_updated ON conversations (app_id, updated_at DESC);

      -- The text of each message the user sent (compose-history.ts), per app, for the composer's
      -- up-arrow recall.
      CREATE TABLE compose_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX compose_history_app_created ON compose_history (app_id, created_at DESC, id DESC);

      -- Provider API keys + subscription tokens (secret-vault.ts), encrypted with the OS keychain
      -- (Electron safeStorage). enc = 'safeStorage', or 'plain' where the OS offers no encryption.
      CREATE TABLE core_secrets (
        name TEXT PRIMARY KEY,
        value BLOB NOT NULL,
        enc TEXT NOT NULL
      );
    `,
  },
];

/**
 * Open (or create) core.db, run pending migrations and seed the single config
 * row. Called once at launch, before any config read; a no-op when already
 * open. `firstConfig` is what the config row starts with when this call creates
 * it - a brand-new core.db (first-config.ts openCoreDb: the assistant in the
 * system's language); an existing row is never touched.
 */
export function initDb(userDataDir: string, firstConfig: ShellConfig = {}): void {
  if (db) return;
  // The command-line modes (e.g. --reset-app) run before Electron's whenReady()
  // creates userData, so on a first-ever install the directory may not exist
  // yet.
  fs.mkdirSync(userDataDir, { recursive: true });
  // Every open app runs its own core on this same file: a write waits up to 5 s
  // for another core's instead of failing (see updateConfig in
  // shell-config.ts).
  db = new BetterSqlite3(path.join(userDataDir, 'core.db'), { timeout: 5000 });
  // The default rollback journal (not WAL) leaves no side files behind while
  // the connection is idle.
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare('INSERT OR IGNORE INTO core_config (id, data) VALUES (1, ?)').run(
    JSON.stringify(firstConfig),
  );
}

/**
 * The db connection to use for a query. Inside runInTransaction() the context
 * carries the transaction's connection; otherwise the shared one. ALWAYS pass
 * the context so a query run inside a transaction joins it.
 */
export function getDbClient(context?: ContextServer): BetterSqlite3.Database {
  const tx = context?.getTransactionalDbClient();
  if (tx) return tx;
  if (!db) throw new Error('Database not initialized');
  return db;
}

/**
 * Apply any migrations whose id is newer than the last one recorded.
 */
function runMigrations(client: BetterSqlite3.Database): void {
  client.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const row = client.prepare('SELECT MAX(id) AS max FROM _migrations').get() as {
    max: number | null;
  };
  const current = row?.max ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.id <= current) continue;
    client.transaction(() => {
      client.exec(migration.sql);
      client
        .prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.id, migration.name, Date.now());
    })();
  }
}

/**
 * Close the connection on shutdown.
 */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
