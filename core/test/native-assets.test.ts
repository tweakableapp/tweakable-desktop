// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The native binaries as release assets (tools/native-assets.mjs): the real
// pins (every SHA256SUMS line has a unique asset name and a host that uses
// it), which host fetches what, and the fetch itself against a local HTTP
// server standing in for GitHub - verified by sha256, a bad download refused
// with nothing left behind, a git-LFS pointer replaced, the toolbox made
// executable - plus `stage` for a new release.
//==============================================================================

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  assetName,
  ensureNativeAssets,
  listNativeAssets,
  parseSums,
  readAssetsConfig,
  stageNativeAssets,
  usedOnHost,
} from '../tools/native-assets.mjs';

const CORE = path.resolve(import.meta.dirname, '..');

function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-native-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A fake core: native/assets.json + the given files pinned in their folder's
 * SHA256SUMS (the files themselves NOT written: they are what is fetched).
 */
function fakeCore(root: string, files: Record<string, Buffer>): void {
  fs.mkdirSync(path.join(root, 'native'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'native', 'assets.json'),
    JSON.stringify({ repo: 'example/native', tag: 'native-test' }),
  );
  const sums = new Map<string, string>();
  for (const [rel, bytes] of Object.entries(files)) {
    const [dir, ...rest] = rel.split('/');
    sums.set(dir, (sums.get(dir) ?? '') + `${sha(bytes)}  ${rest.join('/')}\n`);
  }
  for (const [dir, text] of sums) {
    fs.mkdirSync(path.join(root, 'native', dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'native', dir, 'SHA256SUMS'), text);
  }
}

/**
 * Serve `assets` (asset name -> bytes) under /<tag>/<asset>; returns the base
 * URL and the list of requested paths.
 */
async function serve(
  t: { after: (fn: () => void) => void },
  assets: Record<string, Buffer>,
): Promise<{ base: string; requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(decodeURIComponent(req.url ?? ''));
    const name = decodeURIComponent((req.url ?? '').split('/').pop() ?? '');
    const body = assets[name];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, requests };
}

test('the real pins: unique asset names, each used by a host, a valid release config', () => {
  const entries = listNativeAssets(CORE);
  assert.ok(
    entries.length >= 30,
    `expected the node + toolchain + toolbox pins, got ${entries.length}`,
  );
  const names = new Set(entries.map((e) => e.asset));
  assert.equal(names.size, entries.length, 'asset names must be unique');
  for (const e of entries) {
    assert.match(e.asset, /^[A-Za-z0-9._-]+$/, `${e.asset}: only safe characters`);
    assert.ok(
      ['linux', 'win32', 'darwin'].some((p) => usedOnHost(e.rel, p)),
      `${e.rel}: no host uses it`,
    );
  }
  const config = readAssetsConfig(CORE);
  assert.equal(config.repo, 'tweakableapp/tweakable-desktop-native');
});

test('asset names and the SHA256SUMS parser', () => {
  assert.equal(
    assetName('toolchain/cpython-3.12.14+20260901-x86_64.tar.gz'),
    'toolchain--cpython-3.12.14_20260901-x86_64.tar.gz',
  );
  assert.equal(assetName('toolbox/win-x64/coreutils.exe'), 'toolbox--win-x64--coreutils.exe');
  assert.deepEqual(parseSums(`${'a'.repeat(64)}  x/y\n\nnot a line\n${'b'.repeat(64)} *z\n`), [
    ['x/y', 'a'.repeat(64)],
    ['z', 'b'.repeat(64)],
  ]);
});

test('each host fetches its own OS: node (both arches) + toolbox; the toolchain + headers on Linux', () => {
  const cases: [string, string, boolean][] = [
    ['node/node-linux-x86_64.tar.gz', 'linux', true],
    ['node/node-linux-arm64.tar.gz', 'linux', true],
    ['node/node-v22.23.2-headers.tar.gz', 'linux', true],
    ['node/node-v22.23.2-headers.tar.gz', 'darwin', false],
    ['node/node-win-arm64.tar.gz', 'win32', true],
    ['node/node-win-arm64.tar.gz', 'linux', false],
    ['node/node-darwin-x64.tar.gz', 'darwin', true],
    ['toolchain/zig-x86_64-linux-0.16.0.tar.xz', 'linux', true],
    ['toolchain/zig-x86_64-linux-0.16.0.tar.xz', 'win32', false],
    ['toolbox/win-x64/sed.exe', 'win32', true],
    ['toolbox/win-x64/sed.exe', 'darwin', false],
    ['toolbox/darwin-arm64/grep', 'darwin', true],
    ['toolbox/linux-x86_64/toybox', 'linux', true],
  ];
  for (const [rel, platform, expected] of cases)
    assert.equal(usedOnHost(rel, platform), expected, `${rel} on ${platform}`);
});

