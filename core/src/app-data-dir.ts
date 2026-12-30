// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-data-dir.ts - where a copy's DATA lives: outside its app folder.
//
// The app folder (the work tree) is the caged agent's read/write scope, so
// anything in it is the agent's to read and change with no approval. A copy's
// data (data.db, app-prefs.json, window-state.json) therefore lives in the
// copy's CORE-OWNED store, `<store>/data/`, which no cage scope ever names: the
// app (uncaged) finds it through TWEAKABLE_APP_DIR, the agent cannot.
//
// A copy is ADOPTED once `<store>/data/` exists (made in one rename, so it is
// there complete or not at all). adoptAppData runs at every launch, before the
// app or any agent starts:
//
//   - not adopted: the data files found in the app folder (an older Kit kept
//     them there; an install, the template or New app still place a fresh
//     copy's there) are copied into the store - the database through SQLite's
//     backup, then checked - and only then taken out of the app folder, into
//     `<store>/data-before-move/<stamp>/` (a safety copy, kept 30 days).
//   - adopted: NOTHING in the app folder is ever taken as data again (the agent
//     writes there: it could plant a database). A data file found there (an
//     older Kit ran this copy) is set aside the same way; the store's data
//     wins.
//
// Files go to the store by COPY, never by rename: on Windows a moved file keeps
// the permissions it inherited from its old folder, and the app folder grants
// the cage.
//
// Electron-free (the database snapshot is injected), so it unit-tests under
// node --test.
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { quoteIdent } from './data-dump';
import { APP_DATA_FILES, DB_SIDECARS, dataDbProblem } from './data-replace';
import { errorText } from './error-text';
import { translator } from './i18n';

export const APP_DATA_DIRNAME = 'data';
export const DATA_BEFORE_MOVE_DIRNAME = 'data-before-move';
/**
 * How long a `data-before-move/<stamp>/` safety copy is kept.
 */
export const DATA_BEFORE_MOVE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * What a copy's data is made of, as the app's main process and backend name it
 * in their data folder: what an export carries (data-replace.ts APP_DATA_FILES)
 * and window-state.json, which is per machine (never exported) but moves with
 * the rest.
 */
export const APP_DATA_FILE_NAMES = [...APP_DATA_FILES, 'window-state.json'] as const;
const DB_FILE = 'data.db';
/**
 * Every name that is data when it sits at the top of an app folder.
 */
const DATA_NAMES_IN_APP_DIR: readonly string[] = [...APP_DATA_FILE_NAMES, ...DB_SIDECARS];

/**
 * The folder a copy's data lives in: `<store>/data`.
 */
export function appDataDirOf(storeDir: string): string {
  return path.join(storeDir, APP_DATA_DIRNAME);
}

type EntryKind = 'file' | 'link' | 'dir' | 'other' | null;

/**
 * What `p` is, never following a link; null = nothing there.
 */
function entryKind(p: string): EntryKind {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return 'link';
    if (st.isFile()) return 'file';
    if (st.isDirectory()) return 'dir';
    return 'other';
  } catch {
    return null;
  }
}

/**
 * Has this copy's data been taken into its store? True once `<store>/data` is a
 * real folder.
 */
export function isAppDataAdopted(storeDir: string): boolean {
  return entryKind(appDataDirOf(storeDir)) === 'dir';
}

/**
 * Where a copy's data is RIGHT NOW: its store once adopted, else its app folder
 * (a copy not launched since the Kit that moved the data). For code that reads
 * another copy's data (an export, New app); the launched copy uses the folder
 * adoptAppData answered.
 */
export function resolveAppDataDir(appDir: string, storeDir: string): string {
  return isAppDataAdopted(storeDir) ? appDataDirOf(storeDir) : appDir;
}

/**
 * Write a consistent copy of the database `src` at `dest` (a new file), through
 * SQLite's backup - apps-actions.ts snapshotAppDataDbTo.
 */
export type SnapshotDb = (src: string, dest: string) => Promise<void>;

export interface AdoptAppDataOptions {
  /**
   * the copy's app folder (the work tree)
   */
  appDir: string;
  /**
   * the copy's core-owned store
   */
  storeDir: string;
  snapshot: SnapshotDb;
  now?: Date;
}

