//==============================================================================
// migrate.ts - the database's migrations: turns the files of the migrations/
// folder (db.ts reads them) into migrations, and runs the ones this database
// has not run yet.
//
// One migration = one file, `<id>_<name>.sql`. The id of a new one is the UTC
// date and time it is written at (YYYYMMDDHHMMSS). Two people who each add a
// migration to their copy of the app (its maker in a newer version, its user
// with the assistant) then never write to the same file nor pick the same id,
// so an update of the app merges with the user's changes and both migrations
// run.
//
// A migration runs when its id is not recorded in _migrations - not "when its
// id is above the highest one recorded": one that arrives late with a lower id
// (the maker's, written before the user's own) still runs.
//==============================================================================

import type { DatabaseSync } from 'node:sqlite';

/**
 * One forward-only change to the database's shape, run once per database.
 */
export interface Migration {
  /**
   * What _migrations records it under: unique among the app's migrations.
   */
  id: number;
  /**
   * A short name, for the person reading _migrations.
   */
  name: string;
  /**
   * The SQL to run, in one transaction.
   */
  sql: string;
}

/**
 * The migrations held by these files (path -> SQL text). The file's name is
 * `<id>_<name>.sql`; the folders before it do not matter. Throws on a name of
 * another shape and on an id used twice, so neither is ever skipped silently.
 */
export function migrationsFromFiles(files: Record<string, string>): Migration[] {
  const migrations: Migration[] = [];
  const fileOfId = new Map<number, string>();
  for (const [filePath, sql] of Object.entries(files)) {
    const file = filePath.slice(filePath.lastIndexOf('/') + 1);
    const match = /^(\d+)_(.+)\.sql$/.exec(file);
    const id = match ? Number(match[1]) : NaN;
    if (!match || !Number.isSafeInteger(id)) {
      throw new Error(`Migration file "${file}": its name must be <id>_<name>.sql`);
    }
    const other = fileOfId.get(id);
    if (other) {
      throw new Error(`Migration files "${other}" and "${file}" have the same id: rename one`);
    }
    fileOfId.set(id, file);
    migrations.push({ id, name: match[2], sql });
  }
  return migrations;
}

/**
 * Run, in ascending id order, every migration this database has not recorded in
 * _migrations yet. Each one runs in its own transaction: when it fails, nothing
 * of it stays, it is not recorded, and the error is thrown (the ones before it
 * stay applied).
 */
export function runMigrations(database: DatabaseSync, migrations: Migration[]): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const rows = database.prepare('SELECT id FROM _migrations').all() as { id: number }[];
  const applied = new Set(rows.map((row) => row.id));
  for (const migration of [...migrations].sort((a, b) => a.id - b.id)) {
    if (applied.has(migration.id)) continue;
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
