// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the READ-ONLY shared folders editor in Settings >
// Containment. At Extended the user shares folders the assistant may READ (e.g.
// a project to port a feature from). Checked here:
//   - the editor only shows at Extended, and says plainly that the folders are
//     read-only;
//   - "Share a folder…" (the native picker, stubbed in main) adds a folder to a
//     draft that waits for "Restart to apply" like the level, is guarded on the
//     way out, and is dropped by Cancel;
//   - a folder that contains Tweakable's private data (here: the home folder)
//     is refused with the reason;
//   - the save IPC re-checks every folder, so a raw list can't share a
//     protected one.
// Boots the core like settings-leave-guard.spec (throwaway HOME, the app's
// assistant button over CDP).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  devProSerial,
} from './core-harness';

test('settings: Extended shares read-only folders through a guarded, restart-applied draft', async () => {
  test.setTimeout(150_000);
  // The Extended level is a Pro feature (pro-features.ts `sharedFolders`): the
  // core runs with a dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-shared-folders-e2e-')));
  const project = path.join(home, 'projects', 'old-app');
  fs.mkdirSync(project, { recursive: true });
  const clone = path.join(home, 'clones', 'my-app');
  fs.mkdirSync(path.join(clone, 'tweakable-data'), { recursive: true });
  fs.writeFileSync(path.join(clone, 'tweakable-data', 'meta.json'), '{}');
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_SERIAL: serial! },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  // Stub the native folder picker in main: the next "Share a folder…" returns
  // `dir`.
  const nextPick = (dir: string) =>
    app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, dir);

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);

    const nav = (label: string) =>
      a.locator('.a-set-nav-item', { hasText: new RegExp(`^${label}$`) });
    const level = (id: string) => a.locator(`input[name="ctLevel"][value="${id}"]`);
    const shareBtn = a.getByRole('button', { name: 'Share a folder…' });
    const pending = a.locator('.a-pending');

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await nav('Containment').click();
    await expect(level('confined')).toBeChecked({ timeout: 15_000 });
    await expect(shareBtn, 'no shared-folder editor at Confined').toHaveCount(0);

    // ---- Extended: the editor, read-only spelled out ----
    await level('extended').check();
    await expect(shareBtn).toBeVisible();
    await expect(a.getByText('Shared folders (read-only)')).toBeVisible();
    await expect(a.getByText(/it can never change, add or delete anything in them/)).toBeVisible();
    await expect(a.getByText(/No folder shared yet/)).toBeVisible();

    // ---- A refused folder: the home folder contains Tweakable's private data
    await nextPick(home);
    await shareBtn.click();
    await expect(
      a.locator('.a-toast', { hasText: /This folder contains Tweakable’s private data/ }),
    ).toBeVisible();
    await expect(a.locator('.a-host-name')).toHaveCount(0);

    // ---- A refused folder: it holds a copy of an app's data (a clone of a
    //      linked repository, with its tweakable-data/), at its root or in a
    //      folder directly under it
    const dumpRefusal = a.locator('.a-toast', {
      hasText: /This folder holds a copy of an app’s data/,
    });
    await nextPick(path.dirname(clone));
    await shareBtn.click();
    await expect(dumpRefusal).toBeVisible();
    await expect(a.locator('.a-host-name')).toHaveCount(0);
    // An error stays until closed: close it, so the second try's is a new one.
    await dumpRefusal.locator('.tst-close').click();
    await expect(dumpRefusal).toHaveCount(0);
    await nextPick(clone);
    await shareBtn.click();
    await expect(dumpRefusal).toBeVisible();
    await expect(a.locator('.a-host-name')).toHaveCount(0);

    // ---- An accepted folder: added to the draft, waiting for a restart ----
    await nextPick(project);
    await shareBtn.click();
    await expect(a.locator('.a-host-name', { hasText: project })).toBeVisible();
    await expect(pending).toBeVisible();
    await expect(pending.getByRole('button', { name: 'Restart to apply' })).toBeVisible();

    // Leaving asks first, naming the shared folders.
    await nav('AI').click();
    const prompt = a.locator('.a-leave');
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText('The shared folders');
    await prompt.getByRole('button', { name: 'Keep editing' }).click();
    await expect(a.locator('.a-host-name', { hasText: project })).toBeVisible();

    // Cancel drops the draft (nothing was saved).
    await pending.getByRole('button', { name: 'Cancel' }).click();
    await expect(a.locator('.a-host-name')).toHaveCount(0);
    await expect(level('confined')).toBeChecked();

    // ---- "Restart to apply" saves the level + the draft through the REAL
    //      button (the relaunch itself is stubbed in main, so the Core stays up
    //      to be inspected). The draft is Svelte state: sent raw over IPC it
    //      fails with "An object could not be cloned", and only this path
    //      exercises that.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('containment:apply-restart');
      ipcMain.handle('containment:apply-restart', () => {});
    });
    await level('extended').check();
    await nextPick(project);
    await shareBtn.click();
    await expect(a.locator('.a-host-name', { hasText: project })).toBeVisible();
    await pending.getByRole('button', { name: 'Restart to apply' }).click();
    await expect(a.locator('.a-toast[data-kind="info"]')).toHaveText(
      'Restarting to apply the Extended level…',
    );
    const applied = await a.evaluate(() => window.shell.getContainment());
    expect(applied.level).toBe('extended');
    expect(applied.sharedFolders).toEqual([{ path: project, problem: null }]);
    await a.evaluate(async () => {
      await window.shell.setContainment('confined');
      await window.shell.setSharedFolders([]);
    });

    // ---- The save IPC is authoritative: the protected folder is dropped, the
    //      project kept
    const saved = await a.evaluate(([h, p, c]) => window.shell.setSharedFolders([h, p, c]), [
      home,
      project,
      clone,
    ] as const);
    expect(saved.sharedFolders).toEqual([project]);
    const info = await a.evaluate(() => window.shell.getContainment());
    expect(info.sharedFolders).toEqual([{ path: project, problem: null }]);
    // Saved but NOT active: the cage only widens on a restart.
    expect(info.activeSharedFolders).toEqual([]);
    await a.evaluate(() => window.shell.setSharedFolders([]));
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
