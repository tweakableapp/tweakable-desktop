// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: Settings > Changes history's own actions
// (shell/src/HistorySettings.svelte) on two applied versions + the original.
// The star bookmarks a version and stays after a reload; a double-click on a
// title, or its Rename pencil (shown on the row's hover), renames it in place
// (Enter saves, the name survives a reload); "Restore this version" asks first
// (Cancel changes nothing), then lays that version back as a NEW version on
// top, says so in a toast, and logs it in the conversation - the running code
// is that version again, and the newer version stays in the list.
// (terminal-preview.spec covers "Undo just this"; the "what changed" overlay is
// VersionDiff, review-panel's FileDiffs.)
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
  shell: {
    getHistory: (
      offset: number,
      limit: number,
    ) => Promise<{
      entries: { oid: string; title: string; starred: boolean; name: string }[];
      applied: string | null;
    }>;
  };
};

test('changes history: star, rename and restore a version', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-history-actions-e2e-'));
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
    // Developer + details: the review panel lists the files at once, no "What
    // changed" summary (a model call).
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({ techLevel: 'developer-details' }),
    );
    await a.reload();

    // ---- Two applied versions, like an agent's edits: "one", then "two" on
    //      top
    const notes = path.join(stagedAppDir(home), 'src', 'lib', 'common', 'notes.ts');
    const pending = a.locator('button.a-tool-action.pending');
    const review = a.locator('.a-rv[role="dialog"]');
    const applyEdit = async (mark: string) => {
      fs.appendFileSync(notes, `\n// e2e history-actions ${mark}\n`);
      await expect(pending, `edit "${mark}" becomes a pending change`).toBeVisible({
        timeout: 30_000,
      });
      await pending.click();
      await expect(review.locator('.a-rv-file')).toHaveCount(1, { timeout: 15_000 });
      await review.locator('.a-rv-footer').getByRole('button', { name: 'Apply changes' }).click();
      await expect(review).toHaveCount(0, { timeout: 60_000 });
      await expect(pending).toHaveCount(0, { timeout: 30_000 });
    };
    await applyEdit('one');
    await applyEdit('two');
    const history = () => a.evaluate(() => (window as unknown as Bridge).shell.getHistory(0, 50));
    expect(
      await poll(async () => (await history()).entries.length === 2, 30_000),
      'two applied versions',
    ).toBe(true);
    const [newer, older] = (await history()).entries;

    // ---- Settings > Changes history: newest first, the original last ----
    const settings = a.locator('.a-settings').first();
    const openHistory = async () => {
      await a.locator('button.a-icon[aria-label="Settings"]').click();
      await a
        .locator('.a-set-nav-item')
        .filter({ hasText: /^Changes history$/ })
        .click();
      await expect(rows).toHaveCount(3, { timeout: 15_000 });
    };
    const closeSettings = async () => {
      await settings.locator('button.a-set-x[aria-label="Close settings"]').click();
      await expect(settings).toBeHidden({ timeout: 15_000 });
    };
    const rows = settings.locator('.a-vh-item');
    await openHistory();
    await expect(rows.nth(0).locator('.a-vh-current')).toBeVisible();
    await expect(rows.nth(2).locator('.a-vh-base')).toBeVisible();
    await expect(rows.nth(1).locator('.a-vh-title')).toHaveText(older.title);

    // ---- The star: on, kept by the core, still on after a reload ----
    const star = rows.nth(1).locator('.a-vh-star');
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    expect(
      await poll(
        async () => (await history()).entries.find((e) => e.oid === older.oid)?.starred === true,
        10_000,
      ),
      'the star is saved',
    ).toBe(true);

    // ---- Rename in place: Escape cancels, Enter saves ----
    await rows.nth(1).locator('.a-vh-title').dblclick();
    const field = rows.nth(1).getByRole('textbox', { name: 'Version name' });
    await expect(field).toBeFocused();
    await field.fill('Not kept');
    await field.press('Escape');
    await expect(rows.nth(1).locator('.a-vh-title')).toHaveText(older.title);
    // The pencil: hidden until the row is hovered (or holds the focus), then
    // the same rename.
    const pencil = rows.nth(1).getByRole('button', { name: 'Rename', exact: true });
    await rows.nth(0).hover();
    await a.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(pencil).toHaveCSS('opacity', '0');
    await rows.nth(1).hover();
    await expect(pencil).toHaveCSS('opacity', '1');
    await pencil.click();
    await expect(field).toBeFocused();
    await field.fill('  The   first   one ');
    await field.press('Enter');
    await expect(rows.nth(1).locator('.a-vh-title')).toHaveText('The first one', {
      timeout: 15_000,
    });
    expect((await history()).entries.find((e) => e.oid === older.oid)?.name).toBe('The first one');

    // Both survive Settings being closed and opened again (the list is read
    // from the core).
    await closeSettings();
    await openHistory();
    await expect(rows.nth(1).locator('.a-vh-star')).toHaveAttribute('aria-pressed', 'true');
    await expect(rows.nth(1).locator('.a-vh-title')).toHaveText('The first one');

    // ---- Restore asks first; Cancel changes nothing ----
    await expect(
      rows.nth(0).locator('.a-vh-restore'),
      'the current one has no restore',
    ).toHaveCount(0);
    await rows.nth(1).locator('.a-vh-restore').click();
    await expect(rows.nth(1).locator('.a-vh-note')).toBeVisible();
    await rows.nth(1).locator('.a-vh-confirm').getByRole('button', { name: 'Cancel' }).click();
    await expect(rows.nth(1).locator('.a-vh-note')).toHaveCount(0);
    expect((await history()).entries).toHaveLength(2);

    // ---- Restore: a new version on top, the code back to "one", a toast and
    //      the conversation's log line
    await rows.nth(1).locator('.a-vh-restore').click();
    await rows.nth(1).locator('.a-vh-confirm').getByRole('button', { name: 'Restore' }).click();
    await expect(settings.locator('.a-toast[data-kind="ok"]')).toContainText(
      'Restored "The first one". The app now runs that version.',
      { timeout: 120_000 },
    );
    await expect(rows).toHaveCount(4, { timeout: 15_000 });
    await expect(rows.nth(0).locator('.a-vh-title')).toHaveText('Restore: The first one');
    await expect(rows.nth(0).locator('.a-vh-current')).toBeVisible();
    await expect(rows.nth(1).locator('.a-vh-title'), 'the newer version stays').toHaveText(
      newer.title,
    );
    const after = await history();
    expect(after.entries[0].title).toBe('Restore: The first one');
    expect(after.applied).toBe(after.entries[0].oid);
    const code = fs.readFileSync(notes, 'utf8');
    expect(code).toContain('e2e history-actions one');
    expect(code).not.toContain('e2e history-actions two');

    await closeSettings();
    // The two applies logged their notice too; the restore's comes last.
    await expect(a.locator('.a-msg-event')).toHaveCount(3);
    await expect(a.locator('.a-msg-event').last()).toContainText(
      'You restored an earlier version: The first one',
    );
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
