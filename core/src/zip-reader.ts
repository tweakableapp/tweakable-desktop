// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// zip-reader.ts - a minimal, STRICT zip reader, for downloads the core unpacks
// itself (vibe-install.ts: Mistral's release archives, hundreds of MB, never
// held in memory - each member streams from disk to disk).
//
// What it reads: a plain zip (one disk, no ZIP64, no encryption), members
// STORED or DEFLATED, its central directory as the truth (a data descriptor's
// sizes are taken from there). Every member's CRC-32 and size are checked as
// it is written.
// What it refuses, for the WHOLE archive, before anything is written: a name
// that is absolute, holds `..`, a backslash, a colon, a NUL or an empty part;
// the same name twice; a link, unless the caller allows links AND its target
// stays inside the folder it is unpacked to; more members or more bytes than
// the caller's limits. Strict on purpose: an archive packed another way is
// refused, not guessed at.
//
// Electron-free and pure of settings: a refusal's text is worded by the
// caller's `Translate` (the install card shows it).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { megabytes, shownName } from './agent-download';
import type { Translate } from './i18n';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const EOCD_MIN = 22;

/**
 * The end record sits in the last 64 KiB + 22 bytes (its comment is at most
 * 65535 bytes).
 */
const EOCD_SEARCH = 0xffff + EOCD_MIN;

/**
 * The "made by" system whose external attributes carry a Unix mode.
 */
const SYSTEM_UNIX = 3;

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

/**
 * One member of the archive, as its central directory gives it.
 */
export interface ZipMember {
  /**
   * Its path inside the archive (`/`-separated; a folder's ends with `/`).
   */
  name: string;
  kind: 'file' | 'dir' | 'link';
  /**
   * 0 = stored, 8 = deflated.
   */
  method: number;
  crc32: number;
  compressedSize: number;
  size: number;
  /**
   * Where its local header starts.
   */
  offset: number;
  /**
   * Its Unix mode bits (0o777) when the archive was made on Unix, else null.
   */
  mode: number | null;
}

/**
 * "not a zip archive" (also vibe-install.ts's check of a download).
 */
export function notAZipArchive(tr: Translate): string {
  return tr.t(
    'not a zip archive',
    'ce n’est pas une archive zip',
    'kein ZIP-Archiv',
    'no es un archivo zip',
    'zipアーカイブではありません',
  );
}

/**
 * "a damaged central directory".
 */
function damagedDirectory(tr: Translate): string {
  return tr.t(
    'a damaged central directory',
    'un répertoire central endommagé',
    'ein beschädigtes zentrales Verzeichnis',
    'un directorio central dañado',
    '中央ディレクトリが破損しています',
  );
}

/**
 * Whether a member name is safe to unpack below a folder (pure).
 */
