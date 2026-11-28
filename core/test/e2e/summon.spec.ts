// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the SUMMON acceptance case - clicking the app's titlebar
// Assistant button (the guaranteed, never-removable affordance) must raise the
// core's assistant window. This is the first DOM-DRIVEN flow: it clicks the
// app's OWN window, which lives in a different process from the core the
// core-launch harness attaches to. To reach it, the staged app copy exposes a
// CDP endpoint (test-only, gated on an env var - see enableAppDebugEntry; it
// never touches the shipped app), and Playwright attaches a SECOND connection
// to the app window while keeping the first (_electron) connection to the core.
//
// The chain under test: app button -> window.tweakable.assistant.summon() ->
// IPC -> electron/main.cjs logs "[app] summon assistant" -> the core's
// app-process supervisor onSummon -> showAssistant(). Asserted on its
// OBSERVABLE effect: the core raising its assistant window. (The summon line
// itself is a PURE SIGNAL the supervisor consumes and does NOT echo to the
// core's stdout - app-process.ts returns before onLog for a summon marker line,
// bare or with its JSON - so unlike the window-shown marker it cannot be
// observed on stdout; the window is the real proof.)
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
  chooseAiProvider,
  devProSerial,
} from './core-harness';
import type { Browser, Page } from '@playwright/test';

test('summon: clicking the app assistant button raises the core assistant window', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-summon-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    // Boot the app (its own process, spawned by the core).
    expect(
      await sawMarker('[app] backend listening on http://127.0.0.1', 90_000),
      'the core must spawn the app and its backend must go healthy' + dump(),
    ).toBe(true);
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));

    // Pre-summon: the core shows no window yet (the assistant is only warmed
    // off-window).
    expect(await visibleWindowCount(app), 'no core window should be shown before summon').toBe(0);

    // Attach the SECOND connection - to the app's own window - over its CDP
    // endpoint.
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    const summonBtn = conn.page.locator('.tb-assistant');
    await expect(summonBtn, 'the guaranteed assistant button must be present').toBeVisible({
      timeout: 15_000,
    });

    await summonBtn.click();

    // The core reacted to the summon signal by showing its assistant window (it
    // showed none before). This is the end-to-end proof across both processes:
    // app DOM click -> core window.
    expect(
      await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000),
      'the core must raise the assistant window on summon' + dump(),
    ).toBe(true);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/**
 * Boot the core + app, attach to the app window over CDP and close the
 * first-launch welcome dialog (it covers the app below its titlebar). `run`
 * gets both pages; everything is torn down after.
 */
