// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Installing Google's Antigravity CLI without npm (antigravity-install.ts): one
// file from Google's bucket, kept only when its SHA-512 matches; the Linux /
// macOS archive unpacked here and accepted only as ONE regular file with the
// binary's name; the Windows download saved as the binary; staged and renamed
// into place, nothing left behind by a failure. The archives are built by hand
// (the shape of Google's own: a ustar header + the data, measured 1.5.25) and
// served by a fake fetch - no real download is run.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import {
  ANTIGRAVITY_MAC_TEAM_ID,
  ANTIGRAVITY_MAX_BINARY_BYTES,
  ANTIGRAVITY_MAX_DOWNLOAD_BYTES,
  ANTIGRAVITY_WIN_SIGNER,
  checkAntigravityMacSigner,
  checkAntigravityWinSigner,
  extractSingleFileTar,
  installAntigravity,
  judgeAntigravityDownload,
  judgeAntigravityWinSignature,
  parseTarHeader,
  unpackAntigravityArchive,
} from '../src/antigravity-install.ts';
import { macDeveloperIdRequirement, macSignerArgs } from '../src/agent-cli.ts';
import {
  ANTIGRAVITY_DOWNLOAD_PREFIX,
  ANTIGRAVITY_PIN,
  ANTIGRAVITY_VERSION,
  antigravityPlatform,
} from '../src/antigravity.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const LINUX = antigravityPlatform('linux', 'x64')!;
const WINDOWS = antigravityPlatform('win32', 'x64')!;

/**
 * A fake Linux "binary": ELF magic + 300 KB of noise.
 */
const BINARY = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), crypto.randomBytes(300_000)]);

/**
 * A fake Windows "binary": MZ + noise.
 */
const EXE = Buffer.concat([Buffer.from([0x4d, 0x5a]), crypto.randomBytes(50_000)]);

const sha512 = (b: Buffer) => crypto.createHash('sha512').update(b).digest('hex');

/**
 * One ustar header block, its checksum filled in.
 */