export function isSafeZipName(name: string): boolean {
  if (!name || name.length > 1024 || name.startsWith('/')) return false;
  if (/[\\:\0]/.test(name)) return false;
  const parts = name.replace(/\/$/, '').split('/');
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

/**
 * Read the central directory of the zip file `file`: its members, or a throw
 * saying why the archive is refused (not a zip, ZIP64, several disks, an
 * encrypted or unsupported member, an unsafe or repeated name), worded by
 * `tr`.
 */
export function readZipMembers(file: string, maxMembers: number, tr: Translate): ZipMember[] {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < EOCD_MIN) throw new Error(notAZipArchive(tr));
    const tailLen = Math.min(size, EOCD_SEARCH);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let at = -1;
    for (let i = tailLen - EOCD_MIN; i >= 0; i--) {
      if (
        tail.readUInt32LE(i) === EOCD_SIG &&
        i + EOCD_MIN + tail.readUInt16LE(i + 20) === tailLen
      ) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      throw new Error(
        tr.t(
          'not a zip archive (no end record)',
          'ce n’est pas une archive zip (pas d’enregistrement de fin)',
          'kein ZIP-Archiv (kein Endeintrag)',
          'no es un archivo zip (sin registro final)',
          'zipアーカイブではありません（終端レコードがありません）',
        ),
      );
    }
    const disk = tail.readUInt16LE(at + 4);
    const cdDisk = tail.readUInt16LE(at + 6);
    const countHere = tail.readUInt16LE(at + 8);
    const count = tail.readUInt16LE(at + 10);
    const cdSize = tail.readUInt32LE(at + 12);
    const cdOffset = tail.readUInt32LE(at + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error(
        tr.t(
          'a ZIP64 archive (not supported)',
          'une archive ZIP64 (non prise en charge)',
          'ein ZIP64-Archiv (nicht unterstützt)',
          'un archivo ZIP64 (no compatible)',
          'ZIP64アーカイブです（非対応）',
        ),
      );
    }
    if (disk !== 0 || cdDisk !== 0 || countHere !== count) {
      throw new Error(
        tr.t(
          'a zip archive on several disks',
          'une archive zip sur plusieurs disques',
          'ein ZIP-Archiv auf mehreren Datenträgern',
          'un archivo zip en varios discos',
          '複数のディスクにまたがるzipアーカイブです',
        ),
      );
    }
    if (count > maxMembers) {
      throw new Error(
        tr.t(
          `more than ${maxMembers} members`,
          `plus de ${maxMembers} éléments`,
          `mehr als ${maxMembers} Einträge`,
          `más de ${maxMembers} elementos`,
          `項目が${maxMembers}個を超えています`,
        ),
      );
    }
    if (cdOffset + cdSize > size - tailLen + at) {
      throw new Error(
        tr.t(
          'a damaged zip archive',
          'une archive zip endommagée',
          'ein beschädigtes ZIP-Archiv',
          'un archivo zip dañado',
          '破損したzipアーカイブです',
        ),
      );
    }
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    const members: ZipMember[] = [];
    const seen = new Set<string>();
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL_SIG) {
        throw new Error(damagedDirectory(tr));
      }
      const madeBy = cd.readUInt8(p + 5);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc32 = cd.readUInt32LE(p + 16);
      const compressedSize = cd.readUInt32LE(p + 20);
      const memberSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const memberDisk = cd.readUInt16LE(p + 34);
      const external = cd.readUInt32LE(p + 38);
      const offset = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      p += 46 + nameLen + extraLen + commentLen;
      if (p > cd.length) throw new Error(damagedDirectory(tr));
      const n = shownName(name);
      if (flags & 0x1) {
        throw new Error(
          tr.t(
            `"${n}" is encrypted`,
            `« ${n} » est chiffré`,
            `„${n}“ ist verschlüsselt`,
            `“${n}” está cifrado`,
            `「${n}」は暗号化されています`,
          ),
        );
      }
      if (method !== 0 && method !== 8) {
        throw new Error(
          tr.t(
            `"${n}" uses compression method ${method}`,
            `« ${n} » utilise la méthode de compression ${method}`,
            `„${n}“ verwendet die Komprimierungsmethode ${method}`,
            `“${n}” usa el método de compresión ${method}`,
            `「${n}」は圧縮方式${method}を使っています`,
          ),
        );
      }
      if (
        memberDisk !== 0 ||
        compressedSize === 0xffffffff ||
        memberSize === 0xffffffff ||
        offset === 0xffffffff
      ) {
        throw new Error(
          tr.t(
            `"${n}" needs ZIP64 (not supported)`,
            `« ${n} » nécessite ZIP64 (non pris en charge)`,
            `„${n}“ benötigt ZIP64 (nicht unterstützt)`,
            `“${n}” requiere ZIP64 (no compatible)`,
            `「${n}」にはZIP64が必要です（非対応）`,
          ),
        );
      }
      if (!isSafeZipName(name)) {
        throw new Error(
          tr.t(
            `an unsafe member name "${n}"`,
            `un nom d’élément dangereux : « ${n} »`,
            `ein unsicherer Eintragsname: „${n}“`,
            `un nombre de elemento inseguro: “${n}”`,
            `安全でない項目名「${n}」`,
          ),
        );
      }
      const key = name.replace(/\/$/, '');
      if (seen.has(key)) {
        throw new Error(
          tr.t(
            `"${n}" is in the archive twice`,
            `« ${n} » figure deux fois dans l’archive`,
            `„${n}“ ist zweimal im Archiv`,
            `“${n}” está dos veces en el archivo zip`,
            `「${n}」がアーカイブに2回含まれています`,
          ),
        );
      }
      seen.add(key);
      const unix = madeBy === SYSTEM_UNIX ? external >>> 16 : 0;
      const type = unix & S_IFMT;
      let kind: ZipMember['kind'];
      if (name.endsWith('/')) {
        if (type && type !== S_IFDIR) {
          throw new Error(
            tr.t(
              `"${n}" is not a folder`,
              `« ${n} » n’est pas un dossier`,
              `„${n}“ ist kein Ordner`,
              `“${n}” no es una carpeta`,
              `「${n}」はフォルダーではありません`,
            ),
          );
        }
        kind = 'dir';
      } else if (type === S_IFLNK) {
        kind = 'link';
      } else if (type === 0 || type === S_IFREG) {
        kind = 'file';
      } else {
        throw new Error(
          tr.t(
            `"${n}" is a special file`,
            `« ${n} » est un fichier spécial`,
            `„${n}“ ist eine Spezialdatei`,
            `“${n}” es un archivo especial`,
            `「${n}」は特殊ファイルです`,
          ),
        );
      }
      members.push({
        name,
        kind,
        method,
        crc32,
        compressedSize,
        size: memberSize,
        offset,
        mode: madeBy === SYSTEM_UNIX && unix ? unix & 0o777 : null,
      });
    }
    return members;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Where one member's data starts: after its local header (whose name and
 * extra field lengths may differ from the central directory's).
 */
