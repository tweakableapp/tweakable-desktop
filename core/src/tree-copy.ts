// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// tree-copy.ts - copy a folder the agent writes in without ever following a
// link it could plant there (the throwaway app copy runs a copy, never the work
// tree itself). Plain node (fs + path only): the core uses it, and so does the
// caged reader (repro-tree-reader.ts) that runs on the bundled node.
//
// Two ways to copy:
//   - copyTreeNoFollow(src, dest): in one process. Only for a tree the agent
//     cannot change while it is read (the approved dist's node_modules), or at
//     the Unconfined level (the agent reads everything there anyway).
//     Asynchronous: the core runs it in its main process.
//   - streamTreeNoFollow (the READER, inside the agent's own cage) ->
//     writeTreeStream (the WRITER, in the core): for the agent's work tree. The
//     no-follow walk decides per entry from an lstat and then lists a folder by
//     its PATH, so a folder swapped for a link (a symlink, a junction) between
//     the two is walked THROUGH the link - a race no path-based walk can close.
//     Inside the agent's cage that race reaches only what the agent can read
//     anyway; the core only writes what the stream names, into a fresh folder
//     nothing else writes in, below folders it made itself.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { errorText } from './error-text';

export interface CopyStats {
  files: number;
  bytes: number;
}

export class ReproCopyError extends Error {}

export interface TreeWalkOptions {
  /**
   * rel = POSIX, relative to the root; isDir = a real folder.
   */
  include?: (rel: string, isDir: boolean) => boolean;
  /**
   * Folder names skipped at any depth.
   */
  skipDirs?: ReadonlySet<string>;
  maxBytes?: number;
  maxFiles?: number;
  stats?: CopyStats;
}

interface TreeVisitor {
  dir(rel: string): void;
  link(rel: string, target: string): void;
  /**
   * A regular file opened without following anything (O_NOFOLLOW | O_NONBLOCK,
   * then fstat'ed).
   */
  file(rel: string, fd: number, mode: number): void;
}

const tooBig = (maxFiles: number, maxBytes: number): ReproCopyError =>
  new ReproCopyError(
    `the app folder is too big to copy (over ${maxFiles} files or ${Math.round(maxBytes / 1024 / 1024)} MB)`,
  );

/**
 * Walk `src` without following a link: every entry is lstat'ed, a folder is
 * walked only when it is a real folder, a link is reported as a link, and a
 * regular file is opened through O_NOFOLLOW | O_NONBLOCK + an fstat check, so a
 * file swapped for a link or a FIFO after the lstat is left out instead of
 * followed or waited on (O_NOFOLLOW covers a file's LAST component only, and
 * Windows has none: hence the caged reader for the work tree). Sockets, FIFOs
 * and devices are skipped. Throws ReproCopyError past `maxBytes` / `maxFiles`.
 */
function walkTreeNoFollow(src: string, opts: TreeWalkOptions, visit: TreeVisitor): CopyStats {
  const stats = opts.stats ?? { files: 0, bytes: 0 };
  const maxBytes = opts.maxBytes ?? Infinity;
  const maxFiles = opts.maxFiles ?? Infinity;
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const walk = (dir: string, rel: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const from = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(from);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (opts.skipDirs?.has(name)) continue;
        if (opts.include && !opts.include(relPath, true)) continue;
        visit.dir(relPath);
        walk(from, relPath);
        continue;
      }
      if (opts.include && !opts.include(relPath, false)) continue;
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = fs.readlinkSync(from);
        } catch {
          continue; // an unreadable link is left out
        }
        visit.link(relPath, target);
        continue;
      }
      if (!st.isFile()) continue;
      stats.files++;
      stats.bytes += st.size;
      if (stats.files > maxFiles || stats.bytes > maxBytes) throw tooBig(maxFiles, maxBytes);
      let fd: number;
      try {
        fd = fs.openSync(from, flags);
      } catch {
        continue; // swapped for a link (ELOOP), gone, unreadable: left out
      }
      try {
        if (fs.fstatSync(fd).isFile()) visit.file(relPath, fd, st.mode);
      } finally {
        fs.closeSync(fd);
      }
    }
  };
  walk(src, '');
  return stats;
}

