// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The export "with the Kit", end to end without Electron (with-kit-export.ts),
// against a fake website: one question before the download, with the signed
// size; a refusal or a failure leaves no bundle; a second export downloads
// nothing and asks nothing; the cache alone serves an export made without the
// network.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import {
  exportWithKit,
  parseWithKitTargets,
  WITH_KIT_TARGETS,
  type WithKitExportDeps,
  type WithKitProgress,
} from '../src/with-kit-export.ts';
import {
  SITE,
  SIGNER,
  RESOLVE,
  download,
  fakeSite,
  file,
  installerBytes,
  json,
  resolveAnswer,
  signedInfo,
  tmp,
} from './kit-installer-fixture.ts';

const LINUX = WITH_KIT_TARGETS[0];
const TEMPLATES = path.join(import.meta.dirname, '..', 'assets', 'with-kit');

/**
 * An export's surroundings: a fake app file, an output folder, a cache, and
 * the callbacks recording what they were asked.
 */
function setup(t: Parameters<typeof tmp>[0], fetchImpl: typeof fetch, answer = true) {
  const dir = tmp(t);
  const appFile = path.join(dir, 'exported.app');
  fs.writeFileSync(appFile, 'the exported app');
  const asked: { os: string; version: string; size: number }[][] = [];
  const steps: string[] = [];
  const deps: WithKitExportDeps = {
    kitSlug: 'tweakable-desktop',
    kitName: 'Tweakable Desktop',
    major: 1,
    installer: { site: SITE, fetchImpl, cacheDir: path.join(dir, 'cache'), ring: SIGNER.ring },
    confirmDownload: (downloads) => {
      asked.push(
        downloads.map((d) => ({
          os: d.target.os,
          version: d.info.manifest.version,
          size: d.info.manifest.size,
        })),
      );
      return Promise.resolve(answer);
    },
    onProgress: (p: WithKitProgress) =>
      steps.push(p.step === 'downloading' ? `downloading ${p.percent}` : p.step),
    templatesDir: TEMPLATES,
  };
  const inp = {
    appName: 'Worm Farm',
    appVersion: '2.1.0',
    appFile,
    outDir: path.join(dir, 'out'),
    targets: [LINUX],
  };
  return { dir, deps, inp, asked, steps };
}

test('the targets the form may send: known ones, each once', () => {
  assert.deepEqual(WITH_KIT_TARGETS, [
    { os: 'linux', arch: 'x64' },
    { os: 'win', arch: 'x64' },
    { os: 'win', arch: 'arm64' },
    { os: 'macos', arch: 'universal' },
  ]);
  assert.deepEqual(parseWithKitTargets([{ os: 'linux', arch: 'x64', extra: 1 }]), [LINUX]);
  assert.deepEqual(
    parseWithKitTargets([
      { os: 'macos', arch: 'universal' },
      { os: 'win', arch: 'arm64' },
      { os: 'win', arch: 'x64' },
      { os: 'linux', arch: 'x64' },
    ]),
    [WITH_KIT_TARGETS[3], WITH_KIT_TARGETS[2], WITH_KIT_TARGETS[1], LINUX],
  );
  for (const bad of [
    undefined,
    null,
    'linux',
    [],
    [{ os: 'linux' }],
    [{ os: 'linux', arch: 'arm64' }],
    [{ os: 'win', arch: 'universal' }],
    [{ os: 'macos', arch: 'arm64' }],
    [LINUX, LINUX],
    [null],
  ]) {
    assert.equal(parseWithKitTargets(bad), null, JSON.stringify(bad));
  }
});

