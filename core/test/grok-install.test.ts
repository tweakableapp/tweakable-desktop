// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Installing Grok Build without npm (grok-install.ts) against a local HTTP
// server standing in for x.ai and its storage bucket: the sources tried in
// order (a failing one falls through to the next), both compressed forms
// unpacked, the pinned checksum and the executable check enforced, a stalled
// download dropped, nothing half-installed left behind, and an install another
// core process finished meanwhile kept. Plus the pinned hashes and file magic
// of the real 1.0.97 builds (grok.ts).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import {
  GROK_COMPRESSIONS,
  GROK_MAC_SIGNER_REQUIREMENT,
  GROK_MAC_TEAM_ID,
  GROK_WIN_SIGNER,
  checkGrokMacSigner,
  checkGrokWinSigner,
  grokDownloadSources,
  grokMacSignerArgs,
  installGrok,
  judgeGrokDownload,
  judgeGrokWinSignature,
  parseDistinguishedName,
} from '../src/grok-install.ts';
import {
  GROK_PIN_SHA256,
  GROK_VERSION,
  grokBinaryMagicOk,
  grokPinnedSha256,
  grokPlatform,
  type GrokPlatform,
} from '../src/grok.ts';

const LINUX = grokPlatform('linux', 'x64') as GrokPlatform;

/**
 * A fake Linux "binary": ELF magic + 300 KB of noise.
 */
const BINARY = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), crypto.randomBytes(300_000)]);
const BINARY_SHA = crypto.createHash('sha256').update(BINARY).digest('hex');

type Route = (res: http.ServerResponse) => void;

/**
 * Serve `routes` (by path) on loopback; anything else is a 404. Returns the
 * base URL and the paths requested, in order.
 */
async function serve(routes: Record<string, Route>) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    const route = routes[req.url ?? ''];
    if (route) route(res);
    else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    hits,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const send =
  (body: Buffer): Route =>
  (res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': body.length,
    });
    res.end(body);
  };

const file = (base: string, ext: string) => `/${base}/grok-1.0.97-linux-x86_64.${ext}`;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'grok-install-test-'));
}

test('sources: x.ai then the bucket, .zst then .gz of each', () => {
  assert.deepEqual(GROK_COMPRESSIONS, ['zst', 'gz']);
  assert.deepEqual(grokDownloadSources('1.0.97', LINUX), [
    { url: 'https://x.ai/cli/grok-1.0.97-linux-x86_64.zst', compression: 'zst' },
    { url: 'https://x.ai/cli/grok-1.0.97-linux-x86_64.gz', compression: 'gz' },
    {
      url: 'https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-1.0.97-linux-x86_64.zst',
      compression: 'zst',
    },
    {
      url: 'https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-1.0.97-linux-x86_64.gz',
      compression: 'gz',
    },
  ]);
});

test('the pinned hashes: one per platform, for the pinned version only', () => {
  assert.equal(GROK_VERSION, '1.0.97', 'bump GROK_PIN_SHA256 with the version');
  assert.deepEqual(Object.keys(GROK_PIN_SHA256).sort(), [
    'linux-aarch64',
    'linux-x86_64',
    'macos-aarch64',
    'macos-x86_64',
    'windows-aarch64',
    'windows-x86_64',
  ]);
  for (const sha of Object.values(GROK_PIN_SHA256)) assert.match(sha, /^[0-9a-f]{64}$/);
  assert.equal(
    grokPinnedSha256('1.0.97', LINUX),
    '35a69ef3d4d480e5c4cae199fe07c39eaa9610cf7a6b5227d77a22f4a2b50270',
  );
  assert.equal(
    grokPinnedSha256('1.0.97', grokPlatform('win32', 'arm64') as GrokPlatform),
    GROK_PIN_SHA256['windows-aarch64'],
  );
  assert.equal(grokPinnedSha256('1.0.98', LINUX), null);
});

