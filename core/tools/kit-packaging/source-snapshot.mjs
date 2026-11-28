// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// source-snapshot.mjs - the PUBLIC source zip of a Kit release.
//
// Everything of Tweakable is source-available: the website's Kit page offers
// "View source" for each version, so a user can inspect the exact source a
// signed Kit was built from. This tool produces that zip from the working tree
// the Kit is built from:
//
//   <slug>-<version>-source.zip
//   └── <slug>-<version>-source/
//       ├── SOURCE-README.txt   (what this is + which prebuilt binaries were
//       │                        left out)
//       ├── tweakable.json, LICENSE, LICENSE.fr   (the Kit's root files)
//       ├── core/               (the core source)
//       └── <starter app dir>/  (the starter app source, starter-app/)
//
// The file list is git's view of the working tree (tracked +
// untracked-not-ignored, as on disk), so node_modules / dist / release /
// .dev-keys never get in. Under core/native/ the PREBUILT BINARIES are left out
// (the node runtimes, toolchains, toolbox + helper executables, hundreds of
// MB): they are not source, and each folder's BUILD.md (kept, with its
// SHA256SUMS where there is one) says how to obtain or rebuild them. The zip is
// deterministic (sorted entries, fixed timestamps), so the same tree always
// yields the same bytes.
//
// Usage (npm script `kit:source`):
//   node tools/kit-packaging/source-snapshot.mjs [--app <dir>] [--out <dir>]
//        (default app = the same starter the Kit builders pick; default out =
//        release/kit)
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { readKitIdentity } from './kit-identity.mjs';
import { arg, defaultStarterApp } from './cli-args.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * the core package dir
 */
const CORE_ROOT = path.resolve(HERE, '..', '..');
/**
 * the Kit root (core/ + the starter app + tweakable.json)
 */
const KIT_ROOT = path.dirname(CORE_ROOT);

// The default starter app folder is defaultStarterApp's pick (cli-args.mjs),
// the same as the Kit builders'.

/**
 * A file under core/native/ is a prebuilt binary when it holds a NUL byte in
 * its first 8 KB (every executable / archive does, no text file does), or when
 * it is a git-LFS pointer (a checkout without git-lfs: the real binary is not
 * even there).
 */
function isPrebuiltBinary(absPath) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const head = Buffer.alloc(8192);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    const bytes = head.subarray(0, n);
    return (
      bytes.includes(0) ||
      bytes.toString('latin1').startsWith('version https://git-lfs.github.com/')
    );
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The files of the snapshot, as `/`-separated paths relative to KIT_ROOT,
 * sorted, plus the excluded ones.
 */
export function listSourceFiles(kitRoot, appDirName) {
  const roots = ['core', appDirName, 'tweakable.json', 'LICENSE', 'LICENSE.fr'].filter((p) =>
    fs.existsSync(path.join(kitRoot, p)),
  );
  const out = execFileSync(
    'git',
    ['-C', kitRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...roots],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const files = [];
  const excluded = [];
  for (const rel of [...new Set(out.split('\0').filter(Boolean))].sort()) {
    const abs = path.join(kitRoot, rel);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue; // tracked but deleted in the working tree
    }
    if (!st.isFile()) continue; // symlinks / submodules are not part of the published source
    if (rel.startsWith('core/native/') && isPrebuiltBinary(abs)) {
      excluded.push({ rel, size: st.size });
      continue;
    }
    files.push(rel);
  }
  return { files, excluded };
}

// --- A minimal deterministic ZIP writer (DEFLATE, no ZIP64: a source tree
//     stays far below 4 GB).

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A fixed DOS timestamp (1 January 2026, 00:00) so identical inputs give
 * identical bytes.
 */
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const FLAG_UTF8 = 0x0800;
const METHOD_DEFLATE = 8;

/**
 * Build a zip from `[{ name, bytes }]` (names `/`-separated). Returns the zip
 * bytes.
 */
export function buildZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, bytes } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = deflateRawSync(bytes, { level: 9 });
    const crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(METHOD_DEFLATE, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBytes, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, 2.0 (so the mode below is honored)
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(FLAG_UTF8, 8);
    cd.writeUInt16LE(METHOD_DEFLATE, 10);
    cd.writeUInt16LE(DOS_TIME, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(bytes.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: a regular rw-r--r-- file
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, eocd]);
}

function readmeText(slug, version, excluded) {
  const lines = [
    `Tweakable Kit "${slug}" version ${version} - public source snapshot`,
    '',
    'This is the source the signed Kit download of this version was built from: the core',
    '(core/) and the starter app shipped with it. Dependencies are not included: they are',
    'pinned in each package-lock.json.',
    '',
    'Left out: the prebuilt binaries under core/native/ (runtimes, toolchains, helpers). They',
    "are not source; each folder's BUILD.md says how to obtain or rebuild them, and a",
    'SHA256SUMS file (in the folder or its prebuilt/) lists the exact files the Kit ships:',
    '',
    ...excluded.map((e) => `  ${e.rel}  (${e.size} bytes)`),
    '',
  ];
  return lines.join('\n');
}

function main() {
  const { slug } = readKitIdentity(CORE_ROOT);
  const version = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;
  const appArg = arg('--app', defaultStarterApp(CORE_ROOT, { orNull: true }));
  if (!appArg) throw new Error(`no starter app (starter-app/) beside ${CORE_ROOT}`);
  const appDir = path.resolve(appArg);
  if (path.dirname(appDir) !== KIT_ROOT) {
    throw new Error(`--app must be a folder beside core/ (got ${appDir})`);
  }
  const outDir = path.resolve(arg('--out', path.join(CORE_ROOT, 'release', 'kit')));

  const { files, excluded } = listSourceFiles(KIT_ROOT, path.basename(appDir));
  const top = `${slug}-${version}-source`;
  const entries = [
    { name: `${top}/SOURCE-README.txt`, bytes: Buffer.from(readmeText(slug, version, excluded)) },
    ...files.map((rel) => ({
      name: `${top}/${rel}`,
      bytes: fs.readFileSync(path.join(KIT_ROOT, rel)),
    })),
  ];
  const zip = buildZip(entries);
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${top}.zip`);
  fs.writeFileSync(outPath, zip);

  console.log('\n[source] built the public source snapshot:');
  console.log(`  file   ${outPath}`);
  console.log(`  files  ${files.length} (${excluded.length} prebuilt binaries left out)`);
  console.log(`  size   ${zip.length} bytes (${(zip.length / 1e6).toFixed(1)} MB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
