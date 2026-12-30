// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-replace.ts - Replace restores the data too.
//
// Installing an Export "with my data" over an app that is already installed
// asks Replace / Cancel, and - when the file carries data - offers to replace
// the copy's data with the file's (default No). On Yes the RECEIVER (the core
// that handles the file):
//
//   1. saves the current data first, as an ordinary Export-with-data file
//      (install-flow.ts; undoing = the same Replace),
//   2. stages the file's data in the copy's CORE-OWNED store
//      (`<store>/pending-data/`, outside the agent's cage) with
//      stagePendingData - the database checked first (integrity_check),
//   3. sets `data: true` on the copy's update-pending marker (app-update.ts).
//
// The copy's OWN core then swaps it into the copy's data folder (its store's
// `data/`, app-data-dir.ts) while the app's backend is stopped
// (swapInPendingData): at its next launch, or live (stop the app, swap, rebuild
// + relaunch) when it is running. The code update itself is the
// unchanged app-update.ts path; data.db / app-prefs.json are never part of it
// (NEVER_TRACK).
//
// "The file's data" is the whole set an Export carries: data.db +
// app-prefs.json. A file without one of them means the exporter had none, so
// the copy's is removed (a faithful replace - the safety copy holds it).
// window-state.json (per machine) is never touched.
//
// Electron-free (better-sqlite3 for the check), so it unit-tests under node
// --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { errorText } from './error-text';
import { translator, type Translate } from './i18n';
import { copyFileAtomic } from './atomic-file';

export const PENDING_DATA_DIR = 'pending-data';
/**
 * Two separate stagings: 'update' = a Replace from an installed file (swapped
 * in with the update), 'import' = the linked folder's tweakable-data/ chosen at
 * Import (swapped in with the Apply of the imported change, or at once for a
 * data-only import). One never overwrites the other.
 */
export type PendingDataKind = 'update' | 'import';
const PENDING_DIRS: Record<PendingDataKind, string> = {
  update: PENDING_DATA_DIR,
  import: 'pending-import-data',
};
/**
 * Written LAST by stagePendingData: a staging folder without it is incomplete
 * and is never swapped in.
 */
export const PENDING_DATA_INFO = 'pending-data.json';
export const APP_DATA_FILES = ['data.db', 'app-prefs.json'] as const;
/**
 * data.db's journal files: never kept beside a database that was replaced.
 */
export const DB_SIDECARS = ['data.db-wal', 'data.db-shm', 'data.db-journal'] as const;

export interface PendingDataInfo {
  /**
   * When the file's data was saved (the export's `dataSavedAt`), or null for an
   * older export.
   */
  savedAt: string | null;
  /**
   * The safety copy of the data it replaces (an Export-with-data file), for the
   * user's message.
   */
  safetyExport: string | null;
  /**
   * which of APP_DATA_FILES the file carries
   */
  files: string[];
}

export interface SwapResult {
  /**
   * put in place from the file
   */
  replaced: string[];
  /**
   * the file had none, so the copy's was removed
   */
  removed: string[];
  info: PendingDataInfo;
}

const isPlainFile = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * The data files an installed payload's app source carries (plain files only),
 * [] = no data.
 */
export function dataFilesIn(sourceAppDir: string): string[] {
  return APP_DATA_FILES.filter((f) => isPlainFile(path.join(sourceAppDir, f)));
}

/**
 * Why `file` is not a usable SQLite database (it cannot be opened, or
 * integrity_check fails), or null. In `context`'s language when the user reads
 * it (English when none is given).
 */
export function dataDbProblem(file: string, context: Translate): string | null {
  let db: BetterSqlite3.Database | null = null;
  try {
    db = new BetterSqlite3(file, { readonly: true, fileMustExist: true });
    const rows = db.prepare('SELECT * FROM pragma_integrity_check').all() as Record<
      string,
      unknown
    >[];
    if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok')
      return context.t(
        'the database fails its integrity check',
        "la base de données ne passe pas la vérification d'intégrité",
        'die Datenbank besteht die Integritätsprüfung nicht',
        'la base de datos no supera la comprobación de integridad',
        'データベースが整合性チェックに失敗しました',
      );
    return null;
  } catch (err) {
    const detail = errorText(err);
    return context.t(
      `the database cannot be read (${detail})`,
      `la base de données ne peut pas être lue (${detail})`,
      `die Datenbank kann nicht gelesen werden (${detail})`,
      `no se puede leer la base de datos (${detail})`,
      `データベースを読み取れません（${detail}）`,
    );
  } finally {
    db?.close();
  }
}

export function pendingDataDir(storeDir: string, kind: PendingDataKind = 'update'): string {
  return path.join(storeDir, PENDING_DIRS[kind]);
}

export function clearPendingData(storeDir: string, kind: PendingDataKind = 'update'): void {
  fs.rmSync(pendingDataDir(storeDir, kind), { recursive: true, force: true });
}

/**
 * The staged data's info, or null when nothing complete is staged.
 */
