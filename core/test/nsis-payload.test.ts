// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: undecodablePayloadEntries + embeddedSevenZipRanges - the
// build-time check that the Windows Kit installer's app payload only uses 7z
// coders the install-time Nsis7z decoder reads.
// Without it, electron-builder's 7za can store every ARM64 .exe/.dll with its
// ARM64 filter, which the installer silently skips, so the win-arm64 Kit
// installs without tweakable.exe.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';
import {
  embeddedSevenZipRanges,
  undecodablePayloadEntries,
} from '../tools/kit-packaging/nsis-payload.mjs';

/**
 * The shape of `7za l -slt`: the archive's own summary block, then one block
 * per stored entry.
 */
const listing = (blocks: string[][]): string => blocks.map((b) => b.join('\r\n')).join('\r\n\r\n');

test('a payload of plain LZMA2 + BCJ + Copy entries is decodable', () => {
  const slt = listing([
    ['Path = app-arm64.nsis.7z', 'Type = 7z', 'Method = BCJ LZMA2:24', 'Solid = +'],
    ['Path = tweakable.exe', 'Size = 175653888', 'Method = BCJ LZMA2:24'],
    ['Path = icudtl.dat', 'Method = LZMA2:24'],
    ['Path = resources/app.asar', 'Method = Copy'],
    ['Path = resources/old.bin', 'Method = LZMA:24'],
  ]);
  assert.deepEqual(undecodablePayloadEntries(slt), []);
});

test('ARM64- and BCJ2-filtered entries are reported with their unreadable coders', () => {
  const slt = listing([
    ['Path = tweakable.exe', 'Method = ARM64 LZMA2:24'],
    ['Path = icudtl.dat', 'Method = LZMA2:24'],
    ['Path = resources/elevate.exe', 'Method = BCJ2 LZMA:24 LZMA:20 LZMA:20'],
  ]);
  assert.deepEqual(undecodablePayloadEntries(slt), [
    { path: 'tweakable.exe', methods: ['ARM64'] },
    { path: 'resources/elevate.exe', methods: ['BCJ2'] },
  ]);
});

test('a listing without Method lines (directories, empty files) reports nothing', () => {
  const slt = listing([
    ['Path = resources', 'Folder = +'],
    ['Path = empty.txt', 'Size = 0'],
  ]);
  assert.deepEqual(undecodablePayloadEntries(slt), []);
});

/**
 * A minimal 7z: the 32-byte start header (signature, version, CRC32 of the next
 * 20 bytes, closing-header offset + size) then `bodySize` bytes standing for
 * the packed data + closing header.
 */
const sevenZip = (bodySize: number, { badCrc = false } = {}): Buffer => {
  const head = Buffer.alloc(32);
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]).copy(head);
  head.writeBigUInt64LE(BigInt(bodySize - 10), 12);
  head.writeBigUInt64LE(10n, 20);
  head.writeUInt32LE(badCrc ? 0 : zlib.crc32(head.subarray(12)), 8);
  return Buffer.concat([head, Buffer.alloc(bodySize, 0x5a)]);
};

test('the payload is found inside the installer bytes, past the NSIS stub and before a trailer', () => {
  const stub = Buffer.alloc(1000, 0x4d);
  const buf = Buffer.concat([stub, sevenZip(500), Buffer.alloc(300, 0x7e)]);
  assert.deepEqual(embeddedSevenZipRanges(buf), [{ start: 1000, end: 1532 }]);
});

test('a stray signature (bad start-header CRC) or an archive cut short is not a payload', () => {
  const stray = sevenZip(500, { badCrc: true });
  const truncated = sevenZip(500).subarray(0, 400);
  assert.deepEqual(embeddedSevenZipRanges(Buffer.concat([Buffer.alloc(10), stray])), []);
  assert.deepEqual(embeddedSevenZipRanges(truncated), []);
});
