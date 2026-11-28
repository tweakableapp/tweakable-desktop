// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the change review panel (shell/src/Review.svelte) itself. An
// edit landing while it is open refreshes the list in place and says so;
// Discard (after its confirm) and Apply act on what the panel shows, close it
// and clear the pending state. (review-pill.spec covers how it opens,
// tech-level.spec what each level shows, apply-reviewed-head.spec the core's
// refusal of a stale list.)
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
  assistant: { setConfig: (p: Record<string, unknown>) => Promise<unknown> };
};

test('review panel: a live refresh, Discard after its confirm, and Apply', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-review-panel-e2e-'));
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
    // Developer + details: the files show at once and no "What changed" summary
    // (a model call) is asked.
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({ techLevel: 'developer-details' }),
    );
    await a.reload();

    // Edits to tracked app sources, like an agent's.
    const src = path.join(stagedAppDir(home), 'src');
    const edit = (rel: string, mark: string) =>
      fs.appendFileSync(path.join(src, rel), `\n// e2e review-panel ${mark}\n`);
    const pending = a.locator('button.a-tool-action.pending');
    const panel = a.locator('.a-rv[role="dialog"]');
    const files = panel.locator('.a-rv-file');
    const updated = panel.locator('.a-rv-updated');

    // ---- An edit landing while the panel is open: the list refreshes in place
    //      and says so
    edit('lib/common/notes.ts', 'one');
    await expect(pending, 'the edit becomes a pending change').toBeVisible({ timeout: 30_000 });
    await pending.click();
    await expect(files).toHaveCount(1, { timeout: 15_000 });
    await expect(panel.locator('.a-rv-count')).toHaveText('1');
    await expect(updated).toHaveCount(0);
    await expect(panel.locator('.a-rv-d2h'), 'the first file opens').toBeVisible();
    edit('lib/common/context.svelte.ts', 'two');
    await expect(files, 'the second edit joins the list').toHaveCount(2, { timeout: 30_000 });
    await expect(updated).toBeVisible();
    await expect(panel.locator('.a-rv-file.current'), 'the open file stays selected').toContainText(
      'notes.ts',
    );

    // ---- Discard asks first; Cancel keeps everything ----
    const footer = panel.locator('.a-rv-footer');
    await footer.getByRole('button', { name: 'Discard changes' }).click();
    await expect(footer.locator('.a-rv-confirm')).toBeVisible();
    await footer.getByRole('button', { name: 'Cancel' }).click();
    await expect(footer.locator('.a-rv-confirm')).toHaveCount(0);
    await footer.getByRole('button', { name: 'Discard changes' }).click();
    await footer.locator('.a-btn-danger').click();
    await expect(panel, 'Discard closes the panel').toHaveCount(0, { timeout: 30_000 });
    await expect(pending, 'nothing pending any more').toHaveCount(0, { timeout: 30_000 });
    expect(fs.readFileSync(path.join(src, 'lib/common/notes.ts'), 'utf8')).not.toContain(
      'e2e review-panel one',
    );

    // ---- Apply: the panel closes, nothing stays pending ----
    edit('lib/common/notes.ts', 'three');
    await expect(pending).toBeVisible({ timeout: 30_000 });
    await pending.click();
    await expect(files).toHaveCount(1, { timeout: 15_000 });
    await panel.locator('.a-rv-footer').getByRole('button', { name: 'Apply changes' }).click();
    await expect(panel, 'Apply closes the panel').toHaveCount(0, { timeout: 60_000 });
    await expect(pending, 'nothing pending any more').toHaveCount(0, { timeout: 30_000 });
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
