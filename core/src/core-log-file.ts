// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// core-log-file.ts - the core's log in a FILE, for a core whose stdout goes
// nowhere.
//
// A core started from a terminal logs there, and one started from a Linux
// desktop menu logs to the user journal. A core RELAUNCHED by Electron
// (app.relaunch: "Restart now" after a core update, a containment change, the
// post-install relaunch) gets /dev/null as its stdout and stderr: a relaunch
// that never showed its app left no trace at all. Such a core copies every line
// it writes to stdout / stderr into a file,
// `<userData>/logs/core-<date>-<time>-<pid>.log`: each line time-stamped and
// written at once (it survives a hang or a kill), the file capped in size,
// only the newest KEEP_LOG_FILES files kept.
// Only what the main process's JavaScript writes: Chromium's own logging (its
// native code, the helper processes) does not go through process.stdout.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * How many log files the folder keeps (the newest, counting the one being
 * started).
 */
export const KEEP_LOG_FILES = 10;
/**
 * The most one file takes. A core logs its app's output too, for as long as
 * it runs; past this it writes one last line and stops.
 */
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
/**
 * The name of a log file this module writes (what pruning may delete).
 */
const LOG_FILE_RE = /^core-\d{8}-\d{6}-\d+\.log$/;

/**
 * What isDevNull reads: fstat of a descriptor and stat of a path (injectable
 * for the tests).
 */
export interface DevNullDeps {
  fstat: (fd: number) => fs.Stats;
  stat: (p: string) => fs.Stats;
}

/**
 * True when descriptor `fd` is /dev/null (the same character device), false
 * otherwise or on any error (a closed descriptor, no /dev/null: Windows).
 */
export function isDevNull(
  fd: number,
  deps: DevNullDeps = { fstat: (d) => fs.fstatSync(d), stat: (p) => fs.statSync(p) },
): boolean {
  try {
    const st = deps.fstat(fd);
    const devNull = deps.stat('/dev/null');
    return st.isCharacterDevice() && devNull.isCharacterDevice() && st.rdev === devNull.rdev;
  } catch {
    return false;
  }
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/**
 * A log file's name: `core-<YYYYMMDD>-<HHMMSS>-<pid>.log`, local time (the
 * journal's), so the names sort by start time.
 */
export function logFileName(now: Date, pid: number): string {
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `core-${day}-${time}-${pid}.log`;
}

/**
 * A line's time stamp: `YYYY-MM-DD HH:MM:SS.mmm`, local time.
 */
export function formatStamp(d: Date): string {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
    pad(d.getMilliseconds(), 3)
  );
}

/**
 * The log files to delete so that `keep` remain once a new one is added:
 * the oldest of this module's own files (other names are never touched).
 */
export function logFilesToPrune(names: string[], keep: number): string[] {
  const ours = names.filter((n) => LOG_FILE_RE.test(n)).sort();
  return ours.slice(0, Math.max(0, ours.length - (keep - 1)));
}

/**
 * Puts `stamp + ' '` at the start of every line of `text`. `atLineStart` says
 * whether the previous text ended a line; the result says the same for the
 * next call (a write may carry part of a line).
 */
export function stampLines(
  text: string,
  atLineStart: boolean,
  stamp: string,
): { out: string; atLineStart: boolean } {
  let out = '';
  let start = atLineStart;
  for (const part of text.split(/(?<=\n)/)) {
    if (!part) continue;
    out += start ? `${stamp} ${part}` : part;
    start = part.endsWith('\n');
  }
  return { out, atLineStart: start };
}

/**
 * Where a started log goes, and what it copies.
 */
export interface CoreLogFileOptions {
  /**
   * The folder of the log files (created when missing).
   */
  dir: string;
  /**
   * The streams to copy (default: process.stdout and process.stderr).
   */
  streams?: NodeJS.WritableStream[];
  now?: () => Date;
  pid?: number;
  maxBytes?: number;
  keep?: number;
}

/**
 * Start copying everything written to the streams into a new log file in
 * `opts.dir`, and return its path; null when the file cannot be opened (the
 * core then runs as before). Never throws: a log that fails later stops
 * quietly, the streams keep working.
 */
export function startCoreLogFile(opts: CoreLogFileOptions): string | null {
  const now = opts.now ?? (() => new Date());
  const maxBytes = opts.maxBytes ?? MAX_LOG_BYTES;
  let fd: number;
  let file: string;
  try {
    fs.mkdirSync(opts.dir, { recursive: true });
    for (const old of logFilesToPrune(fs.readdirSync(opts.dir), opts.keep ?? KEEP_LOG_FILES)) {
      try {
        fs.rmSync(path.join(opts.dir, old), { force: true });
      } catch {
        // one left over is no reason not to log
      }
    }
    file = path.join(opts.dir, logFileName(now(), opts.pid ?? process.pid));
    fd = fs.openSync(file, 'a', 0o600);
  } catch {
    return null;
  }
  let open = true;
  let written = 0;
  let atLineStart = true;
  const sink = (chunk: unknown): void => {
    if (!open) return;
    try {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString();
      const stamped = stampLines(text, atLineStart, formatStamp(now()));
      atLineStart = stamped.atLineStart;
      const bytes = Buffer.byteLength(stamped.out);
      if (written + bytes > maxBytes) {
        open = false;
        const end = atLineStart ? '' : '\n';
        fs.writeSync(
          fd,
          `${end}${formatStamp(now())} [core-log] the file is full - nothing more.\n`,
        );
        fs.closeSync(fd);
        return;
      }
      // Synchronous: the line is in the file before the code goes on.
      fs.writeSync(fd, stamped.out);
      written += bytes;
    } catch {
      open = false;
    }
  };
  for (const stream of opts.streams ?? [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      sink(chunk);
      return original(chunk, ...rest);
    }) as typeof stream.write;
  }
  return file;
}
