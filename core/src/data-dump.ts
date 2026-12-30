// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-dump.ts - an app's SQLite data as readable text, and back.
//
// The Pro option "Commit the data too" writes the app's `data.db` into
// `tweakable-data/` in the linked folder, and Import can restore it. This
// module is the format: a DUMP (database -> text files) and its REVERSE (text
// files -> a NEW, validated database). It never touches a live database - the
// caller dumps a consistent snapshot (apps-actions.ts snapshotAppDataDb) and
// swaps the rebuilt file in itself (stop the app, swap, restart).
//
// The folder:
//
//   tweakable-data/ meta.json format version, app version, applied commit, last
//     migration id, written at, machine, the pragmas, the tables (rows + file
//     parts) and a hash of the data files schema.sql every table, index, view
//     and trigger, as SQLite stored it tables/<t>.sql one INSERT per line, in
//     primary-key (rowid) order - stable, readable diffs tables/<t>.2.sql the
//     next part of a big table (files are split at ~50 MB: the hosts refuse a
//     100 MB file) app-prefs.json the app's preferences, copied as is (when the
//     app has some) .gitattributes `* -text merge=binary`: Git never merges two
//     computers' dumps (a pull conflicts and the user keeps one side) and never
//     converts their line endings (the bytes, and the hash, stay as written);
//     diffs stay readable text. Harmless for any other tool.
//
// Exactness: every value is rendered by SQLite's own quote() (a REAL keeps all
// its digits, an integer above 2^53 stays exact, a BLOB is X'..'), so no value
// ever goes through a JavaScript number. A line break inside a text is written
// replace('line 1\nline 2','\n',char(10)) - SQLite's own .dump does the same -
// so each row stays one line whatever the number of line breaks (the marker,
// here `\n`, is one the text does not contain; a CR gets its own replace()).
// Format 1 joined the lines instead ('..'||char(10)||'..'), which SQLite
// refuses past 1000 line breaks (its maximum expression depth): still read,
// never written. A text holding a NUL byte (which quote() would cut) is written
// as CAST(X'..' AS TEXT). A table's hidden rowid is kept explicitly when no
// INTEGER PRIMARY KEY column already holds it. Known limits: -0.0 comes back as
// 0.0, and a text that is not valid UTF-8 is not preserved byte for byte (no
// app on the default stack can write one - JS strings are UTF-8).
//
// Safety: a dump read back may come from a shared repository, so it is
// UNTRUSTED input. Nothing is run as is: every data line must match a strict
// INSERT-with-literals grammar for its own table, and every schema statement
// must be ONE CREATE TABLE / INDEX / VIEW / TRIGGER with no ATTACH / VACUUM /
// PRAGMA in it (they could write files outside the database). Symlinks and
// non-regular files are refused, and file names are never taken from
// meta.json - they are derived from the table names.
//
// Not supported (the dump refuses with a clear message rather than writing a
// backup that loses data): a virtual table (FTS and the like). SQLite is never
// forced on an app: one with another store has no `data.db`, and writeDataDump
// then returns null.
//
// Electron-free (better-sqlite3 only), so it unit-tests under node --test (the
// test loader maps better-sqlite3 onto node:sqlite).
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import BetterSqlite3 from 'better-sqlite3';
import { translator, type Label, type Translate } from './i18n';

export const DATA_DUMP_DIR = 'tweakable-data';
/**
 * The newest format this core writes AND reads. 1 = the first; 2 = a text with
 * line breaks may be written as replace('..\n..','\n',char(10)) (a format-1
 * core cannot read that). A dump that uses no replace() is still written as
 * format 1, so an older core keeps restoring it.
 */
export const DATA_DUMP_FORMAT = 2;
export const DATA_DUMP_META_FILE = 'meta.json';
export const DATA_DUMP_SCHEMA_FILE = 'schema.sql';
export const DATA_DUMP_TABLES_DIR = 'tables';
export const DATA_DUMP_PREFS_FILE = 'app-prefs.json';
export const DATA_DUMP_GITATTRIBUTES = '.gitattributes';
const GITATTRIBUTES_TEXT =
  '# Written by Tweakable: the data is never merged (a pull with data from two computers\n' +
  '# conflicts - keep one side) and its line endings are never converted.\n' +
  '* -text merge=binary\n';
/**
 * Split a table's file before it reaches this size (Bitbucket / GitHub refuse a
 * file above 100 MB).
 */
export const DEFAULT_MAX_DUMP_FILE_BYTES = 50 * 1024 * 1024;

const SEQUENCE_TABLE = 'sqlite_sequence';
export const MIGRATIONS_TABLE = '_migrations';
export const SCHEMA_TYPES = ['table', 'index', 'view', 'trigger'] as const;
export type SchemaType = (typeof SCHEMA_TYPES)[number];
/**
 * The line that opens each statement in schema.sql: `-- table: "notes"` (the
 * name JSON-quoted, so it is one line).
 */
const SCHEMA_HEADER_RE = /^-- (table|index|view|trigger): (.*)$/;
/**
 * Keywords that may never appear in a schema statement: they act outside the
 * database (ATTACH / VACUUM INTO write files anywhere) or change the
 * connection. A CREATE statement never needs them.
 */
const FORBIDDEN_SCHEMA_WORDS = new Set(['ATTACH', 'DETACH', 'VACUUM', 'PRAGMA', 'LOAD_EXTENSION']);
/**
 * Rows between two yields to the event loop (the Core's main thread must stay
 * responsive on a big table).
 */
const ROWS_PER_YIELD = 2000;
/**
 * Data lines executed in one exec() on restore (each line is validated first,
 * so a batch is safe).
 */
const LINES_PER_EXEC = 500;

export type DataDumpErrorCode =
  | 'virtual-table' // the database has a virtual table (FTS...) - not supported yet
  | 'unsupported-schema' // a schema statement this format cannot carry safely
  | 'newer-format' // the dump was written by a newer Core
  | 'bad-meta' // meta.json is missing or malformed
  | 'bad-file' // a missing / non-regular / malformed file
  | 'row-count' // a table did not get the rows meta.json announces
  | 'integrity' // the rebuilt database fails integrity_check
  | 'foreign-key' // the rebuilt database has foreign-key violations the original did not
  | 'name-too-long' // a table name too long to be a file name
  // a table that cannot be left out (_migrations, or one a kept table refers
  // to)
  | 'unsupported-skip'
  | 'destination-exists'; // restoreDataDump's destination must be a fresh path

export class DataDumpError extends Error {
  readonly code: DataDumpErrorCode;
  constructor(code: DataDumpErrorCode, message: string) {
    super(message);
    this.name = 'DataDumpError';
    this.code = code;
  }
}

/**
 * The language of an error when the caller gives none: the messages reach the
 * user (the Git dialog, an Import), so the callers pass their context.
 */
const ENGLISH = translator('en');

/**
 * A schema object's kind, as a sentence names it: English and Japanese bare,
 * French and Spanish with their article (lowercase), German with its article
 * (capitalized: it starts the sentence or follows a colon).
 */
function kindName(type: string): Label {
  switch (type) {
    case 'table':
      return { en: 'table', fr: 'la table', de: 'Die Tabelle', es: 'la tabla', ja: 'テーブル' };
    case 'index':
      return { en: 'index', fr: "l'index", de: 'Der Index', es: 'el índice', ja: 'インデックス' };
    case 'view':
      return { en: 'view', fr: 'la vue', de: 'Die Ansicht', es: 'la vista', ja: 'ビュー' };
    case 'trigger':
      return {
        en: 'trigger',
        fr: 'le déclencheur',
        de: 'Der Trigger',
        es: 'el disparador',
        ja: 'トリガー',
      };
    default:
      return {
        en: type,
        fr: `l'objet ${type}`,
        de: `Das Objekt ${type}`,
        es: `el objeto ${type}`,
        ja: type,
      };
  }
}

