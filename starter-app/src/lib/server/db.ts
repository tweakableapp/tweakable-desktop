//==============================================================================
// db.ts - the app's own SQLite database (data.db), on node:sqlite.
//
// The app's database, owned by the app and reshaped with the assistant -
// distinct from the core's own core.db. node:sqlite is built into the bundled
// node, so there is no native module to rebuild.
//
// data.db lives in the app folder, so the whole app - code + data - stays one
// movable folder. The app's main process (electron/main.cjs) starts this server
// with TWEAKABLE_APP_DIR, which the core sets to the app folder. Without it
// (`vite preview`, a bare `node build`, a run without the core), the working
// directory is used.
//
// getDbClient(context) is the single choke point every query goes through: the
// transaction's connection inside runInTransaction, the shared one otherwise
// (dbUtils.ts takes care of the turns).
//==============================================================================

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { ContextServer } from './context';

let db: DatabaseSync | null = null;

/**
 * Numbered, forward-only migrations, each run once in order and recorded in
 * _migrations. A new migration takes the next id. The sample tables show the
 * db + transactional context pattern end to end; reshape or replace them as the
 * app grows.
 */
const MIGRATIONS = [
  {
    id: 3,
    name: 'initial_schema',
    sql: `
      -- A note: a title, an optional body, a color (one of NOTE_COLORS in lib/common/notes.ts) and its
      -- card on the board: position + size (board_h NULL = the height fits the text until the user
      -- resizes it). list_order = its place in the list (ascending). Times are epoch ms.
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL,
        board_x INTEGER NOT NULL DEFAULT 0,
        board_y INTEGER NOT NULL DEFAULT 0,
        board_w INTEGER NOT NULL,
        board_h INTEGER,
        list_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- Small app state as key -> text value: the UI layout (JSON), the language, the welcome and
      -- sample-notes flags. Kept here rather than in localStorage, which is keyed by origin and the
      -- app gets a fresh loopback port at each launch.
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
];

/**
 * The app folder that holds data.db: TWEAKABLE_APP_DIR (set by the core), else
 * the working directory (a run without the core starts the server from the app
 * folder).
 */
function appDataDir(): string {
  return process.env.TWEAKABLE_APP_DIR || process.cwd();
}

/**
 * Open the database and run pending migrations. Lazily called on first query.
 */
function open(): DatabaseSync {
  const file = path.join(appDataDir(), 'data.db');
  const database = new DatabaseSync(file);
  // busy_timeout: another process may hold the file's write lock for a moment
  // (a second copy of the app, a backup tool): wait up to 5 s for it instead of
  // failing at once with "database is locked" (node:sqlite's default timeout is
  // 0). It is what lets BEGIN IMMEDIATE wait its turn (dbUtils.ts).
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  runMigrations(database);
  return database;
}

/**
 * The db connection to use for a query: the transaction's inside
 * runInTransaction(), otherwise the shared one (opened, and migrated, on first
 * use).
 */
export function getDbClient(context: ContextServer): DatabaseSync {
  const tx = context.getTransactionalDbClient();
  if (tx) return tx;
  if (!db) db = open();
  return db;
}

/**
 * Close the shared connection (the next query opens it again). For tests that
 * delete their throwaway database folder afterwards: Windows refuses to delete
 * a file that is still open.
 */
export function closeDb(): void {
  db?.close();
  db = null;
}

/**
 * Apply any migrations whose id is newer than the last one recorded.
 */
function runMigrations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const row = database.prepare('SELECT MAX(id) AS max FROM _migrations').get() as {
    max: number | null;
  } | null;
  const current = row?.max ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.id <= current) continue;
    database.exec('BEGIN');
    try {
      database.exec(migration.sql);
      database
        .prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.id, migration.name, Date.now());
      database.exec('COMMIT');
    } catch (err) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Nothing to roll back - surface the original error.
      }
      throw err;
    }
  }
}
