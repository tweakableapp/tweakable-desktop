// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the user's technical level - how the assistant talks to
// them. Settings > Assistant is the FIRST section and hosts the Technical level
// choice (with an example reply) above this app's Instructions (not under AI).
// Until a level is picked, the chat asks once ("How comfortable are you with
// code?") as soon as the AI is usable; any answer saves the level and the
// question goes away for good. The panel follows the level too: at
// Non-technical the review folds the file list + diffs under "Show the code
// changes" (other levels show them at once).
// Boots the core like ai-not-configured.spec (throwaway HOME, the app's
// assistant button over CDP).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  stagedAppDir,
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
    getConfig: () => Promise<{ techLevel: string; techLevelChosen: boolean }>;
  };
};

test('technical level: asked once when the AI is ready, then set in Settings > Assistant', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-tech-level-e2e-'));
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
    const a = await assistantPage(app);
    const getConfig = () => a.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

    // A fresh install: no level chosen yet (the assistant uses Standard), and
    // the AI is not set up, so only the "Connect an AI" screen shows - one step
    // at a time.
    expect(await getConfig()).toMatchObject({ techLevel: 'standard', techLevelChosen: false });
    const ask = a.locator('.a-setup-info');
    await expect(a.locator('section.cx')).toContainText('Connect an AI', { timeout: 15_000 });
    await expect(ask).toHaveCount(0);

    // Once the AI is usable (a saved key is enough), the panel asks the
    // question.
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({
        billing: 'key',
        provider: 'anthropic',
        key: 'sk-e2e-test-key',
      }),
    );
    await a.reload();
    await expect(ask, 'the level question shows once the AI is ready').toBeVisible({
      timeout: 15_000,
    });
    await expect(ask).toContainText('How comfortable are you with code?');

    // Any answer saves the level and the question goes away.
    await ask.getByRole('button', { name: 'Not at all' }).click();
    await expect(ask).toHaveCount(0);
    expect(await getConfig()).toMatchObject({ techLevel: 'beginner', techLevelChosen: true });

    // Settings opens on Assistant - the FIRST section - with the chosen level
    // and its example reply.
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    const navItems = a.locator('.a-set-nav-item');
    await expect(navItems.first()).toHaveText('Assistant');
    await expect(navItems.first()).toHaveAttribute('aria-current', 'true');
    const pane = a.locator('.a-set-pane');
    const select = pane.locator('select').first();
    const sample = pane.locator('.a-techlevel-sample');
    await expect(select).toHaveValue('beginner');
    await expect(sample).toContainText('The Save button is now green');

    // Changing the level saves it at once and updates the example: Developer
    // gives the gist, Developer (+ technical details) the exact code.
    await select.selectOption('developer');
    await expect(sample).toContainText('a CSS rule in the main page component');
    await expect(sample).not.toContainText('src/routes/+page.svelte');
    await poll(async () => (await getConfig()).techLevel === 'developer', 10_000);
    await select.selectOption('developer-details');
    await expect(sample).toContainText('src/routes/+page.svelte');
    await poll(async () => (await getConfig()).techLevel === 'developer-details', 10_000);

    // This app's Instructions live here, below the level - not under AI.
    await expect(pane.locator('textarea.a-instructions')).toBeVisible();
    await navItems.filter({ hasText: /^AI$/ }).click();
    await expect(pane.locator('input[name="billing"]').first()).toBeVisible();
    await expect(pane.locator('textarea.a-instructions')).toHaveCount(0);

    // A reload never asks again.
    await a.reload();
    await expect(a.locator('.a-composer, textarea').first()).toBeVisible({ timeout: 15_000 });
    await expect(ask).toHaveCount(0);

    // ---- The review follows the level ----
    // Drop the fake key first, so the review's "What changed" summary (a model
    // call) is skipped offline instead of reaching the provider with it.
    await a.evaluate(() => (window as unknown as Bridge).assistant.setConfig({ key: '' }));
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({ techLevel: 'beginner' }),
    );
    await a.reload();
    // A pending change: an edit to a tracked app source file, like an agent
    // edit (review-pill.spec).
    const edited = path.join(stagedAppDir(home), 'src', 'lib', 'common', 'context.svelte.ts');
    fs.appendFileSync(edited, '\n// e2e tech-level pending-change marker\n');
    const review = a.locator('button.a-tool-action.pending');
    await expect(review, 'the edit becomes a pending change').toBeVisible({ timeout: 30_000 });
    await review.click();
    const panel = a.locator('.a-rv[role="dialog"]');
    await expect(panel.locator('.a-rv-file').first()).toHaveCount(0);
    const toggle = panel.locator('.a-rv-code-toggle');
    await expect(toggle, 'Non-technical folds the code').toContainText(
      'Show the code changes (1 file)',
    );
    await toggle.click();
    await expect(panel.locator('.a-rv-file')).toHaveCount(1);
    await panel.locator('.a-set-x').click();

    // Any other level shows the files at once, with no toggle.
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({ techLevel: 'developer' }),
    );
    await a.reload();
    await a.locator('button.a-tool-action.pending').click({ timeout: 15_000 });
    await expect(panel.locator('.a-rv-file')).toHaveCount(1, { timeout: 15_000 });
    await expect(panel.locator('.a-rv-code-toggle')).toHaveCount(0);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
