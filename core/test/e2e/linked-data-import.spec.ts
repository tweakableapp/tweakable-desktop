// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: Import asks to replace the data, through the real Git dialog. The
// folder's tweakable-data/ is first written by this core ("Write data now"),
// then edited the way another computer's commit + a pull would leave it
// (another value, hash, date and machine). Checked here:
//   - "Commit the data too" never overwrites that foreign data on its own
//     (Import asks first);
//   - a data-only Import with "Replace": a safety export of the current data
//     first, then the app restarts on the folder's data;
//   - code + data: the data waits for the Apply of the imported change, then
//     goes in with it;
//   - a discarded import drops its staged data;
//   - "Keep my current data" keeps it, and the same folder data is not offered
//     again.
// Needs git and a dev Pro serial (skipped otherwise).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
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
  dataDirFor,
} from './core-harness';
import { findGit, macDeveloperDir } from '../../src/linked-git';

function setMarker(dbFile: string, value: string): void {
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS e2e_marker (v TEXT)');
    db.exec('DELETE FROM e2e_marker');
    db.prepare('INSERT INTO e2e_marker (v) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function markerOf(dbFile: string): string | null {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return (db.prepare('SELECT v FROM e2e_marker').get() as { v: string } | undefined)?.v ?? null;
  } finally {
    db.close();
  }
}

/**
 * Make the folder's data look like another computer's: the marker row's value,
 * a new hash, an older date.
 */
function makeForeign(folder: string, value: string, tag: string): void {
  const dir = path.join(folder, 'tweakable-data');
  const table = path.join(dir, 'tables', 'e2e_marker.sql');
  fs.writeFileSync(table, fs.readFileSync(table, 'utf8').replace(/,'[^']*'\);/, `,'${value}');`));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({
      ...meta,
      hash: `sha256:${tag}`,
      machine: 'other-pc',
      writtenAt: '2026-10-01T09:00:00.000Z',
    }),
  );
}

/**
 * Every safety export written so far (in the home folder or its Downloads).
 */
function safetyExports(home: string): string[] {
  return [home, path.join(home, 'Downloads')]
    .filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d).filter((n) => n.includes('data-before-restore')));
}