export interface AdoptAppDataResult {
  /**
   * - 'adopted': the store's data folder was made now (with the app folder's
   *   data when it had some).
   * - 'already': adopted before, nothing in the app folder.
   * - 'set-aside': adopted before, and data files found in the app folder were
   *   taken out (the store's data is kept).
   * - 'failed': not adopted, the data stays in the app folder (`error` says
   *   why).
   */
  status: 'adopted' | 'already' | 'set-aside' | 'failed';
  /**
   * The folder the app must use as its data folder for this launch.
   */
  dataDir: string;
  /**
   * The data files copied into the store ('adopted').
   */
  files: string[];
  /**
   * The app-folder entries taken out, and where the plain files among them are
   * kept (null when none was a plain file).
   */
  setAside: string[];
  setAsideDir: string | null;
  /**
   * Entries that could not be taken out of the app folder (tried again at the
   * next launch).
   */
  leftBehind: string[];
  error: string | null;
}

interface TableShape {
  schema: string;
  counts: Record<string, number>;
}

/**
 * A database's shape and row counts, to compare a copy with its source.
 */
function tableShape(file: string): TableShape {
  const db = new BetterSqlite3(file, { readonly: true, fileMustExist: true });
  try {
    const master = db
      .prepare("SELECT type, name, COALESCE(sql, '') AS sql FROM sqlite_master ORDER BY type, name")
      .all() as { type: string; name: string; sql: string }[];
    const counts: Record<string, number> = {};
    for (const row of master) {
      if (row.type !== 'table') continue;
      const got = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(row.name)}`).get() as {
        n: number;
      };
      counts[row.name] = Number(got.n);
    }
    return { schema: JSON.stringify(master), counts };
  } finally {
    db.close();
  }
}

/**
 * Why the database copy `copy` is not a faithful copy of `src`, or null.
 */
function copyProblem(src: string, copy: string): string | null {
  const broken = dataDbProblem(copy, translator('en'));
  if (broken) return `the copy is not usable: ${broken}`;
  const a = tableShape(src);
  const b = tableShape(copy);
  if (a.schema !== b.schema) return 'the copy does not have the same tables';
  for (const [table, n] of Object.entries(a.counts))
    if (b.counts[table] !== n) return `the copy does not have the same rows (${table})`;
  return null;
}

/**
 * `20261217-153045-123`, sortable, valid in a file name on every OS.
 */
function stamp(now: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return (
    `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-` +
    `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}-` +
    `${p(now.getUTCMilliseconds(), 3)}`
  );
}

/**
 * When a `data-before-move/<stamp>` folder was made, from its name; null for a
 * name this module did not write.
 */
function stampTime(name: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s, ms] = m.slice(1).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

/**
 * A fresh `<store>/data-before-move/<stamp>` path (not made): where data taken
 * out of use is set aside, for cleanDataBeforeMove to remove after 30 days.
 */
export function dataBeforeMoveDir(storeDir: string, now: Date): string {
  return path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME, stamp(now));
}

interface TakeOutResult {
  taken: string[];
  dir: string | null;
  left: string[];
}

/**
 * Take the data entries out of the app folder: a plain file is copied into a
 * fresh `<store>/data-before-move/<stamp>/` and then removed; a link is removed
 * as the link it is (never followed - the agent may have planted it). A file
 * whose safety copy fails stays where it is.
 */
function takeOutOfAppDir(appDir: string, storeDir: string, now: Date): TakeOutResult {
  const out: TakeOutResult = { taken: [], dir: null, left: [] };
  for (const name of DATA_NAMES_IN_APP_DIR) {
    const from = path.join(appDir, name);
    const kind = entryKind(from);
    if (kind !== 'file' && kind !== 'link') continue;
    try {
      if (kind === 'file') {
        if (!out.dir) {
          out.dir = dataBeforeMoveDir(storeDir, now);
          fs.mkdirSync(out.dir, { recursive: true });
        }
        fs.copyFileSync(from, path.join(out.dir, name), fs.constants.COPYFILE_EXCL);
      }
      fs.rmSync(from, { force: true });
      out.taken.push(name);
    } catch {
      out.left.push(name);
    }
  }
  return out;
}

/**
 * Bring a copy's data into its store, or (once adopted) keep its app folder
 * free of data files - see the file header. Run it with the app NOT running and
 * before any agent starts. Never throws: 'failed' leaves everything where it
 * was.
 */
export async function adoptAppData(opts: AdoptAppDataOptions): Promise<AdoptAppDataResult> {
  const { appDir, storeDir } = opts;
  const now = opts.now ?? new Date();
  const dataDir = appDataDirOf(storeDir);
  const base = { files: [] as string[], error: null as string | null };

  if (isAppDataAdopted(storeDir)) {
    const out = takeOutOfAppDir(appDir, storeDir, now);
    return {
      ...base,
      status: out.taken.length > 0 ? 'set-aside' : 'already',
      dataDir,
      setAside: out.taken,
      setAsideDir: out.dir,
      leftBehind: out.left,
    };
  }

  const staging = `${dataDir}.new.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.mkdirSync(storeDir, { recursive: true });
    // Something that is not a folder sits at the data folder's name: never
    // ours, never used.
    if (entryKind(dataDir) !== null) throw new Error(`${dataDir} is not a folder`);
    // Leftovers of a run that stopped before its rename.
    for (const name of fs.readdirSync(storeDir))
      if (name.startsWith(`${APP_DATA_DIRNAME}.new.`))
        fs.rmSync(path.join(storeDir, name), { recursive: true, force: true });
    fs.mkdirSync(staging);
    const files: string[] = [];
    for (const name of APP_DATA_FILE_NAMES) {
      const from = path.join(appDir, name);
      if (entryKind(from) !== 'file') continue;
      const to = path.join(staging, name);
      if (name === DB_FILE) {
        await opts.snapshot(from, to);
        const problem = copyProblem(from, to);
        if (problem) throw new Error(problem);
      } else {
        fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      }
      files.push(name);
    }
    // The adoption itself: one rename, so the data folder is there complete or
    // not at all.
    fs.renameSync(staging, dataDir);
    const out = takeOutOfAppDir(appDir, storeDir, now);
    return {
      ...base,
      status: 'adopted',
      dataDir,
      files,
      setAside: out.taken,
      setAsideDir: out.dir,
      leftBehind: out.left,
    };
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    return {
      ...base,
      status: 'failed',
      dataDir: appDir,
      setAside: [],
      setAsideDir: null,
      leftBehind: [],
      error: errorText(err),
    };
  }
}

