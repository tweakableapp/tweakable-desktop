// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: Export "with the Kit" (Settings > Global > Apps > Export...).
// One file that holds the Kit's own installer AND the app, for a person who
// does not have the Kit.
//
// A throwaway INSTALL of an app, launched on its copy. A stub website
// (TWEAKABLE_DEV_SITE_URL) answers "which installer" with a manifest signed by
// the dev kit signing key - a dev core trusts it - and serves the file. The
// export goes through the assistant's bridge, the two native dialogs stubbed
// (the folder, the question before the download).
//
// Checked: the systems the form may offer; ONE question, stating the signed
// size; the bundle's members (the installer byte for byte, the app as an
// ordinary export); the installer kept in the cache, so a second export asks
// nothing and downloads nothing; an installer the website did not sign is
// never bundled; and the form itself, from its checkbox to the toast.
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import * as tar from 'tar';
import {
  KIT_SLUG,
  stageAppCopy,
  coreLaunchEnv,
  collectOutput,
  connectAppPage,
  assistantPage,
  closeCore,
  freePort,
  killStrays,
  poll,
  visibleWindowCount,
  devKitSigningKey,
  installPaidApp,
  CORE_DIR,
  FLAGS,
} from './core-harness';
import { extractPayload, readPayloadAppJson } from '../../src/install-app';
import { buildKitArtifactManifest, canonicalManifestString } from '../../src/signing-manifest';
import { macBundledAppFile } from '../../src/kit-bundle';
import { readZip } from '../zip-readback';

const APP = 'notes-pro';
const LINUX = { os: 'linux', arch: 'x64' };
const WINDOWS = { os: 'win', arch: 'x64' };
const WINDOWS_ARM = { os: 'win', arch: 'arm64' };
const MACOS = { os: 'macos', arch: 'universal' };

/**
 * The core's major: the installers it asks for are of the same one.
 */
const CORE_MAJOR = Number(
  (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { version: string }
  ).version.split('.')[0],
);

