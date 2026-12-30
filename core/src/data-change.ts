// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-change.ts - a CHANGE request to the app's data: SQL an agent proposes
// and the user runs (data-request-flow.ts holds the request while they decide).
// The agent cannot open the data (app-data-dir.ts); the core checks what it
// proposes, tries it on a copy, runs it on the real database with a copy kept
// for Undo, and puts that copy back.
//
// The rules, checked BEFORE the user is shown anything (changeRequestProblem):
// a request is statements that change rows - INSERT, UPDATE, DELETE (REPLACE
// too, and each may start with a WITH clause) - and nothing else. A change to
// the SHAPE of the data (CREATE / ALTER / DROP) is refused with "write a
// migration": it must travel with the app's code, through the review. Nothing
// that reaches outside the database or changes the connection (ATTACH, DETACH,
// VACUUM, PRAGMA, load_extension), and `_migrations` is never named. These are
// checks on the words; the runner (data-change-runner.ts) checks the RESULT
// again - the shape and `_migrations` unchanged - so a request that slipped a
// word past them still changes nothing.
//
// Try: a consistent copy of the database is made (the app keeps running), the
// request runs on a second copy of it, and the runner says what it changed.
// Run: with the app STOPPED, a copy is kept for Undo, then the request runs on
// the real database in one transaction. Undo: with the app stopped, the data
// as it is now is set aside (`<store>/data-before-move/`, 30 days), then the
// kept copy is put back.
//
// The statements run in a process of their own, killed on a time-out
// (spawnChangeRunner): never on the core's main thread.
//
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { copyFileAtomic, writeFileAtomic } from './atomic-file';
import { dataBeforeMoveDir, type SnapshotDb } from './app-data-dir';
import {
  forbiddenSqlWord,
  MIGRATIONS_TABLE,
  splitSqlStatements,
  tokenizeSql,
  type SqlToken,
} from './data-dump';
import { DB_SIDECARS } from './data-replace';
import type {
  ChangeJob,
  ChangeOutcome,
  ReadJob,
  ReadOutcome,
  TableEffect,
} from './data-change-runner';
import { errorText } from './error-text';
import { normalizeLang, translator, type Lang } from './i18n';
import type { NodeInvocation } from './node-runtime';

/**
 * The longest request taken: room for an import of a few thousand rows.
 */
export const MAX_CHANGE_SQL_BYTES = 1024 * 1024;
export const MAX_CHANGE_STATEMENTS = 5000;
/**
 * How long a try and a run may take before the runner is killed (the
 * transaction is then rolled back).
 */
export const TRY_TIMEOUT_MS = 60_000;
export const RUN_TIMEOUT_MS = 120_000;
/**
 * How long a killed runner gets to be gone before its outcome is given anyway.
 */
const RUNNER_GONE_WAIT_MS = 5000;
/**
 * In a copy's store: the data as it was before the last request that ran, and
 * what that request was.
 */
export const UNDO_DIRNAME = 'data-request-undo';
const UNDO_DB = 'data.db';
const UNDO_INFO = 'request.json';
/**
 * How long the copy for Undo is kept.
 */
export const UNDO_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * How many of a series' earlier requests are kept by name (UndoInfo.earlier);
 * `count` stays whole.
 */
export const UNDO_EARLIER_KEPT = 50;

/**
 * The statements that change rows.
 */
export const ROW_STATEMENTS = new Set(['INSERT', 'REPLACE', 'UPDATE', 'DELETE']);
const SHAPE_STATEMENTS = new Set(['CREATE', 'ALTER', 'DROP']);

export type ChangeProblemCode =
  | 'empty' // no statement
  | 'too-long' // over MAX_CHANGE_SQL_BYTES / MAX_CHANGE_STATEMENTS
  | 'unreadable' // an unterminated string, identifier or comment
  | 'shape' // CREATE / ALTER / DROP: a migration's job
  | 'forbidden' // ATTACH, PRAGMA...: outside the database, or the connection
  | 'kind' // any other statement that is not INSERT / UPDATE / DELETE
  | 'migrations'; // names _migrations