export interface DataDumpTable {
  name: string;
  rows: number;
  /**
   * tables/<t>.sql, tables/<t>.2.sql, ... (always >= 1, an empty table has one
   * empty file)
   */
  parts: number;
  /**
   * Left out on purpose (the app's `dataDump.skipTables`: data it gets back by
   * itself): its structure is in schema.sql, its rows are not (rows 0, one
   * empty file) - a restore brings it back empty.
   */
  skipped?: true;
}

export interface DataDumpMeta {
  format: number;
  /**
   * ISO time
   */
  writtenAt: string;
  machine: string | null;
  appVersion: string | null;
  appliedCommit: string | null;
  /**
   * MAX(id) of the starters' `_migrations` table (a convention), else null
   */
  lastMigrationId: number | null;
  sqliteVersion: string;
  pragmas: { userVersion: number; applicationId: number; autoVacuum: number };
  /**
   * in the ORIGINAL database (a faithful restore may carry the same ones)
   */
  foreignKeyViolations: number;
  /**
   * in load order; sqlite_sequence (AUTOINCREMENT counters) last when present
   */
  tables: DataDumpTable[];
  appPrefs: boolean;
  /**
   * sha256 of the data files (schema, tables, app-prefs), not of meta.json
   */
  hash: string;
}

export interface WriteDataDumpOptions {
  appVersion?: string | null;
  appliedCommit?: string | null;
  machine?: string | null;
  /**
   * the app's app-prefs.json, copied as is when it exists
   */
  appPrefsPath?: string | null;
  now?: Date;
  maxFileBytes?: number;
  /**
   * Tables whose rows are left out (the app gets them back by itself - manifest
   * `dataDump.skipTables`). Names are matched without regard to case; a name
   * that is not a table is ignored. Refused: `_migrations` / `sqlite_sequence`,
   * and a kept table that refers to a skipped one (its restore would break the
   * reference).
   */
  skipTables?: string[];
  /**
   * The language of the errors (the user reads them: "Write data now", the
   * Git dialog).
   */
  context: Translate;
}

export interface RestoredDataDump {
  meta: DataDumpMeta;
  /**
   * the hash of the files actually read
   */
  hash: string;
  /**
   * app-prefs.json as is (validated as JSON); the caller places it
   */
  appPrefs: Buffer | null;
}

// ---------- names ----------

/**
 * A SQL identifier, double-quoted ("a""b").
 */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * A table name -> a safe file base name, on every OS: every byte outside
 * [A-Za-z0-9_-] is %XX (so `.`, `/`, `%` and non-ASCII never reach the file
 * system raw), and a Windows reserved name (CON, NUL, COM1...) gets its first
 * letter encoded. SQLite table names are case-insensitive (ASCII), so two
 * tables never differ only by case - which a case-insensitive file system would
 * merge.
 */
export function tableFileBase(name: string, context: Translate): string {
  let out = '';
  for (const byte of Buffer.from(name, 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  if (WINDOWS_RESERVED_RE.test(out))
    out = `%${out.charCodeAt(0).toString(16).toUpperCase()}${out.slice(1)}`;
  if (out.length > 180)
    throw new DataDumpError(
      'name-too-long',
      context.t(
        `The table name "${name}" is too long to be saved as a file.`,
        `Le nom de table « ${name} » est trop long pour être enregistré comme fichier.`,
        `Der Tabellenname „${name}“ ist zu lang, um als Datei gespeichert zu werden.`,
        `El nombre de tabla “${name}” es demasiado largo para guardarse como archivo.`,
        `テーブル名「${name}」は長すぎるため、ファイルとして保存できません。`,
      ),
    );
  return out;
}

/**
 * The relative paths (always with "/") of a table's files.
 */
export function tableFiles(name: string, parts: number, context: Translate): string[] {
  const base = tableFileBase(name, context);
  const files: string[] = [];
  for (let i = 1; i <= parts; i++)
    files.push(`${DATA_DUMP_TABLES_DIR}/${base}${i === 1 ? '' : `.${i}`}.sql`);
  return files;
}

// ---------- schema statements ----------

export interface SqlToken {
  kind: 'word' | 'punct' | 'other';
  /**
   * A word in upper case; a punctuation character; the opening quote of a
   * string or a quoted identifier.
   */
  text: string;
  /**
   * What a string or a quoted identifier holds between its quotes, as written
   * (a doubled quote not undone).
   */
  value?: string;
  /**
   * Where it starts and where it ends (exclusive) in the text.
   */
  start: number;
  end: number;
}

/**
 * A minimal SQLite tokenizer: enough to tell real keywords and `;` from what
 * sits inside strings, quoted identifiers and comments. Throws on an
 * unterminated string / identifier / comment.
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;
  const closeQuoted = (quote: string): void => {
    i++;
    for (;;) {
      if (i >= n) throw new Error('unterminated quote');
      if (sql[i] === quote) {
        if (sql[i + 1] === quote && quote !== ']') {
          i += 2;
          continue;
        }
        i++;
        return;
      }
      i++;
    }
  };
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 2;
    } else if (c === "'" || c === '"' || c === '`') {
      const start = i;
      closeQuoted(c);
      tokens.push({ kind: 'other', text: c, value: sql.slice(start + 1, i - 1), start, end: i });
    } else if (c === '[') {
      const start = i;
      const end = sql.indexOf(']', i + 1);
      if (end < 0) throw new Error('unterminated identifier');
      i = end + 1;
      tokens.push({ kind: 'other', text: '[', value: sql.slice(start + 1, end), start, end: i });
    } else if (/[A-Za-z_\u0080-\uFFFF]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[i])) i++;
      tokens.push({ kind: 'word', text: sql.slice(start, i).toUpperCase(), start, end: i });
    } else {
      tokens.push({ kind: 'punct', text: c, start: i, end: i + 1 });
      i++;
    }
  }
  return tokens;
}

/**
 * The first word of `tokens` that reaches outside the database or changes the
 * connection (ATTACH, PRAGMA...), or null. A word right after "." is a column
 * (NEW.attach), never a keyword.
 */
export function forbiddenSqlWord(tokens: SqlToken[]): string | null {
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const afterDot = k > 0 && tokens[k - 1].text === '.';
    if (t.kind === 'word' && !afterDot && FORBIDDEN_SCHEMA_WORDS.has(t.text)) return t.text;
  }
  return null;
}

/**
 * The statements `tokens` hold, split at each ";" (an empty one is left out).
 * Not for a trigger's CREATE, whose body holds its own ";".
 */
export function splitSqlStatements(tokens: SqlToken[]): SqlToken[][] {
  const groups: SqlToken[][] = [[]];
  for (const t of tokens) {
    if (t.text === ';' && t.kind === 'punct') groups.push([]);
    else groups[groups.length - 1].push(t);
  }
  return groups.filter((g) => g.length > 0);
}

/**
 * Is `statement` (ending with ";") exactly ONE harmless CREATE of the given
 * type? Returns the reason when not.
 * A trigger's body holds its own `;` between BEGIN and END (CASE ... END nests
 * the same way); a word right after "." is a column (NEW.end), never a keyword.
 */
export function schemaStatementProblem(
  type: SchemaType,
  statement: string,
  context: Translate,
): string | null {
  let tokens: SqlToken[];
  try {
    tokens = tokenizeSql(statement);
  } catch (err) {
    const detail = (err as Error).message;
    return context.t(
      `it cannot be read (${detail})`,
      `l'instruction ne peut pas être lue (${detail})`,
      `die Anweisung kann nicht gelesen werden (${detail})`,
      `la sentencia no se puede leer (${detail})`,
      `文を読み取れません（${detail}）`,
    );
  }
  const words = tokens.filter((t) => t.kind === 'word').map((t) => t.text);
  const expected =
    type === 'index'
      ? words[1] === 'UNIQUE'
        ? ['CREATE', 'UNIQUE', 'INDEX']
        : ['CREATE', 'INDEX']
      : ['CREATE', type.toUpperCase()];
  if (expected.some((w, k) => words[k] !== w)) {
    const create = `CREATE ${type.toUpperCase()}`;
    return context.t(
      `it is not a ${create} statement`,
      `ce n'est pas une instruction ${create}`,
      `es ist keine Anweisung vom Typ ${create}`,
      `no es una sentencia ${create}`,
      `${create}文ではありません`,
    );
  }
  const forbidden = forbiddenSqlWord(tokens);
  if (forbidden)
    return context.t(
      `it contains ${forbidden}`,
      `l'instruction contient ${forbidden}`,
      `die Anweisung enthält ${forbidden}`,
      `la sentencia contiene ${forbidden}`,
      `${forbidden}が含まれています`,
    );
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const afterDot = k > 0 && tokens[k - 1].text === '.';
    if (type === 'trigger' && t.kind === 'word' && !afterDot) {
      if (t.text === 'BEGIN' || t.text === 'CASE') depth++;
      else if (t.text === 'END') depth--;
    }
    if (t.text === ';' && depth <= 0 && k !== tokens.length - 1)
      return context.t(
        'it holds more than one statement',
        "le texte contient plus d'une instruction",
        'der Text enthält mehr als eine Anweisung',
        'el texto contiene más de una sentencia',
        '複数の文が含まれています',
      );
  }
  if (tokens.length === 0 || tokens[tokens.length - 1].text !== ';')
    return context.t(
      'it does not end with ";"',
      "l'instruction ne se termine pas par « ; »",
      'die Anweisung endet nicht mit „;“',
      'la sentencia no termina con “;”',
      '文が「;」で終わっていません',
    );
  return null;
}

