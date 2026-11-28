// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nsis-payload.mjs - check that the Windows Kit installer's app payload can be
// unpacked at install time.
//
// electron-builder packs the unpacked Core into
// `release/<name>-<version>-<arch>.nsis.7z`, embeds it in the NSIS `.exe` and
// deletes the .7z. At install time the vendored Nsis7z plugin unpacks it, and
// that decoder only reads plain LZMA/LZMA2/Copy plus the single-stream BCJ
// filter. A file stored with any other coder (the ARM64 or BCJ2 branch filters
// modern 7za auto-applies to executables) is SILENTLY SKIPPED while the
// installer still reports success: with the ARM64 filter, a win-arm64 Kit
// installs without tweakable.exe or any .dll/.exe at all. electron-builder
// 26.15.6+ pins the payload to BCJ (upstream #9983), and
// finalize-windows-kit.mjs runs this check so a regression fails the BUILD
// instead of shipping an installer that installs nothing runnable.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * The 7z coders the install-time Nsis7z decoder reads (as `7za l -slt` names
 * them).
 */
export const NSIS7Z_DECODABLE_METHODS = new Set(['LZMA', 'LZMA2', 'Copy', 'BCJ']);

/**
 * From a `7za l -slt` listing, return every stored entry whose coder chain uses
 * a method the install-time decoder cannot read, as `{ path, methods }` (the
 * archive's own summary block is included under its path).
 * A `Method = ARM64 LZMA2:24` line names each coder separated by spaces, with
 * `:<props>` suffixes.
 */
export function undecodablePayloadEntries(sltListing) {
  const bad = [];
  let entryPath = '';
  for (const line of sltListing.split(/\r?\n/)) {
    const pathMatch = /^Path = (.*)$/.exec(line);
    if (pathMatch) {
      entryPath = pathMatch[1];
      continue;
    }
    const methodMatch = /^Method = (.*)$/.exec(line);
    if (!methodMatch) continue;
    const methods = methodMatch[1]
      .split(/\s+/)
      .filter(Boolean)
      .map((m) => m.split(':')[0]);
    const unreadable = methods.filter((m) => !NSIS7Z_DECODABLE_METHODS.has(m));
    if (unreadable.length > 0) bad.push({ path: entryPath, methods: unreadable });
  }
  return bad;
}

/**
 * A 7z archive starts with this signature, then a 2-byte version, a CRC32 of
 * the next 20 bytes, and those 20 bytes: the offset (from the end of this
 * 32-byte start header) + size of the archive's closing header.
 */
const SEVEN_ZIP_SIGNATURE = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
const SEVEN_ZIP_START_HEADER_SIZE = 32;

/**
 * Locate every whole 7z archive stored verbatim inside `buf`, as `{ start, end
 * }` byte ranges. The NSIS installer embeds the app payload uncompressed
 * (extractAppPackage.nsh: SetCompress off), so it sits in the .exe as-is; a
 * signature only counts when its start-header CRC matches and the archive fits
 * in `buf`.
 */
export function embeddedSevenZipRanges(buf) {
  const ranges = [];
  for (
    let at = buf.indexOf(SEVEN_ZIP_SIGNATURE);
    at !== -1;
    at = buf.indexOf(SEVEN_ZIP_SIGNATURE, at + 1)
  ) {
    if (at + SEVEN_ZIP_START_HEADER_SIZE > buf.length) break;
    const crcd = buf.subarray(at + 12, at + SEVEN_ZIP_START_HEADER_SIZE);
    if (zlib.crc32(crcd) !== buf.readUInt32LE(at + 8)) continue;
    const end =
      at + SEVEN_ZIP_START_HEADER_SIZE + Number(crcd.readBigUInt64LE(0) + crcd.readBigUInt64LE(8));
    if (end > buf.length) continue;
    ranges.push({ start: at, end });
  }
  return ranges;
}

/**
 * Check the app payload embedded in the built installer `exePath` and fail
 * (exit 1) when any of it is stored with a coder the installer cannot decode.
 * electron-builder deletes its `.nsis.7z` once the installer is built, so the
 * payload is read back out of the .exe and listed with electron-builder's own
 * 7za (already downloaded by the build that produced it).
 */
export async function assertPayloadDecodable(coreRoot, exePath) {
  const exeName = path.basename(exePath);
  const buf = fs.readFileSync(exePath);
  const ranges = embeddedSevenZipRanges(buf);
  if (ranges.length !== 1) {
    console.error(
      `ERROR: expected exactly one embedded 7z app payload in ${exePath}, found ${ranges.length}.\n` +
        `Fix: check that the electron-builder NSIS target still embeds the app as a 7z (nsis.useZip off).`,
    );
    process.exit(1);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-nsis-payload-'));
  const payload = path.join(tmpDir, 'payload.7z');
  let listing;
  try {
    fs.writeFileSync(payload, buf.subarray(ranges[0].start, ranges[0].end));
    const require = createRequire(path.join(coreRoot, 'package.json'));
    const { getPath7za } = require('app-builder-lib/out/toolsets/7zip.js');
    listing = execFileSync(await getPath7za(), ['l', '-slt', payload], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  const bad = undecodablePayloadEntries(listing).filter((e) => e.path !== payload);
  if (bad.length > 0) {
    const shown = bad
      .slice(0, 10)
      .map((e) => `  ${e.path}  (${e.methods.join(' ')})`)
      .join('\n');
    console.error(
      `ERROR: ${bad.length} file(s) in the installer payload use a 7z filter the installer cannot decode;\n` +
        `the install would silently skip them:\n${shown}\n` +
        `Fix: use an electron-builder that pins the NSIS payload to BCJ (26.15.6+, upstream #9983).`,
    );
    process.exit(1);
  }
  console.log(`[win-finalize] installer payload decodable (${exeName})`);
}
