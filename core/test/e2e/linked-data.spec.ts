// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: Pro "Commit the data too", through the real Settings > Version
// control and Git dialog, against a local Git repository (no remote: the step
// is "Commit").
// Checked here:
//   - the option on: the dialog writes the app's data into tweakable-data/ and
//     says so; Commit puts it in the same commit (readable .sql per table,
//     meta.json, the .gitattributes that makes Git never merge it);
//   - a change to the DATA only is something to commit (the dialog offers
//     Commit, the new row is committed);
//   - "Write data now" writes it without committing;
//   - the option off: tweakable-data/ is removed and the next commit removes it
//     from the repository.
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
  stagedAppDir,
  devProSerial,
  dataDirFor,
} from './core-harness';
import { findGit, macDeveloperDir } from '../../src/linked-git';

function setMarker(dbFile: string, value: string | string[]): void {
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS e2e_marker (v TEXT)');
    db.exec('DELETE FROM e2e_marker');
    const ins = db.prepare('INSERT INTO e2e_marker (v) VALUES (?)');
    for (const v of Array.isArray(value) ? value : [value]) ins.run(v);
  } finally {
    db.close();
  }
}

test('settings: "Commit the data too" commits the data with the code, a data-only change, and its removal', async () => {
  const gitBin = findGit({ macDeveloperDir: macDeveloperDir() });
  test.skip(!gitBin, 'needs git');
  test.setTimeout(240_000);
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linked-data-e2e-')));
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
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const dbFile = path.join(dataDirFor(userData), 'data.db');
    setMarker(dbFile, 'A');

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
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
    const commit = async (message: string) => {
      await dlg.locator('textarea').fill(message);
      await dlg.getByRole('button', { name: 'Commit', exact: true }).click();
      await expect(dlg.locator('.a-gitc-done')).toBeVisible({ timeout: 30_000 });
    };
    const committed = (rel: string) => git('show', `HEAD:${rel}`);

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, folder);
    await a.getByRole('button', { name: 'Link a folder…' }).click();
    await expect(a.locator('.a-toast[data-kind="ok"]')).toContainText('Linked.');

    // ---- On: the dialog writes the data, Commit holds code + data ----
    const dataRow = a.locator('.a-field', { hasText: 'Commit the data too' });
    const toggle = dataRow.locator('input[type="checkbox"]');
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeEnabled();
    await dataRow.locator('.switch').click();
    await expect(toggle).toBeChecked();
    // With the option on, the blue box names the data instead of saying "never
    // your data".
    await expect(a.getByText(/your data as readable text in tweakable-data\//)).toBeVisible();
    await expect(a.getByText(/never your data/)).toHaveCount(0);
    await openDialog();
    await expect(dlg.getByText(/Your data is committed too: .* in tweakable-data\//)).toBeVisible();
    await commit('First version');
    expect(git('ls-files', 'tweakable-data')).toContain('tweakable-data/tables/e2e_marker.sql');
    expect(committed('tweakable-data/tables/e2e_marker.sql')).toContain(`,'A');`);
    expect(committed('tweakable-data/.gitattributes')).toContain('* -text merge=binary');
    expect(JSON.parse(committed('tweakable-data/meta.json')).format).toBe(1);
    expect(git('ls-files', 'src').length, 'the code is in the same commit').toBeGreaterThan(0);
    await closeDialog();

    // ---- A data-only change: offered as a commit, committed ----
    setMarker(dbFile, 'B');
    await openDialog();
    await expect(dlg.getByRole('button', { name: 'Commit', exact: true })).toBeVisible();
    // Drafted as the data, never as "Update 3 files".
    await expect(dlg.locator('textarea')).toHaveValue('Update the data');
    await commit('New data');
    expect(committed('tweakable-data/tables/e2e_marker.sql')).toContain(`,'B');`);
    expect(git('status', '--porcelain')).toBe('');
    await closeDialog();

    // ---- "Write data now": written, not committed ----
    setMarker(dbFile, 'C');
    await dataRow.getByRole('button', { name: 'Write data now' }).click();
    // The toast holds its text twice (the title + the screen reader's region).
    await expect(
      a.locator('.tst-title', { hasText: /Data written to tweakable-data\/ in the folder/ }),
    ).toBeVisible({
      timeout: 15_000,
    });
    expect(
      fs.readFileSync(path.join(folder, 'tweakable-data', 'tables', 'e2e_marker.sql'), 'utf8'),
    ).toContain(`,'C');`);
    expect(committed('tweakable-data/tables/e2e_marker.sql')).toContain(`,'B');`);

    // ---- The total-size guard: every file far below the per-file limits, the
    //      total is what counts
    const MB = 1024 * 1024;
    setMarker(dbFile, 'x'.repeat(11 * MB)); // over 10 MB in total: a warning
    await dataRow.getByRole('button', { name: 'Write data now' }).click();
    await expect(
      a.locator('.tst-title', { hasText: /That is a lot of data for a repository/ }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await openDialog();
    await expect(
      dlg.getByText(/every data commit can add up to 11\.\d MB to its history/),
    ).toBeVisible();
    await closeDialog();
    // 105 MB in three rows: split into parts under 50 MB (the per-file guard
    // sees nothing), refused in total.
    setMarker(
      dbFile,
      ['a', 'b', 'c'].map((c) => c.repeat(35 * MB)),
    );
    await openDialog();
    await expect(
      dlg.getByText(/over the 100 MB committed at once: the commit will be refused/),
    ).toBeVisible({ timeout: 30_000 });
    expect(
      fs
        .readdirSync(path.join(folder, 'tweakable-data', 'tables'))
        .filter((f) => f.startsWith('e2e_marker')),
    ).toEqual(['e2e_marker.2.sql', 'e2e_marker.3.sql', 'e2e_marker.sql']);
    await dlg.locator('textarea').fill('Too much data');
    await dlg.getByRole('button', { name: 'Commit', exact: true }).click();
    await expect(
      dlg.getByText(/over the 100 MB committed at once, so nothing was committed/),
    ).toBeVisible({ timeout: 30_000 });
    expect(committed('tweakable-data/tables/e2e_marker.sql')).toContain(`,'B');`);
    await closeDialog();
    setMarker(dbFile, 'D');

    // ---- The manifest's dataDump.skipTables: the table's structure is kept,
    //      its rows are not
    const manifestFile = path.join(stagedAppDir(home), 'tweakable.json');
    const manifestBefore = fs.readFileSync(manifestFile, 'utf8');
    fs.writeFileSync(
      manifestFile,
      JSON.stringify(
        { ...JSON.parse(manifestBefore), dataDump: { skipTables: ['e2e_marker'] } },
        null,
        2,
      ),
    );
    await dataRow.getByRole('button', { name: 'Write data now' }).click();
    const leftOut =
      /Left out, as this app gets them back by itself \(a restore brings them back empty\): e2e_marker\./;
    await expect(a.locator('.a-toast').getByText(leftOut)).toBeVisible({ timeout: 15_000 });
    await expect(dataRow.getByText(leftOut), 'the Settings help names the table').toBeVisible();
    await openDialog();
    await expect(dlg.getByText(leftOut)).toBeVisible();
    await commit('Data without the marker rows');
    expect(committed('tweakable-data/tables/e2e_marker.sql')).toBe('');
    expect(
      JSON.parse(committed('tweakable-data/meta.json')).tables.find(
        (x: { name: string }) => x.name === 'e2e_marker',
      ),
    ).toEqual({ name: 'e2e_marker', rows: 0, parts: 1, skipped: true });
    expect(committed('tweakable-data/schema.sql')).toContain('CREATE TABLE e2e_marker');
    await closeDialog();
    fs.writeFileSync(manifestFile, manifestBefore);

    // ---- Off: removed from the folder, and from the repository by the next
    //      commit
    await dataRow.locator('.switch').click();
    await expect(toggle).not.toBeChecked();
    await openDialog();
    await expect(dlg.getByText(/tweakable-data\/ was removed from the folder/)).toBeVisible();
    expect(fs.existsSync(path.join(folder, 'tweakable-data'))).toBe(false);
    await commit('No data any more');
    expect(git('ls-files', 'tweakable-data')).toBe('');
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app).catch(() => {});
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
