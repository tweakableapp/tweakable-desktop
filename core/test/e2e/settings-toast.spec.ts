// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the result of an action in Settings is ONE toast floating at
// the top of the pane (shell/src/Toaster.svelte, drawn by Ding), not an
// in-flow message. Its close control closes it, a newer result replaces it, and
// changing the section or closing Settings closes it. Only a setting's "Saved"
// confirmation also closes itself after 6 s; any other result stays. A success
// is green ("ok", read out politely), a failure red ("error", read out at once
// through the role=alert live region).
// Boots the core like tech-level.spec (throwaway HOME, the app's assistant
// button over CDP).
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
} from './core-harness';

type Bridge = {
  assistant: {
    getConfig: () => Promise<{ techLevel: string }>;
  };
};

test('settings: an action result is a toast that stays until closed, a section change or closing Settings', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-settings-toast-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    const getConfig = () => a.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

    const nav = (label: string) =>
      a.locator('.a-set-nav-item', { hasText: new RegExp(`^${label}$`) });
    const pane = a.locator('.a-set-pane');
    const toast = a.locator('.a-toast');
    const politeRegion = pane.locator('.tst-sr[role="status"]');
    const alertRegion = pane.locator('.tst-sr[role="alert"]');
    const level = pane.locator('select').first();

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await expect(nav('Assistant')).toHaveAttribute('aria-current', 'true', { timeout: 15_000 });
    await expect(toast).toHaveCount(0);

    // A setting that saves at once: a green "Saved" toast, which closes itself
    // after 6 s.
    await level.selectOption('developer');
    await expect(toast).toHaveAttribute('data-kind', 'ok');
    await expect(politeRegion).toContainText('Saved');
    await expect(toast).toContainText('Saved');
    await poll(async () => (await getConfig()).techLevel === 'developer', 10_000);
    await a.waitForTimeout(4_000);
    await expect(toast, 'still there after 4 s').toBeVisible();
    await expect(toast, '"Saved" closes itself after 6 s').toHaveCount(0, { timeout: 4_000 });
    await level.selectOption('standard');
    await expect(toast).toContainText('Saved');

    // It floats at the top of the pane whatever the scroll position.
    await pane.evaluate((el) => (el.scrollTop = el.scrollHeight));
    expect(await pane.evaluate((el) => el.scrollTop), 'the pane scrolls').toBeGreaterThan(0);
    const paneBox = await pane.boundingBox();
    expect(paneBox, 'the pane is laid out').toBeTruthy();
    // The toast slides in from above: measured once it has settled.
    await expect
      .poll(async () => (await toast.boundingBox())?.y ?? -1, {
        message: 'at the top of the visible pane',
        timeout: 5_000,
      })
      .toBeGreaterThanOrEqual(paneBox!.y);
    const toastBox = await toast.boundingBox();
    expect(toastBox!.y + toastBox!.height).toBeLessThan(paneBox!.y + 80);
    await pane.evaluate((el) => (el.scrollTop = 0));

    // Its close control closes it.
    await toast.getByRole('button', { name: 'Close the message' }).click();
    await expect(toast).toHaveCount(0);

    // A newer result REPLACES the shown one (one toast at a time).
    await level.selectOption('developer');
    await expect(toast).toHaveCount(1);
    await level.selectOption('beginner');
    await expect(toast).toHaveCount(1);
    await poll(async () => (await getConfig()).techLevel === 'beginner', 10_000);

    // Another section closes it.
    await nav('Chat').click();
    await expect(nav('Chat')).toHaveAttribute('aria-current', 'true');
    await expect(toast).toHaveCount(0);

    // Every setting gives feedback, e.g. Malleability > Applying changes says
    // what it saved.
    await nav('Malleability').click();
    await pane.getByRole('radio', { name: /Apply automatically/ }).check();
    await expect(toast).toContainText('Saved. Changes now apply automatically.');
    await pane.getByRole('radio', { name: /Wait for me to apply/ }).check();
    await expect(toast).toContainText('Saved. Changes now wait for you to apply them.');
    await expect(toast).toHaveCount(1);

    // A failure is a red alert toast (the connection test is stubbed to fail -
    // no model call).
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('assistant:test-connection');
      ipcMain.handle('assistant:test-connection', () => ({
        ok: false,
        error: 'e2e: the stubbed connection test failed',
      }));
    });
    await nav('AI').click();
    await pane.getByRole('radio', { name: 'Use my own API key' }).first().check();
    const testBtn = pane.getByRole('button', { name: 'Test connection' });
    await expect(testBtn).toBeVisible({ timeout: 15_000 });
    await pane.getByRole('button', { name: 'Save model' }).click();
    await expect(toast).toContainText('Saved. The model is now');
    await testBtn.click();
    await expect(toast).toHaveAttribute('data-kind', 'error');
    await expect(alertRegion).toContainText('e2e: the stubbed connection test failed');
    await expect(toast).toContainText('e2e: the stubbed connection test failed');
    await a.waitForTimeout(7_000);
    await expect(toast, 'a result other than "Saved" does not close by itself').toBeVisible();

    // Closing Settings closes it; reopening shows none.
    await a.getByRole('button', { name: 'Close settings' }).click();
    await expect(a.locator('.a-settings')).toBeHidden();
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await expect(nav('AI')).toHaveAttribute('aria-current', 'true', { timeout: 15_000 });
    await expect(toast).toHaveCount(0);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
