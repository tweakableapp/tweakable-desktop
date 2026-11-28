// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: Settings that wait for a button. Most settings save the
// moment they change, but the containment LEVEL only applies through "Restart
// to apply", and the Assistant / AI sections' drafts (here: this app's
// AGENTS.md, a typed model) only through their Save buttons. Leaving the
// section reloads it on return, so without a guard such a change would be
// dropped silently. So:
//   - the level's apply bar sits right under the level choice (before the
//     Network part), not at the bottom;
//   - every way out of the section (another section, closing Settings) first
//     asks: apply / save, discard, or keep editing - and each answer does what
//     it says.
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
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  devProSerial,
} from './core-harness';

test('settings: a change that waits for a button is shown where it is made and guarded on the way out', async () => {
  test.setTimeout(150_000);
  // The Extended level is a Pro feature (pro-features.ts `sharedFolders`): the
  // core runs with a dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-leave-guard-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_SERIAL: serial! },
  });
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

    const nav = (label: string) =>
      a.locator('.a-set-nav-item', { hasText: new RegExp(`^${label}$`) });
    const prompt = a.locator('.a-leave');
    const level = (id: string) => a.locator(`input[name="ctLevel"][value="${id}"]`);

    // ---- The containment level ----
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await nav('Containment').click();
    await expect(level('confined'), 'the saved level is Confined').toBeChecked({ timeout: 15_000 });
    await expect(a.locator('.a-pending')).toHaveCount(0);
    await level('extended').check();

    // The apply bar shows right under the choice - before the Network heading,
    // not at the section's end.
    const pending = a.locator('.a-pending');
    await expect(pending).toBeVisible();
    await expect(pending.getByRole('button', { name: 'Restart to apply' })).toBeVisible();
    const beforeNetwork = await a.evaluate(() => {
      const bar = document.querySelector('.a-pending');
      const net = [...document.querySelectorAll('.a-set-pane h2')].find(
        (h) => h.textContent?.trim() === 'Network',
      );
      return (
        !!bar && !!net && !!(bar.compareDocumentPosition(net) & Node.DOCUMENT_POSITION_FOLLOWING)
      );
    });
    expect(beforeNetwork, 'the apply bar sits before the Network part').toBe(true);

    // Another section -> asked first; "Keep editing" stays, the choice intact.
    await nav('AI').click();
    await expect(prompt, 'leaving with an unapplied level asks first').toBeVisible();
    await expect(prompt).toContainText('containment level');
    await expect(prompt.getByRole('button', { name: 'Restart to apply' })).toBeVisible();
    await prompt.getByRole('button', { name: 'Keep editing' }).click();
    await expect(prompt).toBeHidden();
    await expect(nav('Containment')).toHaveAttribute('aria-current', 'true');
    await expect(level('extended')).toBeChecked();

    // Closing Settings -> asked too; "Discard changes" drops the choice and
    // closes.
    await a.locator('button.a-set-x[aria-label="Close settings"]').click();
    await expect(prompt).toBeVisible();
    await prompt.getByRole('button', { name: 'Discard changes' }).click();
    await expect(prompt).toBeHidden();
    await expect(a.locator('.a-settings[aria-label="Settings"]')).toBeHidden();

    // Reopened: the saved level, nothing pending, and leaving does not ask.
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await expect(level('confined')).toBeChecked({ timeout: 15_000 });
    await expect(a.locator('.a-pending')).toHaveCount(0);

    // ---- An Assistant-section draft: this app's instructions (AGENTS.md) ----
    await nav('Assistant').click();
    await expect(prompt, 'nothing pending -> no prompt').toBeHidden();
    const instructions = a.locator('textarea.a-instructions');
    await expect(instructions).toBeVisible({ timeout: 15_000 });
    await poll(async () => (await instructions.inputValue()).length > 0, 15_000);
    const marker = `\n\nleave-guard-e2e-${Date.now()}\n`;
    await instructions.evaluate((el, m) => {
      const t = el as HTMLTextAreaElement;
      t.value += m;
      t.dispatchEvent(new Event('input', { bubbles: true }));
    }, marker);

    // Another section -> asked; "Save" saves it and goes on.
    await nav('Containment').click();
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText("This app's instructions");
    await prompt.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(nav('Containment')).toHaveAttribute('aria-current', 'true');

    // Back on Assistant (reloaded from disk): the saved text is there.
    await nav('Assistant').click();
    await expect(prompt).toBeHidden();
    await poll(async () => (await instructions.inputValue()).includes(marker.trim()), 15_000);
    expect(await instructions.inputValue(), 'the instructions were saved').toContain(marker.trim());

    // ---- An AI-section draft: a typed model (Claude with a key: a free
    //      choice)
    await nav('AI').click();
    await expect(prompt).toBeHidden();
    const savedModel = () => a.evaluate(async () => (await window.assistant.getConfig()).model);
    const model = a.getByRole('textbox', { name: 'Model name' });
    await expect(model).toBeVisible({ timeout: 15_000 });
    const before = await savedModel();
    await expect(model).toHaveValue(before);

    // "Discard changes" puts the saved model back.
    await model.fill('leave-guard-discarded');
    await nav('Chat').click();
    await expect(prompt).toContainText('The model');
    await prompt.getByRole('button', { name: 'Discard changes' }).click();
    await expect(nav('Chat')).toHaveAttribute('aria-current', 'true');
    expect(await savedModel(), 'nothing saved').toBe(before);
    await nav('AI').click();
    await expect(model).toHaveValue(before);

    // "Save" saves it and goes on.
    await model.fill('leave-guard-saved');
    await nav('Chat').click();
    await expect(prompt).toContainText('The model');
    await prompt.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(nav('Chat')).toHaveAttribute('aria-current', 'true');
    expect(await savedModel(), 'the model was saved').toBe('leave-guard-saved');
    await nav('AI').click();
    await expect(model).toHaveValue('leave-guard-saved');
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
