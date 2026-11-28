// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the message box (shell/src/Composer.svelte). Attachments: an
// image and another file added from the picker, one removed, a file over
// Settings > Chat's size limit refused with a note. A send clears the box; the
// up arrow recalls the sent messages newest first, the down arrow walks back
// and gives the unsent draft back. "Press Enter to send" off: Enter is a new
// line, Ctrl+Enter sends. "Remember sent messages" bounds the recall at once (0
// = none). The divider drags the box taller and the height survives a reload. A
// draft the app sends is put after the typed text, and replaces a previous app
// draft left untouched.
//
// No AI is set up: a send fails at the model, after the box has done its part.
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

type Bridge = {
  assistant: {
    setConfig: (p: Record<string, unknown>) => Promise<unknown>;
    getConfig: () => Promise<{ composeH: number; enterSend: boolean; chatHistoryMax: number }>;
    composeHistory: () => Promise<string[]>;
  };
};

/**
 * A 1x1 PNG.
 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('composer: attachments, send + recall, Enter to send, the recall limit, the dragged height, app drafts', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-composer-e2e-'));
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
    const config = () => a.evaluate(() => (window as unknown as Bridge).assistant.getConfig());
    const notNow = async () =>
      a.locator('section.cx').getByRole('button', { name: 'Not now' }).click({ timeout: 15_000 });
    await notNow();

    const box = a.locator('textarea.a-composebox');
    const picker = a.locator('input.a-file-hidden');
    const chips = a.locator('.a-attach');
    const send = a.getByRole('button', { name: 'Send', exact: true });

    // ---- Attachments: an image (a thumbnail) and a file (a named chip); ×
    //      removes one
    await expect(send).toBeDisabled();
    await picker.setInputFiles([
      { name: 'shot.png', mimeType: 'image/png', buffer: PNG },
      { name: 'data.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') },
    ]);
    await expect(chips).toHaveCount(2);
    await expect(chips.nth(0).locator('img.a-attach-thumb')).toHaveAttribute('alt', 'shot.png');
    await expect(chips.nth(1).locator('.a-attach-fname')).toHaveText('data.csv');
    await expect(send, 'an attachment alone can be sent').toBeEnabled();
    await chips.nth(1).getByRole('button', { name: 'Remove attachment' }).click();
    await expect(chips).toHaveCount(1);

    // ---- A file over the size limit is refused with a note; the next good one
    //      clears it
    await a.evaluate(() => (window as unknown as Bridge).assistant.setConfig({ uploadMaxMB: 1 }));
    await a.reload();
    await notNow();
    await expect(chips, 'attachments do not survive a reload').toHaveCount(0);
    await picker.setInputFiles([
      { name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1_200_000) },
    ]);
    await expect(a.locator('.a-attach-error')).toHaveText(
      '"big.bin" is too large - the limit is 1 MB.',
    );
    await expect(chips).toHaveCount(0);
    await picker.setInputFiles([{ name: 'ok.png', mimeType: 'image/png', buffer: PNG }]);
    await expect(chips).toHaveCount(1);
    await expect(a.locator('.a-attach-error')).toHaveCount(0);

    // ---- A send clears the box (text + attachments); the recall walks the
    //      sent messages
    const sendText = async (text: string) => {
      await box.fill(text);
      await box.press('Enter');
      await expect(box).toHaveValue('');
      await expect(box, 'the failed run settles').toBeEnabled({ timeout: 30_000 });
    };
    await sendText('first message');
    await expect(chips).toHaveCount(0);
    await sendText('second message');
    await box.fill('a draft in progress');
    await box.press('ArrowUp');
    await expect(box).toHaveValue('second message');
    await box.press('ArrowUp');
    await expect(box).toHaveValue('first message');
    await box.press('ArrowUp');
    await expect(box, 'the oldest stays').toHaveValue('first message');
    await box.press('ArrowDown');
    await expect(box).toHaveValue('second message');
    await box.press('ArrowDown');
    await expect(box, 'the unsent draft comes back').toHaveValue('a draft in progress');
    expect(
      await a.evaluate(() => (window as unknown as Bridge).assistant.composeHistory()),
    ).toEqual(['second message', 'first message']);

    // ---- "Press Enter to send" off (Settings > Chat): Enter is a new line,
    //      Ctrl+Enter sends
    const settings = a.locator('.a-settings').first();
    const openChatSettings = async () => {
      await a.locator('button.a-icon[aria-label="Settings"]').click();
      await a
        .locator('.a-set-nav-item')
        .filter({ hasText: /^Chat$/ })
        .click();
    };
    const closeSettings = async () => {
      await settings.locator('button.a-set-x[aria-label="Close settings"]').click();
      await expect(settings).toBeHidden();
    };
    await openChatSettings();
    await settings
      .locator('.a-toggle-row', { hasText: 'Press Enter to send' })
      .locator('label.switch')
      .click();
    await expect.poll(async () => (await config()).enterSend).toBe(false);
    await closeSettings();
    await box.fill('third');
    await box.press('Enter');
    await expect(box).toHaveValue('third\n');
    await box.press('Control+Enter');
    await expect(box).toHaveValue('');
    await expect(box).toBeEnabled({ timeout: 30_000 });

    // ---- "Remember sent messages": 1 keeps only the newest at once; 0 turns
    //      recall off
    const historyMax = async (n: number) => {
      await openChatSettings();
      const field = settings
        .locator('.a-field', { hasText: 'Remember sent messages' })
        .locator('input');
      await field.fill(String(n));
      await field.press('Tab');
      await expect.poll(async () => (await config()).chatHistoryMax).toBe(n);
      await closeSettings();
    };
    await historyMax(1);
    await box.fill('');
    await box.press('ArrowUp');
    await expect(box, 'kept trimmed').toHaveValue('third');
    await box.press('ArrowUp');
    await expect(box, 'only one is remembered').toHaveValue('third');
    await box.press('ArrowDown');
    await expect(box).toHaveValue('');
    await historyMax(0);
    await box.press('ArrowUp');
    await expect(box, 'recall is off').toHaveValue('');

    // ---- The divider drags the input row taller; the height is saved and
    //      survives a reload
    const row = a.locator('.a-compose-row');
    const before = (await row.boundingBox())!.height;
    const handle = (await a.locator('.a-resize-y').boundingBox())!;
    await a.mouse.move(handle.x + 100, handle.y + handle.height / 2);
    await a.mouse.down();
    await a.mouse.move(handle.x + 100, handle.y + handle.height / 2 - 60, { steps: 5 });
    await a.mouse.up();
    await expect.poll(async () => (await row.boundingBox())!.height).toBeGreaterThan(before + 40);
    // Saved on the drag's end: the row's own height, in CSS px.
    await expect.poll(async () => (await config()).composeH).toBeGreaterThan(before + 40);
    const savedH = (await config()).composeH;
    await a.reload();
    await notNow();
    await expect
      .poll(() => row.evaluate((el: HTMLElement) => el.style.height), 'seeded from the config')
      .toBe(`${savedH}px`);

    // ---- App drafts: after the typed text; a later one replaces an untouched
    //      earlier one
    const draft = (text: string) =>
      app.evaluate(({ webContents }, t) => {
        for (const wc of webContents.getAllWebContents()) wc.send('shell:draft', t);
      }, text);
    await box.fill('');
    await draft('Add a dark mode');
    await expect(box).toHaveValue('Add a dark mode');
    await draft('Add tags');
    await expect(box, 'an untouched app draft is replaced').toHaveValue('Add tags');
    await box.fill('mine');
    await draft('Add a search');
    await expect(box, 'typed text is kept').toHaveValue('mine\n\nAdd a search');
    await expect(box).toBeFocused();
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