/**
 * Copy the tree at `src` into the NEW folder `dest` in this process (see the
 * header for when that is safe), with walkTreeNoFollow's rules (every entry
 * lstat'ed, a file opened through O_NOFOLLOW | O_NONBLOCK + an fstat check,
 * `include` / `skipDirs` / the caps) and every fs call asynchronous. A link is
 * recreated as the same link (inside the copy it resolves under the copy's
 * cage, never the core's). The core
 * runs it in its main process, where a synchronous copy of an app's
 * node_modules (thousands of files) froze its windows for seconds ("Not
 * Responding" on Windows). Files of one folder are copied a few at a time.
 */
export async function copyTreeNoFollow(
  src: string,
  dest: string,
  opts: TreeWalkOptions = {},
): Promise<CopyStats> {
  const fsp = fs.promises;
  const stats = opts.stats ?? { files: 0, bytes: 0 };
  const maxBytes = opts.maxBytes ?? Infinity;
  const maxFiles = opts.maxFiles ?? Infinity;
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const to = (rel: string): string => path.join(dest, ...rel.split('/'));
  const copyFile = async (from: string, rel: string, mode: number): Promise<void> => {
    let input: fs.promises.FileHandle;
    try {
      input = await fsp.open(from, flags);
    } catch {
      return; // swapped for a link (ELOOP), gone, unreadable: left out
    }
    try {
      if (!(await input.stat()).isFile()) return;
      const out = await fsp.open(to(rel), 'wx', mode & 0o777);
      try {
        const buf = Buffer.allocUnsafe(ASYNC_CHUNK);
        for (;;) {
          const { bytesRead } = await input.read(buf, 0, buf.length, null);
          if (bytesRead <= 0) break;
          await out.write(buf, 0, bytesRead);
        }
      } finally {
        await out.close();
      }
    } finally {
      await input.close();
    }
  };
  const walk = async (dir: string, rel: string): Promise<void> => {
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    const files: Promise<void>[] = [];
    const settle = async (): Promise<void> => {
      const results = await Promise.allSettled(files.splice(0));
      for (const r of results) if (r.status === 'rejected') throw r.reason;
    };
    try {
      for (const name of names) {
        const from = path.join(dir, name);
        const relPath = rel ? `${rel}/${name}` : name;
        let st: fs.Stats;
        try {
          st = await fsp.lstat(from);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (opts.skipDirs?.has(name)) continue;
          if (opts.include && !opts.include(relPath, true)) continue;
          await fsp.mkdir(to(relPath), { recursive: true });
          await walk(from, relPath);
          continue;
        }
        if (opts.include && !opts.include(relPath, false)) continue;
        if (st.isSymbolicLink()) {
          let target: string;
          try {
            target = await fsp.readlink(from);
          } catch {
            continue; // an unreadable link is left out
          }
          try {
            await fsp.symlink(target, to(relPath));
          } catch {
            /*
             * a link this system cannot make (Windows without the privilege)
             * is left out
             */
          }
          continue;
        }
        if (!st.isFile()) continue;
        stats.files++;
        stats.bytes += st.size;
        if (stats.files > maxFiles || stats.bytes > maxBytes) throw tooBig(maxFiles, maxBytes);
        files.push(copyFile(from, relPath, st.mode));
        if (files.length >= ASYNC_FILES_AT_ONCE) await settle();
      }
      await settle();
    } catch (err) {
      // Every pending copy settles before the error goes up: none is left
      // writing after the caller removed the copy.
      await Promise.allSettled(files.splice(0));
      throw err;
    }
  };
  await fsp.mkdir(dest, { recursive: true });
  await walk(src, '');
  return stats;
}

/**
 * How many files of one folder copyTreeNoFollow copies at once.
 */
const ASYNC_FILES_AT_ONCE = 16;

/**
 * Its read buffer per file (most files of a node_modules are a few KB).
 */
const ASYNC_CHUNK = 64 * 1024;

/**
 * The walk's `include` for data 'empty': the tracked files and the folders
 * leading to them.
 */
export function trackedFilter(
  tracked: ReadonlySet<string>,
): (rel: string, isDir: boolean) => boolean {
  const dirs = new Set<string>();
  for (const f of tracked) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return (rel, isDir) => (isDir ? dirs.has(rel) : tracked.has(rel));
}

const CHUNK = 1024 * 1024;