test('asks once with the signed size, downloads, composes; then reuses the cache', async (t) => {
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2');
  const site = fakeSite({
    [RESOLVE]: () => json(resolveAnswer(info)),
    [download('1.3.2')]: () => file(bytes),
  });
  const { deps, inp, asked, steps } = setup(t, site.fetch);

  const first = await exportWithKit(inp, deps);
  const bundle = path.join(
    inp.outDir,
    'worm-farm-2.1.0-with-tweakable-desktop-1.3.2-linux-x64.tar.gz',
  );
  assert.deepEqual(first, { ok: true, files: [bundle] });
  assert.deepEqual(asked, [[{ os: 'linux', version: '1.3.2', size: bytes.length }]]);
  assert.equal(steps[0], 'asking');
  assert.equal(steps[1], 'downloading 0');
  assert.equal(steps.at(-1), 'composing');
  const members: string[] = [];
  tar.list({ file: bundle, sync: true, onReadEntry: (e) => members.push(path.basename(e.path)) });
  assert.deepEqual(members, [
    'install.sh',
    'README.txt',
    'tweakable-desktop-1.3.2-linux-x64.tar.gz',
    'tweakable-desktop-1.3.2-linux-x64.tar.gz.tweakable-sig.json',
    'worm-farm-2.1.0.tweakable-desktop',
  ]);

  // Again: the website is asked which installer, nothing is downloaded, and
  // there is no question.
  site.asked.length = 0;
  const again = await exportWithKit(inp, deps);
  assert.deepEqual(again, { ok: true, files: [bundle] });
  assert.deepEqual(site.asked, [SITE + RESOLVE]);
  assert.equal(asked.length, 1);
});

test('declined: nothing downloaded, no bundle', async (t) => {
  const bytes = installerBytes();
  const site = fakeSite({ [RESOLVE]: () => json(resolveAnswer(signedInfo(bytes, '1.3.2'))) });
  const { deps, inp } = setup(t, site.fetch, false);
  assert.deepEqual(await exportWithKit(inp, deps), { ok: false, cancelled: true });
  assert.deepEqual(site.asked, [SITE + RESOLVE]);
  assert.equal(fs.existsSync(inp.outDir), false);
  assert.equal(fs.existsSync(deps.installer.cacheDir), false);
});

test('a failure names the system and the reason, and leaves no bundle', async (t) => {
  // The website has no installer for this system.
  const none = setup(t, fakeSite({}).fetch);
  const missing = await exportWithKit(none.inp, none.deps);
  assert.ok(!missing.ok && !missing.cancelled);
  assert.deepEqual(missing.target, LINUX);
  assert.equal(missing.failure.reason, 'not-found');

  // The download gives other bytes than the signed ones.
  const bytes = installerBytes();
  const other = installerBytes();
  const site = fakeSite({
    [RESOLVE]: () => json(resolveAnswer(signedInfo(bytes, '1.3.2'))),
    [download('1.3.2')]: () => file(other),
  });
  const bad = setup(t, site.fetch);
  const refused = await exportWithKit(bad.inp, bad.deps);
  assert.ok(!refused.ok && !refused.cancelled);
  assert.equal(refused.failure.reason, 'wrong-bytes');
  assert.equal(fs.existsSync(bad.inp.outDir), false);
});

test('a bundle that cannot be composed takes the ones written before it away', async (t) => {
  const bytes = installerBytes();
  const site = fakeSite({
    [RESOLVE]: () => json(resolveAnswer(signedInfo(bytes, '1.3.2'))),
    [download('1.3.2')]: () => file(bytes),
  });
  const { deps, inp } = setup(t, site.fetch);
  // Two bundles; the second one fails as it starts (after the first is
  // written).
  let composing = 0;
  deps.onProgress = (p) => {
    if (p.step === 'composing' && ++composing === 2) throw new Error('disk full');
  };
  await assert.rejects(exportWithKit({ ...inp, targets: [LINUX, LINUX] }, deps), /disk full/);
  assert.equal(composing, 2);
  assert.deepEqual(fs.readdirSync(inp.outDir), []);
});

test('without the network: the cache serves the export, else it fails as "network"', async (t) => {
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2');
  const site = fakeSite({
    [RESOLVE]: () => json(resolveAnswer(info)),
    [download('1.3.2')]: () => file(bytes),
  });
  const { deps, inp, asked } = setup(t, site.fetch);
  assert.ok((await exportWithKit(inp, deps)).ok);

  const offline = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
  const offlineDeps = { ...deps, installer: { ...deps.installer, fetchImpl: offline } };
  fs.rmSync(inp.outDir, { recursive: true });
  const served = await exportWithKit(inp, offlineDeps);
  assert.ok(served.ok);
  assert.equal(fs.existsSync(served.files[0]), true);
  assert.equal(asked.length, 1, 'no second question');

  // An empty cache and no network: nothing to bundle.
  fs.rmSync(deps.installer.cacheDir, { recursive: true });
  const failed = await exportWithKit(inp, offlineDeps);
  assert.ok(!failed.ok && !failed.cancelled);
  assert.equal(failed.failure.reason, 'network');
});
