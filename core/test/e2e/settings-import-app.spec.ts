// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: Settings > Global > Apps > "Import an app..." clicked through to
// its result (shell/src/GlobalSettings.svelte, apps.svelte.ts importFinished,
// apps-actions.ts importAppAction). A file for another Kit and a file that is
// not an app are refused at once, each with its error toast; a person's
// (unsigned) export asks the "from a person" question in front of this window,
// then the REAL receiver (a detached `--install-app --no-launch` child of this
// core) places it: "Installing..." first, then "App installed" when the child
// exits, with the app in the list. (new-app.spec covers the Cancel of that
// question; replace-data / paid-export-import the receiver's own install paths,
// run headless.)
//
// A throwaway INSTALL: the starter (template + main), launched on its `main`
// (`--app-dir`, like a copy launcher).
// The imported file is built by the core's own export writer from a copy of the
// staged starter, renamed.
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  APP_PAYLOAD_EXT,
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
  CORE_DIR,
  KIT_ROOT,
  FLAGS,
} from './core-harness';
import {
  tweakableKitAppTemplateDir,
  tweakableKitAppsRoot,
  tweakableKitRoot,
  tweakableKitUserAppsRoot,
} from '../../src/app-location';
import { buildExportedAppPayload } from '../../src/install-app';
import { licenseAcceptedStorePath, writeLicenseAccepted } from '../../src/license-acceptance';

const KIT_SLUG = (
  JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'tweakable.json'), 'utf8')) as { slug: string }
).slug;
const CORE_MAJOR = Number(
  (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { version: string }
  ).version.split('.')[0],
);

test("Import an app...: refused files say why; a person's export installs through the receiver", async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-import-app-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    const staged = stageAppCopy(home, { debug: true });
    const env = coreLaunchEnv(home, staged, { debugPort: await freePort() });
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    const at = (fn: typeof tweakableKitAppTemplateDir, slug: string) =>
      fn(KIT_SLUG, slug, CORE_MAJOR, process.platform, env, home);

    const starterTemplate = at(tweakableKitAppTemplateDir, 'starter-app');
    const starterMain = path.join(at(tweakableKitUserAppsRoot, 'starter-app'), 'main');
    for (const dir of [starterTemplate, starterMain]) fs.cpSync(staged, dir, { recursive: true });
    const kitTweak = path.join(
      tweakableKitRoot(KIT_SLUG, process.platform, env, home),
      '.tweakable',
    );
    fs.mkdirSync(kitTweak, { recursive: true });
    const kitLicense = path.join(kitTweak, 'LICENSE');
    fs.writeFileSync(kitLicense, 'Test Kit license\n');
    writeLicenseAccepted(licenseAcceptedStorePath(kitTweak), 'starter-app', 'Test Kit license\n');

    // The files to pick: a person's export of "Friend Notes" (unsigned), one
    // for another Kit, one not an app.
    const outDir = path.join(home, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const friendSrc = path.join(home, 'friend-src');
    fs.cpSync(staged, friendSrc, { recursive: true });
    const manifestPath = path.join(friendSrc, 'tweakable.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, slug: 'friend-notes', name: 'Friend Notes' }, null, 2) + '\n',
    );
    const personalId = 'e2e-import-friend';
    const friendFile = path.join(outDir, `friend-notes${APP_PAYLOAD_EXT}`);
    buildExportedAppPayload({
      sourceAppDir: friendSrc,
      licenseSrcPath: kitLicense,
      includeData: false,
      descriptor: {
        slug: 'friend-notes',
        version: String(manifest.version),
        targetKitSlug: KIT_SLUG,
        coreMajor: CORE_MAJOR,
        personalId,
      },
      outPath: friendFile,
    });
    const otherKitFile = path.join(outDir, 'notes.tweakable-other-kit');
    fs.writeFileSync(otherKitFile, 'not read: refused by its name');
    const notAppFile = path.join(outDir, 'notes.txt');
    fs.writeFileSync(notAppFile, 'not an app');

    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${starterMain}`],
      env,
      timeout: 60_000,
    });
    const { sawMarker, dump } = collectOutput(core);
    expect(await sawMarker('[app] window shown', 120_000), dump()).toBe(true);
    const { browser, page } = await connectAppPage(Number(env.TWEAKABLE_E2E_DEBUG_PORT), 60_000);
    const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, env, home);
    try {
      await page.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(await poll(async () => (await visibleWindowCount(core!)) >= 1, 15_000), dump()).toBe(
        true,
      );
      const a = await assistantPage(core);
      await a.locator('button.a-icon[aria-label="Settings"]').click();
      await a.locator('.a-set-nav-item', { hasText: /^Global$/ }).click();
      const importBtn = a.getByRole('button', { name: 'Import an app...' });
      const toast = a.locator('.a-toast');
      // The native picker answers `file`; the "from a person" question is
      // answered "Install" (and recorded).
      const pick = (file: string) =>
        core!.evaluate(({ dialog }, f) => {
          (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
          const titles: string[] = [];
          (globalThis as any).__askedTitles = titles;
          (dialog as any).showMessageBox = async (...args: any[]) => {
            titles.push(String((args.length > 1 ? args[1] : args[0]).title));
            return { response: 1 };
          };
        }, file);

      // ---- Refused at once, by the file's name: another Kit's app, then not
      //      an app at all
      await pick(otherKitFile);
      await importBtn.click({ timeout: 15_000 });
      await expect(toast).toHaveAttribute('data-kind', 'error', { timeout: 15_000 });
      await expect(toast).toContainText('This file is an app for another Kit ("other-kit")');
      await pick(notAppFile);
      await importBtn.click();
      await expect(toast).toContainText(
        `This is not an app file for this Kit. An app file ends with "${APP_PAYLOAD_EXT}".`,
      );
      expect(fs.readdirSync(appsRoot).filter((n) => n.startsWith('local-'))).toHaveLength(0);

      // ---- A person's export: asked here, then installed by the receiver; the
      //      list shows it
      await pick(friendFile);
      await importBtn.click();
      await expect(toast).toHaveAttribute('data-kind', 'info', { timeout: 15_000 });
      await expect(toast).toContainText('Installing... it appears in the list above when ready.');
      expect(await core.evaluate(() => (globalThis as any).__askedTitles)).toEqual([
        'Install an app from a person?',
      ]);
      await expect(toast).toHaveAttribute('data-kind', 'ok', { timeout: 180_000 });
      await expect(toast).toContainText(
        'App installed. Click "Open" in the list above to launch it.',
      );
      await expect(a.locator('.a-app-name', { hasText: 'Friend Notes' })).toBeVisible();
      const slug = `local-${personalId}`;
      const placed = JSON.parse(
        fs.readFileSync(path.join(at(tweakableKitAppTemplateDir, slug), 'tweakable.json'), 'utf8'),
      ) as { name: string };
      expect(placed.name).toBe('Friend Notes');
      expect(
        fs.existsSync(path.join(at(tweakableKitUserAppsRoot, slug), 'main', 'tweakable.json')),
        'its first copy',
      ).toBe(true);
    } finally {
      await browser.close();
    }
  } finally {
    if (core) await closeCore(core);
    killStrays(home);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
