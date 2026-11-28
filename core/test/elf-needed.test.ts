// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The ELF DT_NEEDED reader + the glibc guard (elf-needed.ts) - what refuses a
// native addon linked against glibc at Apply on Linux (the app runs on a musl
// node). Synthetic ELF images (built here, byte by byte) keep the test
// platform-independent; when the bundled musl node's own libstdc++ is extracted
// locally, it is read as a real-world check too.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  elfNeeded,
  isGlibcSoname,
  scanNativeAddons,
  findGlibcLinkedAddons,
  isForeignLibcPackage,
} from '../src/elf-needed.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-elf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A minimal ELF with exactly the structures elfNeeded reads: the header, a
 * .dynstr string table and a .dynamic section listing `needed` (DT_NEEDED)
 * entries, then DT_NULL. Section header table at the end. `is64` selects ELF64
 * (16-byte dyn entries, 64-byte section headers) vs ELF32.
 */
export function syntheticElf(
  needed: string[],
  opts: { is64?: boolean; le?: boolean } = {},
): Buffer {
  const is64 = opts.is64 ?? true;
  const le = opts.le ?? true;
  const ehsize = is64 ? 64 : 52;
  const shentsize = is64 ? 64 : 40;
  const dynEntry = is64 ? 16 : 8;

  // .dynstr: "\0" + each name + "\0"
  const strParts: Buffer[] = [Buffer.from([0])];
  const offsets: number[] = [];
  let cur = 1;
  for (const n of needed) {
    offsets.push(cur);
    const b = Buffer.from(n + '\0', 'utf8');
    strParts.push(b);
    cur += b.length;
  }
  const dynstr = Buffer.concat(strParts);
  // .dynamic: (DT_NEEDED, off)* + (DT_NULL, 0)
  const dynamic = Buffer.alloc((needed.length + 1) * dynEntry);
  const wWord = (buf: Buffer, off: number, v: number) => {
    if (is64) {
      if (le) buf.writeBigUInt64LE(BigInt(v), off);
      else buf.writeBigUInt64BE(BigInt(v), off);
    } else if (le) buf.writeUInt32LE(v, off);
    else buf.writeUInt32BE(v, off);
  };
  offsets.forEach((o, i) => {
    wWord(dynamic, i * dynEntry, 1); // DT_NEEDED
    wWord(dynamic, i * dynEntry + dynEntry / 2, o);
  });

  const dynstrOff = ehsize;
  const dynamicOff = dynstrOff + dynstr.length;
  const shoff = dynamicOff + dynamic.length;
  const shnum = 3; // null, .dynstr, .dynamic
  const total = shoff + shnum * shentsize;
  const out = Buffer.alloc(total);
  const u16 = (off: number, v: number) =>
    le ? out.writeUInt16LE(v, off) : out.writeUInt16BE(v, off);
  const u32 = (off: number, v: number) =>
    le ? out.writeUInt32LE(v, off) : out.writeUInt32BE(v, off);
  const word = (off: number, v: number) => wWord(out, off, v);

  // e_ident
  out.set([0x7f, 0x45, 0x4c, 0x46, is64 ? 2 : 1, le ? 1 : 2, 1], 0);
  u16(0x10, 3); // ET_DYN
  u16(0x12, is64 ? 0x3e : 0x03);
  u32(0x14, 1);
  if (is64) {
    word(0x28, shoff);
    u16(0x34, ehsize);
    u16(0x3a, shentsize);
    u16(0x3c, shnum);
    u16(0x3e, 0);
  } else {
    word(0x20, shoff);
    u16(0x28, ehsize);
    u16(0x2e, shentsize);
    u16(0x30, shnum);
    u16(0x32, 0);
  }
  dynstr.copy(out, dynstrOff);
  dynamic.copy(out, dynamicOff);

  // Section headers: [1] .dynstr (SHT_STRTAB=3), [2] .dynamic (SHT_DYNAMIC=6,
  // sh_link=1)
  const sh = (i: number, type: number, offset: number, size: number, link: number) => {
    const b = shoff + i * shentsize;
    u32(b + 4, type);
    if (is64) {
      word(b + 24, offset);
      word(b + 32, size);
      u32(b + 40, link);
    } else {
      word(b + 16, offset);
      word(b + 20, size);
      u32(b + 28, link);
    }
  };
  sh(1, 3, dynstrOff, dynstr.length, 0);
  sh(2, 6, dynamicOff, dynamic.length, 1);
  return out;
}

