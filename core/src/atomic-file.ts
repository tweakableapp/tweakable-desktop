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

/**
 * Walk from `root` down to `target`, one name at a time, refusing a link
 * (symlink, Windows junction) on the way and anything but a folder before the
 * last name. `dirs`: `target` is a folder, made (as a real folder, like any
 * missing one on the way) when missing; else it is a file, which must be a
 * plain file when there. Returns false when a missing name means `target` is
 * not there (never with `dirs`).
 */
function walkBelow(root: string, target: string, dirs: boolean): boolean {
  const rel = path.relative(root, target);
  if (rel === '' && dirs) return true;
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${target} is not inside ${root}`);
  }
  const names = rel.split(path.sep);
  let at = root;
  for (let i = 0; i < names.length; i++) {
    at = path.join(at, names[i]);
    const fileStep = !dirs && i === names.length - 1;
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(at);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (!st) {
      if (!dirs) return false;
      fs.mkdirSync(at);
      continue;
    }
    if (st.isSymbolicLink()) throw new Error(`refused: ${at} is a link`);
    if (fileStep ? !st.isFile() : !st.isDirectory()) {
      throw new Error(`refused: ${at} is not a ${fileStep ? 'file' : 'folder'}`);
    }
  }
  return true;
}

/**
 * Read `file`, which sits in `root`, a folder a caged agent can write (its
 * config folder, its run scratch): null when it is not there. Throws on a
 * link on the way - read through one, the core (uncaged) would copy a file of
 * the user's into a place the agent can read. The file itself is opened
 * without following a link (POSIX), so a link planted after the walk is
 * refused too.
 */
export function readFileBelow(root: string, file: string): string | null {
  if (!walkBelow(root, file, false)) return null;
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replace `file`, which sits in `root`, a folder a caged agent can write: the
 * folders on the way are made as needed, and a link among them is refused
 * (written through one, the core would put a file anywhere the user can
 * write); the file is then replaced in one step (writeFileAtomic: a link at
 * its own name is replaced, never followed). `mode` as in writeFileAtomic.
 */
export function writeFileBelow(
  root: string,
  file: string,
  data: string | Uint8Array,
  mode?: number,
): void {
  fs.mkdirSync(root, { recursive: true });
  walkBelow(root, path.dirname(file), true);
  writeFileAtomic(file, data, mode);
}

/**
 * Remove `file`, which sits in `root`, a folder a caged agent can write (no
 * error when it is not there): a link among its folders is refused (removed
 * through one, the core would delete a file of the user's); a link at its own
 * name is removed itself, never what it points to.
 */
export function removeFileBelow(root: string, file: string): void {
  fs.mkdirSync(root, { recursive: true });
  walkBelow(root, path.dirname(file), true);
  fs.rmSync(file, { force: true });
}
