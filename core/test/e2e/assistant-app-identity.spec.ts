// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the assistant names the app it belongs to, so two open assistants
// tell apart. Its titlebar shows the app's glyph (assets/titlebar-glyph.png,
// the icon's inner shape) + name, a card with the real icon + name on hover,
// and the OS window title starts with the app's name (assistantAppIdentity /
// assistantWindowTitle, launcher-sync.ts).
//==============================================================================

import { test, expect, type Browser, type ElectronApplication } from '@playwright/test';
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

test('assistant titlebar: the app icon + name, a hover card, and the window title', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-asst-app-identity-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const assistant = await assistantPage(app);

    // The staged starter's manifest: its name; on the bar its titlebar glyph
    // (assets/titlebar-glyph.png, painted as a mask), in the card its PNG icon.
    const appName = 'Tweakable starter app';
    await expect(assistant.locator('.a-header .a-app-name')).toHaveText(appName, {
      timeout: 15_000,
    });
    await expect(
      assistant.locator('.a-header .a-app-icon[data-size="chip"] .a-app-glyph'),
    ).toHaveAttribute('style', /--a-glyph: url\("data:image\/png;base64,/);
    await expect(assistant.locator('.a-header .a-app-icon[data-size="chip"] img')).toHaveCount(0);
    await expect(assistant.locator('.a-header .a-app-icon[data-size="card"] img')).toHaveAttribute(
      'src',
      /^data:image\/png;base64,/,
    );
    expect(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => w.getTitle()),
      ),
    ).toContain(`${appName} - Tweakable assistant`);

    // Hidden until hovered; hovering opens the card with the full name.
    const card = assistant.locator('.a-header .a-app-card');
    await expect(card).toBeHidden();
    await assistant.screenshot({ path: path.join(__dirname, 'artifacts', 'app-identity.png') });
    await assistant.locator('.a-header .a-app').hover();
    await expect(card).toBeVisible();
    await expect(card.locator('.a-app-card-name')).toHaveText(appName);
    await assistant.waitForTimeout(500); // the card's open transition
    await assistant.screenshot({
      path: path.join(__dirname, 'artifacts', 'app-identity-hover.png'),
    });
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
