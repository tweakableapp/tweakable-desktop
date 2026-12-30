// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// linked-data.ts - "Commit the data too" (Pro): the app's data kept in its
// linked folder's `tweakable-data/`.
//
// syncLinkedData brings the folder's `tweakable-data/` in line with the per-app
// option:
//   - on: a fresh dump (data-dump.ts) of a CONSISTENT snapshot of the app's
//     data.db + its app-prefs.json - only when the data changed since the last
//     write (a cheap size + mtime fingerprint), unless forced ("Write data
//     now"). Never at Apply: the Core calls it when the Git dialog opens /
//     refreshes, just before its Commit, and from "Write data now" (for a user
//     committing with their own tool).
//   - off: `tweakable-data/` is removed (so the next commit removes it - stale
//     data must never pass for current; the history keeps the older snapshots).
// An app with no data.db (SQLite is never forced) gets 'no-db': nothing is
// written.
//
// dataSizeCheck is the size guard, on two limits. Per FILE: Git hosts refuse a
// file over 100 MB (the commit is refused before the push could fail); the dump
// splits a table at ~50 MB, so only one giant row can pass that.
// In TOTAL: every data commit can add up to the whole dump to the repository's
// history, which keeps it for good, and hosts limit a repository's space (an
// email client's 270 MB of mail, in parts under 50 MB each, filled a 1 GB
// Bitbucket workspace in three commits) - a warning above 10 MB, a refusal
// above 100 MB.
//
// The way back: readFolderData / planDataImport tell Import whether the
// folder's data differs from what this app last wrote (or already took /
// declined), whether it is NEWER than this app's code, and which answer to
// preselect; stageFolderData rebuilds it into a validated database staged in
// the copy's store (data-replace.ts 'import'), for the Apply of the imported
// change - or at once for a data-only import.
//
// Electron-free (the snapshot is the caller's: apps-actions.ts
// snapshotAppDataDb), so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import {
  DATA_DUMP_DIR,
  DATA_DUMP_PREFS_FILE,
  DataDumpError,
  dataDumpSizes,
  readDataDumpMeta,
  restoreDataDump,
  writeDataDump,
  type DataDumpMeta,
  type DataDumpSizes,
} from './data-dump';
import { stagePendingData, type PendingDataInfo } from './data-replace';
import { errorText } from './error-text';
import { translator, type Translate } from './i18n';
import { manifestSkipTables, readAppManifestSafe } from './manifest';

export const DATA_WARN_FILE_BYTES = 50 * 1024 * 1024;
export const DATA_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const DATA_WARN_TOTAL_BYTES = 10 * 1024 * 1024;
export const DATA_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

/**
 * 'foreign' = the folder holds data this app did not write, take or decline
 * (another computer's, after a pull): never overwritten automatically - Import
 * offers it first (or "Write data now" overwrites on purpose).
 */
export type LinkedDataAction = 'written' | 'unchanged' | 'removed' | 'none' | 'no-db' | 'foreign';

export interface LinkedDataResult {
  action: LinkedDataAction;
  /**
   * The new fingerprint / hash / sizes after a write (the caller records the
   * first two).
   */
  fingerprint?: string;
  meta?: DataDumpMeta;
  sizes?: DataDumpSizes;
}

/**
 * The files whose change means new data to write. window-state.json is per
 * machine and never saved.
 */
const WATCHED = ['data.db', 'data.db-wal', 'app-prefs.json'];

/**
 * A cheap "did the data change" token: size + mtime of data.db, its WAL and
 * app-prefs.json, plus the manifest's skipped tables when there are some (a
 * changed list means a new dump). A false "changed" only costs a dump that
 * comes out identical (Git then sees nothing new). `dataDir` = where the copy's
 * data files are (app-data-dir.ts), `appDir` = its app folder (the manifest).
 */
