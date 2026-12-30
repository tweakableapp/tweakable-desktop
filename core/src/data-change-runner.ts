// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-change-runner.ts - runs ONE data request on a database: a CHANGE
// request (data-change.ts) and exactly what it changed, or a READ request
// (data-read.ts) and the rows it finds. A program of its own, run by the
// core's bundled node (data-change.ts spawnChangeRunner): the SQL was written
// by an AI, and a statement that never ends must not freeze the core - the core
// kills this process on a time-out, and SQLite then rolls its transaction back.
// It uses node:sqlite, the SQLite the apps themselves run on.
//
// The job (one JSON object on stdin): `dbPath` = the database to change,
// `beforePath` = a copy of it as it is now (the core made it: a try's snapshot,
// or the copy kept for Undo), `statements` = the request, already checked by
// the core (INSERT / UPDATE / DELETE only), `lang` = the language of the texts
// the user reads (an error, a binary cell). The answer (one JSON object on
// stdout) is a ChangeOutcome.
//
// All the statements run in ONE transaction: any failure leaves the database as
// it was. What changed is MEASURED, never taken from the request's words:
// temporary triggers note the id of every row a statement touches - the app's
// own triggers and foreign-key actions included - and each noted row is then
// compared with the copy: there before and not now = deleted, now and not
// before = added, in both and different = changed. A row written with the
// values it already had is not a change. The tables' row counts are compared
// too: a row REPLACE removes fires no trigger, and still counts as deleted.
// Refused after the fact, whatever the statements looked like: a changed shape
// (a table, index, view or trigger added, dropped or altered) and any change
// to `_migrations`.
//
// The copy is attached, and the notes kept, under names drawn at random for
// this run: a request cannot name them, so it can neither write the copy kept
// for Undo nor erase its own tracks.
//
// A read (`kind: "read"`, runReadJob): ONE query, on a copy the core made,
// opened read-only with `query_only` on - whatever the words, nothing is
// written. A statement that returns no columns is not a query, and is refused.
// The rows are kept up to the caps the core gives (rows, bytes, the length of
// a text), then only counted, up to a limit: the user sees how many there are.
//
// Standalone on purpose (node built-ins only), like repro-cli.ts: the bundled
// plain node runs it from outside app.asar, so it has its own tiny translator
// (the job's `lang`) instead of loading i18n.ts.
//==============================================================================

import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface ChangeJob {
  kind?: 'change';
  /**
   * The database the request runs on.
   */
  dbPath: string;
  /**
   * A copy of it as it is now. Read only.
   */
  beforePath: string;
  /**
   * The request: one statement each, in order.
   */
  statements: string[];
  /**
   * The language of the texts the user reads (English when absent).
   */
  lang?: JobLang;
}

/**
 * A value as shown to the user: a long text cut, a blob as its size.
 */
export type CellValue = string | number | null;

/**
 * One row the request changed. `before` is null for an added row, `after` for a
 * deleted one.
 */
export interface RowSample {
  kind: 'added' | 'changed' | 'deleted';
  before: CellValue[] | null;
  after: CellValue[] | null;
}

/**
 * What the request did to one table.
 */
export interface TableEffect {
  table: string;
  added: number;
  changed: number;
  deleted: number;
  /**
   * False for a table without row ids (WITHOUT ROWID): its numbers count the
   * writes, not the rows that ended up different, and it has no samples.
   */
  exact: boolean;
  /**
   * The columns of the samples (the first ones of a very wide table).
   */
  columns: string[];
  /**
   * The first changed rows.
   */
  samples: RowSample[];
}

export type ChangeOutcome =
  | { ok: true; tables: TableEffect[] }
  | {
      ok: false;
      /**
       * 'sql' = a statement failed (`statement` = which one, from 1), 'shape' =
       * the request changed the database's structure, 'migrations' = it changed
       * `_migrations`, 'error' = the run itself failed.
       */
      code: 'sql' | 'shape' | 'migrations' | 'error';
      error: string;
      statement?: number;
    };

/**
 * A read request's query, and the caps on what it brings back.
 */