// ---------- data lines ----------

const NUMBER_RE = /-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
/**
 * Flat patterns only (a plain character class, no repeated group): a
 * backtracking regex overflows the stack on a value of a few MB (an email
 * body). Hex digits come in pairs - checked after the match (evenHex).
 */
const HEX_RE = /X'([0-9A-Fa-f]*)'/y;
const CAST_HEX_RE = /CAST\(X'([0-9A-Fa-f]*)' AS TEXT\)/y;
/**
 * format 1
 */
const STRING_JOIN_RE = /\|\|char\((10|13)\)\|\|/y;
/**
 * format 2: `,'<marker>',char(10))` - a marker is short and never holds a quote
 * (oneLineText).
 */
const REPLACE_END_RE = /,'([^']{1,64})',char\((10|13)\)\)/y;
const IDENT_RE = /"(?:[^"]|"")*"/y;
/**
 * replace() nesting a text may use: one level per kind of line break (CR
 * inside, LF outside).
 */
const MAX_REPLACE_DEPTH = 2;

const unquote = (literal: string): string => literal.slice(1, -1).replaceAll("''", "'");

/**
 * The index just after the SQL text literal starting at `pos` ('..', a quote
 * doubled), or -1. A scan, not a regex (see HEX_RE): linear on any size.
 */
function stringEnd(s: string, pos: number): number {
  if (s[pos] !== "'") return -1;
  for (let i = pos + 1; ;) {
    const q = s.indexOf("'", i);
    if (q < 0) return -1;
    if (s[q + 1] !== "'") return q + 1;
    i = q + 2;
  }
}

/**
 * One value of a data line: its SQL as written, plus - for a text written with
 * line breaks (format 1's join, format 2's replace()) - the decoded text, which
 * the restore binds as a parameter instead of running the expression (SQLite
 * refuses an expression nested deeper than 1000: a join of 1000+ lines).
 */
export interface DataLineValue {
  sql: string;
  text?: string;
}
export interface ParsedDataLine {
  /**
   * `INSERT INTO "<table>"("c1",...) VALUES(`
   */
  head: string;
  values: DataLineValue[];
}

/**
 * Parses `line` if it matches, exactly, `INSERT INTO "<table>"("c1",...)
 * VALUES(<literal>,...);` for this table, with as many literals as columns;
 * null otherwise. Literals: NULL, a number, X'..', CAST(X'..' AS TEXT), or a
 * text: '..', '..'||char(10)||'..' (format 1), or
 * replace(<text>,'<marker>',char(10)) (format 2, char(13) for a CR, nested at
 * most twice). Nothing else can run: no other function, no sub-select, no
 * second statement.
 */
export function parseDataLine(line: string, tableIdent: string): ParsedDataLine | null {
  let pos = 0;
  const lit = (s: string): boolean => {
    if (!line.startsWith(s, pos)) return false;
    pos += s.length;
    return true;
  };
  const re = (r: RegExp): RegExpExecArray | null => {
    r.lastIndex = pos;
    const m = r.exec(line);
    if (m) pos += m[0].length;
    return m;
  };
  const str = (): string | null => {
    const end = stringEnd(line, pos);
    if (end < 0) return null;
    const literal = line.slice(pos, end);
    pos = end;
    return literal;
  };
  const evenHex = (r: RegExp): boolean => {
    const start = pos;
    const m = re(r);
    if (m && m[1].length % 2 === 0) return true;
    pos = start;
    return false;
  };
  let encoded = false; // the current text used a join or replace()
  const text = (depth: number): string | null => {
    if (depth < MAX_REPLACE_DEPTH && lit('replace(')) {
      encoded = true;
      const inner = text(depth + 1);
      if (inner === null) return null;
      const end = re(REPLACE_END_RE);
      if (!end) return null;
      return inner.replaceAll(end[1], end[2] === '10' ? '\n' : '\r');
    }
    const first = str();
    if (first === null) return null;
    let out = unquote(first);
    for (let join = re(STRING_JOIN_RE); join; join = re(STRING_JOIN_RE)) {
      encoded = true;
      const next = str();
      if (next === null) return null;
      out += (join[1] === '10' ? '\n' : '\r') + unquote(next);
    }
    return out;
  };
  const value = (): DataLineValue | null => {
    const start = pos;
    if (lit('NULL') || evenHex(CAST_HEX_RE) || evenHex(HEX_RE))
      return { sql: line.slice(start, pos) };
    if (line.startsWith("'", pos) || line.startsWith('replace(', pos)) {
      encoded = false;
      const t = text(0);
      if (t === null) return null;
      const sql = line.slice(start, pos);
      return encoded ? { sql, text: t } : { sql };
    }
    return re(NUMBER_RE) ? { sql: line.slice(start, pos) } : null;
  };
  if (!lit(`INSERT INTO ${tableIdent}(`)) return null;
  let columns = 0;
  do {
    if (!re(IDENT_RE)) return null;
    columns++;
  } while (lit(','));
  if (!lit(') VALUES(')) return null;
  const head = line.slice(0, pos);
  const values: DataLineValue[] = [];
  do {
    const v = value();
    if (!v) return null;
    values.push(v);
  } while (lit(','));
  return lit(');') && pos === line.length && values.length === columns ? { head, values } : null;
}

