// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// repro-tree-reader.ts - the READER of the throwaway app copy's work-tree copy
// (the copy runs a copy, never the work tree itself). The core runs it on the
// bundled node INSIDE the agent's own cage (read = what the agent reads, no
// write, no network), so a folder the agent swaps for a link mid-walk reaches
// only what the agent can read anyway. It walks the tree without following
// links (tree-copy.ts) and writes the stream to stdout; the core writes the
// copy (writeTreeStream).
//
// Its request arrives as one JSON object on stdin (a list of tracked files does
// not fit a command line): { src, skipDirs?, include? (POSIX paths: the tracked
// files, data 'empty'), maxBytes?, maxFiles? }. Exit 0 = the stream ended with
// "end" or "err"; 2 = a bad request.
//==============================================================================

import fs from 'node:fs';
import { streamTreeNoFollow, trackedFilter } from './tree-copy';

interface ReaderRequest {
  src: string;
  skipDirs?: string[];
  include?: string[] | null;
  maxBytes?: number | null;
  maxFiles?: number | null;
}

/**
 * Blocking writes to fd 1 (never process.stdout, which would make the pipe
 * non-blocking): a partial write or EAGAIN is retried, so the walk keeps the
 * core's pace.
 */
function writeAll(buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(1, buf, off, buf.length - off);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
}

function main(): void {
  const chunks: Buffer[] = [];
  process.stdin.on('data', (c: Buffer) => chunks.push(c));
  process.stdin.on('end', () => {
    let req: ReaderRequest;
    try {
      req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ReaderRequest;
      if (!req || typeof req.src !== 'string' || !req.src) throw new Error('no src');
    } catch (err) {
      process.stderr.write(`repro-tree-reader: bad request: ${String(err)}\n`);
      process.exit(2);
    }
    streamTreeNoFollow(
      req.src,
      {
        skipDirs: new Set(req.skipDirs ?? []),
        include: Array.isArray(req.include) ? trackedFilter(new Set(req.include)) : undefined,
        maxBytes: req.maxBytes ?? undefined,
        maxFiles: req.maxFiles ?? undefined,
      },
      writeAll,
    );
    process.exit(0);
  });
}

main();
