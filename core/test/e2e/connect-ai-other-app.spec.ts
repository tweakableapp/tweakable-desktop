// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: an AI connected in ANOTHER app's assistant also ends this app's
// "Connect an AI" screen.
//
// Every open app runs its own core on the same core.db, and each core warms its
// assistant view at launch, so a view can hold a config read long before the
// user connected an AI elsewhere. On every open the panel re-reads its config:
// the choice another core saved shows here too, instead of asking again. The
// other core is played by this test: it writes the choice into core.db's shared
// config row, as that core's saveConfig does, while this panel is hidden.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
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

type Bridge = { assistant: { getConfig: () => Promise<{ aiChosen: boolean }> } };

test('Connect an AI: a choice made in another app ends the screen here on the next open', async () => {
  test.setTimeout(120_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-connect-other-e2e-'));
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
    const summon = async () => {
      await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(
        true,
      );
    };
    await summon();
    const a = await assistantPage(app);
    const screen = a.locator('section.cx');
    await expect(screen, 'a fresh install opens on the screen').toBeVisible({ timeout: 15_000 });

    // The user goes to another app (the assistant hides) and connects an AI
    // there: that core saves the choice in the shared config row.
    await app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows())
        if (w.getTitle().includes('assistant')) w.hide();
    });
    const db = new DatabaseSync(path.join(userData, 'core.db'));
    try {
      const row = db.prepare('SELECT data FROM core_config WHERE id = 1').get() as
        { data: string } | undefined;
      const cfg = row ? (JSON.parse(row.data) as Record<string, unknown>) : {};
      cfg.aiProvider = 'google';
      if (row) {
        db.prepare('UPDATE core_config SET data = ? WHERE id = 1').run(JSON.stringify(cfg));
      } else {
        db.prepare('INSERT INTO core_config (id, data) VALUES (1, ?)').run(JSON.stringify(cfg));
      }
    } finally {
      db.close();
    }

    // Back here, the assistant opened again: the choice shows - no screen
    // asking for an AI again.
    await summon();
    await expect(screen, 'the screen is gone once another app chose an AI').toBeHidden({
      timeout: 15_000,
    });
    expect(
      await a.evaluate(() =>
        (window as unknown as Bridge).assistant.getConfig().then((c) => c.aiChosen),
      ),
    ).toBe(true);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
