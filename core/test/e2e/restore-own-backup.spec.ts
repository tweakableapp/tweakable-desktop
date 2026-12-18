// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: an Export opened on the computer it came from is the user's own
// BACKUP. It restores the DATA into the app it was exported from - never a
// second `local-*` app, never the code - after saving the current data as an
// Export file (the safety copy). The app's own core swaps the data in while the
// app is stopped: at its next launch when it is closed, live (stop, swap,
// relaunch) when it runs. A backup whose data has a migration the app does not
// have is refused.
//
// A throwaway INSTALL of the starter, its data.db seeded with a marker table.
// Export through the assistant's bridge (the native save dialog stubbed) - that
// mints the copy's export id; the restores through the headless receiver,
// `--restore-data` standing for the "Replace my data" button. No
// `--personal-confirmed`: a restore installs no code, so it needs no
// personal-tier OK.
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as tar from 'tar';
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
import { extractPayload } from '../../src/install-app';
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

function markerInExport(file: string, scratch: string): string | null {
  const out = fs.mkdtempSync(path.join(scratch, 'x-'));
  extractPayload(file, out);
  return markerOf(path.join(out, 'app', 'data.db'));
}

test('opening your own backup restores its data into the app it came from - closed, running, and a newer-data refusal', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-restore-backup-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    const staged = stageAppCopy(home, { debug: true });
    const env = coreLaunchEnv(home, staged, { debugPort: await freePort() });
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    const at = (fn: typeof tweakableKitAppTemplateDir, slug: string) =>
      fn(KIT_SLUG, slug, CORE_MAJOR, process.platform, env, home);
    const starterTemplate = at(tweakableKitAppTemplateDir, 'starter-app');
    const starterMain = path.join(at(tweakableKitUserAppsRoot, 'starter-app'), 'main');
    const starterStore = path.join(ud, 'apps', 'starter-app', 'user-apps', 'main');
    // Where the copy's data lives once it ran: its store (app-data-dir.ts).
    const starterDb = path.join(installedDataDir(ud, 'starter-app'), 'data.db');

    // The installed starter, its data.db holding the marker "A".
    for (const dir of [starterTemplate, starterMain]) fs.cpSync(staged, dir, { recursive: true });
    // Placed in the copy's folder, as an install does: the first launch takes
    // it into the store.
    setMarker(path.join(starterMain, 'data.db'), 'A');
    const kitTweak = path.join(
      tweakableKitRoot(KIT_SLUG, process.platform, env, home),
      '.tweakable',
    );
    fs.mkdirSync(kitTweak, { recursive: true });
    fs.writeFileSync(path.join(kitTweak, 'LICENSE'), 'Test Kit license\n');
    writeLicenseAccepted(licenseAcceptedStorePath(kitTweak), 'starter-app', 'Test Kit license\n');

    const launchStarter = async () => {
      const c = await electron.launch({
        args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${starterMain}`],
        env,
        timeout: 60_000,
      });
      const o = collectOutput(c);
      expect(await o.sawMarker('[app] window shown', 120_000), o.dump()).toBe(true);
      return { c, o };
    };

    // ---- Export "with my data" (the save dialog stubbed): the backup,
    //      carrying "A"
    const exportsDir = path.join(home, 'exports');
    fs.mkdirSync(exportsDir);
    const backup = path.join(exportsDir, `starter${APP_PAYLOAD_EXT}`);
    let launched = await launchStarter();
    core = launched.c;
    const { browser } = await connectAppPage(Number(env.TWEAKABLE_E2E_DEBUG_PORT), 60_000).then(
      async (r) => {
        await r.page.locator('.tb-assistant').click({ timeout: 15_000 });
        return r;
      },
    );
    try {
      expect(
        await poll(async () => (await visibleWindowCount(core!)) >= 1, 15_000),
        launched.o.dump(),
      ).toBe(true);
      const a = await assistantPage(core);
      await core.evaluate(({ dialog }, f) => {
        (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: f });
      }, backup);
      await a.evaluate((s) => (window as any).shell.exportApp(s, true), 'starter-app');
    } finally {
      await browser.close();
    }
    await closeCore(core);
    core = null;
    killStrays(ud);
    expect(markerInExport(backup, home)).toBe('A');
    const templateManifest = fs.readFileSync(path.join(starterTemplate, 'tweakable.json'), 'utf8');

    const install = (file: string, extra: string[]) => {
      const r = spawnSync(
        electronBinary,
        [
          CORE_DIR,
          ...FLAGS,
          `--user-data-dir=${ud}`,
          '--install-app',
          file,
          '--headless',
          ...extra,
        ],
        { env, encoding: 'utf8', timeout: 180_000 },
      );
      return { status: r.status, log: `${r.stdout}\n${r.stderr}` };
    };
    const safetyFiles = () =>
      fs
        .readdirSync(exportsDir)
        .filter((n) => n.includes('data-before-restore'))
        .sort(
          (x, y) =>
            fs.statSync(path.join(exportsDir, x)).mtimeMs -
            fs.statSync(path.join(exportsDir, y)).mtimeMs,
        );
    const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, env, home);
    const localApps = () => fs.readdirSync(appsRoot).filter((n) => n.startsWith('local-'));

    // ---- Restore while the app is CLOSED: "B" saved first, "A" staged
    //      data-only, no second app
    setMarker(starterDb, 'B');
    let r = install(backup, ['--restore-data']);
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain('backup of "starter-app": restore');
    expect(r.log).toContain('current data saved first');
    expect(localApps(), 'never a second, separate app').toHaveLength(0);
    expect(safetyFiles(), r.log).toHaveLength(1);
    expect(markerInExport(path.join(exportsDir, safetyFiles()[0]), home)).toBe('B');
    const pending = readUpdatePending(starterStore);
    expect(pending?.data, r.log).toBe(true);
    expect(pending?.code, 'a data-only restore').toBe(false);
    expect(markerOf(starterDb), 'nothing changes before the app runs').toBe('B');
    expect(
      fs.readFileSync(path.join(starterTemplate, 'tweakable.json'), 'utf8'),
      'the template (code) is not touched',
    ).toBe(templateManifest);

    // ---- Its launch: the data is swapped in before the app starts; the code
    //      is not updated
    launched = await launchStarter();
    core = launched.c;
    const out = launched.o;
    expect(markerOf(starterDb), out.dump()).toBe('A');
    expect(readUpdatePending(starterStore), 'the marker is consumed').toBe(null);
    expect(fs.existsSync(path.join(starterStore, 'pending-data')), out.dump()).toBe(false);

    // ---- Restore while the app RUNS: "C" saved first, then stopped, swapped,
    //      relaunched live
    setMarker(starterDb, 'C');
    out.clear();
    r = install(backup, ['--restore-data']);
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain('its core restores the data now');
    expect(
      await out.sawMarker("[update] data replaced with the installed file's", 60_000),
      out.dump(),
    ).toBe(true);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    expect(out.dump()).not.toContain('[update] applying the installed version');
    expect(markerOf(starterDb)).toBe('A');
    expect(safetyFiles(), r.log).toHaveLength(2);
    expect(markerInExport(path.join(exportsDir, safetyFiles()[1]), home)).toBe('C');
    await closeCore(core);
    core = null;
    killStrays(ud);

    // ---- A backup whose data has a migration this app does not have: refused,
    //      nothing changed
    const newer = path.join(exportsDir, `newer${APP_PAYLOAD_EXT}`);
    const unpacked = fs.mkdtempSync(path.join(home, 'newer-'));
    extractPayload(backup, unpacked);
    const db = new DatabaseSync(path.join(unpacked, 'app', 'data.db'));
    try {
      db.prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        9999,
        'from-the-future',
        Date.now(),
      );
    } finally {
      db.close();
    }
    tar.create(
      { gzip: true, file: newer, cwd: unpacked, portable: true, sync: true },
      fs.readdirSync(unpacked),
    );
    setMarker(starterDb, 'D');
    r = install(newer, ['--restore-data']);
    expect(r.status, r.log).toBe(1);
    expect(r.log).toContain('newer version of the app');
    expect(markerOf(starterDb)).toBe('D');
    expect(readUpdatePending(starterStore)).toBe(null);
    expect(safetyFiles(), 'no safety copy for a refused restore').toHaveLength(2);

    // ---- No one to ask (headless, no answer): installed as a separate
    //      `local-*` app
    r = install(backup, ['--personal-confirmed']);
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain('backup of "starter-app": separate');
    expect(localApps()).toHaveLength(1);
    expect(markerOf(starterDb)).toBe('D');
  } finally {
    if (core) await closeCore(core).catch(() => {});
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