export function dataFingerprint(appDir: string, dataDir: string): string {
  const files = WATCHED.map((f) => {
    try {
      const st = fs.statSync(path.join(dataDir, f));
      return `${f}:${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {
      return `${f}:-`;
    }
  }).join('|');
  const skip = manifestSkipTables(readAppManifestSafe(appDir));
  return skip.length ? `${files}|skip:${JSON.stringify(skip)}` : files;
}

export function dataDumpDirOf(folder: string): string {
  return path.join(folder, DATA_DUMP_DIR);
}

export async function syncLinkedData(opts: {
  appDir: string;
  /**
   * where the copy's data files are (app-data-dir.ts)
   */
  dataDir: string;
  folder: string;
  enabled: boolean;
  lastFingerprint: string | null;
  /**
   * The hash of the folder data this app last wrote / took / declined (the
   * linked folder record's dataHash).
   */
  knownHash: string | null;
  force?: boolean;
  /**
   * A consistent copy of `dbPath` (the SQLite backup API), deleted by
   * syncLinkedData; null = no database.
   */
  snapshot: (dbPath: string) => Promise<string | null>;
  info: { appVersion: string | null; appliedCommit: string | null; machine: string | null };
  /**
   * The language of the errors the user sees.
   */
  context: Translate;
}): Promise<LinkedDataResult> {
  const out = dataDumpDirOf(opts.folder);
  if (!opts.enabled) {
    if (!fs.existsSync(out)) return { action: 'none' };
    fs.rmSync(out, { recursive: true, force: true });
    return { action: 'removed' };
  }
  const dbPath = path.join(opts.dataDir, 'data.db');
  if (!fs.existsSync(dbPath)) return { action: 'no-db' };
  if (!opts.force) {
    const there = readFolderData(opts.folder, opts.context);
    if (there && (!there.ok || there.meta.hash !== opts.knownHash)) return { action: 'foreign' };
  }
  const fingerprint = dataFingerprint(opts.appDir, opts.dataDir);
  if (
    !opts.force &&
    opts.lastFingerprint === fingerprint &&
    fs.existsSync(path.join(out, 'meta.json'))
  )
    return { action: 'unchanged', fingerprint };
  const snap = await opts.snapshot(dbPath);
  if (!snap) return { action: 'no-db' };
  try {
    const skipTables = manifestSkipTables(readAppManifestSafe(opts.appDir));
    const meta = await writeDataDump(snap, out, {
      ...opts.info,
      appPrefsPath: path.join(opts.dataDir, 'app-prefs.json'),
      skipTables,
      context: opts.context,
    });
    if (!meta) return { action: 'no-db' };
    const unknown = skipTables.filter(
      (n) => !meta.tables.some((t) => t.name.toLowerCase() === n.toLowerCase()),
    );
    if (unknown.length)
      console.warn(
        `[linked-folder] tweakable.json dataDump.skipTables names no such table: ${unknown.join(', ')}`,
      );
    return { action: 'written', fingerprint, meta, sizes: dataDumpSizes(out, meta) };
  } finally {
    fs.rmSync(snap, { force: true });
  }
}

/**
 * Would syncLinkedData (option on, not forced) write new data? For the Git
 * button / the chat's Git offer: the data changed since the last write (or was
 * never written), so the Git dialog will have it to commit.
 * Read-only and cheap (stats + the folder's meta.json): nothing is written -
 * the dialog writes it when it opens. False when the option is off, for an app
 * without data.db, and for 'foreign' folder data (Import offers that). A false
 * "changed" (a file touched without a row changed) costs one identical dump at
 * the dialog, which records the new fingerprint and so clears it.
 */
export function linkedDataPending(opts: {
  appDir: string;
  dataDir: string;
  folder: string;
  enabled: boolean;
  lastFingerprint: string | null;
  knownHash: string | null;
}): boolean {
  if (!opts.enabled || !fs.existsSync(path.join(opts.dataDir, 'data.db'))) return false;
  // Only whether it reads and its hash count here, never its error's words.
  const there = readFolderData(opts.folder, translator('en'));
  if (there && (!there.ok || there.meta.hash !== opts.knownHash)) return false;
  return !there || opts.lastFingerprint !== dataFingerprint(opts.appDir, opts.dataDir);
}

/**
 * The size guard for a written dump: 'refuse' when a file is over Git hosts'
 * 100 MB per-file limit, 'warn' over 50 MB, else 'ok'.
 */
export type DataSizeVerdict = 'ok' | 'warn' | 'refuse';
export interface DataSizeCheck {
  verdict: DataSizeVerdict;
  /**
   * the limit behind a 'warn' / 'refuse' (the file one on a tie); null = 'ok'
   */
  limit: 'file' | 'total' | null;
}

const VERDICT_RANK: Record<DataSizeVerdict, number> = { ok: 0, warn: 1, refuse: 2 };

export function dataSizeCheck(sizes: DataDumpSizes | null | undefined): DataSizeCheck {
  const biggest = sizes?.largest?.bytes ?? 0;
  const total = sizes?.total ?? 0;
  const file: DataSizeVerdict =
    biggest > DATA_MAX_FILE_BYTES ? 'refuse' : biggest > DATA_WARN_FILE_BYTES ? 'warn' : 'ok';
  const all: DataSizeVerdict =
    total > DATA_MAX_TOTAL_BYTES ? 'refuse' : total > DATA_WARN_TOTAL_BYTES ? 'warn' : 'ok';
  if (VERDICT_RANK[file] >= VERDICT_RANK[all])
    return { verdict: file, limit: file === 'ok' ? null : 'file' };
  return { verdict: all, limit: 'total' };
}

export function dataSizeVerdict(sizes: DataDumpSizes | null | undefined): DataSizeVerdict {
  return dataSizeCheck(sizes).verdict;
}

// ---------- the way back: Import ----------

export type FolderData =
  | { ok: true; meta: DataDumpMeta }
  // 'newer-format' = written by a newer Tweakable; 'unreadable' = a broken /
  // foreign meta.json.
  | { ok: false; problem: 'newer-format' | 'unreadable'; error: string };

/**
 * The folder's tweakable-data/ (its meta.json, checked), or null when there is
 * none. Cheap: only meta.json is read - the data files are read and checked
 * when they are restored.
 */
export function readFolderData(folder: string, context: Translate): FolderData | null {
  const dir = dataDumpDirOf(folder);
  if (!fs.existsSync(dir)) return null;
  try {
    return { ok: true, meta: readDataDumpMeta(dir, context) };
  } catch (err) {
    const error = errorText(err);
    return {
      ok: false,
      problem:
        err instanceof DataDumpError && err.code === 'newer-format' ? 'newer-format' : 'unreadable',
      error,
    };
  }
}

export interface LocalDataInfo {
  /**
   * this copy has a data.db
   */
  exists: boolean;
  /**
   * MAX(id) of its `_migrations` (the starters' convention), else null
   */
  lastMigrationId: number | null;
  /**
   * when it was created here: MIN(applied_at) of `_migrations` (ms), else null
   */
  createdAt: number | null;
}

/**
 * What the data.db in `dataDir` (a copy's data folder, or an extracted file's
 * app/) says about itself (read-only; the app may be running).
 */
export function localDataInfo(dataDir: string): LocalDataInfo {
  const file = path.join(dataDir, 'data.db');
  if (!fs.existsSync(file)) return { exists: false, lastMigrationId: null, createdAt: null };
  let db: BetterSqlite3.Database | null = null;
  try {
    db = new BetterSqlite3(file, { readonly: true, fileMustExist: true });
    const row = db
      .prepare('SELECT MAX(id) AS last, MIN(applied_at) AS first FROM "_migrations"')
      .get() as { last: unknown; first: unknown } | undefined;
    const num = (v: unknown): number | null =>
      typeof v === 'number' || typeof v === 'bigint' ? Number(v) : null;
    return { exists: true, lastMigrationId: num(row?.last), createdAt: num(row?.first) };
  } catch {
    // no `_migrations`: not the convention
    return { exists: true, lastMigrationId: null, createdAt: null };
  } finally {
    db?.close();
  }
}

export interface DataImportPlan {
  /**
   * The folder's data is not what this app last wrote, took or declined: Import
   * asks about it.
   */
  differs: boolean;
  /**
   * Data-only import whose last migration this app's code does not have:
   * refused.
   */
  newer: boolean;
  /**
   * The preselected answer: 'replace' for an app never used here, else 'keep'.
   */
  suggested: 'replace' | 'keep';
}

/**
 * Import's question about the folder's data:
 * - it differs when its hash is not the one this app last wrote / took /
 *   declined (`knownHash`);
 * - it is NEWER than the code when no code comes with it (`codeIncoming`
 *   false - the folder's code is this app's) and its last migration is above
 *   this app's own (when both are known: the starters' convention);
 * - "never used here" (Replace preselected) = this copy has no data.db yet, or
 *   it never wrote, took or declined folder data AND its database was created
 *   after that data was saved (a new computer: install, link a clone, Import).
 *   Anything else keeps the current data by default.
 */
export function planDataImport(inp: {
  meta: Pick<DataDumpMeta, 'hash' | 'writtenAt' | 'lastMigrationId'>;
  knownHash: string | null;
  local: LocalDataInfo;
  codeIncoming: boolean;
}): DataImportPlan {
  const { meta, local } = inp;
  const differs = meta.hash !== inp.knownHash;
  const newer =
    !inp.codeIncoming &&
    meta.lastMigrationId !== null &&
    local.lastMigrationId !== null &&
    meta.lastMigrationId > local.lastMigrationId;
  const savedAt = Date.parse(meta.writtenAt);
  const neverUsed =
    !local.exists ||
    (inp.knownHash === null &&
      local.createdAt !== null &&
      Number.isFinite(savedAt) &&
      local.createdAt > savedAt);
  return { differs, newer, suggested: neverUsed ? 'replace' : 'keep' };
}

/**
 * Rebuild the folder's data into a NEW database (restoreDataDump: the strict
 * loader, integrity_check, foreign_key_check) and stage it - with its
 * app-prefs.json - in the copy's store for the swap ('import' staging). Throws
 * (staging nothing) when the data cannot be restored. Returns what was staged.
 */
export async function stageFolderData(
  folder: string,
  storeDir: string,
  context: Translate,
): Promise<{ meta: DataDumpMeta; hash: string; staged: PendingDataInfo }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-import-data-'));
  try {
    const restored = await restoreDataDump(
      dataDumpDirOf(folder),
      path.join(tmp, 'data.db'),
      context,
    );
    if (restored.appPrefs)
      fs.writeFileSync(path.join(tmp, DATA_DUMP_PREFS_FILE), restored.appPrefs);
    const staged = stagePendingData(
      storeDir,
      tmp,
      { savedAt: restored.meta.writtenAt, safetyExport: null },
      'import',
    );
    return { meta: restored.meta, hash: restored.hash, staged };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
