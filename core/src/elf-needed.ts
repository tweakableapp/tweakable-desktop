// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// elf-needed.ts - read the DT_NEEDED entries of an ELF shared object, and use
// them to REFUSE a native addon linked against glibc in the app's node_modules
// (the post-install "NEEDED guard").
// The bundled Node on Linux is musl-linked; an addon whose NEEDED names a glibc
// soname (libc.so.6, libm.so.6, ...) was either compiled by a host glibc
// toolchain or is a glibc-only prebuilt that npm installed regardless of
// npm_config_libc.
// Such an addon loads only by accident (the musl loader aliases libc.so.6 to
// itself) and can segfault at load or corrupt silently, so Apply fails with an
// explanation instead of shipping something that works by luck. Pure JS (no
// readelf): a small, dependency-free parser that reads exactly what `readelf
// -d` prints under NEEDED.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * "\x7fELF"
 */
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const SHT_DYNAMIC = 6;
const DT_NULL = 0;
const DT_NEEDED = 1;

/**
 * The DT_NEEDED sonames of an ELF file's bytes, in link order. Returns null
 * when the bytes are not an ELF (a `.node` that is really a script, a Mach-O, a
 * PE, ...) or are malformed/truncated - the caller treats null as "nothing to
 * judge", never as an error. Handles ELF32 + ELF64, both endiannesses, via the
 * section headers (SHT_DYNAMIC + its linked string table).
 */
export function elfNeeded(bytes: Buffer): string[] | null {
  try {
    if (bytes.length < 64 || !bytes.subarray(0, 4).equals(ELF_MAGIC)) return null;
    const is64 = bytes[4] === 2;
    if (!is64 && bytes[4] !== 1) return null;
    const le = bytes[5] === 1;
    if (!le && bytes[5] !== 2) return null;
    const u16 = (o: number) => (le ? bytes.readUInt16LE(o) : bytes.readUInt16BE(o));
    const u32 = (o: number) => (le ? bytes.readUInt32LE(o) : bytes.readUInt32BE(o));
    const u64 = (o: number) => Number(le ? bytes.readBigUInt64LE(o) : bytes.readBigUInt64BE(o));
    const word = (o: number) => (is64 ? u64(o) : u32(o));

    const shoff = is64 ? u64(0x28) : u32(0x20);
    const shentsize = u16(is64 ? 0x3a : 0x2e);
    const shnum = u16(is64 ? 0x3c : 0x30);
    if (!shoff || !shnum || shentsize < (is64 ? 64 : 40)) return null;

    // Section header fields: sh_type @4, sh_offset @(24|16), sh_size @(32|20),
    // sh_link @(40|28).
    const section = (i: number) => {
      const b = shoff + i * shentsize;
      if (b + shentsize > bytes.length) throw new Error('truncated');
      return {
        type: u32(b + 4),
        offset: word(b + (is64 ? 24 : 16)),
        size: word(b + (is64 ? 32 : 20)),
        link: u32(b + (is64 ? 40 : 28)),
      };
    };
    for (let i = 0; i < shnum; i++) {
      const dyn = section(i);
      if (dyn.type !== SHT_DYNAMIC) continue;
      const strtab = section(dyn.link);
      if (strtab.offset + strtab.size > bytes.length) return null;
      const readStr = (off: number) => {
        const start = strtab.offset + off;
        if (off >= strtab.size) return null;
        const end = bytes.indexOf(0, start);
        return bytes.toString('utf8', start, end < 0 ? strtab.offset + strtab.size : end);
      };
      const entry = is64 ? 16 : 8;
      const needed: string[] = [];
      for (
        let o = dyn.offset;
        o + entry <= dyn.offset + dyn.size && o + entry <= bytes.length;
        o += entry
      ) {
        const tag = word(o);
        const val = word(o + entry / 2);
        if (tag === DT_NULL) break;
        if (tag === DT_NEEDED) {
          const s = readStr(val);
          if (s) needed.push(s);
        }
      }
      return needed;
    }
    return []; // an ELF with no dynamic section (fully static): needs nothing
  } catch {
    return null;
  }
}

/**
 * glibc's sonames. The bundled runtime's own libs (libc.musl-*, ld-musl-*,
 * libstdc++.so.6, libgcc_s.so.1 - see native/node/README.md) are what a correct
 * musl addon may NEED.
 */
const GLIBC_SONAMES =
  /^(libc\.so\.6|libm\.so\.6|libpthread\.so\.0|libdl\.so\.2|librt\.so\.1|libresolv\.so\.2|libutil\.so\.1|libcrypt\.so\.1|ld-linux.*\.so\.\d+)$/;

