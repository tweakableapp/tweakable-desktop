// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the Git dialog's hand-offs with the rest of the panel.
// Checked here:
//   - Escape closes it;
//   - opened from Settings, its last result goes back there as the Settings
//     toast when it closes;
//   - a folder edit: the dialog imports it, its review step's "Review changes"
//     closes the dialog and opens the change review (Settings closed); after
//     that Apply the dialog comes back by itself, on its next step (commit the
//     imported change).
// Boots the core like linked-folder.spec (throwaway HOME, the app's assistant
// button over CDP).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { findGit, macDeveloperDir } from '../../src/linked-git';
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

const EDITED = path.join('src', 'lib', 'common', 'context.svelte.ts');

test('the Git dialog: Escape, its result in Settings, import -> review -> apply -> back on the next step', async () => {
  const gitBin = findGit({ macDeveloperDir: macDeveloperDir() });
  test.skip(!gitBin, 'needs git');
  test.setTimeout(240_000);
  // The linked folder + the Git dialog are Pro features (pro-features.ts
  // `git`).
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-git-dialog-e2e-')));
  const folder = path.join(home, 'repos', 'my-app');
  fs.mkdirSync(folder, { recursive: true });
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => {
    const r = spawnSync(gitBin!, args, { cwd: folder, env, encoding: 'utf8' });
    expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'E2E User');
  git('config', 'user.email', 'e2e@example.com');

  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { GIT_CONFIG_NOSYSTEM: '1', TWEAKABLE_SERIAL: serial! },
  });
  const out = collectOutput(app);
  let appBrowser: Browser | null = null;
  try {
    expect(await out.sawMarker('[app] window shown', 90_000), out.dump()).toBe(true);
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), out.dump()).toBe(
      true,
    );
    const a = await assistantPage(app);
    const dlg = a.locator('.a-gitc');
    const step = dlg.locator('.a-gitc-step h3');
    const settings = a.locator('.a-settings').first();
    const openDialog = async () => {
      await settings.getByRole('button', { name: 'Git', exact: true }).click();
      await expect(dlg.locator('.a-gitc-strip')).toBeVisible({ timeout: 15_000 });
    };

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, folder);
    await a.getByRole('button', { name: 'Link a folder…' }).click();
    await expect(a.locator('.a-toast[data-kind="ok"]')).toContainText('Linked.');

    // ---- Escape closes it ----
    await openDialog();
    await expect(step).toHaveText('Commit this app to your repository');
    await a.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);

    // ---- Opened from Settings: its last result becomes the Settings toast on
    //      close
    await openDialog();
    await dlg.locator('textarea').fill('First version');
    await dlg.getByRole('button', { name: 'Commit', exact: true }).click();
    await expect(dlg.locator('.a-gitc-done')).toContainText('Committed', { timeout: 30_000 });
    await expect(dlg.locator('.a-gitc-sync')).toBeVisible();
    await dlg.getByRole('button', { name: 'Close' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(a.locator('.a-toast[data-kind="ok"]')).toContainText('Committed');

    // ---- A folder edit: import -> review -> apply -> the dialog comes back on
    //      the next step
    fs.appendFileSync(path.join(folder, EDITED), '\n// e2e edited in the folder\n');
    await openDialog();
    await expect(step).toHaveText('Bring your folder’s changes into this app');
    await dlg.getByRole('button', { name: 'Import 1 change(s)' }).click();
    await expect(step).toHaveText('Review and apply the imported changes', { timeout: 15_000 });
    // Step 1's button stays, done and inactive, with "Review changes" to its
    // right.
    await expect(dlg.getByRole('button', { name: 'Import 1 change(s)' })).toBeDisabled();
    await dlg.getByRole('button', { name: 'Review changes' }).click();
    await expect(dlg).toHaveCount(0);
    const review = a.locator('.a-rv[role="dialog"]');
    await expect(review).toBeVisible({ timeout: 15_000 });
    await expect(a.locator('.a-set-nav-item')).toHaveCount(0); // Settings closed under it
    await review.locator('.a-rv-footer').getByRole('button', { name: 'Apply changes' }).click();
    await expect(dlg.locator('.a-gitc-strip')).toBeVisible({ timeout: 90_000 });
    await expect(step).toHaveText('Commit the changes', { timeout: 30_000 });
    await expect(dlg.locator('.a-gitc-files')).toContainText('context.svelte.ts');
    await a.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    killStrays(home);
  }
});
