// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: "New app" - Settings > Global > Apps > "New app..." starts a
// SECOND, different app from an installed app (as installed, or as it is now
// with its data): its own `local-<id>` app (template named as the user typed,
// first copy, the Kit-license acceptance inherited, its own launcher), opened
// in its own window, while the source is never touched. A new app from a
// marketplace app writes the licensing lineage (record + template pointer).
// Export from an app's row writes a shareable file of the APPROVED version (the
// same export id on every re-export).
// Removing the new app keeps the source intact.
//
// A throwaway INSTALL: the starter (template + main) plus a stand-in
// marketplace app `notes-pro`, launched on the starter's `main` (`--app-dir`,
// like a copy launcher). The first app is made through the real UI, the second
// through the same shell bridge (IPC) the UI calls.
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
  listProcesses,
  poll,
  visibleWindowCount,
  CORE_DIR,
  KIT_ROOT,
  FLAGS,
  installedDataDir,
} from './core-harness';
import {
  tweakableKitAppTemplateDir,
  tweakableKitAppsRoot,
  tweakableKitRoot,
  tweakableKitUserAppsRoot,
} from '../../src/app-location';
import { extractPayload, readPayloadAppJson } from '../../src/install-app';
import {
  licenseAcceptedStorePath,
  readLicenseAccepted,
  writeLicenseAccepted,
} from '../../src/license-acceptance';

const KIT_SLUG = (
  JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'tweakable.json'), 'utf8')) as {
    slug: string;
  }
).slug;
const CORE_MAJOR = Number(
  (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { version: string }
  ).version.split('.')[0],
);

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