test('elfNeeded reads DT_NEEDED from ELF64/ELF32, both endiannesses; non-ELF -> null', () => {
  const names = ['libc.so', 'libstdc++.so.6'];
  assert.deepEqual(elfNeeded(syntheticElf(names)), names);
  assert.deepEqual(elfNeeded(syntheticElf(names, { is64: false })), names);
  assert.deepEqual(elfNeeded(syntheticElf(names, { le: false })), names);
  assert.deepEqual(elfNeeded(syntheticElf(names, { is64: false, le: false })), names);
  assert.deepEqual(elfNeeded(syntheticElf([])), [], 'no NEEDED entries');
  assert.equal(elfNeeded(Buffer.from('module.exports = 1;\n')), null, 'a script is not ELF');
  assert.equal(elfNeeded(Buffer.from('MZ\0\0')), null, 'a PE is not ELF');
  assert.equal(
    elfNeeded(syntheticElf(names).subarray(0, 70)),
    null,
    'truncated -> null, never throws',
  );
});

test('elfNeeded on the bundled musl node libs, when extracted here (real-world check)', (t) => {
  const bin = path.join(import.meta.dirname, '..', 'native', 'node', 'linux-x86_64', 'bin');
  const lib = path.join(bin, 'libstdc++.so.6');
  if (!fs.existsSync(lib)) {
    t.skip('bundled linux-x86_64 node not extracted');
    return;
  }
  const needed = elfNeeded(fs.readFileSync(lib));
  assert.ok(needed && needed.length > 0, 'libstdc++ NEEDs something');
  assert.ok(
    needed.some((n) => /^libc\.(so|musl)/.test(n)),
    `musl libc among ${needed.join(', ')}`,
  );
  assert.ok(!needed.some(isGlibcSoname), 'the bundled musl libs never NEED glibc');
});

test('isGlibcSoname: glibc names yes; musl + bundled runtime libs no', () => {
  for (const s of [
    'libc.so.6',
    'libm.so.6',
    'libpthread.so.0',
    'libdl.so.2',
    'librt.so.1',
    'ld-linux-x86-64.so.2',
  ])
    assert.ok(isGlibcSoname(s), s);
  for (const s of [
    'libc.so',
    'libc.musl-x86_64.so.1',
    'ld-musl-aarch64.so.1',
    'libstdc++.so.6',
    'libgcc_s.so.1',
  ])
    assert.ok(!isGlibcSoname(s), s);
});

