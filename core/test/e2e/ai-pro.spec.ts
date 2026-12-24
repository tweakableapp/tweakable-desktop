// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the Pro-only AI choices (src/ai-pro.ts, the `ai` Pro feature) in
// a real core + assistant. (The Claude Code terminal is a Pro feature with a
// free trial: claude-code-trial.spec.ts.)
// Without Pro: every option stays listed, the Pro ones carry a "Pro" pill,
// picking one opens the "A Tweakable Pro feature" dialog naming the free
// options and switches NOTHING; the free ones (OpenAI, Claude with an API key,
// Gemini) switch at once; a saved Pro choice without Pro (what a lapsed or
// revoked serial leaves) shows the Pro banner and Settings > AI's locked
// notice. With a dev Pro serial: the same picks switch at once, no dialog. Also
// the Extended containment level (pro-features.ts `sharedFolders`): marked
// "Pro", refused with the same dialog without Pro (its Pro path is
// shared-folders.spec.ts, which runs with a dev Pro serial).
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
  aiProviderOption,
  devProSerial,
} from './core-harness';
import { currentVibePlatform } from '../../src/vibe';
import type { Browser, Page } from '@playwright/test';

/**
 * The slice of the shell's terminal bridge (src/shell-preload.ts) this spec
 * calls.
 */
type TerminalBridge = {
  available(): Promise<boolean>;
  start(cols: number, rows: number, agent: 'claude-code' | 'codex'): Promise<unknown>;
};

/**
 * Boot a fresh core (optionally with extra env), open the assistant, run `run`,
 * tear everything down.
 */
