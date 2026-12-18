//==============================================================================
// db.ts - the app's own SQLite database (data.db), on node:sqlite.
//
// The app's database, owned by the app and reshaped with the assistant -
// distinct from the core's own core.db. node:sqlite is built into the bundled
// node, so there is no native module to rebuild.
//
// data.db lives in the app's data folder: the app's main process
// (electron/main.cjs) starts this server with TWEAKABLE_APP_DIR, which the core
// sets to a folder it keeps for this copy of the app - outside the app folder
// since Tweakable 1.7, so the assistant that reshapes the code never reaches
// the data. Without it (`vite preview`, a bare `node build`, a run without the
// core), the working directory is used.
//
// getDbClient(context) is the single choke point every query goes through: the
// transaction's connection inside runInTransaction, the shared one otherwise
// (dbUtils.ts takes care of the turns).
//==============================================================================

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { ContextServer } from './context';
import { migrationsFromFiles, runMigrations } from './migrate';

let db: DatabaseSync | null = null;

/**
 * The app's migrations, one file each in migrations/ (`<id>_<name>.sql`), read
 * at build time. To change the database's shape, add a file there: migrate.ts
 * tells how it is named and when it runs. The sample tables show the db +
 * transactional context pattern end to end; reshape or replace them as the app
 * grows.
 */
const MIGRATIONS = migrationsFromFiles(
  import.meta.glob<string>('./migrations/*.sql', { query: '?raw', import: 'default', eager: true }),
);

/**
 * The folder that holds data.db: TWEAKABLE_APP_DIR (set by the core), else the
 * working directory (a run without the core starts the server from the app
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
  runMigrations(database, MIGRATIONS);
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