test('scanNativeAddons + findGlibcLinkedAddons: walk node_modules, attribute packages, flag glibc', (t) => {
  const nm = path.join(tmpDir(t), 'node_modules');
  const put = (rel: string, bytes: Buffer) => {
    const abs = path.join(nm, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  };
  put('unix-dgram/build/Release/unix_dgram.node', syntheticElf(['libc.so']));
  put(
    '@scope/pkg/prebuilds/linux-x64/node.napi.node',
    syntheticElf(['libc.so.6', 'libm.so.6', 'libstdc++.so.6']),
  );
  put('outer/node_modules/inner/inner.node', syntheticElf(['libc.musl-x86_64.so.1']));
  put('fake/script.node', Buffer.from('not an elf'));
  put('.bin/ignored.node', syntheticElf(['libc.so.6']));
  // A `file:` dependency: npm symlinks the package dir into node_modules - must
  // be followed (and a link cycle must not hang the walk). 'junction' = a plain
  // dir symlink on POSIX, and needs no privilege on Windows (an unprivileged
  // user cannot create a real symlink there).
  const linked = path.join(tmpDir(t), 'linked-pkg');
  fs.mkdirSync(path.join(linked, 'prebuilds'), { recursive: true });
  fs.writeFileSync(path.join(linked, 'prebuilds', 'linked.node'), syntheticElf(['libc.so.6']));
  fs.symlinkSync(nm, path.join(linked, 'back-to-node_modules'), 'junction');
  fs.symlinkSync(linked, path.join(nm, 'linked-pkg'), 'junction');
  // npm's optional platform packages: a `-gnu` sibling installed next to the
  // `-musl` one (a lockfile predating the libc field) declares libc ["glibc"]
  // -> exempt, never loaded by the musl runtime; a package DECLARING musl but
  // linked against glibc is mislabeled -> still refused.
  put(
    '@rollup/rollup-linux-x64-gnu/rollup.linux-x64-gnu.node',
    syntheticElf(['libc.so.6', 'libm.so.6']),
  );
  put(
    '@rollup/rollup-linux-x64-gnu/package.json',
    Buffer.from('{"name":"@rollup/rollup-linux-x64-gnu","libc":["glibc"]}'),
  );
  put('@rollup/rollup-linux-x64-musl/rollup.linux-x64-musl.node', syntheticElf(['libc.so']));
  put(
    '@rollup/rollup-linux-x64-musl/package.json',
    Buffer.from('{"name":"@rollup/rollup-linux-x64-musl","libc":["musl"]}'),
  );
  put('mislabeled/lib.node', syntheticElf(['libc.so.6']));
  put('mislabeled/package.json', Buffer.from('{"name":"mislabeled","libc":["musl"]}'));

  const all = scanNativeAddons(nm);
  assert.deepEqual(
    all.map((a) => [a.file, a.package, a.needed, a.libc]),
    [
      [
        '@rollup/rollup-linux-x64-gnu/rollup.linux-x64-gnu.node',
        '@rollup/rollup-linux-x64-gnu',
        ['libc.so.6', 'libm.so.6'],
        ['glibc'],
      ],
      [
        '@rollup/rollup-linux-x64-musl/rollup.linux-x64-musl.node',
        '@rollup/rollup-linux-x64-musl',
        ['libc.so'],
        ['musl'],
      ],
      [
        '@scope/pkg/prebuilds/linux-x64/node.napi.node',
        '@scope/pkg',
        ['libc.so.6', 'libm.so.6', 'libstdc++.so.6'],
        null,
      ],
      ['linked-pkg/prebuilds/linked.node', 'linked-pkg', ['libc.so.6'], null],
      ['mislabeled/lib.node', 'mislabeled', ['libc.so.6'], ['musl']],
      ['outer/node_modules/inner/inner.node', 'inner', ['libc.musl-x86_64.so.1'], null],
      ['unix-dgram/build/Release/unix_dgram.node', 'unix-dgram', ['libc.so'], null],
    ],
  );
  assert.ok(isForeignLibcPackage({ libc: ['glibc'] }));
  assert.ok(!isForeignLibcPackage({ libc: ['musl'] }));
  assert.ok(!isForeignLibcPackage({ libc: null }));
  assert.deepEqual(findGlibcLinkedAddons(nm), [
    {
      package: '@scope/pkg',
      file: '@scope/pkg/prebuilds/linux-x64/node.napi.node',
      sonames: ['libc.so.6', 'libm.so.6'],
    },
    { package: 'linked-pkg', file: 'linked-pkg/prebuilds/linked.node', sonames: ['libc.so.6'] },
    { package: 'mislabeled', file: 'mislabeled/lib.node', sonames: ['libc.so.6'] },
  ]);
  assert.deepEqual(scanNativeAddons(path.join(nm, 'nope')), [], 'a missing dir scans as empty');
});