export interface ReadJob {
  kind: 'read';
  /**
   * A copy of the database (opened read only).
   */
  dbPath: string;
  /**
   * ONE query, already checked by the core.
   */
  sql: string;
  /**
   * The most rows kept, and their size as JSON.
   */
  maxRows: number;
  maxBytes: number;
  /**
   * A longer text is cut to this many characters.
   */
  maxText: number;
  /**
   * Past the rows kept, the rows are counted up to this many.
   */
  countUpTo: number;
  /**
   * The language of the texts the user reads (English when absent).
   */
  lang?: JobLang;
}

export type ReadOutcome =
  | {
      ok: true;
      columns: string[];
      rows: CellValue[][];
      /**
       * How many rows the query finds; null = more than the job's
       * `countUpTo`.
       */
      total: number | null;
      /**
       * Why fewer rows were kept than found: the row cap, or the size cap.
       */
      cut: 'rows' | 'bytes' | null;
      /**
       * A row kept holds a TEXT of the database. Without one (numbers, dates
       * as numbers, empty values, a blob's size) the rows hold nothing a
       * stranger wrote to steer an AI (outside-guard.ts).
       */
      hasText: boolean;
      /**
       * A text was cut (to the job's `maxText`).
       */
      textsCut: boolean;
    }
  | {
      ok: false;
      /**
       * 'sql' = the query failed, 'not-a-query' = it returns no rows, 'error'
       * = the run itself failed.
       */
      code: 'sql' | 'not-a-query' | 'error';
      error: string;
    };

const MIGRATIONS_TABLE = '_migrations';
const SAMPLE_ROWS = 5;
/**
 * A sample shows the first columns of a table (SQLite caps a function's
 * arguments), and a text up to this many characters.
 */
const SAMPLE_COLUMNS = 30;
const SAMPLE_TEXT = 200;
/**
 * The names SQLite gives a row's id; a table may use any of them for a column
 * of its own.
 */
const ROWID_NAMES = ['rowid', '_rowid_', 'oid'];

const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const lit = (text: string): string => `'${text.replaceAll("'", "''")}'`;
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The interface languages (i18n.ts Lang, which this program cannot load).
 */
export type JobLang = 'en' | 'fr' | 'de' | 'es' | 'ja';

/**
 * What the runner's texts are written with: i18n.ts translator()'s `t`, one
 * text per language (English, French, German, Spanish, Japanese).
 */
interface RunnerTranslate {
  t: (en: string, fr: string, de: string, es: string, ja: string) => string;
}

/**
 * The texts of the job's language (English when it is none of them).
 */
function translator(lang: unknown): RunnerTranslate {
  return {
    t: (en, fr, de, es, ja) =>
      lang === 'fr' ? fr : lang === 'de' ? de : lang === 'es' ? es : lang === 'ja' ? ja : en,
  };
}

/**
 * A blob as the user sees it: its size in bytes (a number, or the SQL
 * expression of one, cut out of the text: binaryParts).
 */
function binaryText(context: RunnerTranslate, size: string): string {
  return context.t(
    `(binary, ${size} bytes)`,
    `(binaire, ${size} octets)`,
    `(binär, ${size} Byte)`,
    `(binario, ${size} bytes)`,
    `（バイナリ、${size}バイト）`,
  );
}

/**
 * binaryText's words before and after the size, for an SQL expression.
 */
function binaryParts(context: RunnerTranslate): [string, string] {
  const mark = '\u0000';
  const [before, after = ''] = binaryText(context, mark).split(mark);
  return [before, after];
}

interface TrackedTable {
  name: string;
  columns: string[];
  /**
   * How its rows are named in SQL; null for a table without row ids.
   */
  rowid: string | null;
}

/**
 * The app's own tables (no SQLite table, no virtual table and none of its
 * shadow tables).
 */
function userTables(db: DatabaseSync): TrackedTable[] {
  const list = db
    .prepare(
      "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' " +
        "AND lower(substr(name, 1, 7)) <> 'sqlite_' ORDER BY name",
    )
    .all() as { name: string; wr: number }[];
  return list.map((t) => {
    const columns = (
      db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0').all(t.name) as {
        name: string;
      }[]
    ).map((c) => c.name);
    const taken = new Set(columns.map((c) => c.toLowerCase()));
    const rowid = t.wr ? null : (ROWID_NAMES.find((n) => !taken.has(n)) ?? null);
    return { name: t.name, columns, rowid };
  });
}