test('New app: a second app of its own from the starter, opened; from a marketplace app it keeps a lineage', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-new-app-'));
  const ud = path.join(home, 'ud');
  const newSlugs: string[] = [];
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    const staged = stageAppCopy(home, { debug: true });
    const env = coreLaunchEnv(home, staged, { debugPort: await freePort() });
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    const at = (fn: typeof tweakableKitAppTemplateDir, slug: string) =>
      fn(KIT_SLUG, slug, CORE_MAJOR, process.platform, env, home);

    // The starter (template + main) and a stand-in marketplace app `notes-pro`
    // (no marker: a dev core reads that as free, but New app still records the
    // lineage so a marketplace build judges it like the source).
    const starterTemplate = at(tweakableKitAppTemplateDir, 'starter-app');
    const starterMain = path.join(at(tweakableKitUserAppsRoot, 'starter-app'), 'main');
    for (const dir of [starterTemplate, starterMain]) fs.cpSync(staged, dir, { recursive: true });
    const notesTemplate = at(tweakableKitAppTemplateDir, 'notes-pro');
    fs.cpSync(staged, notesTemplate, { recursive: true });
    fs.cpSync(staged, path.join(at(tweakableKitUserAppsRoot, 'notes-pro'), 'main'), {
      recursive: true,
    });
    const notesManifest = readJson(path.join(notesTemplate, 'tweakable.json'));
    fs.writeFileSync(
      path.join(notesTemplate, 'tweakable.json'),
      JSON.stringify({ ...notesManifest, slug: 'notes-pro', name: 'Notes Pro' }, null, 2) + '\n',
    );
    const starterManifestBefore = fs.readFileSync(
      path.join(starterTemplate, 'tweakable.json'),
      'utf8',
    );
    const sourceMajor = Number(String(notesManifest.version).split('.')[0]);
    // A change already in the starter copy at its first launch: adopted as its
    // first approved version.
    fs.writeFileSync(path.join(starterMain, 'approved-marker.txt'), 'approved\n');

    // The Kit license, already accepted for the starter: a new app inherits
    // that acceptance.
    const kitTweak = path.join(
      tweakableKitRoot(KIT_SLUG, process.platform, env, home),
      '.tweakable',
    );
    fs.mkdirSync(kitTweak, { recursive: true });
    fs.writeFileSync(path.join(kitTweak, 'LICENSE'), 'Test Kit license\n');
    writeLicenseAccepted(licenseAcceptedStorePath(kitTweak), 'starter-app', 'Test Kit license\n');

    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${starterMain}`],
      env,
      timeout: 60_000,
    });
    const { sawMarker, dump } = collectOutput(core);
    expect(await sawMarker('[app] window shown', 120_000), dump()).toBe(true);
    const { browser, page } = await connectAppPage(Number(env.TWEAKABLE_E2E_DEBUG_PORT), 60_000);
    const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, env, home);
    const localApps = () => fs.readdirSync(appsRoot).filter((n) => n.startsWith('local-'));
    try {
      await page.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(await poll(async () => (await visibleWindowCount(core!)) >= 1, 15_000), dump()).toBe(
        true,
      );
      const a = await assistantPage(core);
      await a.locator('button.a-icon[aria-label="Settings"]').click();
      await a.locator('.a-set-nav-item', { hasText: /^Global$/ }).click();

      // ---- From the starter, through the UI ----
      await a.getByRole('button', { name: 'New app...' }).click({ timeout: 15_000 });
      const name = a.getByPlaceholder('Name for the new app');
      // The starter is offered first and preselected.
      await expect(a.locator('select').last()).toHaveValue('starter-app');
      // "As it was installed" is the default starting point; "as it is now" is
      // offered beside it.
      await expect(a.getByRole('radio', { name: /^As it was installed/ })).toBeChecked();
      await expect(a.getByRole('radio', { name: /^As it is now/ })).not.toBeChecked();
      // A name already used by another app is warned about, not refused.
      await name.fill('notes pro');
      await expect(a.locator('.a-warn', { hasText: 'already exists' })).toBeVisible();
      await name.fill('My email client');
      await expect(a.locator('.a-warn', { hasText: 'already exists' })).toHaveCount(0);
      await a.getByRole('button', { name: 'Create and open' }).click();
      await expect(
        a.locator('.a-toast[data-kind="ok"]', { hasText: '"My email client" was created' }),
      ).toBeVisible({
        timeout: 30_000,
      });
      // Its own row in Global > Apps.
      await expect(a.locator('.a-app-name', { hasText: 'My email client' })).toBeVisible();

      expect(localApps()).toHaveLength(1);
      const slug = localApps()[0];
      newSlugs.push(slug);
      const personalId = slug.slice('local-'.length);
      // The list marks it as made with New app (its Remove note differs); the
      // starter is not.
      const listed = (await a.evaluate(() => (window as any).shell.listApps())) as {
        apps: { slug: string; newApp: boolean }[];
      };
      expect(listed.apps.find((r) => r.slug === slug)?.newApp).toBe(true);
      expect(listed.apps.find((r) => r.slug === 'starter-app')?.newApp).toBe(false);
      const template = at(tweakableKitAppTemplateDir, slug);
      const tmpl = readJson(path.join(template, 'tweakable.json'));
      expect(tmpl.name).toBe('My email client');
      expect(tmpl.personalId).toBe(personalId);
      expect(tmpl.licensedFrom).toBeUndefined(); // the starter writes no lineage
      // "As installed": the original only - none of the copy's changes or data.
      expect(fs.existsSync(path.join(template, 'approved-marker.txt'))).toBe(false);
      expect(fs.existsSync(path.join(kitTweak, 'apps', slug, 'lineage.json'))).toBe(false);
      const firstCopy = path.join(at(tweakableKitUserAppsRoot, slug), 'main');
      expect(readJson(path.join(firstCopy, 'tweakable.json')).name).toBe('My email client');
      // The Kit-license acceptance is inherited (no prompt on its first
      // launch).
      expect(readLicenseAccepted(licenseAcceptedStorePath(kitTweak), slug)).toBe(
        readLicenseAccepted(licenseAcceptedStorePath(kitTweak), 'starter-app'),
      );
      // The source is never touched.
      expect(fs.readFileSync(path.join(starterTemplate, 'tweakable.json'), 'utf8')).toBe(
        starterManifestBefore,
      );
      // Its own launcher (Linux: a .desktop entry named after the app,
      // identity-bound to it, with its icon).
      if (process.platform === 'linux') {
        const entry = path.join(
          home,
          'data',
          'applications',
          `tweakable-app-${slug}-${CORE_MAJOR}.desktop`,
        );
        const text = fs.readFileSync(entry, 'utf8');
        expect(text).toMatch(/^Name=My email client$/m);
        expect(text).toContain(`--app=${slug}`);
        const icons = path.join(home, 'data', 'icons', 'hicolor');
        expect(
          ['512x512/apps/', 'scalable/apps/'].some((d) =>
            ['png', 'svg'].some((x) =>
              fs.existsSync(path.join(icons, `${d}tweakable-app-${slug}-${CORE_MAJOR}.${x}`)),
            ),
          ),
        ).toBe(true);
      }
      // Opened: a Core runs for the new app (its own window); the current app
      // keeps running.
      expect(
        await poll(
          async () => listProcesses().some((p) => p.cmd.includes('--app') && p.cmd.includes(slug)),
          20_000,
        ),
      ).toBe(true);
      killStrays(slug);

      // ---- "As it is now": the copy's APPROVED version + its data, never an
      //      unapproved edit
      fs.writeFileSync(path.join(starterMain, 'pending-edit.txt'), 'not approved\n');
      // the running starter's data: in its store, never in its folder
      // (app-data-dir.ts)
      const starterData = installedDataDir(ud, 'starter-app');
      expect(fs.existsSync(path.join(starterData, 'data.db'))).toBe(true);
      expect(fs.existsSync(path.join(starterMain, 'data.db'))).toBe(false);
      const now = (await a.evaluate(() =>
        (window as any).shell.newApp('starter-app', 'Branch of my notes', 'current'),
      )) as { ok: boolean; slug: string };
      expect(now.ok).toBe(true);
      newSlugs.push(now.slug);
      killStrays(now.slug);
      const nowTemplate = at(tweakableKitAppTemplateDir, now.slug);
      const nowCopy = path.join(at(tweakableKitUserAppsRoot, now.slug), 'main');
      expect(readJson(path.join(nowTemplate, 'tweakable.json')).name).toBe('Branch of my notes');
      expect(fs.existsSync(path.join(nowTemplate, 'approved-marker.txt'))).toBe(true);
      expect(fs.existsSync(path.join(nowCopy, 'approved-marker.txt'))).toBe(true);
      expect(fs.existsSync(path.join(nowTemplate, 'pending-edit.txt'))).toBe(false);
      expect(fs.existsSync(path.join(nowCopy, 'pending-edit.txt'))).toBe(false);
      // The data goes into the new app's copy, never into its original. The
      // new app was opened: its first launch takes the data from its folder
      // into its store (app-data-dir.ts) - done or not when it was stopped
      // above, so the data is in the one or the other. The opened Core is a
      // process of its own, with its own user-data folder somewhere under
      // `home` (not `ud`): its store is found by its path's end.
      const storeDb = path.relative(ud, path.join(installedDataDir(ud, now.slug), 'data.db'));
      const nowData = [
        ...(fs.readdirSync(home, { recursive: true }) as string[])
          .filter((file) => file.endsWith(storeDb))
          .map((file) => path.join(home, file)),
        path.join(nowCopy, 'data.db'),
      ].filter((file) => fs.existsSync(file));
      expect(nowData.length).toBeGreaterThan(0);
      expect(fs.statSync(nowData[0]).size).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(nowTemplate, 'data.db'))).toBe(false);
      fs.rmSync(path.join(starterMain, 'pending-edit.txt'));

      // ---- From a marketplace app, through the shell bridge: the licensing
      //      lineage
      const res = (await a.evaluate(() =>
        (window as any).shell.newApp('notes-pro', 'Mail from notes', 'installed'),
      )) as { ok: boolean; slug: string };
      expect(res.ok).toBe(true);
      newSlugs.push(res.slug);
      killStrays(res.slug);
      const lineage = readJson(path.join(kitTweak, 'apps', res.slug, 'lineage.json'));
      expect(lineage).toEqual({ sourceName: 'Notes Pro', marker: null });
      expect(
        readJson(path.join(at(tweakableKitAppTemplateDir, res.slug), 'tweakable.json'))
          .licensedFrom,
      ).toEqual({
        slug: 'notes-pro',
        major: sourceMajor,
      });

      // A bad name or source is refused, and nothing is created.
      const before = localApps().length;
      await expect(
        a.evaluate(() => (window as any).shell.newApp('starter-app', '   ', 'installed')),
      ).rejects.toThrow(/needs a name/);
      await expect(
        a.evaluate(() => (window as any).shell.newApp('no-such-app', 'X', 'current')),
      ).rejects.toThrow(/No installed app/);
      expect(localApps()).toHaveLength(before);

      // ---- Export, from a Global > Apps row (any app; the native save dialog
      //      is stubbed)
      const outDir = path.join(home, 'exports');
      fs.mkdirSync(outDir);
      const saveTo = async (file: string) =>
        core!.evaluate(({ dialog }, f) => {
          (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: f });
        }, file);
      // An export packs the APPROVED version (never a pending edit) + the data
      // files only "with my data".
      const prefsAtSource = fs.existsSync(path.join(starterData, 'app-prefs.json'));
      const envelope = (file: string, withData: boolean, prefs = false) => {
        const dir = fs.mkdtempSync(path.join(home, 'x-'));
        extractPayload(file, dir);
        expect(fs.existsSync(path.join(dir, 'app', 'data.db'))).toBe(withData);
        expect(fs.existsSync(path.join(dir, 'app', 'app-prefs.json'))).toBe(prefs);
        expect(fs.existsSync(path.join(dir, 'app', 'pending-edit.txt'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'app', 'tweakable.json'))).toBe(true);
        return { ...readPayloadAppJson(path.join(dir, '.tweakable')), dir };
      };
      fs.writeFileSync(path.join(starterMain, 'pending-edit.txt'), 'not approved\n');
      // The running app, through the row's UI, with its data.
      const runningRow = a.locator('.a-app-row', { has: a.locator('.a-app-badge') });
      await saveTo(path.join(outDir, `starter${APP_PAYLOAD_EXT}`));
      await runningRow.getByRole('button', { name: 'Export...' }).click();
      await runningRow.getByRole('checkbox', { name: /Include my data/ }).check();
      await runningRow.getByRole('button', { name: 'Export', exact: true }).click();
      await expect(a.locator('.a-toast[data-kind="ok"]', { hasText: 'Exported to' })).toBeVisible({
        timeout: 30_000,
      });
      const e1 = envelope(path.join(outDir, `starter${APP_PAYLOAD_EXT}`), true, prefsAtSource);
      expect(fs.existsSync(path.join(e1.dir, 'app', 'approved-marker.txt'))).toBe(true);
      expect(e1.origin).toBe('export');
      expect(e1.slug).toBe('starter-app');
      // A re-export keeps the same export id (a re-import updates in place),
      // without data this time.
      await saveTo(path.join(outDir, `starter-2${APP_PAYLOAD_EXT}`));
      await a.evaluate(() => (window as any).shell.exportApp('starter-app', false));
      expect(envelope(path.join(outDir, `starter-2${APP_PAYLOAD_EXT}`), false).personalId).toBe(
        e1.personalId,
      );
      // Another app (not running), through the shell bridge: its own id.
      await saveTo(path.join(outDir, `notes${APP_PAYLOAD_EXT}`));
      await a.evaluate(() => (window as any).shell.exportApp('notes-pro', false));
      const e3 = envelope(path.join(outDir, `notes${APP_PAYLOAD_EXT}`), false);
      expect(e3.slug).toBe('notes-pro');
      expect(e3.personalId).not.toBe(e1.personalId);
      fs.rmSync(path.join(starterMain, 'pending-edit.txt'));
      // A New app's export carries the app's own id, so it re-imports into this
      // same `local-<id>`.
      await saveTo(path.join(outDir, `email${APP_PAYLOAD_EXT}`));
      await a.evaluate((s) => (window as any).shell.exportApp(s, false), slug);
      expect(envelope(path.join(outDir, `email${APP_PAYLOAD_EXT}`), false).personalId).toBe(
        personalId,
      );

      // ---- Import an app...: an UNSIGNED file's warning is asked here, in
      //      front of this window, BEFORE the receiver starts (the receiver's
      //      own box would open behind Settings); Cancel starts nothing
      const asked = await core!.evaluate(
        ({ dialog }, f) => {
          (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
          const titles: string[] = [];
          (globalThis as any).__askedTitles = titles;
          (dialog as any).showMessageBox = async (...args: any[]) => {
            titles.push(String((args.length > 1 ? args[1] : args[0]).title));
            return { response: 0 };
          };
          return true;
        },
        path.join(outDir, `notes${APP_PAYLOAD_EXT}`),
      );
      expect(asked).toBe(true);
      const appsBefore = fs.readdirSync(appsRoot).sort();
      expect(await a.evaluate(() => (window as any).shell.importApp())).toEqual({
        ok: false,
        cancelled: true,
      });
      expect(await core!.evaluate(() => (globalThis as any).__askedTitles)).toEqual([
        'Install an app from a person?',
      ]);
      expect(fs.readdirSync(appsRoot).sort()).toEqual(appsBefore);

      // ---- Removing the new app keeps nothing of it but its copies, and never
      //      touches the source
      // Through its row; the note says how it comes back (no file installed it:
      // only an export of it does).
      const emailRow = a.locator('.a-app-row', { hasText: 'My email client' });
      await emailRow.getByRole('button', { name: 'Remove' }).click();
      await emailRow.getByRole('button', { name: 'Remove' }).click();
      await expect(
        a.locator('.a-toast[data-kind="ok"]', { hasText: 'importing a file you exported from it' }),
      ).toBeVisible({ timeout: 15_000 });
      expect(fs.existsSync(template)).toBe(false);
      if (process.platform === 'linux')
        expect(
          fs.existsSync(
            path.join(home, 'data', 'applications', `tweakable-app-${slug}-${CORE_MAJOR}.desktop`),
          ),
        ).toBe(false);
      expect(fs.readFileSync(path.join(starterTemplate, 'tweakable.json'), 'utf8')).toBe(
        starterManifestBefore,
      );
      expect(fs.existsSync(path.join(starterMain, 'tweakable.json'))).toBe(true);
    } finally {
      await browser.close();
    }
  } finally {
    for (const s of newSlugs) killStrays(s);
    if (core) await closeCore(core).catch(() => {});
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
