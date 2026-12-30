// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Installing Vibe (vibe-install.ts) from two fake release zips shaped like
// Mistral's 3.2.7 ones: only the terminal UI is taken from `vibe-acp`, the
// whole back end from `vibe-app-server`, both programs executable, a no-op
// when installed, and every refusal (a bad checksum, not a zip, another host,
// an unexpected member, a missing program, the wrong kind of executable)
// leaves no install and no staging folder behind.
//==============================================================================

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installVibe,
  judgeVibeDownload,
  vibeDownloadChecksum,
  vibeAppServerPick,
  vibeProgramMagicOk,
} from '../src/vibe-install';
import {
  VIBE_APP_SERVER_DIR,
  VIBE_PIN,
  VIBE_VERSION,
  removeVibeTree,
  vibeDownloadUrl,
  vibePlatform,
  type VibeArchiveKind,
  type VibeDownload,
} from '../src/vibe';
import { makeZip, type FixtureMember } from './zip-fixture';
import { translator } from '../src/i18n';

const en = translator('en');

const PLAT = vibePlatform('linux', 'x64')!;
const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60, 1)]);

const acpMembers = (ui: Buffer = ELF): FixtureMember[] => [
  { name: 'vibe-acp', data: ELF, mode: 0o100755 },
  { name: '_internal/' },
  { name: '_internal/vibe/_bin/vibe-rs', data: ui, mode: 0o100755, deflate: true },
  { name: '_internal/libpython3.12.so.1.0', data: 'lib', deflate: true },
];

const serverMembers = (extra: FixtureMember[] = []): FixtureMember[] => [
  { name: 'vibe-app-server', data: ELF, mode: 0o100755 },
  { name: '_internal/' },
  { name: '_internal/libpython3.12.so.1.0', data: 'lib', deflate: true },
  { name: '_internal/vibe/core/x.py', data: 'print(1)\n', deflate: true },
  ...extra,
];

function served(
  zips: Record<VibeArchiveKind, Buffer>,
  version = '9.9.9',
  hash: 'sha512' | 'sha256' = 'sha512',
) {
  const downloads = {} as Record<VibeArchiveKind, VibeDownload>;
  const routes: Record<string, Buffer> = {};
  for (const kind of ['acp', 'appServer'] as const) {
    const url = vibeDownloadUrl(version, kind, PLAT.build);
    downloads[kind] = {
      url,
      [hash]: crypto.createHash(hash).update(zips[kind]).digest('hex'),
      size: zips[kind].length,
    };
    routes[url] = zips[kind];
  }
  const hits: string[] = [];
  const fetchImpl = ((url: string | URL) => {
    hits.push(String(url));
    const body = routes[String(url)];
    return Promise.resolve(
      body
        ? new Response(new Uint8Array(body), {
            status: 200,
            headers: { 'content-length': String(body.length) },
          })
        : new Response('not found', { status: 404 }),
    );
  }) as typeof fetch;
  return { downloads, fetchImpl, hits };
}

/**
 * The temp folders this file made, removed once its tests are done.
 */