function tarHeader(name: string, size: number, type = '0', prefix = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000755\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.fill(0x20, 148, 156);
  h.write(type, 156, 'latin1');
  h.write('ustar  \0', 257, 'latin1');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

/**
 * A tar archive of `entries`, closed by its two zero blocks.
 */
function tarOf(entries: { name: string; data: Buffer; type?: string; prefix?: string }[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    parts.push(tarHeader(e.name, e.data.length, e.type, e.prefix), e.data);
    parts.push(Buffer.alloc((512 - (e.data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const ARCHIVE = zlib.gzipSync(tarOf([{ name: 'antigravity', data: BINARY }]));

const LINUX_URL = `${ANTIGRAVITY_DOWNLOAD_PREFIX}9.9.9-1/linux-x64/cli_linux_x64.tar.gz`;
const WINDOWS_URL = `${ANTIGRAVITY_DOWNLOAD_PREFIX}9.9.9-1/windows-x64/cli_windows_x64.exe`;

/**
 * A fetch that serves `routes` (by URL) and records what was asked; anything
 * else is a 404.
 */
function fakeFetch(routes: Record<string, () => Response>) {
  const hits: string[] = [];
  const impl = ((url: string | URL) => {
    hits.push(String(url));
    const route = routes[String(url)];
    return Promise.resolve(route ? route() : new Response('not found', { status: 404 }));
  }) as typeof fetch;
  return { impl, hits };
}

const send = (body: Buffer) => () =>
  new Response(new Uint8Array(body), {
    status: 200,
    headers: { 'content-length': String(body.length) },
  });

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-install-test-'));
}

/**
 * What is left in a folder (the install folder's parent: staging folders show).
 */
const listing = (dir: string) => fs.readdirSync(dir).sort();

async function* chunksOf(buf: Buffer, size: number): AsyncGenerator<Buffer> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}

test('a download passes on its kind of file + its SHA-512', () => {
  const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
  const mz = new Uint8Array([0x4d, 0x5a, 0x00, 0x00]);
  const sum = 'a'.repeat(128);
  assert.equal(judgeAntigravityDownload(LINUX, { head: gzip, sha512: sum }, sum, en), null);
  assert.equal(judgeAntigravityDownload(WINDOWS, { head: mz, sha512: sum }, sum, en), null);
  assert.match(
    judgeAntigravityDownload(LINUX, { head: mz, sha512: sum }, sum, en) ?? '',
    /not a gzip archive/,
  );
  assert.match(
    judgeAntigravityDownload(WINDOWS, { head: gzip, sha512: sum }, sum, en) ?? '',
    /not a Windows executable/,
  );
  assert.match(
    judgeAntigravityDownload(LINUX, { head: gzip, sha512: 'b'.repeat(128) }, sum, en) ?? '',
    /checksum b+ is not the expected a+/,
  );
  assert.ok(ANTIGRAVITY_MAX_DOWNLOAD_BYTES >= 512 * 1024 * 1024);
  assert.ok(ANTIGRAVITY_MAX_BINARY_BYTES >= ANTIGRAVITY_MAX_DOWNLOAD_BYTES);
});

test("tar headers: Google's own shape parses; the end block, a bad checksum, a bad size", () => {
  // As in the 1.5.25 archive: "antigravity", mode 0755, 318768104 bytes.
  const real = tarHeader('antigravity', 318_768_104);
  assert.deepEqual(parseTarHeader(real, en), { name: 'antigravity', size: 318_768_104, type: '0' });
  assert.equal(parseTarHeader(Buffer.alloc(512), en), null, 'an all-zero block ends the archive');
  assert.deepEqual(parseTarHeader(tarHeader('b', 1, '2', 'a'), en), {
    name: 'a/b',
    size: 1,
    type: '2',
  });

  const damaged = Buffer.from(real);
  damaged[0] ^= 1;
  assert.throws(() => parseTarHeader(damaged, en), /wrong checksum/);
  assert.throws(
    () => parseTarHeader(Buffer.from('<html>not a tar</html>'.padEnd(512)), en),
    /tar header/,
  );
  assert.throws(() => parseTarHeader(Buffer.alloc(100), en), /short tar header/);

  // A size that is not plain octal (the base-256 form of very large files).
  const big = tarHeader('antigravity', 1);
  big[124] = 0x80;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : big[i];
  big.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  assert.throws(() => parseTarHeader(big, en), /unreadable size/);
});

test('unpacking: exactly one regular file with the name asked for', async () => {
  const dir = tmp();
  try {
    const archive = path.join(dir, 'a.tar.gz');
    const out = path.join(dir, 'antigravity');
    const unpack = (tar: Buffer, max?: number) => {
      fs.writeFileSync(archive, zlib.gzipSync(tar));
      fs.rmSync(out, { force: true });
      return unpackAntigravityArchive(archive, 'antigravity', out, en, max);
    };

    const got = await unpack(tarOf([{ name: 'antigravity', data: BINARY }]));
    assert.equal(got.size, BINARY.length);
    assert.deepEqual([...got.head], [0x7f, 0x45, 0x4c, 0x46]);
    assert.ok(fs.readFileSync(out).equals(BINARY));

    await unpack(tarOf([{ name: './antigravity', data: BINARY }]));
    assert.ok(fs.readFileSync(out).equals(BINARY), 'a leading ./ is the same file');

    // A size that fills its last block exactly (no padding).
    const exact = Buffer.concat([BINARY, Buffer.alloc(512 - (BINARY.length % 512))]);
    assert.equal((await unpack(tarOf([{ name: 'antigravity', data: exact }]))).size, exact.length);

    const refused: [string, Buffer, RegExp][] = [
      ['another name', tarOf([{ name: 'agy', data: BINARY }]), /"agy".*not the one file/],
      [
        'in a folder',
        tarOf([{ name: 'bin/antigravity', data: BINARY }]),
        /"bin\/antigravity".*not the one file/,
      ],
      [
        'a ustar prefix',
        tarOf([{ name: 'antigravity', data: BINARY, prefix: '..' }]),
        /"\.\.\/antigravity"/,
      ],
      ['a path out', tarOf([{ name: '../antigravity', data: BINARY }]), /not the one file/],
      ['a symlink', tarOf([{ name: 'antigravity', data: Buffer.alloc(0), type: '2' }]), /type 2/],
      ['a hard link', tarOf([{ name: 'antigravity', data: Buffer.alloc(0), type: '1' }]), /type 1/],
      ['a folder', tarOf([{ name: 'antigravity', data: Buffer.alloc(0), type: '5' }]), /type 5/],
      [
        'a pax header first',
        tarOf([
          { name: 'PaxHeader', data: Buffer.from('27 path=somewhere/else\n'), type: 'x' },
          { name: 'antigravity', data: BINARY },
        ]),
        /type x/,
      ],
      [
        'a GNU long name first',
        tarOf([
          { name: '././@LongLink', data: Buffer.from('antigravity\0'), type: 'L' },
          { name: 'antigravity', data: BINARY },
        ]),
        /type L/,
      ],
      [
        'a second entry',
        tarOf([
          { name: 'antigravity', data: BINARY },
          { name: 'install.sh', data: Buffer.from('#!/bin/sh\n') },
        ]),
        /second entry, "install\.sh"/,
      ],
      ['an empty archive', Buffer.alloc(1024), /archive is empty/],
      ['nothing at all', Buffer.alloc(0), /archive is empty/],
      [
        'cut inside the file',
        tarOf([{ name: 'antigravity', data: BINARY }]).subarray(0, 200_000),
        /ends in the middle/,
      ],
      [
        'cut inside the header',
        tarHeader('antigravity', 10).subarray(0, 300),
        /ends in the middle/,
      ],
      ['not a tar', Buffer.from('<html>error</html>'.padEnd(2048)), /tar header/],
    ];
    for (const [what, tar, why] of refused) {
      await assert.rejects(unpack(tar), why, what);
    }

    // Over the size cap: refused from its header, before anything is written.
    const large = Buffer.alloc(1_500_000);
    await assert.rejects(
      unpack(tarOf([{ name: 'antigravity', data: large }]), 1024 * 1024),
      /larger than 1 MB/,
    );
    assert.ok(!fs.existsSync(out));

    fs.writeFileSync(archive, 'not gzip at all');
    await assert.rejects(unpackAntigravityArchive(archive, 'antigravity', out, en), /header|gzip/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unpacking reads across any chunk boundaries', async () => {
  const dir = tmp();
  try {
    const tar = tarOf([{ name: 'antigravity', data: BINARY }]);
    for (const size of [1, 7, 511, 512, 513, 65_536]) {
      const out = path.join(dir, `out-${size}`);
      // 1-byte chunks over the whole file would be slow: a short file there.
      const small =
        size === 1 ? tarOf([{ name: 'antigravity', data: BINARY.subarray(0, 700) }]) : tar;
      const got = await extractSingleFileTar(chunksOf(small, size), 'antigravity', out, 1e9, en);
      assert.equal(got.size, size === 1 ? 700 : BINARY.length, `chunks of ${size}`);
      assert.ok(fs.readFileSync(out).equals(size === 1 ? BINARY.subarray(0, 700) : BINARY));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install (Linux): downloaded, checked, unpacked, executable, staged into place', async () => {
  const root = tmp();
  try {
    const installDir = path.join(root, '9.9.9');
    const { impl, hits } = fakeFetch({ [LINUX_URL]: send(ARCHIVE) });
    const lines: string[] = [];
    const res = await installAntigravity({
      tr: en,
      installDir,
      plat: LINUX,
      version: '9.9.9',
      download: { url: LINUX_URL, sha512: sha512(ARCHIVE) },
      fetchImpl: impl,
      onOutput: (t) => lines.push(t),
    });
    assert.deepEqual(res, { ok: true, binary: path.join(installDir, 'antigravity') });
    assert.deepEqual(hits, [LINUX_URL]);
    assert.ok(fs.readFileSync(res.binary!).equals(BINARY));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(res.binary!).mode & 0o777, 0o755);
    }
    assert.deepEqual(listing(installDir), ['antigravity'], 'the archive is not kept');
    assert.deepEqual(listing(root), ['9.9.9'], 'no staging folder left');
    const said = lines.join('');
    assert.match(said, new RegExp(`Downloading ${LINUX_URL.replace(/[.]/g, '\\.')}`));
    assert.match(said, /checksum verified/);
    assert.match(said, /unpacked \(0 MB\)/);
    assert.doesNotMatch(said, /signature/);

    // Installed already: nothing is fetched again.
    const again = await installAntigravity({
      tr: en,
      installDir,
      plat: LINUX,
      version: '9.9.9',
      download: { url: LINUX_URL, sha512: sha512(ARCHIVE) },
      fetchImpl: impl,
      onOutput: () => {},
    });
    assert.deepEqual(again, res);
    assert.equal(hits.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install (Windows build): the download IS the binary', async () => {
  const root = tmp();
  try {
    const installDir = path.join(root, '9.9.9');
    const { impl } = fakeFetch({ [WINDOWS_URL]: send(EXE) });
    const res = await installAntigravity({
      tr: en,
      installDir,
      plat: WINDOWS,
      version: '9.9.9',
      download: { url: WINDOWS_URL, sha512: sha512(EXE) },
      fetchImpl: impl,
      onOutput: () => {},
      // A fake build: on Windows the real signer check would refuse it.
      checkSigner: null,
    });
    assert.deepEqual(res, { ok: true, binary: path.join(installDir, 'antigravity.exe') });
    assert.ok(fs.readFileSync(res.binary!).equals(EXE));
    assert.deepEqual(listing(installDir), ['antigravity.exe']);
    assert.deepEqual(listing(root), ['9.9.9']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install: the pinned version comes with its own download; another version needs one', async () => {
  const root = tmp();
  try {
    // The pinned URL is asked for (served here with other bytes: refused on
    // its checksum, which proves the pin's SHA-512 is the one required).
    const pin = ANTIGRAVITY_PIN.linux_amd64;
    const { impl, hits } = fakeFetch({ [pin.url]: send(ARCHIVE) });
    const pinned = await installAntigravity({
      tr: en,
      installDir: path.join(root, ANTIGRAVITY_VERSION),
      plat: LINUX,
      version: ANTIGRAVITY_VERSION,
      fetchImpl: impl,
      onOutput: () => {},
    });
    assert.deepEqual(hits, [pin.url]);
    assert.equal(pinned.ok, false);
    assert.ok(pinned.error?.includes(`is not the expected ${pin.sha512}`), pinned.error);

    const other = await installAntigravity({
      tr: en,
      installDir: path.join(root, '9.9.9'),
      plat: LINUX,
      version: '9.9.9',
      fetchImpl: impl,
      onOutput: () => {},
    });
    assert.equal(other.ok, false);
    assert.match(other.error ?? '', /Antigravity 9\.9\.9: no download is known/);
    assert.equal(hits.length, 1, 'nothing fetched');
    assert.deepEqual(listing(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install refuses, and leaves nothing behind', async () => {
  const root = tmp();
  try {
    const installDir = path.join(root, '9.9.9');
    const good = { url: LINUX_URL, sha512: sha512(ARCHIVE) };
    const html = Buffer.from('<html>Service Unavailable</html>');
    const notElf = zlib.gzipSync(
      tarOf([{ name: 'antigravity', data: Buffer.from('#!/bin/sh\n') }]),
    );
    const twoFiles = zlib.gzipSync(
      tarOf([
        { name: 'antigravity', data: BINARY },
        { name: 'extra', data: Buffer.from('x') },
      ]),
    );
    const cases: {
      what: string;
      download: { url: string; sha512: string };
      body?: Buffer;
      status?: number;
      why: RegExp;
      fetched: boolean;
    }[] = [
      {
        what: 'a URL outside the bucket',
        download: { url: 'https://example.com/cli_linux_x64.tar.gz', sha512: good.sha512 },
        why: /is not a Google download/,
        fetched: false,
      },
      {
        what: 'a checksum that is not a SHA-512',
        download: { url: LINUX_URL, sha512: 'abc' },
        why: /not a SHA-512/,
        fetched: false,
      },
      { what: 'an HTTP error', download: good, status: 503, why: /answered 503/, fetched: true },
      {
        what: 'another file than expected',
        download: { url: LINUX_URL, sha512: 'c'.repeat(128) },
        body: ARCHIVE,
        why: /is not the expected c+/,
        fetched: true,
      },
      {
        what: 'an error page',
        download: { url: LINUX_URL, sha512: sha512(html) },
        body: html,
        why: /not a gzip archive/,
        fetched: true,
      },
      {
        what: 'an archive whose file is no executable',
        download: { url: LINUX_URL, sha512: sha512(notElf) },
        body: notElf,
        why: /not an executable for this system/,
        fetched: true,
      },
      {
        what: 'an archive with a second file',
        download: { url: LINUX_URL, sha512: sha512(twoFiles) },
        body: twoFiles,
        why: /could not unpack.*second entry/,
        fetched: true,
      },
    ];
    for (const c of cases) {
      const { impl, hits } = fakeFetch({
        [LINUX_URL]: () =>
          c.status ? new Response('no', { status: c.status }) : send(c.body ?? ARCHIVE)(),
      });
      const res = await installAntigravity({
        tr: en,
        installDir,
        plat: LINUX,
        version: '9.9.9',
        download: c.download,
        fetchImpl: impl,
        onOutput: () => {},
      });
      assert.equal(res.ok, false, c.what);
      assert.match(res.error ?? '', c.why, c.what);
      assert.match(res.error ?? '', /^could not install Antigravity 9\.9\.9: /, c.what);
      assert.equal(hits.length, c.fetched ? 1 : 0, c.what);
      assert.deepEqual(listing(root), [], `${c.what}: nothing left`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install: a download that stalls is dropped', async () => {
  const root = tmp();
  try {
    const { impl } = fakeFetch({
      [LINUX_URL]: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // The first bytes, then nothing more, never closed.
              controller.enqueue(new Uint8Array(ARCHIVE.subarray(0, 1000)));
            },
          }),
          { status: 200 },
        ),
    });
    const res = await installAntigravity({
      tr: en,
      installDir: path.join(root, '9.9.9'),
      plat: LINUX,
      version: '9.9.9',
      download: { url: LINUX_URL, sha512: sha512(ARCHIVE) },
      fetchImpl: impl,
      stallMs: 150,
      onOutput: () => {},
    });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /no data for 0 s/);
    assert.deepEqual(listing(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install: the signer check sees the unpacked binary and can refuse it', async () => {
  const root = tmp();
  try {
    const installDir = path.join(root, '9.9.9');
    const base = {
      installDir,
      plat: LINUX,
      version: '9.9.9',
      download: { url: LINUX_URL, sha512: sha512(ARCHIVE) },
      onOutput: () => {},
    };
    const seen: string[] = [];
    const refused = await installAntigravity({
      tr: en,
      ...base,
      fetchImpl: fakeFetch({ [LINUX_URL]: send(ARCHIVE) }).impl,
      checkSigner: (file) => {
        seen.push(path.basename(file));
        assert.ok(fs.readFileSync(file).equals(BINARY), 'the binary itself, not the archive');
        return Promise.resolve('it is not signed by Google');
      },
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? '', /it is not signed by Google/);
    assert.deepEqual(seen, ['antigravity']);
    assert.deepEqual(listing(root), []);

    const lines: string[] = [];
    const accepted = await installAntigravity({
      tr: en,
      ...base,
      fetchImpl: fakeFetch({ [LINUX_URL]: send(ARCHIVE) }).impl,
      onOutput: (t) => lines.push(t),
      checkSigner: () => Promise.resolve(null),
    });
    assert.equal(accepted.ok, true);
    assert.match(lines.join(''), /signature verified/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the macOS signer: Apple's Developer ID chain + Google's team", () => {
  assert.equal(ANTIGRAVITY_MAC_TEAM_ID, 'EQHXZ8M8AV');
  const requirement = macDeveloperIdRequirement(ANTIGRAVITY_MAC_TEAM_ID);
  assert.match(requirement, /^anchor apple generic and /);
  assert.ok(requirement.includes('certificate 1[field.1.2.840.113635.100.6.2.6] exists'));
  assert.ok(requirement.includes('certificate leaf[field.1.2.840.113635.100.6.1.13] exists'));
  assert.ok(requirement.endsWith('certificate leaf[subject.OU] = "EQHXZ8M8AV"'));
  assert.deepEqual(macSignerArgs('/x/antigravity', ANTIGRAVITY_MAC_TEAM_ID), [
    '--verify',
    '--strict',
    `-R=${requirement}`,
    '/x/antigravity',
  ]);
  // Nothing but a team id goes into the requirement.
  for (const bad of ['', 'eqhxz8m8av', 'EQHXZ8M8A', 'EQHXZ8M8AV" or anchor apple']) {
    assert.throws(() => macDeveloperIdRequirement(bad), /not an Apple team id/, bad);
  }
});

/**
 * With TWEAKABLE_ANTIGRAVITY_BIN set to a real macOS build of Antigravity, it
 * passes the check.
 */
const realMacBinary =
  process.platform === 'darwin' ? (process.env.TWEAKABLE_ANTIGRAVITY_BIN ?? '') : '';

test(
  'checkAntigravityMacSigner (macOS): an unsigned file is refused',
  {
    skip: process.platform !== 'darwin',
  },
  async () => {
    const dir = tmp();
    try {
      const f = path.join(dir, 'antigravity');
      fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
      assert.match(
        (await checkAntigravityMacSigner(f, en)) ?? '',
        /not signed by Google \(Developer ID EQHXZ8M8AV\)/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'checkAntigravityMacSigner (macOS): the real build passes',
  { skip: !realMacBinary },
  async () => {
    assert.equal(await checkAntigravityMacSigner(realMacBinary, en), null);
  },
);

test(
  'install (macOS build on macOS): the signer check is on by default',
  {
    skip: process.platform !== 'darwin',
  },
  async () => {
    const root = tmp();
    try {
      // A Mach-O header, but nobody signed it: checksum and unpacking pass,
      // the install is refused and leaves nothing.
      const macho = Buffer.concat([
        Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
        crypto.randomBytes(4096),
      ]);
      const archive = zlib.gzipSync(tarOf([{ name: 'antigravity', data: macho }]));
      const url = `${ANTIGRAVITY_DOWNLOAD_PREFIX}9.9.9-1/darwin-arm/cli_mac_arm64.tar.gz`;
      const base = {
        installDir: path.join(root, '9.9.9'),
        plat: antigravityPlatform('darwin', 'arm64')!,
        version: '9.9.9',
        download: { url, sha512: sha512(archive) },
        onOutput: () => {},
      };
      const refused = await installAntigravity({
        tr: en,
        ...base,
        fetchImpl: fakeFetch({ [url]: send(archive) }).impl,
      });
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? '', /not signed by Google \(Developer ID EQHXZ8M8AV\)/);
      assert.deepEqual(listing(root), []);
      // `null` turns the check off (a test's own fake build).
      const accepted = await installAntigravity({
        tr: en,
        ...base,
        fetchImpl: fakeFetch({ [url]: send(archive) }).impl,
        checkSigner: null,
      });
      assert.equal(accepted.ok, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("install: another process's install of the same version is kept", async () => {
  const root = tmp();
  try {
    const installDir = path.join(root, '9.9.9');
    const theirs = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('theirs')]);
    const res = await installAntigravity({
      tr: en,
      installDir,
      plat: LINUX,
      version: '9.9.9',
      download: { url: LINUX_URL, sha512: sha512(ARCHIVE) },
      fetchImpl: fakeFetch({ [LINUX_URL]: send(ARCHIVE) }).impl,
      onOutput: () => {},
      // While ours was being checked, another core process finished its own.
      checkSigner: () => {
        fs.mkdirSync(installDir, { recursive: true });
        fs.writeFileSync(path.join(installDir, 'antigravity'), theirs);
        return Promise.resolve(null);
      },
    });
    assert.deepEqual(res, { ok: true, binary: path.join(installDir, 'antigravity') });
    assert.ok(fs.readFileSync(res.binary!).equals(theirs), 'theirs is kept');
    assert.deepEqual(listing(root), ['9.9.9'], 'our staging folder is gone');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('judgeAntigravityWinSignature: only a Valid signature by Google LLC (CN + O) passes', () => {
  // Measured on the 1.5.25 x64 build.
  const google = 'CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US';
  assert.equal(ANTIGRAVITY_WIN_SIGNER, 'Google LLC');
  assert.equal(judgeAntigravityWinSignature(`Valid\r\n${google}\r\n`, en), null);
  assert.match(
    judgeAntigravityWinSignature('NotSigned\r\n', en) ?? '',
    /signature is not valid \(NotSigned\)/,
  );
  assert.match(
    judgeAntigravityWinSignature(`HashMismatch\r\n${google}\r\n`, en) ?? '',
    /not valid/,
  );
  for (const other of [
    'CN=X Corp., O=X Corp., C=US',
    'CN=Google LLC, O=Other, C=US',
    'CN=Google LLC Evil, O=Google LLC',
    'CN=Google LLC, O=Google LLC, O=Other',
    'CN=Google, O=Google LLC',
  ]) {
    assert.match(
      judgeAntigravityWinSignature(`Valid\r\n${other}\r\n`, en) ?? '',
      /not signed by Google \(Google LLC\)/,
      other,
    );
  }
});

/**
 * With TWEAKABLE_ANTIGRAVITY_BIN set to a real Windows build of Antigravity,
 * it passes the check.
 */
const realWinBinary =
  process.platform === 'win32' ? (process.env.TWEAKABLE_ANTIGRAVITY_BIN ?? '') : '';

test(
  'checkAntigravityWinSigner (Windows): the real build passes',
  { skip: !realWinBinary },
  async () => {
    assert.equal(await checkAntigravityWinSigner(realWinBinary, en), null);
  },
);

test(
  'install (Windows build on Windows): the signer check is on by default',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = tmp();
    try {
      // An MZ header and the right checksum, but nobody signed it: refused,
      // nothing left behind.
      const installDir = path.join(root, '9.9.9');
      const refused = await installAntigravity({
        tr: en,
        installDir,
        plat: WINDOWS,
        version: '9.9.9',
        download: { url: WINDOWS_URL, sha512: sha512(EXE) },
        fetchImpl: fakeFetch({ [WINDOWS_URL]: send(EXE) }).impl,
        onOutput: () => {},
      });
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? '', /signature is not valid/);
      assert.deepEqual(listing(root), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
