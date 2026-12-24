// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The streaming ZIP writer (zip-writer.ts): what it writes reads back entry for
// entry (bytes, a file streamed from disk, an empty one, a name in a folder and
// one with accents), the same members give the same bytes, and a failure
// leaves no file under the real name.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeZip, type ZipFileEntry } from '../src/zip-writer.ts';
import { readZip } from './zip-readback.ts';

/**
 * A throwaway folder, removed when the test ends.
 */
function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('what is written reads back: bytes, a streamed file, an empty one, folders, accents', async (t) => {
  const dir = tmp(t);
  // Larger than one read of the stream (64 KB), so the CRC spans chunks.
  const big = crypto.randomBytes(300_000);
  const bigFile = path.join(dir, 'big.bin');
  fs.writeFileSync(bigFile, big);
  const emptyFile = path.join(dir, 'empty.bin');
  fs.writeFileSync(emptyFile, '');
  const entries: ZipFileEntry[] = [
    { name: 'README.txt', content: Buffer.from('hello\r\n') },
    { name: 'installer.exe', content: { path: bigFile } },
    { name: 'app/éte-1.0.0.tweakable-desktop', content: Buffer.from('app') },
    { name: 'empty', content: { path: emptyFile } },
    { name: 'none', content: Buffer.alloc(0) },
  ];
  const out = path.join(dir, 'sub', 'bundle.zip');
  const size = await writeZip(out, entries);
  assert.equal(size, fs.statSync(out).size);
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['bundle.zip']);

  const read = readZip(out);
  assert.deepEqual(
    read.map((e) => e.name),
    entries.map((e) => e.name),
  );
  assert.equal(read[0].data.toString(), 'hello\r\n');
  assert.deepEqual(read[1].data, big);
  assert.equal(read[2].data.toString(), 'app');
  assert.equal(read[3].data.length, 0);
  assert.equal(read[4].data.length, 0);

  // The same members give the same bytes.
  const again = path.join(dir, 'again.zip');
  await writeZip(again, entries);
  assert.deepEqual(fs.readFileSync(again), fs.readFileSync(out));
});

test('every member carries the moment the caller gives, in local time; else a fixed one', async (t) => {
  const dir = tmp(t);
  const entries: ZipFileEntry[] = [
    { name: 'a.txt', content: Buffer.from('a') },
    { name: 'b/c.txt', content: Buffer.from('c') },
  ];
  // Each local header's DOS time (offset 10) and date (offset 12), then each
  // central header's (offsets 12 and 14).
  const stamps = (file: string): number[][] => {
    const zip = fs.readFileSync(file);
    const found: number[][] = [];
    for (let at = 0; at + 4 <= zip.length; at++) {
      const signature = zip.readUInt32LE(at);
      if (signature === 0x04034b50)
        found.push([zip.readUInt16LE(at + 10), zip.readUInt16LE(at + 12)]);
      if (signature === 0x02014b50)
        found.push([zip.readUInt16LE(at + 12), zip.readUInt16LE(at + 14)]);
    }
    return found;
  };
  const dated = path.join(dir, 'dated.zip');
  await writeZip(dated, entries, new Date(2031, 4, 17, 13, 45, 58));
  const time = (13 << 11) | (45 << 5) | 29;
  const date = ((2031 - 1980) << 9) | (5 << 5) | 17;
  assert.deepEqual(stamps(dated), [
    [time, date],
    [time, date],
    [time, date],
    [time, date],
  ]);
  assert.deepEqual(
    readZip(dated).map((e) => e.name),
    ['a.txt', 'b/c.txt'],
  );
  // Without a moment: 2026-01-01 00:00:00.
  const plain = path.join(dir, 'plain.zip');
  await writeZip(plain, entries);
  assert.deepEqual(stamps(plain), Array(4).fill([0, ((2026 - 1980) << 9) | (1 << 5) | 1]));
  // Out of the format's years: the nearest one it holds.
  const early = path.join(dir, 'early.zip');
  await writeZip(early, entries, new Date(1970, 0, 1));
  assert.equal(stamps(early)[0][1] >> 9, 0);
});

test('a member that cannot be read: an error, and no file left', async (t) => {
  const dir = tmp(t);
  const out = path.join(dir, 'bundle.zip');
  await assert.rejects(
    writeZip(out, [
      { name: 'a', content: Buffer.from('a') },
      { name: 'b', content: { path: path.join(dir, 'missing') } },
    ]),
  );
  assert.deepEqual(fs.readdirSync(dir), []);
});
