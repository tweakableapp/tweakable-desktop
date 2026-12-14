// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Getting the Kit's installer for an export "with the Kit"
// (kit-installer-fetch.ts), against a fake website: the answer's signature
// checked before any download, an installer of another major or another system
// refused, the downloaded bytes held to the signed size + hash, nothing kept
// from a bad download, the cache reused (no second download), one version kept
// per system, and the cache alone serving an export made without the network.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  askKitInstaller,
  cachedKitInstaller,
  fetchKitInstaller,
  kitInstallerExtension,
  kitInstallerFileName,
  newestCachedKitInstaller,
  type KitInstallerInfo,
} from '../src/kit-installer-fetch.ts';
import type { KitSigningPublicKey } from '../src/signing-manifest.ts';
import {
  SITE,
  TARGET,
  testKey,
  SIGNER,
  installerBytes,
  signedInfo,
  resolveAnswer,
  fakeSite,
  RESOLVE,
  download,
  json,
  file,
  never,
  tmp,
} from './kit-installer-fixture.ts';

test('the installer names: the extension per system, the file as the website names it', () => {
  assert.equal(kitInstallerExtension('linux'), 'tar.gz');
  assert.equal(kitInstallerExtension('win'), 'exe');
  assert.equal(kitInstallerExtension('macos'), 'dmg');
  const win = signedInfo(installerBytes(10), '1.3.2', { ...TARGET, os: 'win', arch: 'arm64' });
  assert.equal(kitInstallerFileName(win.manifest), 'tweakable-desktop-1.3.2-win-arm64.exe');
});

test('ask: the signed answer of the major asked for', async () => {
  const info = signedInfo(installerBytes(), '1.3.2');
  const site = fakeSite({ [RESOLVE]: () => json(resolveAnswer(info)) });
  const got = await askKitInstaller(TARGET, {
    site: SITE,
    fetchImpl: site.fetch,
    ring: SIGNER.ring,
  });
  assert.deepEqual(got, info);
  assert.deepEqual(site.asked, [SITE + RESOLVE]);
});

test('ask: an answer the key ring did not sign is refused', async () => {
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2');
  const refused = async (
    answer: Record<string, unknown>,
    ring: KitSigningPublicKey[] | 'the core ring' = SIGNER.ring,
  ) => {
    const site = fakeSite({ [RESOLVE]: () => json(answer) });
    const got = await askKitInstaller(TARGET, {
      site: SITE,
      fetchImpl: site.fetch,
      ring: ring === 'the core ring' ? undefined : ring,
    });
    assert.equal('ok' in got && got.reason, 'not-signed', JSON.stringify(got));
  };
  const answer = resolveAnswer(info);
  // Another size, hash or version than the signed one.
  await refused({ ...answer, size_bytes: bytes.length + 1 });
  await refused({ ...answer, sha256: 'a'.repeat(64) });
  await refused({ ...answer, version: '1.3.3' });
  // No signature; a key the ring does not hold (the core's own ring here).
  await refused({ ...answer, signature: null });
  await refused(answer, 'the core ring');
  await refused(resolveAnswer(signedInfo(bytes, '1.3.2', TARGET, testKey('other-key'))));
  // Signed, but for another processor / system / Kit: the core rebuilds the
  // manifest from what it asked for, whatever the answer claims.
  await refused(resolveAnswer(signedInfo(bytes, '1.3.2', { ...TARGET, arch: 'arm64' })));
  await refused({
    ...resolveAnswer(signedInfo(bytes, '1.3.2', { ...TARGET, os: 'win' })),
    os: 'linux',
  });
  await refused(resolveAnswer(signedInfo(bytes, '1.3.2', { ...TARGET, slug: 'other-kit' })));
});

test('ask: an installer of another major is refused, signed or not', async () => {
  const info = signedInfo(installerBytes(), '2.0.0');
  const site = fakeSite({ [RESOLVE]: () => json(resolveAnswer(info)) });
  const got = await askKitInstaller(TARGET, {
    site: SITE,
    fetchImpl: site.fetch,
    ring: SIGNER.ring,
  });
  assert.equal('ok' in got && got.reason, 'wrong-major');
});

