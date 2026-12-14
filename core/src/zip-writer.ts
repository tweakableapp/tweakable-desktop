// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// zip-writer.ts - a minimal, streaming ZIP writer, for ONE job: the Windows and
// macOS "with the Kit" exports (kit-bundle.ts), a `.zip` holding the Kit's
// installer (hundreds of MB, never held in memory: it streams from disk), the
// exported app and a README.
//
// Format: standard ZIP, STORE method (the members are already compressed), a
// data descriptor per entry (general-purpose bit 3) so the CRC-32 and the sizes
// are written AFTER the data - one pass over each file. No ZIP64: a bundle
// stays far under 4 GB. Regular files only, ONE timestamp for every member
// (the caller's, else a fixed one). Windows Explorer, Finder's Archive Utility,
// 7-Zip and unzip all read it.
//
// Electron-free.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';

/**
 * One file of the archive.
 */
export interface ZipFileEntry {
  /**
   * Its path inside the archive: `/`-separated, no leading `./`.
   */
  name: string;
  /**
   * Its bytes, or a file on disk streamed when the archive is written.
   */
  content: Buffer | { path: string };
}

/**
 * The largest archive (and member) this writer makes: the format's 32-bit
 * sizes and offsets, with a margin.
 */
const ZIP_MAX_BYTES = 0xffff_0000;

/**
 * The timestamp of the members when the caller gives none (2026-01-01
 * 00:00:00): the same members then give the same bytes.
 */
const ZIP_FIXED_DATE = new Date(2026, 0, 1);

/**
 * A moment as the format stores it: a DOS date and a DOS time.
 */
interface DosStamp {
  date: number;
  time: number;
}

/**
 * `when` as a DosStamp: in LOCAL time (the format has no time zone), to two
 * seconds, from 1980 on.
 */
function dosStamp(when: Date): DosStamp {
  const year = Math.min(Math.max(when.getFullYear(), 1980), 2107);
  return {
    date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
  };
}

/**
 * General-purpose bit 3 (the sizes + CRC are in a trailing data descriptor)
 * and bit 11 (the names are UTF-8).
 */
const FLAGS = 0x0008 | 0x0800;
const METHOD_STORE = 0;
const VERSION_NEEDED = 20;

const SIG_LOCAL = 0x04034b50;
const SIG_DATA_DESC = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

interface CentralRecord {
  nameBytes: Buffer;
  crc: number;
  size: number;
  localHeaderOffset: number;
}

/**
 * Write `entries` as a ZIP at `outPath` (through a `.part` beside it, renamed
 * at the end: a failure leaves nothing under the real name). Returns its size.
 * `when` = the timestamp every member carries (what a file manager shows as
 * "modified" once extracted); default ZIP_FIXED_DATE.
 */
export async function writeZip(
  outPath: string,
  entries: ZipFileEntry[],
  when: Date = ZIP_FIXED_DATE,
): Promise<number> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const part = `${outPath}.part`;
  try {
    await pipeline(Readable.from(zipChunks(entries, dosStamp(when))), fs.createWriteStream(part));
    fs.renameSync(part, outPath);
  } finally {
    fs.rmSync(part, { force: true });
  }
  return fs.statSync(outPath).size;
}

/**
 * The archive's bytes: per entry a local header, its data (the CRC taken as it
 * flows), a data descriptor; then the central directory and its end record.
 */
async function* zipChunks(entries: ZipFileEntry[], stamp: DosStamp): AsyncGenerator<Buffer> {
  const central: CentralRecord[] = [];
  let offset = 0;
  const tooLarge = (): Error => new Error('zip: the archive would be larger than the format holds');

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const localHeaderOffset = offset;
    const header = localFileHeader(nameBytes, stamp);
    offset += header.byteLength;
    yield header;

    let crc = 0;
    let size = 0;
    const chunks: AsyncIterable<Buffer> | Buffer[] = Buffer.isBuffer(entry.content)
      ? [entry.content]
      : (fs.createReadStream(entry.content.path) as AsyncIterable<Buffer>);
    for await (const chunk of chunks) {
      if (chunk.byteLength === 0) continue;
      crc = crc32(chunk, crc);
      size += chunk.byteLength;
      offset += chunk.byteLength;
      if (offset > ZIP_MAX_BYTES) throw tooLarge();
      yield chunk;
    }

    const descriptor = dataDescriptor(crc, size);
    offset += descriptor.byteLength;
    yield descriptor;
    central.push({ nameBytes, crc, size, localHeaderOffset });
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const record of central) {
    const header = centralHeader(record, stamp);
    centralSize += header.byteLength;
    yield header;
  }
  if (centralStart + centralSize > ZIP_MAX_BYTES) throw tooLarge();
  yield endOfCentralDirectory(central.length, centralStart, centralSize);
}

/**
 * The 30-byte local file header + the name. The CRC and sizes are zero here
 * (bit 3: they follow the data).
 */
function localFileHeader(nameBytes: Buffer, stamp: DosStamp): Buffer {
  const h = Buffer.alloc(30 + nameBytes.byteLength);
  h.writeUInt32LE(SIG_LOCAL, 0);
  h.writeUInt16LE(VERSION_NEEDED, 4);
  h.writeUInt16LE(FLAGS, 6);
  h.writeUInt16LE(METHOD_STORE, 8);
  h.writeUInt16LE(stamp.time, 10);
  h.writeUInt16LE(stamp.date, 12);
  h.writeUInt16LE(nameBytes.byteLength, 26);
  nameBytes.copy(h, 30);
  return h;
}

/**
 * The 16-byte data descriptor after an entry's data: its CRC and its size
 * (twice: STORE keeps the size).
 */
function dataDescriptor(crc: number, size: number): Buffer {
  const d = Buffer.alloc(16);
  d.writeUInt32LE(SIG_DATA_DESC, 0);
  d.writeUInt32LE(crc >>> 0, 4);
  d.writeUInt32LE(size, 8);
  d.writeUInt32LE(size, 12);
  return d;
}

/**
 * The 46-byte central-directory header of an entry + the name.
 */
function centralHeader(record: CentralRecord, stamp: DosStamp): Buffer {
  const c = Buffer.alloc(46 + record.nameBytes.byteLength);
  c.writeUInt32LE(SIG_CENTRAL, 0);
  c.writeUInt16LE(VERSION_NEEDED, 4);
  c.writeUInt16LE(VERSION_NEEDED, 6);
  c.writeUInt16LE(FLAGS, 8);
  c.writeUInt16LE(METHOD_STORE, 10);
  c.writeUInt16LE(stamp.time, 12);
  c.writeUInt16LE(stamp.date, 14);
  c.writeUInt32LE(record.crc >>> 0, 16);
  c.writeUInt32LE(record.size, 20);
  c.writeUInt32LE(record.size, 24);
  c.writeUInt16LE(record.nameBytes.byteLength, 28);
  c.writeUInt32LE(record.localHeaderOffset, 42);
  record.nameBytes.copy(c, 46);
  return c;
}

/**
 * The 22-byte end-of-central-directory record.
 */
function endOfCentralDirectory(count: number, centralStart: number, centralSize: number): Buffer {
  const e = Buffer.alloc(22);
  e.writeUInt32LE(SIG_EOCD, 0);
  e.writeUInt16LE(count, 8);
  e.writeUInt16LE(count, 10);
  e.writeUInt32LE(centralSize, 12);
  e.writeUInt32LE(centralStart, 16);
  return e;
}
