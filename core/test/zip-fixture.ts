// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// A tiny zip builder for the zip reader's tests (zip-reader.test.ts,
// vibe-install.test.ts): members stored or deflated, Unix or DOS "made by",
// folders, links, and the odd shapes an archive must be refused for (unsafe
// names, a wrong CRC, encryption, another method, ZIP64 markers).
//==============================================================================

import zlib from 'node:zlib';

export interface FixtureMember {
  name: string;
  /**
   * The member's data (a link's = its target); none for a folder.
   */
  data?: Buffer | string;
  /**
   * The full Unix st_mode (type + bits), e.g. 0o100755; with `unix: false`
   * no mode is written (a Windows-made archive).
   */
  mode?: number;
  deflate?: boolean;
  /**
   * Overrides, to build a broken archive.
   */
  crc?: number;
  flags?: number;
  method?: number;
}

/**
 * The bytes of a zip holding `members`. `unix: false` = "made by" DOS (no
 * modes, as Mistral's Windows zips).
 */
export function makeZip(
  members: FixtureMember[],
  opts: { unix?: boolean; zip64Count?: boolean } = {},
): Buffer {
  const unix = opts.unix !== false;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const raw = m.data === undefined ? Buffer.alloc(0) : Buffer.from(m.data);
    const body = m.deflate ? zlib.deflateRawSync(raw) : raw;
    const method = m.method ?? (m.deflate ? 8 : 0);
    const crc = m.crc ?? zlib.crc32(raw);
    const flags = m.flags ?? 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt8(20, 4);
    central.writeUInt8(unix ? 3 : 0, 5);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    const mode = m.mode ?? (m.name.endsWith('/') ? 0o040755 : 0o100644);
    central.writeUInt32LE(unix ? (mode << 16) >>> 0 : m.name.endsWith('/') ? 0x10 : 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const count = opts.zip64Count ? 0xffff : members.length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