function shapeOf(db: DatabaseSync): string {
  return JSON.stringify(
    db
      .prepare('SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name')
      .all(),
  );
}

/**
 * A column's value as the user sees it, as an SQL expression.
 */
function shown(context: RunnerTranslate, alias: string, column: string): string {
  const c = `${alias}.${ident(column)}`;
  const [beforeSize, afterSize] = binaryParts(context);
  return (
    `CASE typeof(${c}) WHEN 'blob' THEN ${lit(beforeSize)} || length(${c}) || ${lit(afterSize)} ` +
    `WHEN 'text' THEN CASE WHEN length(${c}) > ${SAMPLE_TEXT} ` +
    `THEN substr(${c}, 1, ${SAMPLE_TEXT}) || '...' ELSE ${c} END ELSE ${c} END`
  );
}

function parseCells(json: unknown): CellValue[] | null {
  if (typeof json !== 'string') return null;
  try {
    const cells: unknown = JSON.parse(json);
    if (!Array.isArray(cells)) return null;
    return cells.map((v) => (typeof v === 'string' || typeof v === 'number' ? v : null));
  } catch {
    return null;
  }
}

/**
 * Run the job. Never throws: every failure is an outcome, and the database is
 * then as it was.
 */
export function runChangeJob(job: ChangeJob): ChangeOutcome {
  const context = translator(job.lang);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(job.dbPath);
  } catch (err) {
    return { ok: false, code: 'error', error: message(err) };
  }
  let inTransaction = false;
  const fail = (
    code: 'sql' | 'shape' | 'migrations' | 'error',
    error: string,
    statement?: number,
  ) => {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the failure already ended the transaction */
      }
      inTransaction = false;
    }
    return { ok: false as const, code, error, ...(statement ? { statement } : {}) };
  };
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const tag = randomBytes(8).toString('hex');
    const before = `b_${tag}`;
    const touched = ident(`t_${tag}`);
    const writes = ident(`w_${tag}`);
    db.exec(`ATTACH DATABASE ${lit(job.beforePath)} AS ${before}`);
    const tables = userTables(db);
    const shape = shapeOf(db);

    // The notes: the ids of the rows touched (a table with row ids), or the
    // number of writes (a table without).
    db.exec(
      `CREATE TEMP TABLE ${touched} (tbl TEXT NOT NULL, rid INTEGER NOT NULL, ` +
        `PRIMARY KEY (tbl, rid)) WITHOUT ROWID;` +
        `CREATE TEMP TABLE ${writes} (tbl TEXT NOT NULL, op TEXT NOT NULL, n INTEGER NOT NULL, ` +
        `PRIMARY KEY (tbl, op)) WITHOUT ROWID;`,
    );
    tables.forEach((t, k) => {
      const on = `ON main.${ident(t.name)}`;
      const name = (op: string): string => ident(`${op}_${tag}_${k}`);
      const tbl = lit(t.name);
      if (t.rowid) {
        // No "OR IGNORE": a statement's own conflict rule (INSERT OR ABORT...)
        // would replace it inside the trigger.
        const note = (row: string): string =>
          `INSERT INTO ${touched} SELECT ${tbl}, ${row}.${t.rowid} WHERE NOT EXISTS ` +
          `(SELECT 1 FROM ${touched} WHERE tbl = ${tbl} AND rid = ${row}.${t.rowid});`;
        db.exec(
          `CREATE TEMP TRIGGER ${name('i')} AFTER INSERT ${on} BEGIN ${note('NEW')} END;` +
            `CREATE TEMP TRIGGER ${name('u')} AFTER UPDATE ${on} BEGIN ${note('OLD')} ${note('NEW')} END;` +
            `CREATE TEMP TRIGGER ${name('d')} AFTER DELETE ${on} BEGIN ${note('OLD')} END;`,
        );
      } else {
        for (const [op, event] of [
          ['i', 'INSERT'],
          ['u', 'UPDATE'],
          ['d', 'DELETE'],
        ]) {
          db.exec(
            `INSERT INTO ${writes} VALUES (${tbl}, '${op}', 0);` +
              `CREATE TEMP TRIGGER ${name(op)} AFTER ${event} ${on} BEGIN ` +
              `UPDATE ${writes} SET n = n + 1 WHERE tbl = ${tbl} AND op = '${op}'; END;`,
          );
        }
      }
    });

    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    for (let i = 0; i < job.statements.length; i++) {
      try {
        db.exec(job.statements[i]);
      } catch (err) {
        return fail('sql', message(err), i + 1);
      }
    }
    if (shapeOf(db) !== shape) {
      return fail(
        'shape',
        context.t(
          "the request changed the structure of the app's data",
          "la demande a modifié la structure des données de l'application",
          'die Anfrage hat die Struktur der App-Daten geändert',
          'la solicitud cambió la estructura de los datos de la app',
          'リクエストがアプリのデータの構造を変更しました',
        ),
      );
    }

    const effects: TableEffect[] = [];
    for (const t of tables) {
      if (!t.rowid) {
        const n = Object.fromEntries(
          (
            db.prepare(`SELECT op, n FROM ${writes} WHERE tbl = ?`).all(t.name) as {
              op: string;
              n: number;
            }[]
          ).map((r) => [r.op, Number(r.n)]),
        );
        if ((n.i ?? 0) + (n.u ?? 0) + (n.d ?? 0) > 0)
          effects.push({
            table: t.name,
            added: n.i ?? 0,
            changed: n.u ?? 0,
            deleted: n.d ?? 0,
            exact: false,
            columns: [],
            samples: [],
          });
        continue;
      }
      // A table no statement touched is not read at all.
      if (!db.prepare(`SELECT 1 AS one FROM ${touched} WHERE tbl = ? LIMIT 1`).get(t.name))
        continue;
      const now = `main.${ident(t.name)}`;
      const was = `${before}.${ident(t.name)}`;
      const differs =
        t.columns.map((c) => `a.${ident(c)} IS NOT b.${ident(c)}`).join(' OR ') || '0';
      const shownColumns = t.columns.slice(0, SAMPLE_COLUMNS);
      const cells = (alias: string): string =>
        `json_array(${shownColumns.map((c) => shown(context, alias, c)).join(', ')})`;
      // Each noted row, with what it was and what it is.
      const rowsSql =
        `SELECT x.rid AS rid, b.${t.rowid} IS NOT NULL AS in_was, ` +
        `a.${t.rowid} IS NOT NULL AS in_now, ` +
        `(a.${t.rowid} IS NOT NULL AND b.${t.rowid} IS NOT NULL AND (${differs})) AS differs, ` +
        `CASE WHEN b.${t.rowid} IS NOT NULL THEN ${cells('b')} END AS was_cells, ` +
        `CASE WHEN a.${t.rowid} IS NOT NULL THEN ${cells('a')} END AS now_cells ` +
        `FROM ${touched} x LEFT JOIN ${was} b ON b.${t.rowid} = x.rid ` +
        `LEFT JOIN ${now} a ON a.${t.rowid} = x.rid WHERE x.tbl = ${lit(t.name)}`;
      const sums = db
        .prepare(
          `SELECT coalesce(sum(in_now AND NOT in_was), 0) AS added, ` +
            `coalesce(sum(in_was AND NOT in_now), 0) AS deleted, ` +
            `coalesce(sum(differs), 0) AS changed FROM (${rowsSql})`,
        )
        .get() as { added: number; deleted: number; changed: number };
      let added = Number(sums.added);
      let deleted = Number(sums.deleted);
      const changed = Number(sums.changed);
      // A row removed with no trigger fired (REPLACE on a conflict) shows only
      // in the table's size.
      const size = (table: string): number =>
        Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      const unseen = size(now) - size(was) - (added - deleted);
      if (unseen < 0) deleted += -unseen;
      else added += unseen;
      if (added + changed + deleted === 0) continue;
      const samples = (
        db
          .prepare(
            `SELECT in_was, in_now, was_cells, now_cells FROM (${rowsSql}) ` +
              `WHERE in_was <> in_now OR differs ORDER BY rid LIMIT ${SAMPLE_ROWS}`,
          )
          .all() as { in_was: number; in_now: number; was_cells: unknown; now_cells: unknown }[]
      ).map((r): RowSample => ({
        kind: !r.in_was ? 'added' : !r.in_now ? 'deleted' : 'changed',
        before: parseCells(r.was_cells),
        after: parseCells(r.now_cells),
      }));
      effects.push({
        table: t.name,
        added,
        changed,
        deleted,
        exact: true,
        columns: shownColumns,
        samples,
      });
    }
    if (effects.some((e) => e.table === MIGRATIONS_TABLE)) {
      return fail(
        'migrations',
        context.t(
          `the request changed ${MIGRATIONS_TABLE}, the app's record of its migrations`,
          `la demande a modifié ${MIGRATIONS_TABLE}, le registre des migrations de l'application`,
          `die Anfrage hat ${MIGRATIONS_TABLE} geändert, die Liste der Migrationen der App`,
          `la solicitud cambió ${MIGRATIONS_TABLE}, el registro de migraciones de la app`,
          `リクエストが${MIGRATIONS_TABLE}（アプリのマイグレーションの記録）を変更しました`,
        ),
      );
    }
    try {
      db.exec('COMMIT');
      inTransaction = false;
    } catch (err) {
      return fail('sql', message(err));
    }
    return { ok: true, tables: effects };
  } catch (err) {
    return fail('error', message(err));
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Run a read job. Never throws: every failure is an outcome. Nothing is
 * written: the copy is opened read-only, and `query_only` refuses a write
 * even through a statement that looks like a query.
 */
export function runReadJob(job: ReadJob): ReadOutcome {
  const context = translator(job.lang);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(job.dbPath, { readOnly: true });
  } catch (err) {
    return { ok: false, code: 'error', error: message(err) };
  }
  try {
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    let stmt;
    try {
      stmt = db.prepare(job.sql);
    } catch (err) {
      return { ok: false, code: 'sql', error: message(err) };
    }
    const columns = stmt.columns().map((c) => c.name);
    if (columns.length === 0)
      return {
        ok: false,
        code: 'not-a-query',
        error: context.t(
          'the statement returns no rows',
          "l'instruction ne renvoie aucune ligne",
          'die Anweisung liefert keine Zeilen',
          'la sentencia no devuelve ninguna fila',
          'この文は行を返しません',
        ),
      };
    stmt.setReturnArrays(true);
    stmt.setReadBigInts(true);
    let textsCut = false;
    // A text of the database among the rows kept (never a number written as
    // text, nor a blob's size): `hasText`.
    let sawText = false;
    let hasText = false;
    const cell = (v: unknown): CellValue => {
      if (v === null || v === undefined) return null;
      if (typeof v === 'bigint')
        return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
          ? Number(v)
          : v.toString();
      if (typeof v === 'number') return v;
      if (v instanceof Uint8Array) return binaryText(context, String(v.byteLength));
      const text = String(v);
      sawText = true;
      if (text.length <= job.maxText) return text;
      textsCut = true;
      return `${text.slice(0, job.maxText)}...`;
    };
    const rows: CellValue[][] = [];
    let bytes = 2;
    let found = 0;
    let cut: 'rows' | 'bytes' | null = null;
    try {
      for (const raw of stmt.iterate()) {
        found++;
        if (!cut) {
          sawText = false;
          const row = (raw as unknown as unknown[]).map(cell);
          const size = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
          if (rows.length >= job.maxRows) cut = 'rows';
          else if (bytes + size > job.maxBytes) cut = 'bytes';
          else {
            rows.push(row);
            bytes += size;
            if (sawText) hasText = true;
          }
        }
        if (found > job.countUpTo) break;
      }
    } catch (err) {
      return { ok: false, code: 'sql', error: message(err) };
    }
    return {
      ok: true,
      columns,
      rows,
      total: found > job.countUpTo ? null : found,
      cut,
      textsCut,
      hasText,
    };
  } catch (err) {
    return { ok: false, code: 'error', error: message(err) };
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

function main(): void {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => (input += chunk));
  process.stdin.on('end', () => {
    let outcome: ChangeOutcome | ReadOutcome;
    try {
      const job = JSON.parse(input) as ChangeJob | ReadJob;
      outcome = job?.kind === 'read' ? runReadJob(job) : runChangeJob(job);
    } catch (err) {
      outcome = { ok: false, code: 'error', error: message(err) };
    }
    process.stdout.write(`${JSON.stringify(outcome)}\n`, () => process.exit(0));
  });
}

// Run only as the program itself (the core runs dist/data-change-runner.js),
// not when a test imports it.
if (/data-change-runner\.(c?js|ts)$/.test(process.argv[1] ?? '')) main();