/**
 * Remove the `data-before-move/<stamp>/` safety copies older than `keepMs`.
 * Returns the removed folder names. Never throws.
 */
export function cleanDataBeforeMove(
  storeDir: string,
  now: Date = new Date(),
  keepMs: number = DATA_BEFORE_MOVE_KEEP_MS,
): string[] {
  const root = path.join(storeDir, DATA_BEFORE_MOVE_DIRNAME);
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    const made = stampTime(name);
    if (made === null || now.getTime() - made < keepMs) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* tried again at the next launch */
    }
  }
  try {
    if (fs.readdirSync(root).length === 0) fs.rmdirSync(root);
  } catch {
    /* not empty, or gone */
  }
  return removed;
}

/**
 * The folder name an app gives its own Chromium storage for one copy: our
 * starters key Electron's userData on the copy's data folder
 * (`<userData>/copies/<key>`, electron/main.cjs), so two copies of one app
 * never share a storage or a single-instance lock.
 */
export function copyStorageKey(dataDir: string): string {
  return crypto.createHash('sha1').update(dataDir).digest('hex').slice(0, 12);
}

/**
 * The data folder changed from `oldDataDir` to `newDataDir`, so the app is
 * about to look for its Chromium storage (localStorage...) under a new key:
 * rename the old key's folder, once, so the storage follows. `copiesDir` = the
 * app's `<userData>/copies`. Must run in the app's process before its main
 * opens the storage. Returns what was done; never throws.
 */
export function moveCopyStorage(
  copiesDir: string,
  oldDataDir: string,
  newDataDir: string,
): 'moved' | 'none' | 'kept' | 'failed' {
  if (oldDataDir === newDataDir) return 'none';
  const from = path.join(copiesDir, copyStorageKey(oldDataDir));
  const to = path.join(copiesDir, copyStorageKey(newDataDir));
  if (entryKind(from) !== 'dir') return 'none';
  if (entryKind(to) !== null) return 'kept';
  try {
    fs.renameSync(from, to);
    return 'moved';
  } catch {
    return 'failed';
  }
}