export function isGlibcSoname(soname: string): boolean {
  return GLIBC_SONAMES.test(soname);
}

export interface AddonNeeded {
  /**
   * path relative to node_modules (forward slashes)
   */
  file: string;
  /**
   * the owning package (@scope/name kept)
   */
  package: string;
  needed: string[];
  /**
   * The owning package's declared `libc` (package.json, npm's
   * optional-platform-package metadata: e.g. `@rollup/rollup-linux-x64-gnu`
   * declares ["glibc"], its `-musl` sibling ["musl"]), null when undeclared.
   * npm can install BOTH siblings from a lockfile written without the field;
   * the package's JS loader then picks the variant matching the running libc,
   * so a glibc-declared package is never loaded by the musl node - it is exempt
   * from the guard (see findGlibcLinkedAddons), while an UNDECLARED
   * glibc-linked addon is exactly what is refused.
   */
  libc: string[] | null;
}

/**
 * Every `.node` (ELF) file under node_modules with its NEEDED list. Non-ELF
 * `.node` files are skipped. A full walk: a big app tree has tens of thousands
 * of files but the walk is fs-only and the `.node` files are few, so this is
 * well under a second even on a large install.
 * Symlinked directories ARE followed (npm links `file:` deps and workspaces
 * into node_modules as symlinks, and a prebuilt can sit behind one); a realpath
 * set guards against cycles.
 */
export function scanNativeAddons(nodeModules: string): AddonNeeded[] {
  const out: AddonNeeded[] = [];
  const seen = new Set<string>();
  const walk = (dir: string) => {
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = fs.statSync(abs);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue; // dangling link
        }
      }
      if (isDir) {
        if (e.name === '.bin' || e.name === '.cache') continue;
        walk(abs);
      } else if (isFile && e.name.endsWith('.node')) {
        let needed: string[] | null;
        try {
          needed = elfNeeded(fs.readFileSync(abs));
        } catch {
          needed = null;
        }
        if (!needed) continue;
        const rel = path.relative(nodeModules, abs).split(path.sep).join('/');
        out.push({
          file: rel,
          package: packageOf(rel),
          needed,
          libc: declaredLibc(abs, nodeModules),
        });
      }
    }
  };
  walk(nodeModules);
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * "@scope/name/build/Release/x.node" -> "@scope/name"; nested node_modules
 * resolve to the innermost package ("a/node_modules/b/x.node" -> "b").
 */
function packageOf(rel: string): string {
  const parts = rel.split('/');
  const last = parts.lastIndexOf('node_modules');
  const p = last >= 0 ? parts.slice(last + 1) : parts;
  return p[0]?.startsWith('@') && p.length > 1 ? `${p[0]}/${p[1]}` : (p[0] ?? rel);
}

/**
 * The `libc` field of the nearest package.json above `file` (stopping at
 * node_modules), or null.
 */
function declaredLibc(file: string, nodeModules: string): string[] | null {
  let dir = path.dirname(file);
  const stop = path.resolve(nodeModules);
  for (let i = 0; i < 16 && path.resolve(dir).startsWith(stop) && path.resolve(dir) !== stop; i++) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      try {
        const libc = (JSON.parse(fs.readFileSync(pj, 'utf8')) as { libc?: unknown }).libc;
        return Array.isArray(libc) ? libc.filter((x): x is string => typeof x === 'string') : null;
      } catch {
        return null;
      }
    }
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * A package npm installed for ANOTHER libc (declares `libc` without "musl"):
 * present on disk but never loaded by the musl runtime's variant picker.
 */
export function isForeignLibcPackage(a: Pick<AddonNeeded, 'libc'>): boolean {
  return a.libc !== null && !a.libc.includes('musl');
}

export interface GlibcLinkedAddon {
  package: string;
  file: string;
  /**
   * the offending glibc NEEDED entries
   */
  sonames: string[];
}

/**
 * The addons under node_modules that NEED a glibc soname - what the Apply guard
 * refuses. Declared foreign-libc platform packages are exempt
 * (isForeignLibcPackage).
 */
export function findGlibcLinkedAddons(nodeModules: string): GlibcLinkedAddon[] {
  return glibcLinkedAmong(scanNativeAddons(nodeModules));
}

export function glibcLinkedAmong(addons: AddonNeeded[]): GlibcLinkedAddon[] {
  const bad: GlibcLinkedAddon[] = [];
  for (const a of addons) {
    if (isForeignLibcPackage(a)) continue;
    const sonames = a.needed.filter(isGlibcSoname);
    if (sonames.length > 0) bad.push({ package: a.package, file: a.file, sonames });
  }
  return bad;
}