export interface ChangeProblem {
  code: ChangeProblemCode;
  /**
   * For the agent: what is refused and what to do instead.
   */
  problem: string;
}

/**
 * The statement a WITH clause leads to: the first word outside every
 * parenthesis that starts a statement body.
 */
export function verbAfterWith(tokens: SqlToken[]): string {
  let depth = 0;
  for (let k = 1; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.text === '(') depth++;
    else if (t.text === ')') depth--;
    else if (depth === 0 && t.kind === 'word' && tokens[k - 1].text !== '.') {
      if (ROW_STATEMENTS.has(t.text) || t.text === 'SELECT' || t.text === 'VALUES') return t.text;
    }
  }
  return '';
}

/**
 * Split a change request into its statements, or say why it is refused.
 */
export function changeRequestProblem(sql: string): { statements: string[] } | ChangeProblem {
  if (Buffer.byteLength(sql, 'utf8') > MAX_CHANGE_SQL_BYTES)
    return {
      code: 'too-long',
      problem: `the request is longer than ${MAX_CHANGE_SQL_BYTES / 1024} KB: split it into several requests`,
    };
  let tokens: SqlToken[];
  try {
    tokens = tokenizeSql(sql);
  } catch (err) {
    return { code: 'unreadable', problem: `the SQL cannot be read (${errorText(err)})` };
  }
  const statements = splitSqlStatements(tokens);
  if (statements.length === 0) return { code: 'empty', problem: 'the request holds no statement' };
  if (statements.length > MAX_CHANGE_STATEMENTS)
    return {
      code: 'too-long',
      problem: `the request holds more than ${MAX_CHANGE_STATEMENTS} statements: split it into several requests`,
    };
  for (let i = 0; i < statements.length; i++) {
    const g = statements[i];
    const where = statements.length > 1 ? `statement ${i + 1}: ` : '';
    const first = g[0].kind === 'word' ? g[0].text : '';
    if (SHAPE_STATEMENTS.has(first))
      return {
        code: 'shape',
        problem:
          `${where}${first} changes the SHAPE of the data, which a data request never does: ` +
          "write a migration in the app instead (a shape change travels with the app's code, " +
          'and the user reviews it before it is applied)',
      };
    const forbidden = forbiddenSqlWord(g);
    if (forbidden)
      return {
        code: 'forbidden',
        problem: `${where}${forbidden} is not allowed in a data request`,
      };
    const named = (t: SqlToken): string => (t.kind === 'word' ? t.text : (t.value ?? ''));
    if (g.some((t) => named(t).toLowerCase() === MIGRATIONS_TABLE))
      return {
        code: 'migrations',
        problem: `${where}${MIGRATIONS_TABLE} (the app's record of its migrations) is never changed by a data request`,
      };
    const verb = first === 'WITH' ? verbAfterWith(g) : first;
    if (!ROW_STATEMENTS.has(verb))
      return {
        code: 'kind',
        problem:
          `${where}a data request only changes rows: each statement must be an INSERT, an UPDATE ` +
          `or a DELETE${first ? ` (this one is ${verb || first})` : ''}` +
          (verb === 'SELECT' ? '. To see rows, use a "read" request' : ''),
      };
  }
  return { statements: statements.map((g) => sql.slice(g[0].start, g[g.length - 1].end)) };
}

/**
 * Runs a job on a database and answers what it changed (data-change-runner.ts).
 */
export type ChangeRunner = (job: ChangeJob, timeoutMs: number) => Promise<ChangeOutcome>;

/**
 * Runs a read job on a copy of the database and answers the rows it found
 * (data-change-runner.ts runReadJob).
 */
export type ReadRunner = (job: ReadJob, timeoutMs: number) => Promise<ReadOutcome>;

