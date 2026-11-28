// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the global shortcut that opens the assistant from anywhere -
// Ctrl/Cmd+Shift+Alt+A by default - is changed, put back and turned off in
// Settings > Assistant, and the core really (un)registers it each time. While a
// new combination is recorded the shortcut is released, so pressing it records
// it instead of closing the panel. Another core of the same Kit that changed
// the setting touches a signal file; this core then re-applies it. Only the
// core holding the claim file registers it (another live holder -> this one
// stands aside, then takes over when it goes).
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

const DEFAULT = 'CommandOrControl+Shift+Alt+A';

test('summon shortcut: changed, put back and turned off in Settings > Assistant', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-summon-shortcut-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  const held = (acc: string) =>
    app.evaluate(({ globalShortcut }, a) => globalShortcut.isRegistered(a), acc);

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    // The default is held from the start; plain Ctrl+Shift+A is not.
    expect(await held(DEFAULT), dump()).toBe(true);
    expect(await held('CommandOrControl+Shift+A')).toBe(false);

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Assistant$/ }).click();

    const kbd = a.locator('.a-kbd');
    await expect(kbd).toHaveText(
      process.platform === 'darwin' ? 'Cmd+Shift+Option+A' : 'Ctrl+Shift+Alt+A',
      {
        timeout: 15_000,
      },
    );

    // Change: while recording, the shortcut is released.
    await a.getByRole('button', { name: 'Change', exact: true }).click();
    const rec = a.locator('.a-shortcut-rec');
    await expect(rec).toBeFocused();
    expect(await poll(async () => !(await held(DEFAULT)), 5_000), 'released while recording').toBe(
      true,
    );
    // Shift alone is not a shortcut: a hint, still recording.
    await rec.press('Shift+K');
    await expect(a.getByText('then press a letter, a digit or an F-key')).toBeVisible();
    await expect(rec).toBeVisible();
    await rec.press('Control+Alt+K');
    await expect(kbd).toHaveText(process.platform === 'darwin' ? 'Ctrl+Option+K' : 'Ctrl+Alt+K');
    const recorded = process.platform === 'darwin' ? 'Control+Alt+K' : 'CommandOrControl+Alt+K';
    expect(await held(recorded), dump()).toBe(true);
    expect(await held(DEFAULT)).toBe(false);
    // The other cores of this Kit are told (this core's pid in the signal
    // file). The core's own pid, read inside it: on Windows app.process() is
    // not the core's main process.
    const signal = path.join(userData, 'assistant-shortcut.signal');
    const corePid = await app.evaluate(() => process.pid);
    expect(fs.readFileSync(signal, 'utf8').split(':')[0]).toBe(String(corePid));

    // Back to the default.
    await a.getByRole('button', { name: /^Back to / }).click();
    expect(await poll(() => held(DEFAULT), 5_000), dump()).toBe(true);
    expect(await held(recorded)).toBe(false);

    // Turned off: nothing held, no key cap; the choice survives (read back from
    // the core).
    const toggle = a
      .locator('.a-toggle-row', { hasText: 'Open the assistant with a keyboard shortcut' })
      .locator('input[type="checkbox"]');
    await toggle.uncheck({ force: true });
    expect(await poll(async () => !(await held(DEFAULT)), 5_000), dump()).toBe(true);
    await expect(kbd).toHaveCount(0);
    const state = await a.evaluate(() =>
      (
        window as unknown as { assistant: { shortcut: { get: () => Promise<unknown> } } }
      ).assistant.shortcut.get(),
    );
    expect(state).toMatchObject({ enabled: false, accelerator: DEFAULT, registered: false });

    // On again, then another core's signal makes this one re-apply the setting
    // (here: re-register it).
    await toggle.check({ force: true });
    expect(await poll(() => held(DEFAULT), 5_000), dump()).toBe(true);
    await app.evaluate(({ globalShortcut }) => globalShortcut.unregisterAll());
    fs.writeFileSync(signal, `999999:${Date.now()}\n`);
    expect(await poll(() => held(DEFAULT), 5_000), 're-applied on a signal from another core').toBe(
      true,
    );

    // Only ONE core of the Kit registers it (shortcut-holder.ts - otherwise
    // macOS fires every open app's core on one key press): this core's pid is
    // in the claim file.
    const holder = path.join(userData, 'assistant-shortcut.holder');
    expect(fs.readFileSync(holder, 'utf8').trim()).toBe(String(corePid));
    // Another LIVE core holds the claim (this test process stands in for it):
    // on a re-apply this core stands aside, and its OPEN Settings says so at
    // once (pushed, not only on reopen).
    fs.writeFileSync(holder, `${process.pid}\n`);
    fs.writeFileSync(signal, `999999:${Date.now()}\n`);
    expect(await poll(async () => !(await held(DEFAULT)), 5_000), 'stood aside', dump()).toBe(true);
    const elsewhere = a.locator('.a-shortcut-elsewhere');
    await expect(elsewhere).toBeVisible({ timeout: 5_000 });
    // That core quits: its claim goes, it signals -> this core takes the
    // shortcut over.
    fs.rmSync(holder);
    fs.writeFileSync(signal, `999998:${Date.now()}\n`);
    expect(await poll(() => held(DEFAULT), 5_000), 'took the shortcut over', dump()).toBe(true);
    expect(fs.readFileSync(holder, 'utf8').trim()).toBe(String(corePid));
    await expect(elsewhere).toHaveCount(0);

    // Another core's panel records a new combination: this HOLDER releases it
    // too (else the press would summon this assistant instead of being
    // recorded), keeping its claim; the recording ends -> held again.
    const recording = path.join(userData, 'assistant-shortcut.recording');
    fs.writeFileSync(recording, `${process.pid}:${Date.now() + 60_000}\n`);
    fs.writeFileSync(signal, `999997:${Date.now()}\n`);
    expect(
      await poll(async () => !(await held(DEFAULT)), 5_000),
      'released for the recording',
    ).toBe(true);
    expect(fs.readFileSync(holder, 'utf8').trim()).toBe(String(corePid));
    fs.rmSync(recording);
    fs.writeFileSync(signal, `999996:${Date.now()}\n`);
    expect(await poll(() => held(DEFAULT), 5_000), 'held again after the recording').toBe(true);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