export function readPendingData(
  storeDir: string,
  kind: PendingDataKind = 'update',
): PendingDataInfo | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(pendingDataDir(storeDir, kind), PENDING_DATA_INFO), 'utf8'),
    ) as Partial<PendingDataInfo>;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.files)) return null;
    return {
      savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : null,
      safetyExport: typeof raw.safetyExport === 'string' ? raw.safetyExport : null,
      files: raw.files.filter((f): f is string =>
        (APP_DATA_FILES as readonly string[]).includes(f),
      ),
    };
  } catch {
    return null;
  }
}

/**
 * Why the file's data (`sourceAppDir`'s data.db + app-prefs.json) cannot be
 * used, or null. Checked BEFORE the safety copy is written (a broken file must
 * not cost one) and again when staging. In `context`'s language: the "Data not
 * replaced" dialog shows it (English when none is given).
 */
export function fileDataProblem(sourceAppDir: string, context: Translate): string | null {
  const files = dataFilesIn(sourceAppDir);
  if (files.length === 0)
    return context.t(
      'the file holds no data',
      'le fichier ne contient aucune donnée',
      'die Datei enthält keine Daten',
      'el archivo no contiene datos',
      'ファイルにデータが含まれていません',
    );
  if (files.includes('data.db')) {
    const problem = dataDbProblem(path.join(sourceAppDir, 'data.db'), context);
    if (problem)
      return context.t(
        `the file's data cannot be used: ${problem}`,
        `les données du fichier ne sont pas utilisables : ${problem}`,
        `die Daten der Datei sind nicht verwendbar: ${problem}`,
        `los datos del archivo no se pueden usar: ${problem}`,
        `ファイルのデータを使用できません：${problem}`,
      );
  }
  if (files.includes('app-prefs.json')) {
    try {
      JSON.parse(fs.readFileSync(path.join(sourceAppDir, 'app-prefs.json'), 'utf8'));
    } catch {
      return context.t(
        "the file's settings (app-prefs.json) are not valid",
        'les paramètres du fichier (app-prefs.json) ne sont pas valides',
        'die Einstellungen der Datei (app-prefs.json) sind ungültig',
        'los ajustes del archivo (app-prefs.json) no son válidos',
        'ファイルの設定（app-prefs.json）が無効です',
      );
    }
  }
  return null;
}

/**
 * Copy the file's data (`sourceAppDir`'s data.db + app-prefs.json) into the
 * copy's store, replacing anything staged before. Throws (staging nothing) when
 * fileDataProblem finds one.
 */
export function stagePendingData(
  storeDir: string,
  sourceAppDir: string,
  info: { savedAt: string | null; safetyExport: string | null },
  kind: PendingDataKind = 'update',
): PendingDataInfo {
  // Its callers check the file first, in the user's language (install-flow.ts);
  // this is the last guard.
  const problem = fileDataProblem(sourceAppDir, translator('en'));
  if (problem) throw new Error(problem);
  const files = dataFilesIn(sourceAppDir);
  clearPendingData(storeDir, kind);
  const dir = pendingDataDir(storeDir, kind);
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const f of files) fs.copyFileSync(path.join(sourceAppDir, f), path.join(dir, f));
    const full: PendingDataInfo = { ...info, files };
    fs.writeFileSync(path.join(dir, PENDING_DATA_INFO), `${JSON.stringify(full, null, 2)}\n`);
    return full;
  } catch (err) {
    clearPendingData(storeDir, kind);
    throw err;
  }
}

/**
 * Put `src` at `dest` without ever writing THROUGH a link: a copy whose data
 * could not be moved to its store still keeps it in its app folder, which the
 * caged agent writes, so `dest` (or a temp name next to it) could be a planted
 * symlink. A fresh temp name created exclusively, then a rename,
 * replaces whatever entry `dest` is (a link included) instead of the file it
 * points to.
 */
function placeFile(src: string, dest: string): void {
  copyFileAtomic(src, dest);
}

/**
 * Swap the staged data into `dataDir`, the copy's data folder. The app's
 * backend MUST be stopped (its open database would keep writing to the old
 * file). data.db's -wal / -shm / -journal go first: a stale journal must never
 * be replayed onto the new file. Clears the staging on success. null = nothing
 * complete was staged.
 */
export function swapInPendingData(
  storeDir: string,
  dataDir: string,
  kind: PendingDataKind = 'update',
): SwapResult | null {
  const info = readPendingData(storeDir, kind);
  if (!info) {
    clearPendingData(storeDir, kind); // an incomplete staging is never used
    return null;
  }
  const dir = pendingDataDir(storeDir, kind);
  for (const f of info.files)
    if (!isPlainFile(path.join(dir, f)))
      throw new Error(`The staged data is incomplete (${f} is missing).`);
  const replaced: string[] = [];
  const removed: string[] = [];
  for (const f of APP_DATA_FILES) {
    const dest = path.join(dataDir, f);
    if (f === 'data.db')
      for (const s of DB_SIDECARS) fs.rmSync(path.join(dataDir, s), { force: true });
    if (info.files.includes(f)) {
      placeFile(path.join(dir, f), dest);
      replaced.push(f);
    } else if (fs.existsSync(dest) || isLink(dest)) {
      fs.rmSync(dest, { force: true });
      removed.push(f);
    }
  }
  clearPendingData(storeDir, kind);
  return { replaced, removed, info };
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