async function withBootedApp(
  prefix: string,
  run: (h: { app: ElectronApplication; appPage: Page; dump: () => string }) => Promise<void>,
  env?: Record<string, string>,
): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort, env });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    const appPage = conn.page;
    // A fresh install (stageAppCopy skips the dev data.db) shows the welcome
    // dialog once.
    const welcome = appPage.getByRole('dialog');
    await expect(welcome, 'a fresh install shows the welcome dialog').toBeVisible({
      timeout: 15_000,
    });
    await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
    await expect(welcome).toHaveCount(0);
    await run({ app, appPage, dump });
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('summon with a draft: an app idea pre-fills the assistant composer, never sends it', async () => {
  test.setTimeout(180_000);
  await withBootedApp('tw-summon-draft-e2e-', async ({ app, appPage, dump }) => {
    await appPage.locator('#tab-ideas').click();
    const idea = appPage.locator('button.idea').first();
    await expect(idea, 'the starter lists Assistant ideas').toBeVisible({ timeout: 15_000 });
    const first = (await idea.innerText()).trim();

    // Click an idea: the core raises the assistant with that text in the
    // message box.
    await idea.click();
    expect(
      await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000),
      'the idea must raise the assistant window' + dump(),
    ).toBe(true);
    const assistant = await assistantPage(app);
    const composer = assistant.locator('textarea.a-composebox');
    await expect(composer, 'the idea text is placed in the composer').toHaveValue(first, {
      timeout: 15_000,
    });
    // Only placed, never sent: no user message in the conversation.
    await expect(assistant.locator('.a-msg-user')).toHaveCount(0);

    // A clicked idea stays listed. Another idea REPLACES an untouched earlier
    // app draft.
    await expect(idea, 'a clicked idea stays listed').toBeVisible();
    const next = appPage.locator('button.idea').nth(1);
    const second = (await next.innerText()).trim();
    expect(second).not.toBe(first);
    await next.click();
    await expect(composer).toHaveValue(second, { timeout: 15_000 });

    // Text the user typed is KEPT: the app's draft goes after it.
    await composer.fill('My own words');
    const third = (await appPage.locator('button.idea').nth(2).innerText()).trim();
    await appPage.locator('button.idea').nth(2).click();
    await expect(composer).toHaveValue(`My own words\n\n${third}`, { timeout: 15_000 });
    await expect(assistant.locator('.a-msg-user')).toHaveCount(0);

    // With the assistant's Settings open (nothing pending), a draft closes
    // Settings so it is seen.
    await composer.fill('');
    const settings = assistant.locator('.a-settings');
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await expect(settings).toBeVisible({ timeout: 15_000 });
    await idea.click();
    await expect(settings, 'a draft closes Settings').toBeHidden({ timeout: 15_000 });
    await expect(composer).toHaveValue(first);
    await expect(composer).toBeFocused();

    // A pending change in Settings is asked about first (the leave guard): Keep
    // editing stays in Settings with the draft waiting in the composer; Discard
    // closes Settings onto it.
    await composer.fill('');
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await assistant.locator('.a-set-nav-item', { hasText: /^Assistant$/ }).click();
    const instructions = assistant.locator('textarea.a-instructions');
    await expect(instructions).toBeVisible({ timeout: 15_000 });
    await poll(async () => (await instructions.inputValue()).length > 0, 15_000);
    await instructions.evaluate((el) => {
      const t = el as HTMLTextAreaElement;
      t.value += '\n\nsummon-draft-e2e\n';
      t.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await idea.click();
    const prompt = assistant.locator('.a-leave');
    await expect(prompt, 'the pending change is asked about').toBeVisible({ timeout: 15_000 });
    await expect(prompt).toContainText("This app's instructions");
    await prompt.getByRole('button', { name: 'Keep editing' }).click();
    await expect(prompt).toBeHidden();
    await expect(settings, 'Keep editing stays in Settings').toBeVisible();
    await expect(composer).toHaveValue(first);
    await idea.click();
    await expect(prompt).toBeVisible({ timeout: 15_000 });
    await prompt.getByRole('button', { name: 'Discard changes' }).click();
    await expect(settings, 'Discard closes Settings onto the draft').toBeHidden({
      timeout: 15_000,
    });
    await expect(composer).toHaveValue(first);
    await expect(assistant.locator('.a-msg-user')).toHaveCount(0);
  });
});

// The terminal mode (Claude Code / Codex replace the chat) has no composer: an
// app's draft goes into the agent's prompt. So that it is never pasted BEHIND
// an open Settings nor dropped when the agent is not running yet, Settings
// closes through the same leave guard, and a request the agent cannot take yet
// is HELD under the terminal (its Paste button waits for the agent).
test('summon with a draft, terminal mode: Settings closes and the request is held until the agent runs', async () => {
  test.setTimeout(180_000);
  // The Claude Code terminal is a Pro feature (ai-pro.ts): the core runs with a
  // dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  await withBootedApp(
    'tw-summon-draft-term-e2e-',
    async ({ app, appPage, dump }) => {
      await appPage.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(
        true,
      );
      const assistant = await assistantPage(app);
      const settings = assistant.locator('.a-settings');
      // The terminal mode: the Claude provider's "Claude Code terminal" (Claude
      // Code not installed here).
      await assistant.locator('button.a-icon[aria-label="Settings"]').click();
      await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
      await chooseAiProvider(settings, 'Claude (Anthropic)');
      await settings.getByText('Claude Code terminal (allow subscription)').click();
      await assistant.getByRole('button', { name: 'Close settings' }).click();
      await expect(settings).toBeHidden();
      await expect(assistant.locator('.a-term-card')).toBeVisible({ timeout: 15_000 });

      // Settings open (nothing pending), then an app idea: Settings closes, the
      // request is held.
      await assistant.locator('button.a-icon[aria-label="Settings"]').click();
      await expect(settings).toBeVisible();
      await appPage.locator('#tab-ideas').click();
      const idea = appPage.locator('button.idea').first();
      await expect(idea).toBeVisible({ timeout: 15_000 });
      const first = (await idea.innerText()).trim();
      await idea.click();
      await expect(settings, 'a draft closes Settings in terminal mode too').toBeHidden({
        timeout: 15_000,
      });
      const held = assistant.locator('.a-term-held');
      await expect(held, 'the request is held, not lost').toContainText(first);
      await expect(held).toContainText('waits until Claude Code runs');
      await expect(held.getByRole('button', { name: 'Paste into Claude Code' })).toBeDisabled();

      // A pending change in Settings: the leave prompt first. Keep editing
      // stays in Settings with the NEW request held; Discard closes Settings
      // onto it.
      await assistant.locator('button.a-icon[aria-label="Settings"]').click();
      await assistant.locator('.a-set-nav-item', { hasText: /^Assistant$/ }).click();
      const instructions = assistant.locator('textarea.a-instructions');
      await expect(instructions).toBeVisible({ timeout: 15_000 });
      await poll(async () => (await instructions.inputValue()).length > 0, 15_000);
      await instructions.evaluate((el) => {
        const t = el as HTMLTextAreaElement;
        t.value += '\n\nsummon-draft-term-e2e\n';
        t.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const next = appPage.locator('button.idea').nth(1);
      const second = (await next.innerText()).trim();
      await next.click();
      const prompt = assistant.locator('.a-leave');
      await expect(prompt, 'the pending change is asked about').toBeVisible({ timeout: 15_000 });
      await prompt.getByRole('button', { name: 'Keep editing' }).click();
      await expect(settings, 'Keep editing stays in Settings').toBeVisible();
      await expect(held).toContainText(second);
      await next.click();
      await expect(prompt).toBeVisible({ timeout: 15_000 });
      await prompt.getByRole('button', { name: 'Discard changes' }).click();
      await expect(settings, 'Discard closes Settings onto the held request').toBeHidden({
        timeout: 15_000,
      });
      await expect(held).toContainText(second);

      // Forget it: the bar goes.
      await held.getByRole('button', { name: 'Forget this request' }).click();
      await expect(held).toHaveCount(0);
    },
    { TWEAKABLE_SERIAL: serial! },
  );
});

test('open settings: the app help links open the assistant Settings on the asked section', async () => {
  test.setTimeout(180_000);
  await withBootedApp('tw-open-settings-e2e-', async ({ app, appPage, dump }) => {
    await appPage.locator('#tab-tweakable-help').click();
    const links = appPage.locator('button.ui-link');
    await expect(links, 'the Tweakable help tab has its two settings links').toHaveCount(2, {
      timeout: 15_000,
    });

    // "Open the AI settings": the assistant comes up with Settings on its AI
    // section.
    await links.nth(0).click();
    expect(
      await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000),
      'the link must raise the assistant window' + dump(),
    ).toBe(true);
    const assistant = await assistantPage(app);
    await expect(assistant.locator('.a-settings'), 'Settings must open').toBeVisible({
      timeout: 15_000,
    });
    await expect(assistant.locator('.a-set-nav-item.active')).toHaveText(/^\s*(AI|IA)\s*$/);
    await expect(
      assistant.locator('input[name="billing"]').first(),
      'the AI pane (its billing choice) must show',
    ).toBeVisible();

    // "Open the Assistant's settings" (no section): Settings moves to its FIRST
    // section.
    await links.nth(1).click();
    await expect(assistant.locator('.a-set-nav-item.active')).toHaveText(/^\s*Assistant\s*$/, {
      timeout: 15_000,
    });
    await expect(assistant.locator('.a-set-nav-item').first()).toHaveClass(/active/);
  });
});

test('summon on the chat: the app asks for the chat, Settings closes (a plain summon keeps it)', async () => {
  test.setTimeout(180_000);
  await withBootedApp('tw-summon-chat-e2e-', async ({ app, appPage, dump }) => {
    // Settings open (the help tab's link to the Assistant's settings).
    await appPage.locator('#tab-tweakable-help').click();
    await appPage.locator('button.ui-link').nth(1).click();
    expect(
      await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000),
      'the link must raise the assistant window' + dump(),
    ).toBe(true);
    const assistant = await assistantPage(app);
    const settings = assistant.locator('.a-settings');
    await expect(settings).toBeVisible({ timeout: 15_000 });

    // A plain summon leaves the assistant as the user left it: Settings stays.
    await appPage.evaluate(() => (window as any).tweakable.assistant.summon());
    await assistant.waitForTimeout(1500);
    await expect(settings, 'a plain summon keeps Settings open').toBeVisible();

    // summonChat: Settings closes onto the chat, the composer focused.
    await appPage.evaluate(() => (window as any).tweakable.assistant.summonChat());
    await expect(settings, 'summonChat closes Settings').toBeHidden({ timeout: 15_000 });
    await expect(assistant.locator('textarea.a-composebox')).toBeFocused();
    await expect(assistant.locator('.a-msg-user')).toHaveCount(0);
  });
});