const made: string[] = [];
after(() => {
  for (const dir of made) removeVibeTree(dir);
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-install-test-'));
  made.push(dir);
  return dir;
}

test('judgeVibeDownload + vibeProgramMagicOk: a zip with the right hash, the right executables', () => {
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  assert.equal(judgeVibeDownload({ head: zip, digest: 'a' }, 'a', en), null);
  assert.match(judgeVibeDownload({ head: zip, digest: 'a' }, 'b', en) ?? '', /checksum/);
  assert.equal(judgeVibeDownload({ head: ELF, digest: 'a' }, 'a', en), 'not a zip archive');
  assert.equal(vibeProgramMagicOk(PLAT, ELF), true);
  assert.equal(vibeProgramMagicOk(PLAT, Buffer.from('MZ\0\0')), false);
  assert.equal(vibeProgramMagicOk(vibePlatform('win32', 'x64')!, Buffer.from('MZ\0\0')), true);
  const mac = vibePlatform('darwin', 'arm64')!;
  assert.equal(vibeProgramMagicOk(mac, Buffer.from([0xcf, 0xfa, 0xed, 0xfe])), true);
  assert.equal(vibeProgramMagicOk(mac, ELF), false);
});

test('vibeDownloadChecksum: the SHA-512 when there is one, else the SHA-256', () => {
  const url = vibeDownloadUrl('9.9.9', 'acp', PLAT.build);
  const a512 = 'a'.repeat(128);
  const b256 = 'b'.repeat(64);
  assert.deepEqual(vibeDownloadChecksum({ url, size: 1, sha512: a512 }), {
    hash: 'sha512',
    hex: a512,
  });
  assert.deepEqual(vibeDownloadChecksum({ url, size: 1, sha256: b256 }), {
    hash: 'sha256',
    hex: b256,
  });
  assert.deepEqual(
    vibeDownloadChecksum({ url, size: 1, sha512: a512, sha256: b256 })?.hash,
    'sha512',
  );

  // A malformed SHA-512 never falls back to the SHA-256 beside it.
  assert.equal(vibeDownloadChecksum({ url, size: 1, sha512: 'abc', sha256: b256 }), null);
  assert.equal(vibeDownloadChecksum({ url, size: 1, sha256: 'B'.repeat(64) }), null);
  assert.equal(vibeDownloadChecksum({ url, size: 1 }), null);
});

test('vibeAppServerPick: its program + _internal only', () => {
  const pick = vibeAppServerPick(PLAT, en);
  const m = (name: string, kind: 'file' | 'dir' | 'link' = 'file') =>
    ({ name, kind }) as Parameters<typeof pick>[0];
  assert.equal(pick(m('vibe-app-server')), 'vibe-app-server');
  assert.equal(pick(m('_internal/', 'dir')), '_internal');
  assert.equal(pick(m('_internal/a/b.so')), '_internal/a/b.so');
  assert.throws(() => pick(m('README.txt')), /unexpected/);
  assert.throws(() => pick(m('vibe-app-server', 'link')), /unexpected/);
});

test('installs the UI + the back end, executable, then is a no-op', async () => {
  const dir = tmp();
  const installDir = path.join(dir, 'tools', 'vibe', '9.9.9');
  const s = served({ acp: makeZip(acpMembers()), appServer: makeZip(serverMembers()) });
  const lines: string[] = [];
  const r = await installVibe({
    tr: en,
    installDir,
    plat: PLAT,
    version: '9.9.9',
    downloads: s.downloads,
    fetchImpl: s.fetchImpl,
    onOutput: (t) => lines.push(t),
  });
  assert.deepEqual(r, { ok: true, binary: path.join(installDir, 'vibe-rs') });
  assert.deepEqual(fs.readdirSync(installDir).sort(), [VIBE_APP_SERVER_DIR, 'vibe-rs']);
  assert.deepEqual(fs.readdirSync(path.join(installDir, VIBE_APP_SERVER_DIR)).sort(), [
    '_internal',
    'vibe-app-server',
  ]);
  assert.ok(fs.readFileSync(path.join(installDir, 'vibe-rs')).equals(ELF));
  for (const p of ['vibe-rs', `${VIBE_APP_SERVER_DIR}/vibe-app-server`]) {
    // (Windows keeps no exec bits.)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(installDir, p)).mode & 0o777, 0o755, p);
    }
  }
  assert.equal(
    fs.readFileSync(path.join(installDir, VIBE_APP_SERVER_DIR, '_internal/vibe/core/x.py'), 'utf8'),
    'print(1)\n',
  );
  assert.deepEqual(fs.readdirSync(path.dirname(installDir)), ['9.9.9'], 'no staging left');
  assert.ok(lines.join('').includes('checksum verified'));
  assert.equal(s.hits.length, 2);
  const again = await installVibe({
    tr: en,
    installDir,
    plat: PLAT,
    version: '9.9.9',
    downloads: s.downloads,
    fetchImpl: s.fetchImpl,
    onOutput: () => {},
  });
  assert.equal(again.ok, true);
  assert.equal(s.hits.length, 2, 'no download for an installed version');
});