function dataStart(fd: number, m: ZipMember, tr: Translate): number {
  const h = Buffer.alloc(30);
  if (fs.readSync(fd, h, 0, 30, m.offset) !== 30 || h.readUInt32LE(0) !== LOCAL_SIG) {
    const n = shownName(m.name);
    throw new Error(
      tr.t(
        `"${n}" has no local header`,
        `« ${n} » n’a pas d’en-tête local`,
        `„${n}“ hat keinen lokalen Header`,
        `“${n}” no tiene encabezado local`,
        `「${n}」にローカルヘッダーがありません`,
      ),
    );
  }
  return m.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
}

/**
 * A member's bytes, checked: its size and CRC-32 must be the central
 * directory's.
 */
function checker(m: ZipMember, tr: Translate): Transform {
  let size = 0;
  let crc = 0;
  const n = shownName(m.name);
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > m.size) {
        cb(
          new Error(
            tr.t(
              `"${n}" is larger than its stated size`,
              `« ${n} » dépasse sa taille indiquée`,
              `„${n}“ ist größer als seine angegebene Größe`,
              `“${n}” es más grande que su tamaño indicado`,
              `「${n}」が記載のサイズを超えています`,
            ),
          ),
        );
        return;
      }
      crc = zlib.crc32(chunk, crc);
      cb(null, chunk);
    },
    flush(cb) {
      if (size !== m.size) {
        cb(
          new Error(
            tr.t(
              `"${n}" is shorter than stated`,
              `« ${n} » est plus court qu’indiqué`,
              `„${n}“ ist kürzer als angegeben`,
              `“${n}” es más corto de lo indicado`,
              `「${n}」が記載のサイズに足りません`,
            ),
          ),
        );
      } else if (crc >>> 0 !== m.crc32 >>> 0) {
        cb(
          new Error(
            tr.t(
              `"${n}" fails its CRC`,
              `« ${n} » ne passe pas le contrôle CRC`,
              `„${n}“ besteht seine CRC-Prüfung nicht`,
              `“${n}” no supera su comprobación CRC`,
              `「${n}」のCRCが一致しません`,
            ),
          ),
        );
      } else cb();
    },
  });
}

