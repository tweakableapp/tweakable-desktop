// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: Ctrl+Shift+I on the ASSISTANT panel opens DevTools on the
// assistant itself (the panel's "Dev Tools" button targets the app window, so
// without this shortcut the assistant's own console is unreachable in an
// installed Kit). The shortcut is a renderer-scoped before-input-event on the
// assistant WebContents, hosted in the core's own titled DevTools window; a
// second press closes it again. The assistant runs in the CORE process, so the
// _electron connection surfaces its page (assistantPage) and can type into it
// once the panel is summoned.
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

const devToolsHostCount = (app: ElectronApplication) =>
  app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((w) => w.getTitle().endsWith('Assistant - DevTools'))
        .length,
  );

/**
 * Press Ctrl+Shift+I (Cmd+Option+I on macOS, the platform's DevTools combo the
 * core listens for) on the assistant WebContents from the main process.
 * CDP-injected keystrokes (page.keyboard) bypass Electron's before-input-event
 * pre-handle hook, but sendInputEvent goes through it like a real keystroke
 * does.
 */
const SHORTCUT_MODIFIERS: Array<'control' | 'shift' | 'meta' | 'alt'> =
  process.platform === 'darwin' ? ['meta', 'alt'] : ['control', 'shift'];
const pressShortcut = (app: ElectronApplication) =>
  app.evaluate(({ webContents }, modifiers) => {
    const wc = webContents
      .getAllWebContents()
      .find((w) => w.getURL().startsWith('shell://assistant'));
    if (!wc) throw new Error('assistant WebContents not found');
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'I', modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'I', modifiers });
  }, SHORTCUT_MODIFIERS);

test('assistant devtools: Ctrl+Shift+I on the assistant toggles its own DevTools window', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-asst-devtools-e2e-'));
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

    // Summon the assistant from the app's toolbar (second CDP connection), so
    // the panel has focus.
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const assistant = await assistantPage(app);
    expect(await devToolsHostCount(app), 'no DevTools host before the shortcut').toBe(0);

    // Press the shortcut IN the assistant page: the core opens its titled
    // DevTools host window.
    await assistant.locator('body').click();
    await pressShortcut(app);
    const opened = await poll(async () => (await devToolsHostCount(app)) === 1, 15_000);
    const state = await app.evaluate(({ BrowserWindow, webContents }) => ({
      titles: BrowserWindow.getAllWindows().map((w) => w.getTitle()),
      devtools: webContents
        .getAllWebContents()
        .map((wc) => [wc.getURL().slice(0, 40), wc.isDevToolsOpened()]),
    }));
    expect(
      opened,
      'Ctrl+Shift+I must open the assistant DevTools host ' + JSON.stringify(state) + dump(),
    ).toBe(true);
    // The host actually hosts a DevTools session (wc.isDevToolsOpened()
    // under-reports with a custom host - the same caveat the app's
    // toggleDevTools documents - so check the host's URL).
    expect(
      await poll(
        async () =>
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().some(
              (w) =>
                w.getTitle().endsWith('Assistant - DevTools') &&
                w.webContents.getURL().startsWith('devtools://'),
            ),
          ),
        15_000,
      ),
      'the host window must carry the DevTools session',
    ).toBe(true);

    // A second press closes it (single host, no duplicate).
    await pressShortcut(app);
    expect(
      await poll(async () => (await devToolsHostCount(app)) === 0, 15_000),
      'a second Ctrl+Shift+I must close the assistant DevTools host' + dump(),
    ).toBe(true);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