test('ask: no such installer, a failing website, an answer of another shape', async () => {
  const ask = (fetchImpl: typeof fetch, target = TARGET) =>
    askKitInstaller(target, { site: SITE, fetchImpl, ring: SIGNER.ring });
  const reason = (got: Awaited<ReturnType<typeof ask>>) => ('ok' in got ? got.reason : 'ok');

  assert.equal(reason(await ask(fakeSite({}).fetch)), 'not-found');
  const broken = fakeSite({ [RESOLVE]: () => new Response('oops', { status: 500 }) });
  assert.equal(reason(await ask(broken.fetch)), 'network');
  const offline = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
  assert.equal(reason(await ask(offline)), 'network');

  const info = signedInfo(installerBytes(), '1.3.2');
  for (const body of [
    'not json',
    '[]',
    'null',
    JSON.stringify({ ...resolveAnswer(info), version: '1.3' }),
    JSON.stringify({ ...resolveAnswer(info), version: '../1.3.2' }),
    JSON.stringify({ ...resolveAnswer(info), sha256: 'XYZ' }),
    JSON.stringify({ ...resolveAnswer(info), size_bytes: 0 }),
    JSON.stringify({ ...resolveAnswer(info), size_bytes: '12' }),
    JSON.stringify({ ...resolveAnswer(info), size_bytes: 3 * 1024 * 1024 * 1024 }),
  ]) {
    const site = fakeSite({ [RESOLVE]: () => new Response(body) });
    assert.equal(reason(await ask(site.fetch)), 'bad-answer', body.slice(0, 60));
  }

  // A name that could leave the folder or the address is never asked for.
  assert.equal(reason(await ask(never, { ...TARGET, slug: '../x' })), 'bad-answer');
  assert.equal(reason(await ask(never, { ...TARGET, arch: 'x64&version=9' })), 'bad-answer');
});