async function withAssistant(
  prefix: string,
  env: Record<string, string> | undefined,
  run: (h: { app: ElectronApplication; assistant: Page; dump: () => string }) => Promise<void>,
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
    await expect(welcome).toBeVisible({ timeout: 15_000 });
    await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
    await expect(welcome).toHaveCount(0);
    await appPage.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    await run({ app, assistant: await assistantPage(app), dump });
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function openAiSettings(assistant: Page) {
  await assistant.locator('button.a-icon[aria-label="Settings"]').click();
  await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
  return assistant.locator('.a-settings').first();
}

test('without Pro: Pro AI options are marked, refused with a dialog, the free ones switch', async () => {
  test.setTimeout(150_000);
  await withAssistant('tw-ai-pro-e2e-', undefined, async ({ assistant }) => {
    // A fresh install opens on the "Connect an AI" screen; put it aside ("Not
    // now"). The default behind it (Claude with your own API key) is free, so
    // the banner only asks to configure it.
    await assistant.locator('section.cx').getByRole('button', { name: 'Not now' }).click({
      timeout: 15_000,
    });
    const banner = assistant.locator('.a-setup[role="alert"]');
    await expect(banner).toContainText('Configure the AI to get started', { timeout: 15_000 });

    const settings = await openAiSettings(assistant);
    const providerBtn = settings.locator('.a-rsel-btn');
    await expect(providerBtn).toContainText('Claude (Anthropic)');
    await expect(settings.getByRole('radio', { name: 'Use my own API key' })).toBeChecked();
    const locked = settings.locator('.a-ai-locked');
    await expect(locked).toHaveCount(0);

    // The list: Pro providers carry the pill, the free ones do not.
    await providerBtn.click();
    const option = (label: string) => aiProviderOption(settings, label);
    await expect(option('Ollama (local)').locator('.a-pro-pill')).toHaveText('Pro');
    await expect(option('OpenRouter').locator('.a-pro-pill')).toHaveCount(1);
    await expect(option('OpenAI').locator('.a-pro-pill')).toHaveCount(0);
    await expect(option('Google Gemini').locator('.a-pro-pill')).toHaveCount(0);
    await expect(option('Claude (Anthropic)').locator('.a-pro-pill')).toHaveCount(0);

    // A Pro provider: the dialog, nothing switched.
    await option('Ollama (local)').click();
    const dialog = assistant.getByRole('alertdialog');
    await expect(dialog).toContainText('A Tweakable Pro feature');
    await expect(dialog).toContainText('Ollama (local) needs Tweakable Pro');
    await expect(dialog).toContainText('Google Gemini - your API key');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(providerBtn).toContainText('Claude (Anthropic)');

    // The keyboard reaches the same gate: End = the last option (the custom
    // endpoint, Pro).
    await providerBtn.focus();
    await assistant.keyboard.press('ArrowDown');
    await expect(settings.getByRole('listbox')).toBeVisible();
    // A pointer resting over the list must not steal the highlight: End scrolls
    // the list, and Chromium then sends mouseenter to the option that slid
    // under the still pointer (which would pick LM Studio here).
    await settings.getByRole('listbox').hover();
    await assistant.keyboard.press('End');
    await assistant.evaluate(
      () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          ),
        ),
    );
    await expect(settings.locator('.a-rsel-list .a-rsel-active')).toContainText('Custom endpoint');
    await assistant.keyboard.press('Enter');
    await expect(dialog).toContainText('Custom endpoint (OpenAI-compatible) needs Tweakable Pro');
    await assistant.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // The Claude Code terminal (where the core offers the terminal): a Pro
    // feature WITH a free trial (its whole path: claude-code-trial.spec.ts) -
    // marked Pro + "Free 14-day trial", and picking it switches at once.
    const claudeCode = settings.locator('label').filter({
      hasText: 'Claude Code terminal (allow subscription)',
    });
    if (await claudeCode.count()) {
      await expect(claudeCode.locator('.a-trial-note')).toHaveText('Free 14-day trial');
      await claudeCode.click();
      await expect(dialog).toHaveCount(0);
      await expect(settings.getByRole('radio', { name: /Claude Code terminal/ })).toBeChecked();
      await settings.getByRole('radio', { name: 'Use my own API key' }).check();
      await expect(settings.getByRole('radio', { name: 'Use my own API key' })).toBeChecked();
    }

    // The core does not refuse it during its trial (where it offers the
    // terminal at all): not installed on this fresh machine - and trying does
    // not start the trial's clock.
    const started = await assistant.evaluate(async () => {
      const t = (window as unknown as { shell: { terminal: TerminalBridge } }).shell.terminal;
      if (!(await t.available())) return null;
      return t.start(80, 24, 'claude-code');
    });
    if (started) expect(started).toEqual({ ok: false, error: 'not-installed' });

    // A free provider switches at once, no dialog.
    await chooseAiProvider(settings, 'OpenAI');
    await expect(dialog).toHaveCount(0);
    await expect(providerBtn).toContainText('OpenAI');

    // Mistral, where the core offers the Mistral Vibe terminal: free through
    // it (its API key stays Pro) - no pill, and picking it picks that
    // terminal at once.
    if (currentVibePlatform()) {
      await providerBtn.click();
      await expect(option('Mistral').locator('.a-pro-pill')).toHaveCount(0);
      await option('Mistral').click();
      await expect(dialog).toHaveCount(0);
      await expect(providerBtn).toContainText('Mistral');
      await expect(
        settings.getByRole('radio', { name: 'Mistral Vibe terminal (allow Mistral account)' }),
      ).toBeChecked();
      await expect(
        settings.locator('label').filter({ hasText: 'Use my own API key' }).locator('.a-pro-pill'),
      ).toHaveText('Pro');
    }

    // "Enter a Pro serial" leads to the License section.
    await chooseAiProvider(settings, 'DeepSeek');
    await dialog.getByRole('button', { name: 'Enter a Pro serial' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      assistant.locator('.a-set-nav-item.active, .a-set-nav-item[aria-current]').first(),
    ).toContainText('License');

    // A saved Pro choice without Pro (as a lapsed or revoked serial leaves it):
    // the core keeps the choice but refuses it, the panel's banner says why,
    // and Settings > AI shows it locked (the AI nav entry's warning names it
    // too).
    await assistant.evaluate(async () => {
      const bridge = (
        window as unknown as { assistant: { setConfig(p: object): Promise<unknown> } }
      ).assistant;
      await bridge.setConfig({ provider: 'ollama' });
    });
    await assistant.reload();
    const notNow = assistant.locator('section.cx').getByRole('button', { name: 'Not now' });
    if (await notNow.isVisible({ timeout: 5_000 }).catch(() => false)) await notNow.click();
    await expect(banner).toContainText('This AI option needs Tweakable Pro', { timeout: 15_000 });
    const settingsAgain = await openAiSettings(assistant);
    const lockedAgain = settingsAgain.locator('.a-ai-locked');
    await expect(lockedAgain).toContainText('Ollama (local) needs Tweakable Pro');
    await expect(lockedAgain.getByRole('button', { name: 'Enter a Pro serial' })).toBeVisible();
    await expect(assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ })).toHaveAttribute(
      'title',
      /needs Tweakable Pro/,
    );
  });
});