export function isValidDataLine(line: string, tableIdent: string): boolean {
  return parseDataLine(line, tableIdent) !== null;
}

/**
 * Markers for a line break inside a text, tried in order: the first one the
 * text does not contain (then `\n1`, `\n2`...), checked by decoding - like
 * SQLite's own .dump.
 */
const LF_MARKERS = ['\\n', '\\012', '\\x0a', '\\u000a'];
const CR_MARKERS = ['\\r', '\\015', '\\x0d', '\\u000d'];
const MARKER_TRIES = 1000;
const marker = (list: string[], stem: string, i: number): string =>
  i < list.length ? list[i] : `${stem}${i - list.length + 1}`;

/**
 * A text literal as quote() wrote it ('..', a quote doubled, raw line breaks
 * inside) -> SQL on one line: unchanged without a line break, else
 * replace('..\n..','\n',char(10)) (+ an inner replace() for a CR). If no marker
 * works (never seen), the text is written as CAST(X'..' AS TEXT).
 */
export function oneLineText(quoted: string): { sql: string; replaced: boolean } {
  const body = quoted.slice(1, -1);
  const hasLf = body.includes('\n');
  const hasCr = body.includes('\r');
  if (!hasLf && !hasCr) return { sql: quoted, replaced: false };
  for (let i = 0; i < MARKER_TRIES; i++) {
    const lf = marker(LF_MARKERS, '\\n', i);
    const cr = marker(CR_MARKERS, '\\r', i);
    if ((hasLf && body.includes(lf)) || (hasCr && body.includes(cr))) continue;
    let t = body;
    if (hasCr) t = t.replaceAll('\r', cr);
    if (hasLf) t = t.replaceAll('\n', lf);
    // Decoded the way SQLite will (the CR replace() runs first, inside): must
    // give the text back exactly.
    let back = t;
    if (hasCr) back = back.replaceAll(cr, '\r');
    if (hasLf) back = back.replaceAll(lf, '\n');
    if (back !== body) continue;
    let sql = `'${t}'`;
    if (hasCr) sql = `replace(${sql},'${cr}',char(13))`;
    if (hasLf) sql = `replace(${sql},'${lf}',char(10))`;
    return { sql, replaced: true };
  }
  const hex = Buffer.from(body.replaceAll("''", "'"), 'utf8').toString('hex').toUpperCase();
  return { sql: `CAST(X'${hex}' AS TEXT)`, replaced: false };
}

/**
 * The values quote() rendered for one row (comma-joined, texts possibly holding
 * raw line breaks) -> one line.
 */
function oneLineValues(values: string): { sql: string; replaced: boolean } {
  const parts: string[] = [];
  let replaced = false;
  let pos = 0;
  const take = (r: RegExp): string | null => {
    r.lastIndex = pos;
    const m = r.exec(values);
    if (!m) return null;
    pos += m[0].length;
    return m[0];
  };
  while (pos <= values.length) {
    const end = stringEnd(values, pos);
    if (end >= 0) {
      const t = oneLineText(values.slice(pos, end));
      pos = end;
      parts.push(t.sql);
      replaced ||= t.replaced;
    } else {
      const other = values.startsWith('NULL', pos)
        ? ((pos += 4), 'NULL')
        : (take(CAST_HEX_RE) ?? take(HEX_RE) ?? take(NUMBER_RE));
      if (other === null)
        throw new Error(`Unexpected value in a row at ${pos}: ${values.slice(pos, pos + 40)}`);
      parts.push(other);
    }
    if (pos === values.length) break;
    if (values[pos] !== ',')
      throw new Error(`Unexpected text in a row at ${pos}: ${values.slice(pos, pos + 40)}`);
    pos++;
  }
  return { sql: parts.join(','), replaced };
}

// ---------- hash ----------

/**
 * The relative paths of a dump's data files, in hash order.
 */
function dataFiles(meta: Pick<DataDumpMeta, 'tables' | 'appPrefs'>, context: Translate): string[] {
  const files = [DATA_DUMP_SCHEMA_FILE];
  for (const t of meta.tables) files.push(...tableFiles(t.name, t.parts, context));
  if (meta.appPrefs) files.push(DATA_DUMP_PREFS_FILE);
  return files;
}

/**
 * sha256 over every data file (its path, then its content with CRLF read as
 * LF - a Git checkout with autocrlf must not make the same data look
 * different). meta.json is left out: it holds the time + machine.
 */
export function hashDataDump(
  dir: string,
  meta: Pick<DataDumpMeta, 'tables' | 'appPrefs'>,
  context: Translate,
): string {
  const h = crypto.createHash('sha256');
  for (const rel of dataFiles(meta, context)) {
    const content = readRegularFile(path.join(dir, rel), context)
      .toString('utf8')
      .replaceAll('\r\n', '\n');
    h.update(`${rel}\0${Buffer.byteLength(content)}\0`);
    h.update(content);
  }
  return `sha256:${h.digest('hex')}`;
}

export interface DataDumpSizes {
  /**
   * bytes of every data file + meta.json
   */
  total: number;
  /**
   * the biggest single file (hosts limit files, ~100 MB)
   */
  largest: { file: string; bytes: number } | null;
}

/**
 * The sizes of a written dump (for the Git dialog's line and its size guard).
 */
export function dataDumpSizes(
  dir: string,
  meta: Pick<DataDumpMeta, 'tables' | 'appPrefs'>,
): DataDumpSizes {
  let total = 0;
  let largest: DataDumpSizes['largest'] = null;
  // The names were saved already: they never fail here.
  for (const rel of [...dataFiles(meta, ENGLISH), DATA_DUMP_META_FILE]) {
    let bytes: number;
    try {
      bytes = fs.statSync(path.join(dir, rel)).size;
    } catch {
      continue;
    }
    total += bytes;
    if (!largest || bytes > largest.bytes) largest = { file: rel, bytes };
  }
  return { total, largest };
}

function assertRegularFile(file: string, context: Translate): void {
  const name = path.basename(file);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new DataDumpError(
      'bad-file',
      context.t(
        `The data file ${name} is missing.`,
        `Le fichier de données ${name} est manquant.`,
        `Die Datendatei ${name} fehlt.`,
        `Falta el archivo de datos ${name}.`,
        `データファイル${name}がありません。`,
      ),
    );
  }
  if (!st.isFile())
    throw new DataDumpError(
      'bad-file',
      context.t(
        `The data file ${name} is not a plain file.`,
        `Le fichier de données ${name} n'est pas un fichier ordinaire.`,
        `Die Datendatei ${name} ist keine normale Datei.`,
        `El archivo de datos ${name} no es un archivo normal.`,
        `データファイル${name}は通常のファイルではありません。`,
      ),
    );
}

function readRegularFile(file: string, context: Translate): Buffer {
  assertRegularFile(file, context);
  return fs.readFileSync(file);
}

// ---------- dump ----------

type Db = BetterSqlite3.Database;

interface SchemaRow {
  type: string;
  name: string;
  sql: string | null;
}