/**
 * Run the job in its own process: the bundled node (`node`) running `script`
 * (dist/data-change-runner.js), killed after `timeoutMs`. A killed or crashed
 * runner is an outcome like any failure, and its transaction never commits.
 * The same program runs a read job (data-read.ts).
 *
 * The outcome of a killed runner is given once its process is gone: until then
 * it holds the database open, and on Windows the caller could neither remove
 * the copy it ran on nor put the data back. A runner that had printed its whole
 * outcome when the kill came did finish: that outcome is the answer.
 */
export function spawnChangeRunner(
  node: NodeInvocation,
  script: string,
  job: ChangeJob,
  timeoutMs: number,
): Promise<ChangeOutcome>;
export function spawnChangeRunner(
  node: NodeInvocation,
  script: string,
  job: ReadJob,
  timeoutMs: number,
): Promise<ReadOutcome>;
export function spawnChangeRunner(
  node: NodeInvocation,
  script: string,
  job: ChangeJob | ReadJob,
  timeoutMs: number,
): Promise<ChangeOutcome | ReadOutcome> {
  // The job's language: its texts are the user's to read.
  const context = translator(normalizeLang(job.lang));
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome: ChangeOutcome | ReadOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(goneTimer);
      resolve(outcome);
    };
    const child = spawn(node.file, [...node.prefixArgs, script], {
      env: { ...process.env, ...node.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const seconds = Math.round(timeoutMs / 1000);
    const stopped: ChangeOutcome = {
      ok: false,
      code: 'error',
      error: context.t(
        `the request did not finish in ${seconds} seconds and was stopped`,
        `la demande ne s'est pas terminée en ${seconds} secondes et a été arrêtée`,
        `die Anfrage wurde nicht innerhalb von ${seconds} Sekunden abgeschlossen und daher gestoppt`,
        `la solicitud no terminó en ${seconds} segundos y se detuvo`,
        `リクエストが${seconds}秒以内に終わらなかったため、停止しました`,
      ),
    };
    let timedOut = false;
    let goneTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // 'close' below answers; this only covers a process that cannot be
      // seen ending.
      goneTimer = setTimeout(() => finish(stopped), RUNNER_GONE_WAIT_MS);
    }, timeoutMs);
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => (out += c));
    child.stderr.on('data', (c: string) => (err = (err + c).slice(-2000)));
    child.on('error', (e) => finish({ ok: false, code: 'error', error: errorText(e) }));
    child.on('close', () => {
      try {
        const outcome = JSON.parse(out) as ChangeOutcome | ReadOutcome;
        if (typeof outcome?.ok !== 'boolean') throw new Error('no outcome');
        finish(outcome);
      } catch {
        // The last line the runner wrote on stderr (its own error, in
        // English), or that it said nothing.
        const detail =
          err.trim().split('\n').pop() ||
          context.t('no answer', 'aucune réponse', 'keine Antwort', 'sin respuesta', '応答なし');
        finish(
          timedOut
            ? stopped
            : {
                ok: false,
                code: 'error',
                error: context.t(
                  `the request could not be run (${detail})`,
                  `la demande n'a pas pu être exécutée (${detail})`,
                  `die Anfrage konnte nicht ausgeführt werden (${detail})`,
                  `no se pudo ejecutar la solicitud (${detail})`,
                  `リクエストを実行できませんでした（${detail}）`,
                ),
              },
        );
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(job));
  });
}

/**
 * Try the request: on a copy of a copy of the database, so the app keeps
 * running and nothing of the user's changes. Both copies live in a folder only
 * the core writes, removed at the end.
 */
