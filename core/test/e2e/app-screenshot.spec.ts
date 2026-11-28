// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the camera button (a screenshot of the app - app-capture.ts,
// ScreenshotDialog.svelte). The real path: the core asks the app's own Electron
// process over its private fd 3 channel, the core's code there captures the app
// window (capturePage), and the dialog shows it before anything goes to the
// Assistant.
// Cancel leaves nothing; "Attach to my message" puts it in the composer as
// app-screenshot-<date>-<time>.png.
//
// No AI is set up: nothing is sent.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser, type Page } from '@playwright/test';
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

test('camera button: the app window captured, shown first, then attached (or cancelled)', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-screenshot-e2e-'));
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
    const a: Page = await assistantPage(app);
    await a
      .locator('section.cx')
      .getByRole('button', { name: 'Not now' })
      .click({ timeout: 15_000 });

    const camera = a.locator('.a-compose').getByRole('button', {
      name: 'Send a screenshot of the app',
    });
    const dialog = a.getByRole('alertdialog');
    const shot = dialog.locator('.a-shot-frame img');
    const chips = a.locator('.a-attach');

    // ---- Cancel: the picture was shown, nothing is attached ----
    await camera.click();
    await expect(dialog.getByRole('heading')).toHaveText('Send a screenshot of the app?');
    await expect(shot, dump()).toBeVisible({ timeout: 20_000 });
    // A real picture of the app window: decoded, at the window's size (a 1x1 or
    // broken image is not).
    const size = await shot.evaluate((img: HTMLImageElement) => [
      img.naturalWidth,
      img.naturalHeight,
    ]);
    expect(size[0], `screenshot size ${size.join('x')}`).toBeGreaterThan(200);
    expect(size[1]).toBeGreaterThan(150);
    expect(Math.max(size[0], size[1])).toBeLessThanOrEqual(1568);
    // Who receives it is said (no AI chosen: the default provider's name).
    await expect(dialog).toContainText('Check that it shows nothing you want to keep private');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(chips).toHaveCount(0);

    // ---- Attach: a pending image named app-screenshot-<date>-<time>.png ----
    await camera.click();
    await expect(shot).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole('button', { name: 'Attach to my message' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(chips).toHaveCount(1);
    await expect(chips.nth(0).locator('img.a-attach-thumb')).toHaveAttribute(
      'alt',
      /^app-screenshot-\d{8}-\d{6}\.png$/,
    );
    await expect(a.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