/**
 * Unpack one member's data into `outFile` (created, never overwritten).
 */
async function unpackMember(
  file: string,
  fd: number,
  m: ZipMember,
  outFile: string,
  tr: Translate,
): Promise<void> {
  const start = dataStart(fd, m, tr);
  const out = fs.createWriteStream(outFile, { flags: 'wx' });
  if (m.compressedSize === 0) {
    // An empty member (a stream of zero bytes cannot be ranged).
    await pipeline(async function* () {}, checker(m, tr), out);
    return;
  }
  const input = fs.createReadStream(file, { start, end: start + m.compressedSize - 1 });
  await (m.method === 8
    ? pipeline(input, zlib.createInflateRaw(), checker(m, tr), out)
    : pipeline(input, checker(m, tr), out));
}

/**
 * Read a link member's target (its data, at most 1 KiB).
 */
function linkTarget(fd: number, m: ZipMember, tr: Translate): string {
  const n = shownName(m.name);
  if (m.size > 1024 || m.compressedSize > 4096) {
    throw new Error(
      tr.t(
        `"${n}": a too long link`,
        `« ${n} » : un lien trop long`,
        `„${n}“: ein zu langer Link`,
        `“${n}”: un enlace demasiado largo`,
        `「${n}」：リンクが長すぎます`,
      ),
    );
  }
  const raw = Buffer.alloc(m.compressedSize);
  fs.readSync(fd, raw, 0, m.compressedSize, dataStart(fd, m, tr));
  const data = m.method === 8 ? zlib.inflateRawSync(raw) : raw;
  if (data.length !== m.size || zlib.crc32(data) >>> 0 !== m.crc32 >>> 0) {
    throw new Error(
      tr.t(
        `"${n}": a damaged link`,
        `« ${n} » : un lien endommagé`,
        `„${n}“: ein beschädigter Link`,
        `“${n}”: un enlace dañado`,
        `「${n}」：リンクが破損しています`,
      ),
    );
  }
  return data.toString('utf8');
}

/**
 * Resolve `rel` (a path below the archive's root) the way the system will once
 * the archive is unpacked: each `..` and each of the archive's own `links`
 * followed in turn, as many times as needed (at most 40 links, as Linux).
 * Returns the resolved path's parts, or null when any step leaves the root or
 * the links loop (pure). A target is resolved this way, not by its text alone:
 * links that each look harmless may chain their way out.
 */
export function resolveInsideZip(rel: string, links: ReadonlyMap<string, string>): string[] | null {
  let budget = 40;
  const walk = (parts: string[], into: string[]): string[] | null => {
    const out = [...into];
    for (const part of parts) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (!out.length) return null;
        out.pop();
        continue;
      }
      out.push(part);
      const target = links.get(out.join('/'));
      if (target === undefined) continue;
      if (--budget < 0 || !target || target.startsWith('/') || /[\\:\0]/.test(target)) return null;
      out.pop();
      const next = walk(target.split('/'), out);
      if (!next) return null;
      out.length = 0;
      out.push(...next);
    }
    return out;
  };
  return walk(rel.split('/'), []);
}

export interface ZipUnpackOptions {
  /**
   * Which members to unpack, and where: the path below `destDir` for a member
   * kept (`/`-separated), or null to leave it. Default: every member, at its
   * own name.
   */
  pick?: (m: ZipMember) => string | null;
  /**
   * Links allowed (each must stay inside `destDir`); default: refused.
   */
  allowLinks?: boolean;
  /**
   * The most members the archive may hold.
   */
  maxMembers: number;
  /**
   * The most bytes the kept members may add up to, unpacked.
   */
  maxBytes: number;
  /**
   * Words a refusal (the install card shows it).
   */
  tr: Translate;
}

