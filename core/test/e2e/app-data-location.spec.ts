// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the app's data lives in the copy's core-owned store, never in the
// app folder the caged assistant reads and writes (app-data-dir.ts).
//
//   1. A first launch: the app makes its database in `<userData>/apps/<app>/
//      data/`, and the app folder holds none of the data files. The app's own
//      Settings > About shows the two folders.
//   2. A copy as an OLDER KIT left it (the data files in the app folder, the
//      app's Chromium storage under the old key): the next launch takes the
//      data into the store - checked, the originals kept in a safety folder -
//      the app starts on it, and its Chromium storage follows the new key.
//   3. Once that is done, a database that appears in the app folder (an older
//      Kit ran the copy, or the assistant made one) is NEVER used: it is set
//      aside and the store's data stays.
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  APP_ID,
  closeCore,
  collectOutput,
  connectAppPage,
  dataDirFor,
  freePort,
  launchCore,
  stagedAppDir,
} from './core-harness';

const DATA_NAMES = [
  'data.db',
  'data.db-wal',
  'data.db-shm',
  'data.db-journal',
  'app-prefs.json',
  'window-state.json',
];

/**
 * The marker the test owns inside the app's data.db (beside the app's tables).
 */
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
    const row = db.prepare('SELECT v FROM e2e_marker').get() as { v: string } | undefined;
    return row?.v ?? null;
  } catch {
    return null; // no marker table
  } finally {
    db.close();
  }
}

function dataFilesIn(dir: string): string[] {
  return DATA_NAMES.filter((n) => fs.existsSync(path.join(dir, n)));
}

/**
 * The folder name our starters give one copy's Chromium storage
 * (electron/main.cjs: sha1 of the data folder's path).
 */
function storageKey(dataDir: string): string {
  return crypto.createHash('sha1').update(dataDir).digest('hex').slice(0, 12);
}

async function boot(
  home: string,
  debugPort?: number,
): Promise<{
  app: ElectronApplication;
  userData: string;
  appData: string;
  dump: () => string;
}> {
  const app = await launchCore(home, debugPort ? { debugPort } : {});
  const { sawMarker, dump } = collectOutput(app);
  expect(
    await sawMarker('[app] backend listening on http://127.0.0.1', 90_000),
    'the app must start' + dump(),
  ).toBe(true);
  expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
  const userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
  const appData = await app.evaluate(({ app: a }) => a.getPath('appData'));
  return { app, userData, appData, dump };
}