test("a channel version's downloads are checked against their SHA-256", async () => {
  const dir = tmp();
  const installDir = path.join(dir, 'tools', 'vibe', '9.9.9');
  const zips = { acp: makeZip(acpMembers()), appServer: makeZip(serverMembers()) };
  const s = served(zips, '9.9.9', 'sha256');
  const lines: string[] = [];
  const r = await installVibe({
    tr: en,
    installDir,
    plat: PLAT,
    version: '9.9.9',
    downloads: s.downloads,
    fetchImpl: s.fetchImpl,
    onOutput: (t) => lines.push(t),
  });
  assert.equal(r.ok, true, r.error);
  assert.ok(lines.join('').includes('checksum verified'));

  const bad = served(zips, '9.9.9', 'sha256');
  bad.downloads.appServer.sha256 = 'f'.repeat(64);
  const refused = await installVibe({
    tr: en,
    installDir: path.join(dir, 'tools', 'vibe-bad', '9.9.9'),
    plat: PLAT,
    version: '9.9.9',
    downloads: bad.downloads,
    fetchImpl: bad.fetchImpl,
    onOutput: () => {},
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /checksum/);
  assert.equal(fs.existsSync(path.join(dir, 'tools', 'vibe-bad', '9.9.9')), false);
});

test('the pinned version with no downloads given is fetched from the pin', async () => {
  const dir = tmp();
  const installDir = path.join(dir, 'tools', 'vibe', VIBE_VERSION);
  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  const hits: string[] = [];
  const r = await installVibe({
    tr: en,
    installDir,
    plat: PLAT,
    version: VIBE_VERSION,
    onOutput: () => {},
    fetchImpl: ((url: string | URL) => {
      hits.push(String(url));
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch,
  });

  // The first archive's 404 stops the install before the second one.
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /answered 404/);
  assert.deepEqual(hits, [VIBE_PIN[PLAT.build].acp.url]);
  assert.deepEqual(fs.readdirSync(path.dirname(installDir)), [], 'nothing left');
});

test('a version other than the pin, with no downloads given, is refused', async () => {
  const dir = tmp();
  const r = await installVibe({
    tr: en,
    installDir: path.join(dir, 'x'),
    plat: PLAT,
    version: '0.0.1',
    onOutput: () => {},
    fetchImpl: (() => {
      throw new Error('no fetch');
    }) as never,
  });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /no download is known/);
});

test('refusals leave nothing behind', async () => {
  const good = { acp: makeZip(acpMembers()), appServer: makeZip(serverMembers()) };
  const cases: [RegExp, (s: ReturnType<typeof served>) => void, Partial<typeof good>?][] = [
    [/checksum/, (s) => (s.downloads.appServer.sha512 = 'f'.repeat(128))],
    [/not a Mistral download/, (s) => (s.downloads.acp.url = 'https://example.com/vibe.zip')],
    [/not a SHA-512 or a SHA-256/, (s) => (s.downloads.acp.sha512 = 'abc')],
    [/not a SHA-512 or a SHA-256/, (s) => delete s.downloads.acp.sha512],
    [
      /answered 404/,
      (s) => (s.downloads.appServer.url = vibeDownloadUrl('9.9.8', 'appServer', PLAT.build)),
    ],
    [
      /unexpected "README.txt"/,
      () => {},
      { appServer: makeZip(serverMembers([{ name: 'README.txt', data: 'hi' }])) },
    ],
    [
      /holds no _internal\/vibe\/_bin\/vibe-rs/,
      () => {},
      { acp: makeZip(acpMembers().slice(0, 2)) },
    ],
    [/holds no vibe-app-server/, () => {}, { appServer: makeZip(serverMembers().slice(1)) }],
    [
      /not an executable for this system/,
      () => {},
      { acp: makeZip(acpMembers(Buffer.from('MZ..'))) },
    ],
    [
      /not a zip archive/,
      () => {},
      { acp: Buffer.from('not a zip at all, but long enough to be read') },
    ],
    [
      /is a link|points outside/,
      () => {},
      {
        appServer: makeZip(
          serverMembers([{ name: '_internal/escape', data: '../../../etc', mode: 0o120777 }]),
        ),
      },
    ],
  ];
  for (const [why, tweak, zips] of cases) {
    const dir = tmp();
    const installDir = path.join(dir, 'tools', 'vibe', '9.9.9');
    fs.mkdirSync(path.dirname(installDir), { recursive: true });
    const s = served({ ...good, ...zips });
    tweak(s);
    const r = await installVibe({
      tr: en,
      installDir,
      plat: PLAT,
      version: '9.9.9',
      downloads: s.downloads,
      fetchImpl: s.fetchImpl,
      onOutput: () => {},
    });
    assert.equal(r.ok, false, String(why));
    assert.match(r.error ?? '', why);
    assert.deepEqual(fs.readdirSync(path.dirname(installDir)), [], `${why}: nothing left`);
  }
});