test('without Pro: the Extended containment level is marked and refused; Confined + Unconfined stay free', async () => {
  test.setTimeout(150_000);
  await withAssistant('tw-extended-pro-e2e-', undefined, async ({ assistant }) => {
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await assistant
      .locator('.a-set-nav-item')
      .filter({ hasText: /^Containment$/ })
      .click();
    const settings = assistant.locator('.a-settings').first();
    const level = (id: string) => settings.locator(`input[name="ctLevel"][value="${id}"]`);
    await expect(level('confined')).toBeChecked({ timeout: 15_000 });
    await expect(
      settings
        .locator('label.a-radio')
        .filter({ has: assistant.locator('input[name="ctLevel"][value="extended"]') })
        .locator('.a-pro-pill'),
    ).toHaveText('Pro');

    // Extended: the dialog names the free levels; nothing is selected, no
    // restart is offered.
    await level('extended').click();
    const dialog = assistant.getByRole('alertdialog');
    await expect(dialog).toContainText('The Extended level');
    await expect(dialog).toContainText('Confined - the app folder only');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(level('confined')).toBeChecked();
    await expect(settings.getByText('Shared folders (read-only)')).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Restart to apply' })).toHaveCount(0);

    // Unconfined stays free: selectable, no dialog (its own acknowledgement
    // guards the restart).
    await level('unconfined').check();
    await expect(dialog).toHaveCount(0);
    await expect(level('unconfined')).toBeChecked();
  });
});

test('with Pro: the Pro AI options switch at once', async () => {
  test.setTimeout(150_000);
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  await withAssistant('tw-ai-pro-on-e2e-', { TWEAKABLE_SERIAL: serial! }, async ({ assistant }) => {
    // Pro is registered: the "Connect an AI" screen's recommended Claude
    // subscription needs nothing more.
    const subscription = assistant.locator('section.cx button.cx-card').first();
    await expect(subscription).toContainText('A Claude subscription', { timeout: 15_000 });
    await expect(subscription).not.toContainText('Needs Pro');
    const settings = await openAiSettings(assistant);
    await chooseAiProvider(settings, 'Ollama (local)');
    await expect(assistant.getByRole('alertdialog')).toHaveCount(0);
    await expect(settings.locator('.a-rsel-btn')).toContainText('Ollama (local)');
    // The pill still marks it as a Pro option.
    await expect(settings.locator('.a-rsel-btn .a-pro-pill')).toHaveText('Pro');

    // The Claude Code terminal (where the core offers it): its Model is a
    // dropdown of Claude Code's aliases (saved at once) + "Other model name..."
    // that opens the free-text field for a full name.
    await chooseAiProvider(settings, 'Claude (Anthropic)');
    const claudeCode = settings.getByText('Claude Code terminal (allow subscription)');
    if (await claudeCode.count()) {
      await claudeCode.click();
      const getModel = () =>
        assistant.evaluate(() =>
          (
            window as unknown as { assistant: { getConfig(): Promise<{ model: string }> } }
          ).assistant.getConfig(),
        );
      const modelSelect = settings.getByRole('combobox', { name: 'Claude Code model' });
      const modelInput = settings.getByRole('textbox', { name: 'Model name' });
      await expect(modelSelect).toBeVisible({ timeout: 15_000 });
      // The default (a full model name) shows as "Other", with the field open.
      await expect(modelSelect).toHaveValue('__other');
      await expect(modelInput).toBeVisible();

      await modelSelect.selectOption('sonnet');
      expect(await poll(async () => (await getModel()).model === 'sonnet', 10_000)).toBe(true);
      await expect(modelInput).toHaveCount(0);
      await expect(settings.getByRole('button', { name: 'Save model' })).toHaveCount(0);

      // "Other": the field opens empty; a typed full name is saved with Save
      // model and stays "Other".
      await modelSelect.selectOption('__other');
      await expect(modelInput).toHaveValue('');
      await modelInput.fill('claude-sonnet-5-5');
      await settings.getByRole('button', { name: 'Save model' }).click();
      expect(await poll(async () => (await getModel()).model === 'claude-sonnet-5-5', 10_000)).toBe(
        true,
      );
      await expect(modelSelect).toHaveValue('__other');
      await expect(modelInput).toHaveValue('claude-sonnet-5-5');

      // A typed alias, once saved, goes back to the dropdown.
      // (Typing it must not hide the field before it is saved.)
      await modelInput.fill('opus');
      await expect(modelInput).toBeVisible();
      await settings.getByRole('button', { name: 'Save model' }).click();
      await expect(modelSelect).toHaveValue('opus');
      await expect(modelInput).toHaveCount(0);
    }
  });
});