test("the app's data lives in the copy's store: a first launch, an older Kit's layout taken in, a planted database never used", async () => {
  test.setTimeout(300_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-loc-')));
  const appDir = stagedAppDir(home);
  let app: ElectronApplication | null = null;
  try {
    // ---- 1. A first launch ----------------------------------------------
    const debugPort = await freePort();
    let run = await boot(home, debugPort);
    app = run.app;
    const dataDir = dataDirFor(run.userData);
    const storeDir = path.dirname(dataDir);
    expect(storeDir, run.dump()).toBe(path.join(run.userData, 'apps', APP_ID));
    expect(fs.existsSync(path.join(dataDir, 'data.db')), run.dump()).toBe(true);
    expect(dataFilesIn(appDir), 'no data file in the app folder' + run.dump()).toEqual([]);
    const manifestName = (
      JSON.parse(fs.readFileSync(path.join(appDir, 'tweakable.json'), 'utf8')) as { name: string }
    ).name;
    const copies = path.join(run.appData, manifestName, 'copies');
    const newKeyDir = path.join(copies, storageKey(dataDir));
    expect(
      fs.existsSync(newKeyDir),
      `the app's storage is keyed on its data folder: ${copies}`,
    ).toBe(true);
    // The app knows the two folders apart, and its Settings > About shows both.
    const conn = await connectAppPage(debugPort);
    try {
      const page = conn.page;
      const info = await page.evaluate(() =>
        (
          window as unknown as {
            tweakable: { info: () => Promise<{ appDir: string; dataDir: string }> };
          }
        ).tweakable.info(),
      );
      expect(info.appDir, run.dump()).toBe(appDir);
      expect(info.dataDir, run.dump()).toBe(dataDir);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('tweakable:open-settings')));
      const settings = page.getByRole('dialog', { name: 'Settings' });
      await settings.getByRole('button', { name: 'About', exact: true }).click();
      await expect(settings.getByText('App folder', { exact: true })).toBeVisible();
      await expect(settings.getByText(appDir, { exact: true })).toBeVisible();
      await expect(settings.getByText('Data folder', { exact: true })).toBeVisible();
      await expect(settings.getByText(dataDir, { exact: true })).toBeVisible();
    } finally {
      await conn.browser.close();
    }
    await closeCore(app);
    app = null;
    expect(dataFilesIn(appDir), 'still none after a quit (the window state)').toEqual([]);

    // ---- 2. The layout an older Kit left --------------------------------
    // The data files back in the app folder, no data folder in the store, and
    // the app's Chromium storage under the OLD key (the app folder's path).
    setMarker(path.join(dataDir, 'data.db'), 'from the older Kit');
    fs.writeFileSync(path.join(dataDir, 'app-prefs.json'), '{"theme":"dark"}\n');
    for (const name of fs.readdirSync(dataDir))
      fs.renameSync(path.join(dataDir, name), path.join(appDir, name));
    fs.rmdirSync(dataDir);
    const oldKeyDir = path.join(copies, storageKey(appDir));
    fs.renameSync(newKeyDir, oldKeyDir);
    fs.writeFileSync(path.join(oldKeyDir, 'e2e-kept.txt'), 'the old storage');
    expect(dataFilesIn(appDir)).toContain('data.db');

    run = await boot(home);
    app = run.app;
    expect(markerOf(path.join(dataDir, 'data.db')), run.dump()).toBe('from the older Kit');
    // (The app rewrites its own preferences file as it starts: only that it is
    // there, in the store.)
    expect(fs.existsSync(path.join(dataDir, 'app-prefs.json')), run.dump()).toBe(true);
    expect(dataFilesIn(appDir), 'the data left the app folder' + run.dump()).toEqual([]);
    // The originals: kept, in the store, as they were.
    const safetyRoot = path.join(storeDir, 'data-before-move');
    const stamps = fs.readdirSync(safetyRoot);
    expect(stamps.length).toBe(1);
    expect(markerOf(path.join(safetyRoot, stamps[0], 'data.db'))).toBe('from the older Kit');
    expect(fs.readFileSync(path.join(safetyRoot, stamps[0], 'app-prefs.json'), 'utf8')).toBe(
      '{"theme":"dark"}\n',
    );
    // The app's own storage followed the data folder's new key.
    expect(fs.existsSync(path.join(newKeyDir, 'e2e-kept.txt')), run.dump()).toBe(true);
    expect(fs.existsSync(oldKeyDir)).toBe(false);
    await closeCore(app);
    app = null;

    // ---- 3. A database that appears in the app folder -------------------
    const planted = path.join(appDir, 'data.db');
    setMarker(planted, 'planted');
    fs.writeFileSync(path.join(appDir, 'app-prefs.json'), '{"theme":"planted"}\n');

    run = await boot(home);
    app = run.app;
    expect(markerOf(path.join(dataDir, 'data.db')), run.dump()).toBe('from the older Kit');
    expect(fs.readFileSync(path.join(dataDir, 'app-prefs.json'), 'utf8')).not.toContain('planted');
    expect(dataFilesIn(appDir), 'the planted files were taken out' + run.dump()).toEqual([]);
    const after = fs.readdirSync(safetyRoot).sort();
    expect(after.length).toBe(2);
    const setAside = after.find((s) => s !== stamps[0]) as string;
    expect(markerOf(path.join(safetyRoot, setAside, 'data.db'))).toBe('planted');
    expect(fs.readFileSync(path.join(safetyRoot, setAside, 'app-prefs.json'), 'utf8')).toBe(
      '{"theme":"planted"}\n',
    );
  } finally {
    if (app) await closeCore(app);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
