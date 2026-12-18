// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: Replace restores the data too. An Export "with my data",
// installed over the app it became, offers to replace that app's data with the
// file's; on Yes the current data is first saved as an Export file (the safety
// copy), and the copy's own core swaps the file's data in while the app is
// stopped - at its next launch when it is closed, live (stop, swap, rebuild,
// relaunch) when it runs.
//
// A throwaway INSTALL of the starter, its data.db seeded with a marker table.
// Export through the assistant's bridge (the native save dialog stubbed); the
// installs through the headless receiver - the same install code "Import an
// app..." hands the file to (`--personal-confirmed`), with `--replace
// --replace-data` standing for the Replace button + the ticked "Also replace
// this app's data" box. An export lands in its own `local-*` app, so the first
// install is a fresh one and the next ones are Replaces of it.
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  APP_PAYLOAD_EXT,
  stageAppCopy,
  coreLaunchEnv,
  collectOutput,
  connectAppPage,
  assistantPage,
  closeCore,
  freePort,
  killStrays,
  poll,
  visibleWindowCount,
  CORE_DIR,
  KIT_ROOT,
  FLAGS,
  installedDataDir,
} from './core-harness';
import {
  tweakableKitAppTemplateDir,
  tweakableKitAppsRoot,
  tweakableKitRoot,
  tweakableKitUserAppsRoot,
} from '../../src/app-location';
import { extractPayload, readPayloadAppJson } from '../../src/install-app';
import { readUpdatePending } from '../../src/app-update';
import { licenseAcceptedStorePath, writeLicenseAccepted } from '../../src/license-acceptance';

const electronBinary = createRequire(__filename)('electron') as string;
const KIT_SLUG = (
  JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'tweakable.json'), 'utf8')) as { slug: string }
).slug;
const CORE_MAJOR = Number(
  (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { version: string }
  ).version.split('.')[0],
);

/**
 * The marker the test owns inside the app's data.db (the app's own migrations
 * add their tables beside it).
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
  } finally {
    db.close();
  }
}

/**
 * The marker inside an export file's packed data.db.
 */
function markerInExport(file: string, scratch: string): string | null {
  const out = fs.mkdtempSync(path.join(scratch, 'x-'));
  extractPayload(file, out);
  return markerOf(path.join(out, 'app', 'data.db'));
}

