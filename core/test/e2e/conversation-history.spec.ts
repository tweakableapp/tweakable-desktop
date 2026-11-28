// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the assistant's Conversation history modal. A stored
// conversation whose messages carry DUPLICATE ids (e.g. two app-event notes
// "appevent-1-applied" from two sessions) must still open: the message list is
// keyed by id, so a duplicate makes Svelte throw each_key_duplicate mid-flush
// when the conversation loads, and the modal is then stuck (neither the X nor a
// click on a chat does anything).
// The shell (a) mints globally unique app-event ids (App.svelte appEventId)
// and (b) re-ids duplicate message ids when a stored conversation is loaded
// (chat-render.ts), so such data still opens.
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

test('conversation history: the X closes the modal and a past chat with duplicate message ids loads', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-conv-hist-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  const pageErrors: string[] = [];

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));

    // Summon the assistant (second CDP connection to the app window, as
    // summon.spec does).
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const assistant = await assistantPage(app);
    assistant.on('pageerror', (e) => pageErrors.push(e.message));

    // Seed a stored conversation whose two app-event notes share an id (what a
    // per-session id counter produces when a conversation from an earlier
    // session is continued), plus a normal user message.
    await assistant.evaluate(() =>
      (
        window as unknown as { assistant: { saveConversation: (c: unknown) => Promise<unknown> } }
      ).assistant.saveConversation({
        id: 'e2e-dup-ids',
        title: 'Duplicate ids chat',
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello from the past' }] },
          {
            id: 'appevent-1-applied',
            role: 'user',
            metadata: { appEvent: 'applied', count: 1 },
            parts: [{ type: 'text', text: '[System] first applied note' }],
          },
          {
            id: 'appevent-1-applied',
            role: 'user',
            metadata: { appEvent: 'applied', count: 2 },
            parts: [{ type: 'text', text: '[System] second applied note' }],
          },
        ],
      }),
    );

    const histBtn = assistant.locator('button[aria-label="Conversation history"]');
    const dialog = assistant.locator('.a-settings[aria-label="Conversation history"]');

    // The X closes the modal.
    await histBtn.click();
    await expect(dialog).toBeVisible();
    await dialog.locator('.a-set-x').click();
    await expect(dialog, 'the X must close the history modal').toBeHidden();

    // Clicking the stored chat loads it (both notes render, re-id'd) and closes
    // the modal.
    await histBtn.click();
    await expect(dialog).toBeVisible();
    await dialog.locator('.a-hist-open', { hasText: 'Duplicate ids chat' }).click();
    await expect(dialog, 'opening a past chat must close the modal').toBeHidden();
    await expect(assistant.locator('body')).toContainText('hello from the past');
    // Both app-event notes render (as the "You applied the pending changes"
    // notice) - the duplicate was re-id'd, not dropped.
    await expect(assistant.getByText('You applied the pending changes')).toHaveCount(2);
    expect(
      pageErrors.filter((m) => /each_key_duplicate/.test(m)),
      'no Svelte each_key_duplicate error may be thrown' + dump(),
    ).toEqual([]);

    // And the modal still works afterwards (the flush was not wedged).
    await histBtn.click();
    await expect(dialog).toBeVisible();

    // Rename in place (InlineRename.svelte): the field opens focused with the
    // name selected; Escape keeps the name, Enter saves the new one (spaces
    // collapsed), clicking away saves too.
    const row = dialog.locator('.a-hist-item').first();
    const rename = row.locator('input.a-rename');
    await row.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(rename).toBeFocused();
    expect(
      await rename.evaluate((el: HTMLInputElement) =>
        el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0),
      ),
    ).toBe('Duplicate ids chat');
    await rename.press('Escape');
    await expect(rename).toHaveCount(0);
    await expect(row.locator('.a-hist-title')).toHaveText('Duplicate ids chat');
    await row.getByRole('button', { name: 'Rename', exact: true }).click();
    await rename.fill('  Renamed   chat ');
    await rename.press('Enter');
    await expect(row.locator('.a-hist-title')).toHaveText('Renamed chat');
    await row.getByRole('button', { name: 'Rename', exact: true }).click();
    await rename.fill('Renamed by a click away');
    await dialog.locator('.a-set-top').click();
    await expect(row.locator('.a-hist-title')).toHaveText('Renamed by a click away');
    expect((await assistant.evaluate(() => window.assistant.listConversations()))[0].title).toBe(
      'Renamed by a click away',
    );

    await dialog.locator('.a-set-x').click();
    await expect(dialog).toBeHidden();
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