export async function tryChange(opts: {
  dbPath: string;
  statements: string[];
  snapshot: SnapshotDb;
  runner: ChangeRunner;
  /**
   * The language of the texts the user reads (English when absent).
   */
  lang?: Lang;
}): Promise<ChangeOutcome> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-try-'));
  try {
    const before = path.join(tmp, 'before.db');
    const work = path.join(tmp, 'work.db');
    await opts.snapshot(opts.dbPath, before);
    fs.copyFileSync(before, work);
    return await opts.runner(
      { dbPath: work, beforePath: before, statements: opts.statements, lang: opts.lang },
      TRY_TIMEOUT_MS,
    );
  } catch (err) {
    return { ok: false, code: 'error', error: errorText(err) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The request the copy for Undo belongs to.
 */
export interface UndoInfo {
  id: string;
  title: string;
  explanation: string;
  sql: string;
  /**
   * Who asked ("the assistant", "Claude Code"...).
   */
  agent: string;
  ranAt: number;
  tables: TableEffect[];
  /**
   * The user closed its "data changed" banner (the Undo stays).
   */
  hidden?: boolean;
  /**
   * It ran WITHOUT asking the user, who allows that for this app
   * (data-access.ts 'all').
   */
  auto?: boolean;
  /**
   * A SERIES: the requests that ran without asking before this one, since the
   * copy for Undo was made (the oldest first, the last UNDO_EARLIER_KEPT of
   * them). The Undo takes them all back, so several changes in a row never
   * leave the user with the last one only.
   */
  earlier?: UndoEarlier[];
  /**
   * How many requests the Undo takes back: this one + every earlier one.
   * Absent = 1.
   */
  count?: number;
  /**
   * When the first request of the series ran. Absent = `ranAt`.
   */
  firstRanAt?: number;
}

/**
 * An earlier request of a series, as the user reads it.
 */
export interface UndoEarlier {
  title: string;
  agent: string;
  ranAt: number;
  tables: TableEffect[];
}

function undoDir(storeDir: string): string {
  return path.join(storeDir, UNDO_DIRNAME);
}

/**
 * Run the request on the real database. The app MUST be stopped (its open
 * connection would not see the swap an Undo does, and would hold the write
 * lock). The copy for Undo is made first, in a folder of its own, and takes
 * the place of the previous one only once the request has run: a failed
 * request changes nothing and keeps the previous Undo.
 *
 * `auto` = it runs without asking the user. Such requests can follow one
 * another before the user has looked: while the previous one also ran without
 * asking and its banner is still up, the copy for Undo is KEPT as it is (the
 * data before the first of them) and this request joins the series.
 */
export async function runChange(opts: {
  dbPath: string;
  storeDir: string;
  statements: string[];
  info: Omit<UndoInfo, 'ranAt' | 'tables'>;
  snapshot: SnapshotDb;
  runner: ChangeRunner;
  now: number;
  auto?: boolean;
  /**
   * The language of the texts the user reads (English when absent).
   */
  lang?: Lang;
}): Promise<ChangeOutcome> {
  const dir = undoDir(opts.storeDir);
  const fresh = `${dir}.new`;
  try {
    const last = opts.auto ? readUndo(opts.storeDir, opts.now) : null;
    const series = last?.auto === true && !last.hidden ? last : null;
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.mkdirSync(fresh, { recursive: true });
    const before = path.join(fresh, UNDO_DB);
    await opts.snapshot(opts.dbPath, before);
    const outcome = await opts.runner(
      { dbPath: opts.dbPath, beforePath: before, statements: opts.statements, lang: opts.lang },
      RUN_TIMEOUT_MS,
    );
    if (!outcome.ok) {
      fs.rmSync(fresh, { recursive: true, force: true });
      return outcome;
    }
    const info: UndoInfo = {
      ...opts.info,
      ranAt: opts.now,
      tables: outcome.tables,
      ...(opts.auto ? { auto: true } : {}),
    };
    if (series) {
      // The copy made for the first request of the series stays: only what
      // the Undo says changes.
      const earlier: UndoEarlier = {
        title: series.title,
        agent: series.agent,
        ranAt: series.ranAt,
        tables: series.tables,
      };
      const joined: UndoInfo = {
        ...info,
        earlier: [...(series.earlier ?? []), earlier].slice(-UNDO_EARLIER_KEPT),
        count: (series.count ?? 1) + 1,
        firstRanAt: series.firstRanAt ?? series.ranAt,
      };
      writeFileAtomic(path.join(dir, UNDO_INFO), JSON.stringify(joined, null, 2));
      fs.rmSync(fresh, { recursive: true, force: true });
      return outcome;
    }
    writeFileAtomic(path.join(fresh, UNDO_INFO), JSON.stringify(info, null, 2));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(fresh, dir);
    return outcome;
  } catch (err) {
    fs.rmSync(fresh, { recursive: true, force: true });
    return { ok: false, code: 'error', error: errorText(err) };
  }
}

/**
 * The request that can be undone, or null: nothing ran, it was undone, or its
 * copy is older than UNDO_KEEP_MS (then removed).
 */
export function readUndo(storeDir: string, now: number): UndoInfo | null {
  const dir = undoDir(storeDir);
  try {
    if (!fs.statSync(path.join(dir, UNDO_DB)).isFile()) return null;
    const info = JSON.parse(fs.readFileSync(path.join(dir, UNDO_INFO), 'utf8')) as UndoInfo;
    if (typeof info?.id !== 'string' || typeof info.ranAt !== 'number') return null;
    if (now - info.ranAt > UNDO_KEEP_MS) {
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    }
    return {
      ...info,
      tables: Array.isArray(info.tables) ? info.tables : [],
      earlier: Array.isArray(info.earlier) ? info.earlier : [],
    };
  } catch {
    return null;
  }
}

/**
 * Record that the user closed the banner of the request that can be undone.
 */
export function hideUndo(storeDir: string, now: number): void {
  const info = readUndo(storeDir, now);
  if (!info || info.hidden) return;
  writeFileAtomic(
    path.join(undoDir(storeDir), UNDO_INFO),
    JSON.stringify({ ...info, hidden: true }, null, 2),
  );
}

/**
 * Forget the copy for Undo.
 */
export function clearUndo(storeDir: string): void {
  fs.rmSync(undoDir(storeDir), { recursive: true, force: true });
  fs.rmSync(`${undoDir(storeDir)}.new`, { recursive: true, force: true });
}

/**
 * Put the data back as it was before the last request that ran. The app MUST
 * be stopped. What the database holds now is set aside first
 * (`<store>/data-before-move/<stamp>/data.db`, kept 30 days): an Undo discards
 * everything entered since the request ran, and that must stay recoverable.
 * Returns where it was set aside. Throws, with the data untouched, when there
 * is nothing to undo (in `lang`, the user reads it) or the current data cannot
 * be set aside.
 */
export async function undoChange(opts: {
  dbPath: string;
  storeDir: string;
  snapshot: SnapshotDb;
  now: Date;
  lang?: Lang;
}): Promise<string> {
  const kept = path.join(undoDir(opts.storeDir), UNDO_DB);
  if (!fs.existsSync(kept)) {
    throw new Error(
      translator(normalizeLang(opts.lang)).t(
        'there is nothing to undo',
        "il n'y a rien à annuler",
        'es gibt nichts rückgängig zu machen',
        'no hay nada que deshacer',
        '元に戻すものはありません',
      ),
    );
  }
  const aside = dataBeforeMoveDir(opts.storeDir, opts.now);
  fs.mkdirSync(aside, { recursive: true });
  const asideDb = path.join(aside, path.basename(opts.dbPath));
  await opts.snapshot(opts.dbPath, asideDb);
  // The journal files go first: one left behind would be replayed onto the
  // database put back.
  for (const s of DB_SIDECARS) fs.rmSync(path.join(path.dirname(opts.dbPath), s), { force: true });
  copyFileAtomic(kept, opts.dbPath);
  clearUndo(opts.storeDir);
  return asideDb;
}