function pump(fd: number, write: (buf: Buffer) => void): void {
  const buf = Buffer.allocUnsafe(CHUNK);
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    write(buf.subarray(0, n));
  }
}

// ---- The stream (reader -> writer) ------------------------------------------
// One JSON header per line; a chunk header is followed by exactly that many raw
// bytes:
//   {"d":rel}                 a folder
//   {"l":rel,"t":target}      a link (recreated as is)
//   {"f":rel,"m":mode}        a file starts; then {"c":n} + n bytes, ...;
//                             {"c":0} ends it
//   {"end":{files,bytes}}     the walk finished
//   {"err":message}           the walk failed (the caps)

const frame = (header: Record<string, unknown>): Buffer =>
  Buffer.from(`${JSON.stringify(header)}\n`, 'utf8');

/**
 * The READER: walk `src` (walkTreeNoFollow) and write the stream through
 * `write`. Ends with an "end" or an "err" frame.
 */
export function streamTreeNoFollow(
  src: string,
  opts: TreeWalkOptions,
  write: (buf: Buffer) => void,
): void {
  try {
    const stats = walkTreeNoFollow(src, opts, {
      dir: (rel) => write(frame({ d: rel })),
      link: (rel, target) => write(frame({ l: rel, t: target })),
      file: (rel, fd, mode) => {
        write(frame({ f: rel, m: mode & 0o777 }));
        pump(fd, (buf) => {
          write(frame({ c: buf.length }));
          write(buf);
        });
        write(frame({ c: 0 }));
      },
    });
    write(frame({ end: stats }));
  } catch (err) {
    write(frame({ err: errorText(err) }));
  }
}

/**
 * A name the writer accepts: POSIX-relative, every part a plain name (no "",
 * ".", "..", separator or NUL; on Windows no ":" - an alternate data stream -,
 * no trailing dot / space, which Windows drops, so "a." would land in "a", and
 * no device name such as NUL or CON).
 */
export function safeTreeRel(
  rel: unknown,
  platform: NodeJS.Platform = process.platform,
): rel is string {
  if (typeof rel !== 'string' || !rel || rel.length > 4096) return false;
  return rel
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        !/[\\\0]/.test(part) &&
        (platform !== 'win32' ||
          (!part.includes(':') &&
            !/[. ]$/.test(part) &&
            !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(part))),
    );
}

/**
 * The WRITER (in the core): read the stream from `input` into the NEW, empty
 * folder `dest`. Only what the stream names is written, each entry with an
 * exclusive create, and only below a folder this writer made itself - a link it
 * recreated is never written through, a name it refused takes its children with
 * it. The caps are checked here too (the reader is the agent's side). Rejects
 * with ReproCopyError on an "err" frame, past the caps, or on a broken stream.
 */
