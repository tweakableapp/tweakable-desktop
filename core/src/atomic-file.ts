// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// atomic-file.ts - replace a file in one step: write a temp file beside it,
// then rename it over the target.
// A reader sees the old content or the new, never a half-written file.
//
// The temp name is random and created exclusively (O_EXCL: fails on any
// existing name, a symlink included), and rename replaces the directory ENTRY
// at the target - so a link planted at either name (some targets sit in folders
// the caged agent can write) is replaced, never written through. Two processes
// writing the same file never share a temp name.
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function tempNameBeside(file: string): string {
  return path.join(
    path.dirname(file),
    `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
}

function renameOrClean(tmp: string, file: string): void {
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }
}

/**
 * Replace `file` with `data`. `mode` applies to the new file (e.g. 0o755 for a
 * script).
 */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode?: number): void {
  const tmp = tempNameBeside(file);
  fs.writeFileSync(tmp, data, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
  renameOrClean(tmp, file);
}

/**
 * Replace `dest` with a copy of `src`.
 */
export function copyFileAtomic(src: string, dest: string): void {
  const tmp = tempNameBeside(dest);
  fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
  renameOrClean(tmp, dest);
}