test('fetch: downloads the signed file into the cache, then reuses it', async (t) => {
  const cacheDir = path.join(tmp(t), 'cache');
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2');
  const site = fakeSite({ [download('1.3.2')]: () => file(bytes) });
  const lines: string[] = [];
  const got = await fetchKitInstaller(info, {
    site: SITE,
    fetchImpl: site.fetch,
    cacheDir,
    onOutput: (text) => lines.push(text),
  });
  const expected = path.join(cacheDir, 'tweakable-desktop-1.3.2-linux-x64.tar.gz');
  assert.deepEqual(got, { ok: true, file: expected, fromCache: false });
  assert.deepEqual(fs.readFileSync(expected), bytes);
  assert.deepEqual(site.asked, [SITE + download('1.3.2')]);
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), [
    'tweakable-desktop-1.3.2-linux-x64.tar.gz',
    'tweakable-desktop-1.3.2-linux-x64.tar.gz.tweakable-sig.json',
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${expected}.tweakable-sig.json`, 'utf8')), info);

  // The second export downloads nothing.
  const again = await fetchKitInstaller(info, { site: SITE, fetchImpl: never, cacheDir });
  assert.deepEqual(again, { ok: true, file: expected, fromCache: true });
});

test('fetch: bytes that are not the signed ones are never kept', async (t) => {
  const cacheDir = tmp(t);
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2');
  const tampered = Buffer.from(bytes);
  tampered[1000] ^= 0xff;
  for (const [served, reason] of [
    [tampered, 'wrong-bytes'],
    [bytes.subarray(0, bytes.length - 1), 'wrong-bytes'],
    // Longer than the signed size: the download is cut short.
    [Buffer.concat([bytes, Buffer.from('x')]), 'network'],
  ] as const) {
    const site = fakeSite({ [download('1.3.2')]: () => file(Buffer.from(served)) });
    const got = await fetchKitInstaller(info, { site: SITE, fetchImpl: site.fetch, cacheDir });
    assert.equal('reason' in got && got.reason, reason, JSON.stringify(got));
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  }
  // The same without an announced length (the size is only known at the end).
  const site = fakeSite({
    [download('1.3.2')]: () => new Response(new Uint8Array(Buffer.concat([bytes, bytes]))),
  });
  const got = await fetchKitInstaller(info, { site: SITE, fetchImpl: site.fetch, cacheDir });
  assert.equal('reason' in got && got.reason, 'network');
  assert.deepEqual(fs.readdirSync(cacheDir), []);

  const down = fakeSite({});
  const missing = await fetchKitInstaller(info, { site: SITE, fetchImpl: down.fetch, cacheDir });
  assert.equal('reason' in missing && missing.reason, 'network');
});

test('fetch: a damaged cache file is dropped and downloaded again', async (t) => {
  const cacheDir = tmp(t);
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2');
  const site = fakeSite({ [download('1.3.2')]: () => file(bytes) });
  const deps = { site: SITE, fetchImpl: site.fetch, cacheDir };
  const first = await fetchKitInstaller(info, deps);
  assert.ok(first.ok);
  const damaged = Buffer.from(bytes);
  damaged[5] ^= 0xff;
  fs.writeFileSync(first.file, damaged);
  assert.equal(await cachedKitInstaller(info, cacheDir), null);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
  const second = await fetchKitInstaller(info, deps);
  assert.deepEqual(second, { ok: true, file: first.file, fromCache: false });
  assert.deepEqual(fs.readFileSync(first.file), bytes);
});

test('fetch: one version is kept per system', async (t) => {
  const cacheDir = tmp(t);
  const older = installerBytes();
  const newer = installerBytes();
  const arm = installerBytes();
  const armTarget = { ...TARGET, arch: 'arm64' };
  const site = fakeSite({
    [download('1.3.2')]: () => file(older),
    [download('1.4.0')]: () => file(newer),
    '/api/kits/tweakable-desktop/download?version=1.3.2&os=linux&arch=arm64': () => file(arm),
  });
  const deps = { site: SITE, fetchImpl: site.fetch, cacheDir };
  assert.ok((await fetchKitInstaller(signedInfo(older, '1.3.2'), deps)).ok);
  assert.ok((await fetchKitInstaller(signedInfo(arm, '1.3.2', armTarget), deps)).ok);
  // A download left half-done, and a file that is not an installer of ours.
  fs.writeFileSync(path.join(cacheDir, 'tweakable-desktop-1.3.9-linux-x64.tar.gz.part'), 'x');
  fs.writeFileSync(path.join(cacheDir, 'notes.txt'), 'mine');
  assert.ok((await fetchKitInstaller(signedInfo(newer, '1.4.0'), deps)).ok);
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), [
    'notes.txt',
    'tweakable-desktop-1.3.2-linux-arm64.tar.gz',
    'tweakable-desktop-1.3.2-linux-arm64.tar.gz.tweakable-sig.json',
    'tweakable-desktop-1.4.0-linux-x64.tar.gz',
    'tweakable-desktop-1.4.0-linux-x64.tar.gz.tweakable-sig.json',
  ]);
});

test('without the network: the newest checked installer of the cache', async (t) => {
  const dir = tmp(t);
  const cacheDir = path.join(dir, 'cache');
  const deps = { cacheDir, ring: SIGNER.ring };
  assert.equal(await newestCachedKitInstaller(TARGET, deps), null);

  // Two versions side by side (as two cores of different ages could leave),
  // one of another processor, one of another major.
  fs.mkdirSync(cacheDir);
  const put = (bytes: Buffer, info: KitInstallerInfo): string => {
    const target = path.join(cacheDir, kitInstallerFileName(info.manifest));
    fs.writeFileSync(target, bytes);
    fs.writeFileSync(`${target}.tweakable-sig.json`, JSON.stringify(info));
    return target;
  };
  const a = installerBytes();
  const b = installerBytes();
  const c = installerBytes();
  put(a, signedInfo(a, '1.3.2'));
  const newest = signedInfo(b, '1.10.0');
  const newestFile = put(b, newest);
  put(c, signedInfo(c, '1.20.0', { ...TARGET, arch: 'arm64' }));
  put(c, signedInfo(c, '2.0.0'));
  fs.writeFileSync(path.join(cacheDir, 'junk.tweakable-sig.json'), 'not json');
  assert.deepEqual(await newestCachedKitInstaller(TARGET, deps), {
    info: newest,
    file: newestFile,
  });

  // A record another key signed is ignored; a damaged file falls back to the
  // next version.
  assert.equal(await newestCachedKitInstaller(TARGET, { cacheDir }), null);
  fs.writeFileSync(newestFile, installerBytes());
  const fallback = await newestCachedKitInstaller(TARGET, deps);
  assert.equal(fallback?.info.manifest.version, '1.3.2');
  assert.equal(fs.existsSync(newestFile), false);
});
