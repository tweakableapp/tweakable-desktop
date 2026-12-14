// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// update-data-save.ts - the copy of an app's data kept from before its LAST
// update.
//
// An update brings new code, and the new version's first run may change the
// database (its migrations). The History restores code, never data, so the
// core saves the data just before an update's new version first runs (main.ts
// saveDataBeforeUpdate): an ordinary Export-with-data file, where the user's
// exports go - opening it restores the data in place (install-flow.ts
// findOwnBackup).
//
// ONE file per app: each update replaces the file of the update before it, so
// the disk cost stays one copy however many updates come. The file's path is
// remembered in the copy's core-owned store (outside the agent's cage), so the
// previous one is found - and removed - even when the exports folder changed.
// The new file is written beside its final place first, then moved over: a
// save that fails leaves the previous one as it was.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file';
import { freeFilePath } from './free-file-path';

/**
 * The record's name inside a copy's private store dir
 * (`<userData>/apps/<appId>/user-apps/<slug>`).
 */
export const UPDATE_DATA_SAVE_FILE = 'data-before-update.json';

/**
 * The data saved before the copy's last update.
 */
export interface UpdateDataSave {
  /**
   * The Export-with-data file.
   */
  path: string;
  /**
   * When it was saved (ISO time).
   */
  savedAt: string;
  /**
   * The version the update brought (the data is from before it); null if
   * unknown.
   */
  version: string | null;
}

/**
 * The record of the last save, or null (none / unreadable - a corrupt record
 * is treated as none).
 */
export function readUpdateDataSave(storeDir: string): UpdateDataSave | null {
  try {
    const rec = JSON.parse(
      fs.readFileSync(path.join(storeDir, UPDATE_DATA_SAVE_FILE), 'utf8'),
    ) as Partial<UpdateDataSave>;
    if (!rec || typeof rec !== 'object' || typeof rec.path !== 'string' || !rec.path) return null;
    return {
      path: rec.path,
      savedAt: typeof rec.savedAt === 'string' ? rec.savedAt : '',
      version: typeof rec.version === 'string' && rec.version ? rec.version : null,
    };
  } catch {
    return null;
  }
}

/**
 * Where the next save goes: `<dir>/<base><ext>`. A file already there that is
 * not this app's own previous save (`previous`) is someone else's - another
 * app of the same name, a file the user put there: never written over, the
 * name gets a number instead.
 */
export function updateDataSavePath(
  dir: string,
  base: string,
  ext: string,
  previous: string | null,
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const own = previous ? path.resolve(previous) : null;
  return freeFilePath(dir, `${base}${ext}`, (f) => path.resolve(f) !== own && exists(f));
}

/**
 * Put a finished save in place: `written` (the new file, in the final file's
 * folder) takes `finalPath`, the previous save is removed when it sits
 * elsewhere, and the record names the new one. Returns the record.
 */
export function placeUpdateDataSave(
  storeDir: string,
  written: string,
  finalPath: string,
  version: string | null,
  now: Date = new Date(),
): UpdateDataSave {
  const previous = readUpdateDataSave(storeDir)?.path ?? null;
  fs.renameSync(written, finalPath);
  if (previous && path.resolve(previous) !== path.resolve(finalPath)) {
    try {
      if (fs.lstatSync(previous).isFile()) fs.rmSync(previous, { force: true });
    } catch {
      // already gone: nothing to remove
    }
  }
  const rec: UpdateDataSave = { path: finalPath, savedAt: now.toISOString(), version };
  fs.mkdirSync(storeDir, { recursive: true });
  writeFileAtomic(path.join(storeDir, UPDATE_DATA_SAVE_FILE), JSON.stringify(rec) + '\n');
  return rec;
}