/**
 * Unpack the zip `file` below `destDir` (created when missing; nothing in it
 * is overwritten). The whole central directory is judged first: a refusal
 * writes nothing. Files keep their Unix exec bits (0o755, else 0o644) when the
 * archive carries modes. Returns what was written.
 */
export async function unpackZip(
  file: string,
  destDir: string,
  opts: ZipUnpackOptions,
): Promise<{ files: number; bytes: number; links: number }> {
  const { tr } = opts;
  const members = readZipMembers(file, opts.maxMembers, tr);
  const pick = opts.pick ?? ((m: ZipMember) => m.name.replace(/\/$/, ''));
  const kept: { m: ZipMember; rel: string }[] = [];
  let total = 0;
  for (const m of members) {
    const rel = pick(m);
    if (rel === null) continue;
    if (!isSafeZipName(rel)) {
      const place = shownName(rel);
      throw new Error(
        tr.t(
          `an unsafe place "${place}"`,
          `un emplacement dangereux : « ${place} »`,
          `ein unsicherer Ort: „${place}“`,
          `una ubicación insegura: “${place}”`,
          `安全でない場所「${place}」`,
        ),
      );
    }
    if (m.kind === 'link' && !opts.allowLinks) {
      const n = shownName(m.name);
      throw new Error(
        tr.t(
          `"${n}" is a link`,
          `« ${n} » est un lien`,
          `„${n}“ ist ein Link`,
          `“${n}” es un enlace`,
          `「${n}」はリンクです`,
        ),
      );
    }
    total += m.size;
    if (total > opts.maxBytes) {
      const mb = megabytes(opts.maxBytes);
      throw new Error(
        tr.t(
          `more than ${mb} MB unpacked`,
          `plus de ${mb} Mo une fois décompressé`,
          `mehr als ${mb} MB entpackt`,
          `más de ${mb} MB descomprimidos`,
          `展開後のサイズが${mb} MBを超えています`,
        ),
      );
    }
    kept.push({ m, rel });
  }
  fs.mkdirSync(destDir, { recursive: true });
  const fd = fs.openSync(file, 'r');
  let files = 0;
  let links = 0;
  try {
    // Every link is checked before anything is written: each must end inside
    // `destDir` (chains included), and no member may sit below one (the
    // system would write it wherever the link points).
    const targets = new Map<string, string>();
    for (const { m, rel } of kept) {
      if (m.kind === 'link') targets.set(rel, linkTarget(fd, m, tr));
    }
    for (const [rel, target] of targets) {
      const resolved = resolveInsideZip(rel, targets);
      if (!resolved || resolved.length === 0) {
        const link = shownName(rel);
        throw new Error(
          tr.t(
            `the link "${link}" points outside (${target})`,
            `le lien « ${link} » pointe vers l’extérieur (${target})`,
            `der Link „${link}“ zeigt nach außen (${target})`,
            `el enlace “${link}” apunta afuera (${target})`,
            `リンク「${link}」が外部を指しています（${target}）`,
          ),
        );
      }
    }
    for (const { rel } of kept) {
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++) {
        if (targets.has(parts.slice(0, i).join('/'))) {
          const below = shownName(rel);
          throw new Error(
            tr.t(
              `"${below}" sits below a link`,
              `« ${below} » se trouve sous un lien`,
              `„${below}“ liegt unter einem Link`,
              `“${below}” está bajo un enlace`,
              `「${below}」がリンクの下にあります`,
            ),
          );
        }
      }
    }
    for (const { m, rel } of kept) {
      const out = path.join(destDir, ...rel.split('/'));
      if (m.kind === 'dir') {
        fs.mkdirSync(out, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      if (m.kind === 'link') {
        fs.symlinkSync(targets.get(rel)!, out);
        links++;
        continue;
      }
      await unpackMember(file, fd, m, out, tr);
      if (m.mode !== null) fs.chmodSync(out, m.mode & 0o111 ? 0o755 : 0o644);
      files++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { files, bytes: total, links };
}