test('fetch: verified downloads into place, nothing refetched, a pointer replaced', async (t) => {
  const root = tmpDir(t);
  const node = Buffer.alloc(8192, 1);
  const tool = Buffer.alloc(5000, 2);
  const other = Buffer.alloc(6000, 3);
  fakeCore(root, {
    'node/node-linux-x86_64.tar.gz': node,
    'toolbox/linux-x86_64/toybox': tool,
    'toolbox/win-x64/sed.exe': other,
  });
  const { base, requests } = await serve(t, {
    'node--node-linux-x86_64.tar.gz': node,
    'toolbox--linux-x86_64--toybox': tool,
    'toolbox--win-x64--sed.exe': other,
  });
  const log = () => {};

  const fetched = await ensureNativeAssets({ coreDir: root, platform: 'linux', base, log });
  assert.deepEqual(fetched.map((e) => e.rel).sort(), [
    'node/node-linux-x86_64.tar.gz',
    'toolbox/linux-x86_64/toybox',
  ]);
  assert.ok(
    requests.every((r) => r.startsWith('/native-test/')),
    'the pinned tag',
  );
  const toybox = path.join(root, 'native', 'toolbox', 'linux-x86_64', 'toybox');
  assert.deepEqual(fs.readFileSync(toybox), tool);
  if (process.platform !== 'win32') assert.equal(fs.statSync(toybox).mode & 0o111, 0o111);
  assert.equal(fs.existsSync(path.join(root, 'native', 'toolbox', 'win-x64')), false);

  // In place: nothing fetched again.
  const again = await ensureNativeAssets({ coreDir: root, platform: 'linux', base, log });
  assert.equal(again.length, 0);

  // A leftover git-LFS pointer is not the payload: replaced.
  const tarball = path.join(root, 'native', 'node', 'node-linux-x86_64.tar.gz');
  fs.writeFileSync(tarball, 'version https://git-lfs.github.com/spec/v1\noid sha256:ab\n');
  const pointer = await ensureNativeAssets({ coreDir: root, platform: 'linux', base, log });
  assert.deepEqual(
    pointer.map((e) => e.rel),
    ['node/node-linux-x86_64.tar.gz'],
  );
  assert.deepEqual(fs.readFileSync(tarball), node);

  // --all fetches the other platforms too.
  const all = await ensureNativeAssets({ coreDir: root, all: true, base, log });
  assert.deepEqual(
    all.map((e) => e.rel),
    ['toolbox/win-x64/sed.exe'],
  );
});

test('fetch: a download that does not match its pin is refused, nothing left behind', async (t) => {
  const root = tmpDir(t);
  const good = Buffer.alloc(8192, 7);
  fakeCore(root, { 'node/node-linux-arm64.tar.gz': good });
  const { base } = await serve(t, { 'node--node-linux-arm64.tar.gz': Buffer.alloc(8192, 8) });
  await assert.rejects(
    ensureNativeAssets({ coreDir: root, platform: 'linux', base, log: () => {} }),
    /does not match the pinned/,
  );
  assert.deepEqual(fs.readdirSync(path.join(root, 'native', 'node')), ['SHA256SUMS']);

  // A missing asset: the HTTP status is named.
  const empty = await serve(t, {});
  await assert.rejects(
    ensureNativeAssets({ coreDir: root, platform: 'linux', base: empty.base, log: () => {} }),
    /HTTP 404/,
  );
});

test('stage: every asset under its name + a SHA256SUMS; refused while one is missing', async (t) => {
  const root = tmpDir(t);
  const a = Buffer.alloc(8192, 4);
  const b = Buffer.alloc(9000, 5);
  fakeCore(root, { 'node/node-win-x64.tar.gz': a, 'toolbox/win-x64/grep.exe': b });
  fs.writeFileSync(path.join(root, 'native', 'node', 'node-win-x64.tar.gz'), a);
  const out = path.join(root, 'staged');
  await assert.rejects(stageNativeAssets(root, out), /toolbox\/win-x64\/grep\.exe is missing/);

  fs.mkdirSync(path.join(root, 'native', 'toolbox', 'win-x64'), { recursive: true });
  fs.writeFileSync(path.join(root, 'native', 'toolbox', 'win-x64', 'grep.exe'), b);
  await stageNativeAssets(root, out);
  assert.deepEqual(fs.readdirSync(out).sort(), [
    'SHA256SUMS',
    'node--node-win-x64.tar.gz',
    'toolbox--win-x64--grep.exe',
  ]);
  assert.deepEqual(parseSums(fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8')), [
    ['node--node-win-x64.tar.gz', sha(a)],
    ['toolbox--win-x64--grep.exe', sha(b)],
  ]);
});