test('Replace with "also replace the data": a safety export first, then the file data - at launch and live', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-replace-data-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  let localSlug = '';
  try {
    const staged = stageAppCopy(home, { debug: true });
    const env = coreLaunchEnv(home, staged, { debugPort: await freePort() });
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    const at = (fn: typeof tweakableKitAppTemplateDir, slug: string) =>
      fn(KIT_SLUG, slug, CORE_MAJOR, process.platform, env, home);
    const mainOf = (slug: string) => path.join(at(tweakableKitUserAppsRoot, slug), 'main');
    const storeOf = (slug: string) => path.join(ud, 'apps', slug, 'user-apps', 'main');

    // The installed starter, its data.db holding the marker "A".
    const starterMain = mainOf('starter-app');
    for (const dir of [at(tweakableKitAppTemplateDir, 'starter-app'), starterMain])
      fs.cpSync(staged, dir, { recursive: true });
    setMarker(path.join(starterMain, 'data.db'), 'A');
    const kitTweak = path.join(
      tweakableKitRoot(KIT_SLUG, process.platform, env, home),
      '.tweakable',
    );
    fs.mkdirSync(kitTweak, { recursive: true });
    fs.writeFileSync(path.join(kitTweak, 'LICENSE'), 'Test Kit license\n');
    const accept = (slug: string) =>
      writeLicenseAccepted(licenseAcceptedStorePath(kitTweak), slug, 'Test Kit license\n');
    accept('starter-app');

    // ---- Export "with my data" (the save dialog stubbed): the file carries
    //      "A" and its date
    const exportsDir = path.join(home, 'exports');
    fs.mkdirSync(exportsDir);
    const exported = path.join(exportsDir, `starter${APP_PAYLOAD_EXT}`);
    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${starterMain}`],
      env,
      timeout: 60_000,
    });
    let out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    const { browser, page } = await connectAppPage(Number(env.TWEAKABLE_E2E_DEBUG_PORT), 60_000);
    try {
      await page.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(
        await poll(async () => (await visibleWindowCount(core!)) >= 1, 15_000),
        out.dump(),
      ).toBe(true);
      const a = await assistantPage(core);
      await core.evaluate(({ dialog }, f) => {
        (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: f });
      }, exported);
      await a.evaluate((s) => (window as any).shell.exportApp(s, true), 'starter-app');
    } finally {
      await browser.close();
    }
    await closeCore(core);
    core = null;
    killStrays(ud);
    expect(markerInExport(exported, home)).toBe('A');
    const unpacked = fs.mkdtempSync(path.join(home, 'x-'));
    extractPayload(exported, unpacked);
    expect(
      Number.isFinite(
        Date.parse(readPayloadAppJson(path.join(unpacked, '.tweakable')).dataSavedAt!),
      ),
    ).toBe(true);

    const install = (extra: string[]) => {
      const r = spawnSync(
        electronBinary,
        [
          CORE_DIR,
          ...FLAGS,
          `--user-data-dir=${ud}`,
          '--install-app',
          exported,
          '--headless',
          '--personal-confirmed',
          ...extra,
        ],
        { env, encoding: 'utf8', timeout: 180_000 },
      );
      const log = `${r.stdout}\n${r.stderr}`;
      expect(r.status, log).toBe(0);
      return log;
    };
    const safetyFiles = () =>
      fs
        .readdirSync(exportsDir)
        .filter((n) => n.includes('data-before-restore'))
        // oldest first (two in the same minute are "<stamp>" and "<stamp>-2",
        // which sort the other way)
        .sort(
          (x, y) =>
            fs.statSync(path.join(exportsDir, x)).mtimeMs -
            fs.statSync(path.join(exportsDir, y)).mtimeMs,
        );

    // ---- Install #1: a fresh install (its own local-* app), the file's data
    //      with it
    install([]);
    const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, env, home);
    const locals = fs.readdirSync(appsRoot).filter((n) => n.startsWith('local-'));
    expect(locals).toHaveLength(1);
    localSlug = locals[0];
    // A fresh install places the file's data in the copy's folder; the copy's
    // first launch takes it into its store (app-data-dir.ts), where it lives
    // from then on.
    const localFolderDb = path.join(mainOf(localSlug), 'data.db');
    const localDb = path.join(installedDataDir(ud, localSlug), 'data.db');
    expect(markerOf(localFolderDb)).toBe('A');
    accept(localSlug);

    // ---- Install #2 over it, copy CLOSED: replace without the data keeps it
    //      ...
    setMarker(localFolderDb, 'B');
    let log = install(['--replace']);
    expect(markerOf(localFolderDb)).toBe('B');
    expect(readUpdatePending(storeOf(localSlug))?.data).toBe(false);
    expect(safetyFiles()).toHaveLength(0);
    // ... and with the data: "B" saved first (where the last export went), "A"
    // staged for the copy's core.
    log = install(['--replace', '--replace-data']);
    expect(log).toContain('current data saved first');
    expect(safetyFiles(), log).toHaveLength(1);
    expect(markerInExport(path.join(exportsDir, safetyFiles()[0]), home)).toBe('B');
    expect(readUpdatePending(storeOf(localSlug))?.data).toBe(true);
    expect(markerOf(localFolderDb), 'nothing changes before the copy runs').toBe('B');

    // ---- Its launch: the data is swapped in before the app starts ----
    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${mainOf(localSlug)}`],
      env,
      timeout: 60_000,
    });
    out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    // (The swap runs before the output is collected - collectOutput misses
    // early lines: check the files.)
    expect(markerOf(localDb), out.dump()).toBe('A');
    expect(fs.existsSync(localFolderDb), 'no database is left in the copy folder').toBe(false);
    expect(readUpdatePending(storeOf(localSlug)), 'the marker is consumed').toBe(null);
    expect(fs.existsSync(path.join(storeOf(localSlug), 'pending-data')), out.dump()).toBe(false);

    // ---- Install #3 while the copy RUNS: saved first ("C"), then stopped,
    //      swapped, relaunched live
    setMarker(localDb, 'C');
    out.clear();
    log = install(['--replace', '--replace-data']);
    expect(log).toContain('its core applies the new version now');
    expect(
      await out.sawMarker("[update] data replaced with the installed file's", 60_000),
      out.dump(),
    ).toBe(true);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    expect(markerOf(localDb)).toBe('A');
    expect(safetyFiles(), log).toHaveLength(2);
    expect(markerInExport(path.join(exportsDir, safetyFiles()[1]), home)).toBe('C');
  } finally {
    if (core) await closeCore(core).catch(() => {});
    if (localSlug) killStrays(localSlug);
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