test('executable check: the magic of the real builds per OS, nothing else', () => {
  const mac = grokPlatform('darwin', 'arm64') as GrokPlatform;
  const win = grokPlatform('win32', 'x64') as GrokPlatform;
  const bytes = (...b: number[]) => Uint8Array.from(b);
  assert.ok(grokBinaryMagicOk(LINUX, bytes(0x7f, 0x45, 0x4c, 0x46)));
  assert.ok(grokBinaryMagicOk(mac, bytes(0xcf, 0xfa, 0xed, 0xfe)));
  assert.ok(grokBinaryMagicOk(mac, bytes(0xca, 0xfe, 0xba, 0xbe)), 'a universal binary');
  assert.ok(grokBinaryMagicOk(win, bytes(0x4d, 0x5a, 0x78, 0x00)));
  assert.equal(grokBinaryMagicOk(LINUX, bytes(0x4d, 0x5a, 0x78, 0x00)), false);
  assert.equal(grokBinaryMagicOk(win, bytes(0x7f, 0x45, 0x4c, 0x46)), false);
  assert.equal(grokBinaryMagicOk(LINUX, Buffer.from('<htm')), false);
  assert.equal(grokBinaryMagicOk(LINUX, bytes(0x7f, 0x45)), false, 'truncated');
  assert.equal(judgeGrokDownload(LINUX, { head: BINARY, sha256: BINARY_SHA }, BINARY_SHA), null);
  assert.equal(judgeGrokDownload(LINUX, { head: BINARY, sha256: BINARY_SHA }, null), null);
  assert.match(
    judgeGrokDownload(LINUX, { head: BINARY, sha256: BINARY_SHA }, 'f'.repeat(64)) ?? '',
    /checksum/,
  );
  assert.match(
    judgeGrokDownload(LINUX, { head: Buffer.from('<html>'), sha256: BINARY_SHA }, null) ?? '',
    /not an executable/,
  );
});