interface ColumnInfo {
  name: string;
  type: string;
  pk: number;
  hidden: number;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function pragmaNumber(db: Db, pragma: string): number {
  const row = db.prepare(`SELECT * FROM pragma_${pragma}`).get() as Record<string, unknown>;
  return Number(row[pragma]) || 0;
}

function lastMigrationId(db: Db, tableNames: string[]): number | null {
  if (!tableNames.includes(MIGRATIONS_TABLE)) return null;
  try {
    const row = db.prepare('SELECT MAX(id) AS m FROM "_migrations"').get() as { m: unknown };
    return typeof row.m === 'number' || typeof row.m === 'bigint' ? Number(row.m) : null;
  } catch {
    return null; // a `_migrations` table without an id column: not the starters' convention
  }
}

/**
 * What to read from a table: the INSERT's column list and the ORDER BY. A rowid
 * table keeps its rowid explicitly unless an INTEGER PRIMARY KEY column already
 * holds it (such a column is the rowid: it makes no "pk" index, unlike INTEGER
 * PRIMARY KEY DESC or any other primary key).
 */
function tablePlan(db: Db, name: string): { columns: string[]; orderBy: string[] } {
  const info = db.prepare('SELECT * FROM pragma_table_xinfo(?)').all(name) as ColumnInfo[];
  // 2 / 3 = generated columns, computed again by SQLite
  const visible = info.filter((c) => c.hidden === 0);
  const columns = visible.map((c) => c.name);
  const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  if (name === SEQUENCE_TABLE) return { columns, orderBy: ['name'] };
  const listed = db.prepare('SELECT wr FROM pragma_table_list(?)').get(name) as
    { wr: number } | undefined;
  if (listed && Number(listed.wr) === 1) return { columns, orderBy: pk.map((c) => c.name) };
  const pkIndex = (
    db.prepare('SELECT origin FROM pragma_index_list(?)').all(name) as {
      origin: string;
    }[]
  ).some((i) => i.origin === 'pk');
  const aliasCol =
    pk.length === 1 && pk[0].type.trim().toUpperCase() === 'INTEGER' && !pkIndex
      ? pk[0].name
      : null;
  if (aliasCol) return { columns, orderBy: [aliasCol] };
  const taken = new Set(info.map((c) => c.name.toLowerCase()));
  const rowidName = ['rowid', '_rowid_', 'oid'].find((r) => !taken.has(r));
  // Every rowid name shadowed by a column: the rowid cannot be read, so order
  // by every column (still stable).
  if (!rowidName) return { columns, orderBy: columns };
  return { columns: [rowidName, ...columns], orderBy: [rowidName] };
}

/**
 * One row -> its SQL literals, joined with ",". Built by SQLite (quote()), so
 * the values stay exact.
 */
function rowExpression(columns: string[]): string {
  return columns
    .map((c) => {
      const q = quoteIdent(c);
      return `(CASE WHEN typeof(${q})='text' AND instr(CAST(${q} AS BLOB),X'00')>0 THEN 'CAST(X''' || hex(${q}) || ''' AS TEXT)' ELSE quote(${q}) END)`;
    })
    .join(` || ',' || `);
}

function writeAll(fd: number, text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/**
 * Writes a table's lines into tables/<t>.sql, starting <t>.2.sql, <t>.3.sql...
 * before a file would pass maxBytes (a single line bigger than that still goes
 * alone in its own part).
 */
class PartWriter {
  private readonly dir: string;
  private readonly table: string;
  private readonly maxBytes: number;
  private readonly context: Translate;
  private fd: number | null = null;
  private bytes = 0;
  private buffer: string[] = [];
  private buffered = 0;
  parts = 0;
  rows = 0;
  constructor(dir: string, table: string, maxBytes: number, context: Translate) {
    this.dir = dir;
    this.table = table;
    this.maxBytes = maxBytes;
    this.context = context;
  }
  private open(): void {
    this.close();
    this.parts++;
    const rel = tableFiles(this.table, this.parts, this.context)[this.parts - 1];
    this.fd = fs.openSync(path.join(this.dir, rel), 'wx');
    this.bytes = 0;
  }
  private flush(): void {
    if (this.fd !== null && this.buffer.length) writeAll(this.fd, this.buffer.join(''));
    this.buffer = [];
    this.buffered = 0;
  }
  write(line: string): void {
    const size = Buffer.byteLength(line);
    if (this.fd === null || (this.bytes > 0 && this.bytes + size > this.maxBytes)) {
      this.flush();
      this.open();
    }
    this.buffer.push(line);
    this.buffered += size;
    this.bytes += size;
    this.rows++;
    if (this.buffered > 1024 * 1024) this.flush();
  }
  finish(): void {
    if (this.fd === null) this.open(); // an empty table still has its (empty) file
    this.close();
  }
  close(): void {
    this.flush();
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

/**
 * Dump the SQLite database at `dbPath` (a consistent snapshot - never the live
 * file) into `outDir`, replacing whatever was there (a dropped table's file
 * must not linger). Built in a sibling temp folder and moved in at the end, so
 * a failure leaves `outDir` as it was. Returns null - and touches nothing -
 * when there is no database (an app that keeps its data its own way).
 */
export async function writeDataDump(
  dbPath: string,
  outDir: string,
  options: WriteDataDumpOptions,
): Promise<DataDumpMeta | null> {
  if (!fs.existsSync(dbPath)) return null;
  const { context } = options;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_DUMP_FILE_BYTES;
  const parent = path.dirname(outDir);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, `.${path.basename(outDir)}.tmp-`));
  const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  let dbOpen = true;
  try {
    fs.mkdirSync(path.join(staging, DATA_DUMP_TABLES_DIR));
    const objects = (
      db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY rowid').all() as SchemaRow[]
    ).filter((o) => o.sql !== null && !o.name.toLowerCase().startsWith('sqlite_'));
    const virtual = objects.find((o) => /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(o.sql ?? ''));
    if (virtual) {
      const name = virtual.name;
      throw new DataDumpError(
        'virtual-table',
        context.t(
          `The table "${name}" is a virtual table (full-text search or similar), which the data backup cannot save yet.`,
          `La table « ${name} » est une table virtuelle (recherche plein texte ou similaire), que la sauvegarde des données ne peut pas encore enregistrer.`,
          `Die Tabelle „${name}“ ist eine virtuelle Tabelle (Volltextsuche oder Ähnliches), die die Datensicherung noch nicht speichern kann.`,
          `La tabla “${name}” es una tabla virtual (búsqueda de texto completo o similar), que la copia de seguridad de los datos aún no puede guardar.`,
          `テーブル「${name}」は仮想テーブル（全文検索など）のため、データのバックアップではまだ保存できません。`,
        ),
      );
    }

    // schema.sql: the tables first (created before the rows), then indexes,
    // views, triggers (after them).
    const ordered = [
      ...objects.filter((o) => o.type === 'table'),
      ...objects.filter((o) => o.type !== 'table'),
    ];
    const schema: string[] = [];
    for (const o of ordered) {
      const type = o.type as SchemaType;
      const statement = `${o.sql};`;
      const problem = SCHEMA_TYPES.includes(type)
        ? schemaStatementProblem(type, statement, context)
        : context.t(
            `its type "${o.type}" is unknown`,
            `son type « ${o.type} » est inconnu`,
            `sein Typ „${o.type}“ ist unbekannt`,
            `su tipo “${o.type}” es desconocido`,
            `種類「${o.type}」が不明です`,
          );
      if (problem || statement.split('\n').some((l) => SCHEMA_HEADER_RE.test(l))) {
        const reason =
          problem ??
          context.t(
            'it contains a line the format uses as a separator',
            "l'instruction contient une ligne que le format utilise comme séparateur",
            'die Anweisung enthält eine Zeile, die das Format als Trennzeile nutzt',
            'la sentencia contiene una línea que el formato usa como separador',
            'フォーマットが区切りとして使う行が含まれています',
          );
        const kind = kindName(o.type);
        const name = o.name;
        throw new DataDumpError(
          'unsupported-schema',
          context.t(
            `The ${kind.en} "${name}" cannot be saved in the data backup (${reason}).`,
            `Impossible d'enregistrer ${kind.fr} « ${name} » dans la sauvegarde des données (${reason}).`,
            `${kind.de} „${name}“ kann nicht in der Datensicherung gespeichert werden (${reason}).`,
            `No se puede guardar ${kind.es} “${name}” en la copia de seguridad de los datos (${reason}).`,
            `${kind.ja}「${name}」はデータのバックアップに保存できません（${reason}）。`,
          ),
        );
      }
      schema.push(`-- ${type}: ${JSON.stringify(o.name)}\n${statement}\n`);
    }
    fs.writeFileSync(path.join(staging, DATA_DUMP_SCHEMA_FILE), schema.join('\n'));

    // The rows, table by table (schema order), sqlite_sequence last.
    const tableNames = objects.filter((o) => o.type === 'table').map((o) => o.name);
    const hasSequence = !!db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(SEQUENCE_TABLE);
    // The tables left out: never the migrations (they decide a restore's "newer
    // data" refusal) nor the AUTOINCREMENT counters, and never one a kept table
    // refers to (a restore would break the reference).
    const skip = new Set((options.skipTables ?? []).map((n) => n.toLowerCase()));
    for (const name of [MIGRATIONS_TABLE, SEQUENCE_TABLE])
      if (skip.has(name))
        throw new DataDumpError(
          'unsupported-skip',
          context.t(
            `The table "${name}" cannot be left out of the data backup: a restore needs it.`,
            `La table « ${name} » ne peut pas être exclue de la sauvegarde des données : une restauration en a besoin.`,
            `Die Tabelle „${name}“ kann nicht aus der Datensicherung ausgelassen werden: Eine Wiederherstellung braucht sie.`,
            `La tabla “${name}” no se puede excluir de la copia de seguridad de los datos: una restauración la necesita.`,
            `テーブル「${name}」はデータのバックアップから除外できません：復元に必要です。`,
          ),
        );
    for (const name of tableNames) {
      if (skip.has(name.toLowerCase())) continue;
      const refs = db
        .prepare('SELECT DISTINCT "table" AS ref FROM pragma_foreign_key_list(?)')
        .all(name) as { ref: string }[];
      const ref = refs.find((r) => skip.has(r.ref.toLowerCase()));
      if (ref) {
        const other = ref.ref;
        throw new DataDumpError(
          'unsupported-skip',
          context.t(
            `The table "${name}" refers to "${other}", which this app leaves out of the data backup: leave "${name}" out too, or keep "${other}".`,
            `La table « ${name} » fait référence à « ${other} », que cette application exclut de la sauvegarde des données : excluez aussi « ${name} », ou gardez « ${other} ».`,
            `Die Tabelle „${name}“ verweist auf „${other}“, die diese App aus der Datensicherung auslässt: Lass auch „${name}“ aus oder behalte „${other}“.`,
            `La tabla “${name}” hace referencia a “${other}”, que esta app excluye de la copia de seguridad de los datos: excluye también “${name}” o conserva “${other}”.`,
            `テーブル「${name}」は「${other}」を参照していますが、このアプリは「${other}」をデータのバックアップから除外しています。「${name}」も除外するか、「${other}」を残してください。`,
          ),
        );
      }
    }
    const tables: DataDumpTable[] = [];
    // a format-2 text was written (else the dump stays format 1, readable by
    // older cores)
    let usedReplace = false;
    for (const name of hasSequence ? [...tableNames, SEQUENCE_TABLE] : tableNames) {
      const { columns, orderBy } = tablePlan(db, name);
      const ident = quoteIdent(name);
      const head = `INSERT INTO ${ident}(${columns.map(quoteIdent).join(',')}) VALUES(`;
      const writer = new PartWriter(staging, name, maxFileBytes, context);
      const skipped = skip.has(name.toLowerCase());
      try {
        // A skipped table: the structure only (schema.sql), one empty file like
        // an empty table.
        if (!skipped) {
          const stmt = db.prepare(
            `SELECT ${rowExpression(columns)} AS v FROM ${ident} ORDER BY ${orderBy.map(quoteIdent).join(',')}`,
          );
          let sinceYield = 0;
          for (const row of stmt.iterate() as IterableIterator<{ v: string }>) {
            // Raw line breaks only ever sit inside a text literal: each such
            // text becomes one replace().
            const values = oneLineValues(row.v);
            usedReplace ||= values.replaced;
            writer.write(`${head}${values.sql});\n`);
            if (++sinceYield >= ROWS_PER_YIELD) {
              sinceYield = 0;
              await yieldToEventLoop();
            }
          }
        }
        writer.finish();
      } finally {
        writer.close();
      }
      tables.push({
        name,
        rows: writer.rows,
        parts: writer.parts,
        ...(skipped ? { skipped: true as const } : {}),
      });
    }

    let appPrefs = false;
    if (options.appPrefsPath && fs.existsSync(options.appPrefsPath)) {
      fs.writeFileSync(
        path.join(staging, DATA_DUMP_PREFS_FILE),
        readRegularFile(options.appPrefsPath, context),
      );
      appPrefs = true;
    }

    const meta: DataDumpMeta = {
      format: usedReplace ? DATA_DUMP_FORMAT : 1,
      writtenAt: (options.now ?? new Date()).toISOString(),
      machine: options.machine ?? null,
      appVersion: options.appVersion ?? null,
      appliedCommit: options.appliedCommit ?? null,
      lastMigrationId: lastMigrationId(db, tableNames),
      sqliteVersion: String((db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v),
      pragmas: {
        userVersion: pragmaNumber(db, 'user_version'),
        applicationId: pragmaNumber(db, 'application_id'),
        autoVacuum: pragmaNumber(db, 'auto_vacuum'),
      },
      foreignKeyViolations: Number(
        (db.prepare('SELECT count(*) AS n FROM pragma_foreign_key_check').get() as { n: number }).n,
      ),
      tables,
      appPrefs,
      hash: '',
    };
    meta.hash = hashDataDump(staging, meta, context);
    fs.writeFileSync(path.join(staging, DATA_DUMP_GITATTRIBUTES), GITATTRIBUTES_TEXT);
    fs.writeFileSync(path.join(staging, DATA_DUMP_META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
    db.close();
    dbOpen = false;

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(staging, outDir);
    return meta;
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  } finally {
    if (dbOpen) db.close();
  }
}

// ---------- reverse ----------

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isNullableString = (v: unknown): boolean => v === null || typeof v === 'string';

/**
 * Read and check a dump's meta.json (never trusts its shape). A dump from a
 * NEWER Core is refused.
 */
export function readDataDumpMeta(dir: string, context: Translate): DataDumpMeta {
  const file = DATA_DUMP_META_FILE;
  let raw: unknown;
  try {
    raw = JSON.parse(readRegularFile(path.join(dir, file), context).toString('utf8'));
  } catch (err) {
    if (err instanceof DataDumpError) throw new DataDumpError('bad-meta', err.message);
    throw new DataDumpError(
      'bad-meta',
      context.t(
        `${file} cannot be read.`,
        `${file} ne peut pas être lu.`,
        `${file} kann nicht gelesen werden.`,
        `No se puede leer ${file}.`,
        `${file}を読み取れません。`,
      ),
    );
  }
  const m = raw as Partial<DataDumpMeta> | null;
  // `what`: the key at fault, or a few words.
  const bad = (what: string): never => {
    throw new DataDumpError(
      'bad-meta',
      context.t(
        `${file} is not valid (${what}).`,
        `${file} n'est pas valide (${what}).`,
        `${file} ist ungültig (${what}).`,
        `${file} no es válido (${what}).`,
        `${file}が無効です（${what}）。`,
      ),
    );
  };
  if (!m || typeof m !== 'object')
    return bad(
      context.t(
        'not an object',
        "ce n'est pas un objet",
        'kein Objekt',
        'no es un objeto',
        'オブジェクトではありません',
      ),
    );
  if (!Number.isInteger(m.format) || (m.format as number) < 1) return bad('format');
  if ((m.format as number) > DATA_DUMP_FORMAT)
    throw new DataDumpError(
      'newer-format',
      context.t(
        'This data was saved by a newer version of Tweakable. Update Tweakable to restore it.',
        'Ces données ont été enregistrées par une version plus récente de Tweakable. Mettez Tweakable à jour pour les restaurer.',
        'Diese Daten wurden von einer neueren Version von Tweakable gespeichert. Aktualisiere Tweakable, um sie wiederherzustellen.',
        'Estos datos se guardaron con una versión más reciente de Tweakable. Actualiza Tweakable para restaurarlos.',
        'このデータは新しいバージョンのTweakableで保存されました。復元するにはTweakableを更新してください。',
      ),
    );
  if (typeof m.writtenAt !== 'string') bad('writtenAt');
  if (!isNullableString(m.machine) || !isNullableString(m.appVersion)) bad('machine / appVersion');
  if (!isNullableString(m.appliedCommit)) bad('appliedCommit');
  if (m.lastMigrationId !== null && !Number.isInteger(m.lastMigrationId)) bad('lastMigrationId');
  if (typeof m.sqliteVersion !== 'string') bad('sqliteVersion');
  const p = m.pragmas;
  if (
    !p ||
    !Number.isInteger(p.userVersion) ||
    !Number.isInteger(p.applicationId) ||
    ![0, 1, 2].includes(p.autoVacuum)
  )
    bad('pragmas');
  if (!isCount(m.foreignKeyViolations)) bad('foreignKeyViolations');
  if (typeof m.appPrefs !== 'boolean') bad('appPrefs');
  if (typeof m.hash !== 'string') bad('hash');
  if (!Array.isArray(m.tables)) return bad('tables');
  const seen = new Set<string>();
  for (const t of m.tables as DataDumpTable[]) {
    if (
      !t ||
      typeof t.name !== 'string' ||
      !t.name ||
      !isCount(t.rows) ||
      !isCount(t.parts) ||
      t.parts < 1 ||
      (t.skipped !== undefined && (t.skipped !== true || t.rows !== 0))
    )
      bad(
        context.t(
          'a table entry',
          'une entrée de table',
          'ein Tabelleneintrag',
          'una entrada de tabla',
          'テーブルの項目',
        ),
      );
    const key = t.name.toLowerCase();
    if (seen.has(key)) {
      const name = t.name;
      bad(
        context.t(
          `table "${name}" listed twice`,
          `table « ${name} » listée deux fois`,
          `Tabelle „${name}“ zweimal aufgeführt`,
          `la tabla “${name}” aparece dos veces`,
          `テーブル「${name}」が2回記載されています`,
        ),
      );
    }
    seen.add(key);
  }
  if (m.tables.some((t, k) => t.name === SEQUENCE_TABLE && k !== m.tables!.length - 1))
    bad(
      context.t(
        `${SEQUENCE_TABLE} must come last`,
        `${SEQUENCE_TABLE} doit venir en dernier`,
        `${SEQUENCE_TABLE} muss zuletzt kommen`,
        `${SEQUENCE_TABLE} debe ir al final`,
        `${SEQUENCE_TABLE}は最後に置く必要があります`,
      ),
    );
  return m as DataDumpMeta;
}

interface SchemaStatement {
  type: SchemaType;
  name: string;
  sql: string;
}

function parseSchemaFile(file: string, context: Translate): SchemaStatement[] {
  const schemaFile = DATA_DUMP_SCHEMA_FILE;
  const text = readRegularFile(file, context).toString('utf8').replaceAll('\r\n', '\n');
  const statements: SchemaStatement[] = [];
  let current: { type: SchemaType; name: string; lines: string[] } | null = null;
  const close = (): void => {
    if (!current) return;
    const sql = current.lines.join('\n').trim();
    const problem = schemaStatementProblem(current.type, sql, context);
    if (problem) {
      const kind = kindName(current.type);
      const name = current.name;
      throw new DataDumpError(
        'unsupported-schema',
        context.t(
          `The ${kind.en} "${name}" in ${schemaFile} is refused (${problem}).`,
          `${schemaFile} : impossible d'accepter ${kind.fr} « ${name} » (${problem}).`,
          `${schemaFile}: ${kind.de} „${name}“ wird abgelehnt (${problem}).`,
          `${schemaFile}: no se acepta ${kind.es} “${name}” (${problem}).`,
          `${schemaFile}の${kind.ja}「${name}」は受け付けられません（${problem}）。`,
        ),
      );
    }
    statements.push({ type: current.type, name: current.name, sql });
  };
  for (const line of text.split('\n')) {
    const header = SCHEMA_HEADER_RE.exec(line);
    if (header) {
      close();
      let name: unknown;
      try {
        name = JSON.parse(header[2]);
      } catch {
        name = null;
      }
      if (typeof name !== 'string')
        throw new DataDumpError(
          'bad-file',
          context.t(
            `${schemaFile} has a malformed header line.`,
            `${schemaFile} contient une ligne d'en-tête mal formée.`,
            `${schemaFile} hat eine fehlerhafte Kopfzeile.`,
            `${schemaFile} tiene una línea de encabezado mal formada.`,
            `${schemaFile}に不正な形式のヘッダー行があります。`,
          ),
        );
      current = { type: header[1] as SchemaType, name, lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim() !== '') {
      throw new DataDumpError(
        'bad-file',
        context.t(
          `${schemaFile} does not start with a header line.`,
          `${schemaFile} ne commence pas par une ligne d'en-tête.`,
          `${schemaFile} beginnt nicht mit einer Kopfzeile.`,
          `${schemaFile} no empieza con una línea de encabezado.`,
          `${schemaFile}がヘッダー行で始まっていません。`,
        ),
      );
    }
  }
  close();
  return statements;
}

async function loadTableFile(
  db: Db,
  file: string,
  tableIdent: string,
  context: Translate,
): Promise<void> {
  assertRegularFile(file, context);
  const name = path.basename(file);
  const lines = readline.createInterface({
    input: fs.createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let batch: string[] = [];
  let lineNo = 0;
  let sinceYield = 0;
  for await (const raw of lines) {
    lineNo++;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '') continue;
    const parsed = parseDataLine(line, tableIdent);
    if (!parsed)
      throw new DataDumpError(
        'bad-file',
        context.t(
          `${name}, line ${lineNo}: not a row of this table in the expected form.`,
          `${name}, ligne ${lineNo} : ce n'est pas une ligne de cette table sous la forme attendue.`,
          `${name}, Zeile ${lineNo}: keine Zeile dieser Tabelle in der erwarteten Form.`,
          `${name}, línea ${lineNo}: no es una fila de esta tabla con la forma esperada.`,
          `${name}の${lineNo}行目：このテーブルの行として想定された形式ではありません。`,
        ),
      );
    if (parsed.values.some((v) => v.text !== undefined)) {
      // A text with line breaks: decoded here and bound, never run as an
      // expression (no depth limit). The batch before it goes first, so the
      // rows keep their order.
      if (batch.length) db.exec(batch.join('\n'));
      batch = [];
      db.prepare(
        `${parsed.head}${parsed.values.map((v) => (v.text !== undefined ? '?' : v.sql)).join(',')});`,
      ).run(...parsed.values.flatMap((v) => (v.text !== undefined ? [v.text] : [])));
    } else batch.push(line);
    if (batch.length >= LINES_PER_EXEC) {
      db.exec(batch.join('\n'));
      batch = [];
    }
    if (++sinceYield >= ROWS_PER_YIELD) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
  }
  if (batch.length) db.exec(batch.join('\n'));
}

/**
 * Rebuild a database from the dump in `dir` into `destDbPath` (a FRESH path -
 * the caller swaps it in), then check it: the row counts meta.json announces,
 * integrity_check, and no foreign-key violation the original did not have. Any
 * failure deletes the partial file and throws a DataDumpError (or SQLite's
 * error).
 */
export async function restoreDataDump(
  dir: string,
  destDbPath: string,
  context: Translate,
): Promise<RestoredDataDump> {
  const meta = readDataDumpMeta(dir, context);
  if (fs.existsSync(destDbPath))
    throw new DataDumpError('destination-exists', `${destDbPath} already exists.`);
  const schemaFile = DATA_DUMP_SCHEMA_FILE;
  const statements = parseSchemaFile(path.join(dir, schemaFile), context);
  const declared = new Set(
    statements.filter((s) => s.type === 'table').map((s) => s.name.toLowerCase()),
  );
  for (const t of meta.tables)
    if (t.name !== SEQUENCE_TABLE && !declared.has(t.name.toLowerCase())) {
      const name = t.name;
      throw new DataDumpError(
        'bad-file',
        context.t(
          `The table "${name}" is missing from ${schemaFile}.`,
          `La table « ${name} » est absente de ${schemaFile}.`,
          `Die Tabelle „${name}“ fehlt in ${schemaFile}.`,
          `La tabla “${name}” no está en ${schemaFile}.`,
          `${schemaFile}にテーブル「${name}」がありません。`,
        ),
      );
    }
  // Also checks every listed file exists and is a plain file.
  const hash = hashDataDump(dir, meta, context);
  let appPrefs: Buffer | null = null;
  if (meta.appPrefs) {
    const prefsFile = DATA_DUMP_PREFS_FILE;
    appPrefs = readRegularFile(path.join(dir, prefsFile), context);
    try {
      JSON.parse(appPrefs.toString('utf8'));
    } catch {
      throw new DataDumpError(
        'bad-file',
        context.t(
          `${prefsFile} is not valid JSON.`,
          `${prefsFile} n'est pas un JSON valide.`,
          `${prefsFile} ist kein gültiges JSON.`,
          `${prefsFile} no es un JSON válido.`,
          `${prefsFile}は有効なJSONではありません。`,
        ),
      );
    }
  }

  const db = new BetterSqlite3(destDbPath);
  let dbOpen = true;
  try {
    db.exec('PRAGMA foreign_keys=OFF'); // rows load in any order; checked as a whole at the end
    db.exec('PRAGMA trusted_schema=OFF');
    db.exec(`PRAGMA auto_vacuum=${meta.pragmas.autoVacuum}`); // must precede the first table
    for (const s of statements.filter((x) => x.type === 'table')) db.exec(s.sql);

    db.exec('BEGIN');
    for (const t of meta.tables) {
      if (t.name === SEQUENCE_TABLE) {
        // The AUTOINCREMENT counters: the inserts above moved them - put back
        // the saved ones.
        const exists = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
          .get(SEQUENCE_TABLE);
        if (!exists)
          throw new DataDumpError(
            'bad-file',
            context.t(
              `${SEQUENCE_TABLE} is listed but no table uses AUTOINCREMENT.`,
              `${SEQUENCE_TABLE} est listée mais aucune table n'utilise AUTOINCREMENT.`,
              `${SEQUENCE_TABLE} ist aufgeführt, aber keine Tabelle verwendet AUTOINCREMENT.`,
              `${SEQUENCE_TABLE} figura en la lista, pero ninguna tabla usa AUTOINCREMENT.`,
              `${SEQUENCE_TABLE}が記載されていますが、AUTOINCREMENTを使うテーブルはありません。`,
            ),
          );
        db.exec(`DELETE FROM ${SEQUENCE_TABLE}`);
      }
      for (const rel of tableFiles(t.name, t.parts, context))
        await loadTableFile(db, path.join(dir, rel), quoteIdent(t.name), context);
      const n = Number(
        (db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(t.name)}`).get() as { n: number }).n,
      );
      if (n !== t.rows) {
        const name = t.name;
        const saved = t.rows;
        throw new DataDumpError(
          'row-count',
          context.t(
            `The table "${name}" has ${n} rows instead of the ${saved} saved - the data files are incomplete.`,
            `La table « ${name} » a ${n} lignes au lieu des ${saved} enregistrées - les fichiers de données sont incomplets.`,
            `Die Tabelle „${name}“ hat ${n} Zeilen statt der ${saved} gespeicherten - die Datendateien sind unvollständig.`,
            `La tabla “${name}” tiene ${n} filas en lugar de las ${saved} guardadas: los archivos de datos están incompletos.`,
            `テーブル「${name}」は${n}行で、保存された${saved}行と一致しません。データファイルが不完全です。`,
          ),
        );
      }
    }
    db.exec('COMMIT');

    // Indexes, views and triggers after the rows (a trigger must not fire on
    // the restore's own inserts).
    for (const s of statements.filter((x) => x.type !== 'table')) db.exec(s.sql);
    db.exec(`PRAGMA user_version=${meta.pragmas.userVersion}`);
    db.exec(`PRAGMA application_id=${meta.pragmas.applicationId}`);

    const integrity = db.prepare('SELECT * FROM pragma_integrity_check').all() as Record<
      string,
      unknown
    >[];
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok')
      throw new DataDumpError(
        'integrity',
        context.t(
          'The rebuilt database fails its integrity check.',
          "La base de données reconstruite ne passe pas la vérification d'intégrité.",
          'Die wiederhergestellte Datenbank besteht die Integritätsprüfung nicht.',
          'La base de datos reconstruida no supera la comprobación de integridad.',
          '再構築したデータベースが整合性チェックに失敗しました。',
        ),
      );
    const violations = Number(
      (db.prepare('SELECT count(*) AS n FROM pragma_foreign_key_check').get() as { n: number }).n,
    );
    if (violations > meta.foreignKeyViolations) {
      const saved = meta.foreignKeyViolations;
      throw new DataDumpError(
        'foreign-key',
        context.t(
          `The rebuilt database has ${violations} broken references between tables (the saved one had ${saved}).`,
          `La base de données reconstruite a ${violations} références rompues entre tables (celle enregistrée en avait ${saved}).`,
          `Die wiederhergestellte Datenbank hat ${violations} defekte Verweise zwischen Tabellen (die gespeicherte hatte ${saved}).`,
          `La base de datos reconstruida tiene ${violations} referencias rotas entre tablas (la guardada tenía ${saved}).`,
          `再構築したデータベースには、テーブル間の壊れた参照が${violations}件あります（保存されたものは${saved}件でした）。`,
        ),
      );
    }
    db.close();
    dbOpen = false;
    return { meta, hash, appPrefs };
  } catch (err) {
    if (dbOpen) db.close();
    for (const f of [destDbPath, `${destDbPath}-journal`, `${destDbPath}-wal`, `${destDbPath}-shm`])
      fs.rmSync(f, { force: true });
    throw err;
  }
}
