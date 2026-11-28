// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: a registered Tweakable Pro next to a paid item it CANNOT unlock
// (src/pro-unlock-blocker.ts). A paid item with no verified release day
// (`proSince` - its signed licensing marker missing or unverifiable, e.g.
// installed from a file signed with a key this Kit does not trust) can only run
// its trial; Settings > License says why instead of a bare "Trial" next to the
// license.
// Set up on a dev launch: TWEAKABLE_PAID makes the Kit + app paid with no
// proSince (none in the env or the starter's manifest), and a dev Pro serial is
// registered.
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  killStrays,
  closeCore,
  assistantPage,
  devProSerial,
} from './core-harness';
import type { Browser } from '@playwright/test';

test('Settings > License says why Pro cannot unlock a paid item with no verified release day', async () => {
  test.setTimeout(150_000);
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-pro-unlock-blocker-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_SERIAL: serial!, TWEAKABLE_PAID: '1', TWEAKABLE_PRO_SINCE: '' },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    const appPage = conn.page;
    const welcome = appPage.getByRole('dialog');
    await expect(welcome).toBeVisible({ timeout: 15_000 });
    await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
    await appPage.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const assistant = await assistantPage(app);

    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await assistant
      .locator('.a-set-nav-item')
      .filter({ hasText: /^License$/ })
      .click();
    const settings = assistant.locator('.a-settings').first();
    // The license is registered...
    await expect(settings.getByText('Registered to', { exact: false }).first()).toBeVisible({
      timeout: 15_000,
    });
    // ...the paid app still runs its trial, and the card says why.
    await expect(settings.getByText(/Trial - \d+ day\(s\) left/).first()).toBeVisible();
    await expect(
      settings.getByText('Tweakable Pro cannot unlock this app: its signed license information'),
    ).toBeVisible();
    await expect(
      settings.getByText('Tweakable Pro cannot unlock this Kit: its signed license information'),
    ).toBeVisible();
    // Not the renewal message (that one is for a version released after the
    // included updates).
    await expect(settings.getByText('renewing Pro unlocks it')).toHaveCount(0);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