test('install: x.ai down -> the bucket, .zst unpacked, checksum verified, executable, staged', async () => {
  const srv = await serve({ [file('b', 'zst')]: send(zlib.zstdCompressSync(BINARY)) });
  const dir = tmp();
  try {
    const installDir = path.join(dir, 'tools', 'grok', '1.0.97');
    const out: string[] = [];
    const r = await installGrok({
      installDir,
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`, `${srv.base}/b`],
      onOutput: (t) => out.push(t),
    });
    assert.deepEqual(r, { ok: true, binary: path.join(installDir, 'grok') });
    assert.deepEqual(srv.hits, [file('a', 'zst'), file('a', 'gz'), file('b', 'zst')]);
    assert.ok(fs.readFileSync(path.join(installDir, 'grok')).equals(BINARY));
    // (No POSIX modes on Windows: a .exe runs as is.)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(installDir, 'grok')).mode & 0o111, 0o111);
    }
    assert.deepEqual(fs.readdirSync(installDir), ['grok'], 'only the binary');
    assert.deepEqual(fs.readdirSync(path.dirname(installDir)), ['1.0.97'], 'no staging left');
    assert.match(out.join(''), /answered 404[\s\S]*checksum verified/);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: a wrong checksum is refused, the .gz of the same base is tried next', async () => {
  const bad = Buffer.concat([BINARY.subarray(0, 100), Buffer.from('tampered')]);
  const srv = await serve({
    [file('a', 'zst')]: send(zlib.zstdCompressSync(bad)),
    [file('a', 'gz')]: send(zlib.gzipSync(BINARY)),
  });
  const dir = tmp();
  try {
    const installDir = path.join(dir, '1.0.97');
    const r = await installGrok({
      installDir,
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`],
      onOutput: () => {},
    });
    assert.equal(r.ok, true);
    assert.ok(fs.readFileSync(path.join(installDir, 'grok')).equals(BINARY));
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: every source bad (checksum, error page) -> a clear error, nothing left', async () => {
  const page = Buffer.from('<html>Service Unavailable</html>');
  const srv = await serve({
    [file('a', 'zst')]: send(zlib.zstdCompressSync(Buffer.concat([BINARY, Buffer.from('x')]))),
    [file('a', 'gz')]: send(zlib.gzipSync(page)),
  });
  const dir = tmp();
  try {
    const installDir = path.join(dir, '1.0.97');
    const r = await installGrok({
      installDir,
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`],
      onOutput: () => {},
    });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /^could not download Grok 1\.0\.97: /);
    assert.match(r.error ?? '', /\.zst: its checksum [0-9a-f]{64} is not the pinned build's/);
    assert.match(r.error ?? '', /\.gz: not an executable for this system/);
    assert.deepEqual(fs.readdirSync(dir), [], 'no install, no staging');
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: a stalled download is dropped and the next source used', async () => {
  const zst = zlib.zstdCompressSync(BINARY);
  const srv = await serve({
    [file('a', 'zst')]: (res) => {
      res.writeHead(200, { 'content-length': zst.length });
      res.write(zst.subarray(0, 1000));
      // ...and nothing more.
    },
    [file('a', 'gz')]: send(zlib.gzipSync(BINARY)),
  });
  const dir = tmp();
  try {
    const out: string[] = [];
    const r = await installGrok({
      installDir: path.join(dir, '1.0.97'),
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`],
      stallMs: 300,
      onOutput: (t) => out.push(t),
    });
    assert.equal(r.ok, true);
    assert.match(out.join(''), /failed: no data for 0 s/);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: an update-channel version has no checksum to check (its caged test is next)', async () => {
  const srv = await serve({
    '/a/grok-1.0.98-linux-x86_64.zst': send(zlib.zstdCompressSync(BINARY)),
  });
  const dir = tmp();
  try {
    const out: string[] = [];
    const r = await installGrok({
      installDir: path.join(dir, '1.0.98'),
      plat: LINUX,
      version: '1.0.98',
      bases: [`${srv.base}/a`],
      onOutput: (t) => out.push(t),
    });
    assert.equal(r.ok, true);
    assert.match(out.join(''), /no checksum for this version/);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: the pinned version without an explicit hash uses GROK_PIN_SHA256 (a fake build fails it)', async () => {
  const srv = await serve({ [file('a', 'zst')]: send(zlib.zstdCompressSync(BINARY)) });
  const dir = tmp();
  try {
    const r = await installGrok({
      installDir: path.join(dir, '1.0.97'),
      plat: LINUX,
      version: '1.0.97',
      bases: [`${srv.base}/a`],
      onOutput: () => {},
    });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', new RegExp(GROK_PIN_SHA256['linux-x86_64']));
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: already installed = no download; a bad version = no download', async () => {
  const dir = tmp();
  const never = (() => {
    throw new Error('fetched');
  }) as unknown as typeof fetch;
  try {
    const installDir = path.join(dir, '1.0.97');
    fs.mkdirSync(installDir);
    fs.writeFileSync(path.join(installDir, 'grok'), BINARY);
    const r = await installGrok({
      installDir,
      plat: LINUX,
      version: '1.0.97',
      fetchImpl: never,
      onOutput: () => {},
    });
    assert.deepEqual(r, { ok: true, binary: path.join(installDir, 'grok') });
    const bad = await installGrok({
      installDir: path.join(dir, 'x'),
      plat: LINUX,
      version: '../1.0.97',
      fetchImpl: never,
      onOutput: () => {},
    });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? '', /not a Grok version/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: another core process installed the same version meanwhile -> its install is kept', async () => {
  const srv = await serve({ [file('a', 'zst')]: send(zlib.zstdCompressSync(BINARY)) });
  const dir = tmp();
  try {
    const installDir = path.join(dir, '1.0.97');
    const theirs = Buffer.concat([BINARY, Buffer.from('theirs')]);
    // The other process finishes while ours downloads.
    const racing: typeof fetch = async (input, init) => {
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(path.join(installDir, 'grok'), theirs);
      return fetch(input, init);
    };
    const r = await installGrok({
      installDir,
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`],
      fetchImpl: racing,
      onOutput: () => {},
    });
    assert.deepEqual(r, { ok: true, binary: path.join(installDir, 'grok') });
    assert.ok(fs.readFileSync(path.join(installDir, 'grok')).equals(theirs));
    assert.deepEqual(fs.readdirSync(dir), ['1.0.97'], 'our staging removed');
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("macOS signer: Apple Developer ID chain (CA + Application leaf) of xAI's team", () => {
  assert.equal(GROK_MAC_TEAM_ID, '5Y6N3AJ54S');
  assert.match(GROK_MAC_SIGNER_REQUIREMENT, /^anchor apple generic and /);
  assert.ok(GROK_MAC_SIGNER_REQUIREMENT.includes('certificate 1[field.1.2.840.113635.100.6.2.6]'));
  assert.ok(
    GROK_MAC_SIGNER_REQUIREMENT.includes('certificate leaf[field.1.2.840.113635.100.6.1.13]'),
  );
  assert.ok(GROK_MAC_SIGNER_REQUIREMENT.endsWith('certificate leaf[subject.OU] = "5Y6N3AJ54S"'));
  assert.deepEqual(grokMacSignerArgs('/x/grok'), [
    '--verify',
    '--strict',
    `-R=${GROK_MAC_SIGNER_REQUIREMENT}`,
    '/x/grok',
  ]);
});

test('install: the signature check runs on a passed download; a refused one -> the next source', async () => {
  const srv = await serve({
    [file('a', 'zst')]: send(zlib.zstdCompressSync(BINARY)),
    [file('a', 'gz')]: send(zlib.gzipSync(BINARY)),
  });
  const dir = tmp();
  try {
    const installDir = path.join(dir, '1.0.97');
    const checked: string[] = [];
    const out: string[] = [];
    const r = await installGrok({
      installDir,
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`],
      checkSigner: async (f) => {
        checked.push(fs.readFileSync(f).equals(BINARY) ? 'binary' : 'other');
        return checked.length === 1 ? 'it is not signed by xAI' : null;
      },
      onOutput: (t) => out.push(t),
    });
    assert.deepEqual(r, { ok: true, binary: path.join(installDir, 'grok') });
    assert.deepEqual(checked, ['binary', 'binary'], 'the unpacked file, after its checksum');
    assert.deepEqual(srv.hits, [file('a', 'zst'), file('a', 'gz')]);
    assert.match(out.join(''), /failed: it is not signed by xAI[\s\S]*signature verified/);
    // A bad checksum is never handed to the signature check; a refused
    // signature everywhere fails the install.
    checked.length = 0;
    const none = await installGrok({
      installDir: path.join(dir, 'other'),
      plat: LINUX,
      version: '1.0.97',
      sha256: 'f'.repeat(64),
      bases: [`${srv.base}/a`],
      checkSigner: async () => {
        checked.push('called');
        return 'nope';
      },
      onOutput: () => {},
    });
    assert.equal(none.ok, false);
    assert.deepEqual(checked, []);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install: no signature check by default for a non-macOS build', async () => {
  const srv = await serve({ [file('a', 'zst')]: send(zlib.zstdCompressSync(BINARY)) });
  const dir = tmp();
  try {
    const out: string[] = [];
    const r = await installGrok({
      installDir: path.join(dir, '1.0.97'),
      plat: LINUX,
      version: '1.0.97',
      sha256: BINARY_SHA,
      bases: [`${srv.base}/a`],
      onOutput: (t) => out.push(t),
    });
    assert.equal(r.ok, true);
    assert.ok(!out.join('').includes('signature'));
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * With TWEAKABLE_GROK_BIN set to a real macOS Grok build, it passes the check.
 */
const realMacBinary = process.platform === 'darwin' ? (process.env.TWEAKABLE_GROK_BIN ?? '') : '';

test(
  'checkGrokMacSigner (macOS): an unsigned file is refused',
  {
    skip: process.platform !== 'darwin',
  },
  async () => {
    const dir = tmp();
    try {
      const f = path.join(dir, 'grok');
      fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
      assert.match(
        (await checkGrokMacSigner(f)) ?? '',
        /not signed by xAI \(Developer ID 5Y6N3AJ54S\)/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('checkGrokMacSigner (macOS): the real build passes', { skip: !realMacBinary }, async () => {
  assert.equal(await checkGrokMacSigner(realMacBinary), null);
});

test('parseDistinguishedName: attributes, quoted values kept whole, repeats kept', () => {
  const dn = parseDistinguishedName('CN=X Corp., O=X Corp., L=Bastrop, S=Texas, C=US');
  assert.deepEqual(dn.get('CN'), ['X Corp.']);
  assert.deepEqual(dn.get('O'), ['X Corp.']);
  assert.deepEqual(dn.get('C'), ['US']);
  const quoted = parseDistinguishedName('CN="X Corp., O=X Corp.", O=Other');
  assert.deepEqual(quoted.get('CN'), ['X Corp., O=X Corp.']);
  assert.deepEqual(quoted.get('O'), ['Other']);
  assert.deepEqual(parseDistinguishedName('CN=a, cn=b').get('CN'), ['a', 'b']);
});

test('judgeGrokWinSignature: only a Valid signature by X Corp. (CN + O) passes', () => {
  const xai = 'CN=X Corp., O=X Corp., L=Bastrop, S=Texas, C=US';
  assert.equal(GROK_WIN_SIGNER, 'X Corp.');
  assert.equal(judgeGrokWinSignature(`Valid\r\n${xai}\r\n`), null);
  const bom = String.fromCharCode(0xfeff);
  assert.equal(judgeGrokWinSignature(`${bom}Valid\n${xai}`), null, 'a BOM first');
  // Measured answers: an unsigned file, a changed byte.
  assert.match(judgeGrokWinSignature('UnknownError\r\n\r\n') ?? '', /not valid \(UnknownError\)/);
  assert.match(judgeGrokWinSignature(`HashMismatch\r\n${xai}\r\n`) ?? '', /not valid/);
  assert.match(judgeGrokWinSignature('NotSigned\r\n') ?? '', /not valid \(NotSigned\)/);
  assert.match(judgeGrokWinSignature('') ?? '', /not valid \(no answer\)/);
  // Valid, but someone else's signature.
  for (const other of [
    'CN=Other Corp., O=Other Corp., C=US',
    'CN=X Corp., O=Other Corp., C=US',
    'CN=Other, O=X Corp., C=US',
    'CN="X Corp., O=X Corp.", O=Other',
    'CN=X Corp., O=X Corp., O=Other',
    'CN=X Corp. Evil, O=X Corp.',
  ]) {
    assert.match(
      judgeGrokWinSignature(`Valid\r\n${other}\r\n`) ?? '',
      /not signed by xAI \(X Corp\.\)/,
      other,
    );
  }
});

/**
 * With TWEAKABLE_GROK_BIN set to a real Windows Grok build, it passes the
 * check.
 */
const realWinBinary = process.platform === 'win32' ? (process.env.TWEAKABLE_GROK_BIN ?? '') : '';

test(
  'checkGrokWinSigner (Windows): an unsigned file is refused',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tmp();
    try {
      const f = path.join(dir, 'grok.download');
      fs.writeFileSync(f, 'MZ not a real program');
      assert.match((await checkGrokWinSigner(f)) ?? '', /signature is not valid/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('checkGrokWinSigner (Windows): the real build passes', { skip: !realWinBinary }, async () => {
  assert.equal(await checkGrokWinSigner(realWinBinary), null);
});