test('an app exported with the Kit: one question, a verified installer, the bundle', async () => {
  test.setTimeout(300_000);
  const signer = devKitSigningKey();
  test.skip(
    !signer,
    'needs the dev kit signing key (.dev-keys/kit-signing.json or TWEAKABLE_DEV_KIT_SIGNING_KEY)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-export-kit-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;

  // ---- The stub website: the Kit's "installer" (any bytes: nothing runs it
  //      here) and its signed description
  const installer = crypto.randomBytes(3 * 1024 * 1024);
  const downloads: string[] = [];
  let signedBy = signer!.privateKey;
  const site = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub');
    if (url.pathname === `/api/kits/${KIT_SLUG}/resolve`) {
      const major = url.searchParams.get('major') ?? '1';
      const manifest = buildKitArtifactManifest({
        slug: KIT_SLUG,
        version: `${major}.50.2`,
        os: url.searchParams.get('os') ?? '',
        arch: url.searchParams.get('arch') ?? '',
        sha256: crypto.createHash('sha256').update(installer).digest('hex'),
        size: installer.length,
      });
      const signature = crypto
        .sign(null, Buffer.from(canonicalManifestString(manifest)), signedBy)
        .toString('base64');
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          version: manifest.version,
          sha256: manifest.sha256,
          size_bytes: manifest.size,
          signature: { keyid: signer!.keyid, algorithm: 'ed25519', signature },
        }),
      );
    } else if (url.pathname === `/api/kits/${KIT_SLUG}/download`) {
      downloads.push(url.search);
      res.setHeader('content-length', String(installer.length));
      res.end(installer);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));

  try {
    const staged = stageAppCopy(home, { debug: true });
    const env = coreLaunchEnv(home, staged, { debugPort: await freePort() });
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    env.TWEAKABLE_DEV_SITE_URL = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const { mainOf } = installPaidApp(home, staged, env, APP, signer!);

    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${mainOf(APP)}`],
      env,
      timeout: 60_000,
    });
    const out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);

    const outDir = path.join(home, 'exports');
    fs.mkdirSync(outDir);
    const { browser, page } = await connectAppPage(Number(env.TWEAKABLE_E2E_DEBUG_PORT), 60_000);
    try {
      await page.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(
        await poll(async () => (await visibleWindowCount(core!)) >= 1, 15_000),
        out.dump(),
      ).toBe(true);
      const a = await assistantPage(core);

      // The Export form's choices.
      const listed = await a.evaluate(() => (window as any).shell.listApps());
      // Each with its name in the user's language (named once, by the core).
      expect(listed.withKitTargets).toEqual([
        { ...LINUX, label: 'Linux' },
        { ...WINDOWS, label: 'Windows' },
        { ...WINDOWS_ARM, label: 'Windows on ARM' },
        { ...MACOS, label: 'macOS' },
      ]);
      expect(listed.kitName).toBeTruthy();

      // The two native dialogs: the folder, and the question (recorded, then
      // answered "Download").
      await core.evaluate(({ dialog }, d) => {
        (globalThis as any).__questions = [];
        (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
        (dialog as any).showMessageBox = async (...args: any[]) => {
          (globalThis as any).__questions.push(args[args.length - 1]);
          return { response: 0 };
        };
      }, outDir);
      const questions = () =>
        core!.evaluate(
          () => (globalThis as any).__questions as { title: string; detail: string }[],
        );
      // What the panel is told while an export runs (the line beside the form).
      await a.evaluate(() => {
        (window as any).__progress = [];
        (window as any).shell.onExportProgress((text: string) =>
          (window as any).__progress.push(text),
        );
      });
      const progress = () => a.evaluate(() => (window as any).__progress as string[]);
      const exportIt = () =>
        a.evaluate(([s, t]) => (window as any).shell.exportApp(s, false, t), [
          APP,
          [LINUX],
        ] as const);

      // ---- The export: one question with the signed size, one download, the
      //      bundle
      const res = await exportIt();
      expect(res, out.dump()).toMatchObject({ ok: true });
      expect(res.paths).toHaveLength(1);
      const bundle = res.paths[0] as string;
      const kitFile = `${KIT_SLUG}-${CORE_MAJOR}.50.2-linux-x64.tar.gz`;
      expect(path.dirname(bundle)).toBe(outDir);
      expect(path.basename(bundle)).toMatch(
        new RegExp(`-with-${KIT_SLUG}-${CORE_MAJOR}\\.50\\.2-linux-x64\\.tar\\.gz$`),
      );
      expect(await questions()).toHaveLength(1);
      expect((await questions())[0].detail).toContain('Linux: 3 MB');
      // Named: without a title, Windows shows the program's own name.
      expect((await questions())[0].title).toMatch(/^Export with /);
      expect(downloads).toEqual([`?version=${CORE_MAJOR}.50.2&os=linux&arch=x64`]);
      // The panel was told where the export was: the search, the download from
      // its start, the writing of the file, then nothing (the line is cleared).
      const told = await progress();
      expect(told[0]).toMatch(/^Looking for .+'s installer\.\.\.$/);
      expect(told).toContainEqual(expect.stringMatching(/^Downloading .+ for Linux\.\.\. 0%$/));
      expect(told.slice(-2)).toEqual(['Writing the file for Linux...', '']);

      const unpacked = path.join(home, 'unpacked');
      fs.mkdirSync(unpacked);
      tar.extract({ file: bundle, cwd: unpacked, sync: true });
      const root = path.join(unpacked, path.basename(bundle, '.tar.gz'));
      expect(fs.readdirSync(root).sort()).toEqual(['README.txt', 'app', 'install.sh', 'kit']);
      expect(fs.readdirSync(path.join(root, 'kit')).sort()).toEqual([
        kitFile,
        `${kitFile}.tweakable-sig.json`,
      ]);
      expect(fs.readFileSync(path.join(root, 'kit', kitFile)).equals(installer)).toBe(true);
      // The app member is an ordinary export, as "The app only" writes it.
      const [appFile] = fs.readdirSync(path.join(root, 'app'));
      const appDir = path.join(home, 'app-member');
      fs.mkdirSync(appDir);
      extractPayload(path.join(root, 'app', appFile), appDir);
      expect(readPayloadAppJson(path.join(appDir, '.tweakable')).origin).toBe('export');
      expect(fs.readFileSync(path.join(root, 'install.sh'), 'utf8')).toContain(
        `app_archive='${appFile}'`,
      );

      // ---- Again: the installer is in the cache - no question, no download
      fs.rmSync(bundle);
      const again = await exportIt();
      expect(again, out.dump()).toMatchObject({ ok: true, paths: [bundle] });
      expect(fs.existsSync(bundle)).toBe(true);
      expect(await questions()).toHaveLength(1);
      expect(downloads).toHaveLength(1);
      expect(fs.readdirSync(path.join(ud, 'kit-installers')).sort()).toEqual([
        kitFile,
        `${kitFile}.tweakable-sig.json`,
      ]);

      // ---- An answer another key signed: refused before any download, nothing
      //      exported (the cache is emptied first: it would serve the export)
      fs.rmSync(path.join(ud, 'kit-installers'), { recursive: true });
      fs.rmSync(bundle);
      signedBy = crypto.generateKeyPairSync('ed25519').privateKey;
      const refused = await exportIt();
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain('could not be verified');
      expect(fs.readdirSync(outDir)).toEqual([]);
      expect(downloads).toHaveLength(1);

      // ---- Systems the form does not offer are refused
      const bad = await a
        .evaluate(
          (s) => (window as any).shell.exportApp(s, false, [{ os: 'linux', arch: 'arm64' }]),
          APP,
        )
        .then(
          () => 'accepted',
          (e: Error) => e.message,
        );
      expect(bad).toContain('Invalid systems');

      // ---- The form itself (Settings > Global > Apps): the choice, the
      //      systems to tick, then the result as a toast: one file per system.
      //      The cache was emptied above, so this one asks (ONE question for
      //      the four systems) and downloads each installer.
      signedBy = signer!.privateKey;
      await a.locator('button.a-icon[aria-label="Settings"]').click();
      await a.locator('.a-set-nav-item', { hasText: /^Global$/ }).click();
      const row = a.locator('.a-app-row.is-current');
      await row.getByRole('button', { name: 'Export...' }).click();
      const linux = row.locator('label', { hasText: /^\s*Linux\s*$/ }).locator('input');
      const windows = row.locator('label', { hasText: /^\s*Windows\s*$/ }).locator('input');
      const windowsArm = row
        .locator('label', { hasText: /^\s*Windows on ARM\s*$/ })
        .locator('input');
      const macos = row.locator('label', { hasText: /^\s*macOS\s*$/ }).locator('input');
      await expect(linux).toHaveCount(0);
      await expect(windows).toHaveCount(0);
      await expect(windowsArm).toHaveCount(0);
      await expect(macos).toHaveCount(0);
      await row
        .locator('label', { hasText: /^\s*Include .+ \(for someone who does not have it\)\s*$/ })
        .locator('input')
        .check();
      await expect(linux).toBeChecked();
      await expect(windows).toBeChecked();
      await expect(windowsArm).toBeChecked();
      await expect(macos).toBeChecked();
      const exportButton = row.getByRole('button', { name: 'Export', exact: true });
      await linux.uncheck();
      await windows.uncheck();
      await windowsArm.uncheck();
      await expect(exportButton).toBeEnabled();
      await macos.uncheck();
      await expect(exportButton).toBeDisabled();
      await linux.check();
      await windows.check();
      await windowsArm.check();
      await macos.check();
      await exportButton.click();
      const toast = a.locator('.a-toast');
      await expect(toast).toHaveAttribute('data-kind', 'ok', { timeout: 30_000 });
      await expect(toast).toContainText('needs nothing else');
      await expect(toast).toContainText(`4 files exported to ${outDir}`);
      expect(fs.existsSync(bundle)).toBe(true);
      expect(await questions()).toHaveLength(2);
      const asked = (await questions())[1].detail;
      expect(asked).toContain('Linux: 3 MB');
      expect(asked).toContain('Windows: 3 MB');
      expect(asked).toContain('Windows on ARM: 3 MB');
      expect(asked).toContain('macOS: 3 MB');
      expect(downloads).toHaveLength(5);
      expect(downloads.slice(1).sort()).toEqual(
        ['linux&arch=x64', 'macos&arch=universal', 'win&arch=arm64', 'win&arch=x64'].map(
          (system) => `?version=${CORE_MAJOR}.50.2&os=${system}`,
        ),
      );

      // A Windows bundle, one per processor: a .zip with the README (it says
      // which Windows it is for), the installer at its top named after the
      // app, and the app in `data` - nothing else.
      const winArchs = ['x64', 'arm64'];
      const winBundles = winArchs.map((arch) =>
        bundle.replace(/-linux-x64\.tar\.gz$/, `-win-${arch}.zip`),
      );
      const macBundle = bundle.replace(/-linux-x64\.tar\.gz$/, '-macos-universal.zip');
      expect(fs.readdirSync(outDir).sort()).toEqual(
        [bundle, ...winBundles, macBundle].map((file) => path.basename(file)).sort(),
      );
      for (const [index, arch] of winArchs.entries()) {
        const zipped = readZip(winBundles[index]);
        expect(zipped.map((entry) => entry.name)).toEqual([
          'README.txt',
          expect.stringMatching(/^Install .+[.]exe$/),
          expect.stringMatching(/^data\/[^/]+$/),
        ]);
        expect(zipped[0].data.toString('utf8')).toContain(`For Windows (${arch})`);
        expect(zipped[1].data.equals(installer)).toBe(true);
      }
      // The macOS bundle, ONE for both processors: the same three members. The
      // disk image is named after the app and the app's file as the image is,
      // which is how the Kit finds it at its first launch (macBundledAppFile).
      const macZipped = readZip(macBundle);
      const macNames = macZipped.map((entry) => entry.name);
      expect(macNames).toEqual([
        'README.txt',
        expect.stringMatching(/^Install .+[.]dmg$/),
        expect.stringMatching(/^data\/[^/]+$/),
      ]);
      expect(macBundledAppFile(path.join(outDir, 'extracted', macNames[1]), KIT_SLUG)).toBe(
        path.join(outDir, 'extracted', macNames[2]),
      );
      expect(macZipped[0].data.toString('utf8')).toContain('For macOS');
      expect(macZipped[0].data.toString('utf8')).toContain(
        `${KIT_SLUG}-${CORE_MAJOR}.50.2-macos-universal.dmg`,
      );
      expect(macZipped[1].data.equals(installer)).toBe(true);
      expect(macZipped[2].data.equals(readZip(winBundles[0])[2].data)).toBe(true);
      // Windows names the app's file as macOS does (one name for both READMEs).
      for (const winBundle of winBundles) expect(readZip(winBundle)[2].name).toBe(macNames[2]);
      // The form closed.
      await expect(row.getByRole('button', { name: 'Export...' })).toBeVisible();
      await expect(row.locator('.a-export-opts')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  } finally {
    if (core) await closeCore(core).catch(() => {});
    killStrays(ud);
    await new Promise((resolve) => site.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