export function writeTreeStream(
  input: NodeJS.ReadableStream,
  dest: string,
  opts: { maxBytes?: number; maxFiles?: number; platform?: NodeJS.Platform } = {},
): Promise<CopyStats> {
  const maxBytes = opts.maxBytes ?? Infinity;
  const maxFiles = opts.maxFiles ?? Infinity;
  const platform = opts.platform ?? process.platform;
  const stats: CopyStats = { files: 0, bytes: 0 };
  const dirs = new Set<string>(['']);
  const to = (rel: string): string => path.join(dest, ...rel.split('/'));
  const parentOk = (rel: string): boolean => {
    const i = rel.lastIndexOf('/');
    return dirs.has(i < 0 ? '' : rel.slice(0, i));
  };
  const usable = (rel: unknown): rel is string => safeTreeRel(rel, platform) && parentOk(rel);
  let buf = Buffer.alloc(0);
  // The file being written (-1 = its bytes are dropped: a refused name) and the
  // chunk bytes awaited.
  let file: { fd: number } | null = null;
  let chunkLeft = 0;
  let done: CopyStats | null = null;

  const closeFile = (): void => {
    if (file && file.fd >= 0) fs.closeSync(file.fd);
    file = null;
  };
  const onHeader = (h: Record<string, unknown>): void => {
    if (file) {
      if (typeof h.c !== 'number' || !Number.isInteger(h.c) || h.c < 0 || h.c > CHUNK) {
        throw new ReproCopyError('the copy stream is broken (a bad chunk)');
      }
      if (h.c === 0) closeFile();
      else {
        stats.bytes += h.c;
        if (stats.bytes > maxBytes) throw tooBig(maxFiles, maxBytes);
        chunkLeft = h.c;
      }
      return;
    }
    if ('d' in h) {
      if (!usable(h.d)) return;
      try {
        fs.mkdirSync(to(h.d));
        dirs.add(h.d);
      } catch {
        /*
         * exists already (a link of that name): the folder and what is in it
         * are left out
         */
      }
    } else if ('l' in h) {
      if (!usable(h.l) || typeof h.t !== 'string') return;
      try {
        fs.symlinkSync(h.t, to(h.l));
      } catch {
        /* a link this system cannot make is left out */
      }
    } else if ('f' in h) {
      stats.files++;
      if (stats.files > maxFiles) throw tooBig(maxFiles, maxBytes);
      let fd = -1;
      if (usable(h.f)) {
        const mode = typeof h.m === 'number' ? h.m & 0o777 : 0o644;
        try {
          fd = fs.openSync(to(h.f), 'wx', mode);
        } catch {
          fd = -1; // a name taken already: its bytes are dropped
        }
      }
      file = { fd };
    } else if ('end' in h) {
      done = stats;
    } else if ('err' in h) {
      throw new ReproCopyError(String(h.err));
    } else {
      throw new ReproCopyError('the copy stream is broken (an unknown entry)');
    }
  };
  const consume = (): void => {
    while (buf.length && !done) {
      if (chunkLeft > 0) {
        const n = Math.min(chunkLeft, buf.length);
        const f = file as { fd: number } | null;
        if (f && f.fd >= 0) fs.writeSync(f.fd, buf, 0, n);
        buf = buf.subarray(n);
        chunkLeft -= n;
        continue;
      }
      const nl = buf.indexOf(0x0a);
      if (nl < 0) {
        if (buf.length > 64 * 1024) throw new ReproCopyError('the copy stream is broken');
        return;
      }
      let h: unknown;
      try {
        h = JSON.parse(buf.subarray(0, nl).toString('utf8'));
      } catch {
        throw new ReproCopyError('the copy stream is broken');
      }
      buf = buf.subarray(nl + 1);
      if (!h || typeof h !== 'object' || Array.isArray(h)) {
        throw new ReproCopyError('the copy stream is broken');
      }
      onHeader(h as Record<string, unknown>);
    }
  };

  fs.mkdirSync(dest);
  return new Promise<CopyStats>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      closeFile();
      input.removeAllListeners('data');
      reject(err instanceof ReproCopyError ? err : new ReproCopyError(String(err)));
    };
    input.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      try {
        buf = buf.length ? Buffer.concat([buf, Buffer.from(chunk)]) : Buffer.from(chunk);
        consume();
      } catch (err) {
        fail(err);
      }
    });
    input.on('error', fail);
    input.on('end', () => {
      if (settled) return;
      if (done && !file && chunkLeft === 0) {
        settled = true;
        resolve(done);
      } else fail(new ReproCopyError('the copy stream ended early'));
    });
  });
}

/**
 * After removing the file at `abs`, remove the folders it leaves empty, up to
 * (never including) `root`.
 */
export function pruneEmptyParents(root: string, abs: string): void {
  let dir = path.dirname(abs);
  while (dir !== root && dir.startsWith(root + path.sep)) {
    try {
      if (fs.readdirSync(dir).length > 0) return;
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

/**
 * The work tree is agent-writable and this runs in the unconfined core, so a
 * path is only ever written or removed through REAL directories: a symlink (or
 * a file) where a template path needs a directory is removed and replaced by a
 * real one - never followed out of the app folder.
 */
export function realParentDirs(root: string, rel: string): void {
  const parts = rel.split('/').slice(0, -1);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch {
      // absent: created below
    }
    // a symlink or a file: the link itself
    if (st && !st.isDirectory()) fs.rmSync(cur, { force: true });
    if (!st || !st.isDirectory()) fs.mkdirSync(cur);
  }
}

/**
 * Whether every parent dir of `rel` inside `root` is a real directory (no
 * symlink on the way).
 */
export function underRealDirs(root: string, rel: string): boolean {
  let cur = root;
  for (const part of rel.split('/').slice(0, -1)) {
    cur = path.join(cur, part);
    try {
      if (!fs.lstatSync(cur).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}