test('Import offers the folder data: replace now, with an Apply, dropped on discard, or kept', async () => {
  const gitBin = findGit({ macDeveloperDir: macDeveloperDir() });
  test.skip(!gitBin, 'needs git');
  test.setTimeout(300_000);
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linked-import-e2e-')));
  const folder = path.join(home, 'repos', 'my-app');
  fs.mkdirSync(folder, { recursive: true });
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => {
    const r = spawnSync(gitBin!, args, { cwd: folder, env, encoding: 'utf8' });
    expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
    return r.stdout.trim();
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'E2E User');
  git('config', 'user.email', 'e2e@example.com');

  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { GIT_CONFIG_NOSYSTEM: '1', TWEAKABLE_SERIAL: serial! },
  });
  const out = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await out.sawMarker('[app] window shown', 90_000), out.dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const dbFile = path.join(dataDirFor(userData), 'data.db');
    setMarker(dbFile, 'mine');

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), out.dump()).toBe(
      true,
    );
    const a = await assistantPage(app);
    const dlg = a.locator('.a-gitc');
    const openDialog = async () => {
      await a.locator('.a-settings').getByRole('button', { name: 'Git', exact: true }).click();
      await expect(dlg.locator('.a-gitc-strip')).toBeVisible({ timeout: 15_000 });
    };
    const closeDialog = async () => {
      await dlg.getByRole('button', { name: 'Close' }).click();
      await expect(dlg).toHaveCount(0);
    };
    const replaceRadio = dlg.getByRole('radio', { name: /^Replace this app’s data with it/ });
    const keepRadio = dlg.getByRole('radio', { name: 'Keep my current data' });
    const stagedDir = () =>
      fs
        .readdirSync(path.join(userData, 'apps'), { recursive: true, withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name === 'pending-import-data');

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, folder);
    await a.getByRole('button', { name: 'Link a folder…' }).click();
    await expect(a.locator('.a-toast[data-kind="ok"]')).toContainText('Linked.');
    const dataRow = a.locator('.a-field', { hasText: 'Commit the data too' });
    await dataRow.locator('.switch').click();
    await dataRow.getByRole('button', { name: 'Write data now' }).click();
    // The toast holds its text twice (the title + the screen reader's region).
    await expect(
      a.locator('.tst-title', { hasText: /Data written to tweakable-data\// }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await openDialog();
    await dlg.locator('textarea').fill('First version');
    await dlg.getByRole('button', { name: 'Commit', exact: true }).click();
    await expect(dlg.locator('.a-gitc-done')).toBeVisible({ timeout: 30_000 });
    await closeDialog();

    // ---- Another computer's data arrives: never overwritten by the automatic
    //      write, offered by Import
    makeForeign(folder, 'theirs-1', 'one');
    setMarker(dbFile, 'mine-2'); // this app's data changed too
    await openDialog();
    expect(
      fs.readFileSync(path.join(folder, 'tweakable-data', 'tables', 'e2e_marker.sql'), 'utf8'),
    ).toContain(`'theirs-1'`);
    // Data only: its own heading and text (no code to review), the when / where
    // line, no "also holds".
    await expect(
      dlg.getByRole('heading', { name: 'Bring your folder’s data into this app' }),
    ).toBeVisible();
    await expect(dlg.getByText(/There is no code to review/)).toBeVisible();
    await expect(dlg.getByText(/^Saved .* on other-pc/)).toBeVisible();
    await expect(dlg.getByText(/also holds this app’s data/)).toHaveCount(0);
    // This app already wrote data: keeping it is preselected; the button names
    // the choice.
    await expect(keepRadio).toBeChecked();
    await expect(dlg.getByRole('button', { name: 'Keep my current data' })).toBeVisible();
    await replaceRadio.check();
    out.clear();
    await dlg.getByRole('button', { name: 'Replace my data' }).click();
    await expect(dlg.getByText(/This app’s data was replaced with the folder’s/)).toBeVisible({
      timeout: 60_000,
    });
    expect(await out.sawMarker('[app] window shown', 90_000), out.dump()).toBe(true);
    expect(markerOf(dbFile)).toBe('theirs-1');
    expect(safetyExports(home), out.dump()).toHaveLength(1);
    await closeDialog();

    // ---- Code + data: the data waits for the Apply of the imported change
    makeForeign(folder, 'theirs-2', 'two');
    fs.appendFileSync(path.join(folder, 'README.md'), '\nFrom the other computer.\n');
    await openDialog();
    await replaceRadio.check();
    await dlg.getByRole('button', { name: /^Import 1 change/ }).click();
    await expect(dlg.getByText(/goes in when you apply them/)).toBeVisible({ timeout: 30_000 });
    expect(markerOf(dbFile), 'not before the Apply').toBe('theirs-1');
    expect(stagedDir()).toHaveLength(1);
    await closeDialog();
    out.clear();
    expect((await a.evaluate(() => window.shell.restartApp())).ok, out.dump()).toBe(true);
    expect(await poll(async () => markerOf(dbFile) === 'theirs-2', 60_000), out.dump()).toBe(true);
    expect(stagedDir()).toHaveLength(0);
    expect(safetyExports(home)).toHaveLength(2);
    // The export after that Apply must be done before the folder is edited
    // again (else it is a conflict).
    expect(
      await poll(async () => {
        const st = await a.evaluate(() => window.shell.getLinkedFolder());
        return st.upToDate && st.status !== 'exporting';
      }, 30_000),
      out.dump(),
    ).toBe(true);

    // ---- A discarded import drops its staged data ----
    makeForeign(folder, 'theirs-3', 'three');
    fs.appendFileSync(path.join(folder, 'README.md'), '\nAnother change.\n');
    await openDialog();
    await replaceRadio.check();
    await dlg.getByRole('button', { name: /^Import 1 change/ }).click();
    await expect(dlg.getByText(/goes in when you apply them/)).toBeVisible({ timeout: 30_000 });
    await closeDialog();
    expect(stagedDir()).toHaveLength(1);
    expect((await a.evaluate(() => window.shell.discardChanges())).ok).toBe(true);
    expect(stagedDir()).toHaveLength(0);
    expect(markerOf(dbFile)).toBe('theirs-2');

    // ---- Keep: the data stays, and the same folder data is not offered again
    // (The discarded README change is still in the folder: offered again with
    // the data.)
    makeForeign(folder, 'theirs-4', 'four');
    await openDialog();
    await expect(keepRadio).toBeChecked();
    await dlg.getByRole('button', { name: /^Import 1 change/ }).click();
    await expect(dlg.getByText(/Your current data is kept\./)).toBeVisible({ timeout: 30_000 });
    expect(markerOf(dbFile)).toBe('theirs-2');
    expect(stagedDir()).toHaveLength(0);
    await closeDialog();
    expect((await a.evaluate(() => window.shell.discardChanges())).ok).toBe(true);
    await openDialog();
    await expect(dlg.getByRole('button', { name: /^Import 1 change/ })).toBeVisible();
    await expect(keepRadio).toHaveCount(0);
    await expect(dlg.getByText(/also holds this app’s data/)).toHaveCount(0);
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app).catch(() => {});
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
