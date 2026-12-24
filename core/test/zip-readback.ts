// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// zip-readback.ts - reads back a ZIP the core wrote (zip-writer.ts), for its
// tests: the entries of the central directory, each with its bytes taken from
// where its local header says, the CRC checked on the way.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crc32 } from 'node:zlib';

/**
 * The files of a STORE zip, in the central directory's order.
 */
export function readZip(file: string): { name: string; data: Buffer }[] {
  const zip = fs.readFileSync(file);
  // The end record is the last 22 bytes (the writer adds no comment).
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50, 'end-of-central-directory signature');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  assert.equal(
    at + zip.readUInt32LE(end + 12),
    end,
    'the central directory ends at the end record',
  );
  const entries: { name: string; data: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50, 'central header signature');
    assert.equal(zip.readUInt16LE(at + 10), 0, 'STORE');
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    assert.equal(zip.readUInt32LE(local), 0x04034b50, 'local header signature');
    const localNameLength = zip.readUInt16LE(local + 26);
    assert.equal(zip.subarray(local + 30, local + 30 + localNameLength).toString('utf8'), name);
    const start = local + 30 + localNameLength + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    // The data descriptor right after the data repeats them.
    assert.equal(zip.readUInt32LE(start + size), 0x08074b50, 'data descriptor signature');
    assert.equal(zip.readUInt32LE(start + size + 4), crc);
    assert.equal(zip.readUInt32LE(start + size + 8), size);
    entries.push({ name, data: Buffer.from(data) });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  assert.equal(at, end, 'nothing between the central directory and the end record');
  return entries;
}
