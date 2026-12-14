//==============================================================================
// Unit test for the migrations (migrate.ts): which files are migrations, and
// which ones run on a database. Runs against in-memory SQLite databases.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

import { migrationsFromFiles, runMigrations, type Migration } from './migrate';

/**
 * A migration that creates one empty table named after it.
 */
const creates = (id: number, name: string): Migration => ({
  id,
  name,
  sql: `CREATE TABLE ${name} (id INTEGER PRIMARY KEY);`,
});

/**
 * The ids recorded in _migrations, ascending.
 */
const recorded = (database: DatabaseSync): number[] =>
  (database.prepare('SELECT id FROM _migrations ORDER BY id').all() as { id: number }[]).map(
    (row) => row.id,
  );

/**
 * The names of the database's own tables (not _migrations), sorted.
 */
const tables = (database: DatabaseSync): string[] =>
  (
    database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);

describe('migrationsFromFiles', () => {
  it('reads the id and the name from the file name', () => {
    const migrations = migrationsFromFiles({
      './migrations/20261211153045_add_tags.sql': 'B',
      './migrations/3_initial_schema.sql': 'A',
      './migrations/20250102030405_add_due_date.sql': 'C',
    });
    expect([...migrations].sort((a, b) => a.id - b.id)).toEqual([
      { id: 3, name: 'initial_schema', sql: 'A' },
      { id: 20250102030405, name: 'add_due_date', sql: 'C' },
      { id: 20261211153045, name: 'add_tags', sql: 'B' },
    ]);
  });

  it('refuses a file whose name is not <id>_<name>.sql', () => {
    expect(() => migrationsFromFiles({ './migrations/add_tags.sql': '' })).toThrow(/add_tags\.sql/);
    expect(() => migrationsFromFiles({ './migrations/4.sql': '' })).toThrow(/4\.sql/);
    expect(() => migrationsFromFiles({ './migrations/99999999999999999999_x.sql': '' })).toThrow(
      /<id>_<name>\.sql/,
    );
  });

  it('refuses two files with the same id', () => {
    expect(() =>
      migrationsFromFiles({
        './migrations/4_add_tags.sql': '',
        './migrations/4_add_due_date.sql': '',
      }),
    ).toThrow(/4_add_tags\.sql.*4_add_due_date\.sql.*same id/);
  });
});

describe('runMigrations', () => {
  it('runs each migration once, in ascending id order', () => {
    const database = new DatabaseSync(':memory:');
    const second: Migration = { id: 5, name: 'b', sql: 'ALTER TABLE a ADD COLUMN extra TEXT;' };
    // Given out of order: the ALTER needs the table of the lower id.
    runMigrations(database, [second, creates(3, 'a')]);
    expect(recorded(database)).toEqual([3, 5]);

    // A second run has nothing left to do (running "a" again would throw).
    runMigrations(database, [second, creates(3, 'a')]);
    expect(recorded(database)).toEqual([3, 5]);
    database.close();
  });

  it('runs a migration that arrives late with a LOWER id than one already run', () => {
    const database = new DatabaseSync(':memory:');
    const base = creates(3, 'notes');
    const mine = creates(20261211153045, 'tags');
    runMigrations(database, [base, mine]);

    // An update of the app brings the maker's migration, written before mine.
    const theirs = creates(20261101090000, 'due_dates');
    runMigrations(database, [base, theirs, mine]);
    expect(recorded(database)).toEqual([3, 20261101090000, 20261211153045]);
    expect(tables(database)).toEqual(['due_dates', 'notes', 'tags']);
    database.close();
  });

  it('a migration that fails leaves nothing of itself and is not recorded', () => {
    const database = new DatabaseSync(':memory:');
    const broken: Migration = {
      id: 4,
      name: 'broken',
      sql: 'CREATE TABLE half (id INTEGER PRIMARY KEY); CREATE TABLE notes (id INTEGER);',
    };
    expect(() => runMigrations(database, [creates(3, 'notes'), broken, creates(5, 'c')])).toThrow(
      /notes/,
    );
    // The one before it stays, the ones after it wait for the fix.
    expect(recorded(database)).toEqual([3]);
    expect(tables(database)).toEqual(['notes']);

    // Fixed: it runs, then the ones after it.
    runMigrations(database, [creates(3, 'notes'), creates(4, 'half'), creates(5, 'c')]);
    expect(recorded(database)).toEqual([3, 4, 5]);
    database.close();
  });
});
