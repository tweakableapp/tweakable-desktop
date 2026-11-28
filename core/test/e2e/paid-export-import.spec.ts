// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: Export -> Import of a PAID app stays gated. Without a lineage, an
// export would install as a personal `local-*` app with no marker - free
// forever, on any computer - and the trial-ended dialog itself offers that
// Export. So the export carries the source's signed marker as its lineage
// (`app.json` `lineage` + the packed manifest's `licensedFrom`), the import
// writes it BEFORE placing the app, and the copy is gated AS the source: on the
// same computer it shares the source's trial clock.
//
// A throwaway INSTALL of a paid app (installPaidApp), launched on its copy
// (`--app-dir`, like its launcher). Export through the assistant's bridge (the
// native save dialog stubbed); Import through the headless receiver - the same
// install code "Import an app..." hands the file to (`--personal-confirmed` =
// the "from a person" warning answered).
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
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
  devKitSigningKey,
  installPaidApp,
  CORE_DIR,
  FLAGS,
} from './core-harness';
import { extractPayload, readPayloadAppJson } from '../../src/install-app';
import { appLineagePath } from '../../src/installed-licensing';

const electronBinary = createRequire(__filename)('electron') as string;
const PAID_APP = 'notes-pro';

test('a paid app exported then imported stays on its trial, gated as the source', async () => {
  test.setTimeout(300_000);
  const signer = devKitSigningKey();
  test.skip(
    !signer,
    'needs the dev kit signing key (.dev-keys/kit-signing.json or TWEAKABLE_DEV_KIT_SIGNING_KEY)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-paid-export-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  let localSlug = '';
  try {
    const staged = stageAppCopy(home, { debug: true });
    const env = coreLaunchEnv(home, staged, { debugPort: await freePort() });
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    const { major, kitTweak, appsRoot, mainOf, accept } = installPaidApp(
      home,
      staged,
      env,
      PAID_APP,
      signer!,
    );
    const onTrial = `[license] app "${PAID_APP}" m${major}: trial (14d left)`;

    // ---- Its first launch: a paid app on its trial ----
    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${mainOf(PAID_APP)}`],
      env,
      timeout: 60_000,
    });
    let out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    expect(await out.sawMarker(onTrial, 5_000), out.dump()).toBe(true);

    // ---- Export (the native save dialog stubbed): the file carries the
    //      source's marker as its lineage
    const exported = path.join(home, 'exports', `${PAID_APP}${APP_PAYLOAD_EXT}`);
    fs.mkdirSync(path.dirname(exported));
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
      await a.evaluate((s) => (window as any).shell.exportApp(s, false), PAID_APP);
    } finally {
      await browser.close();
    }
    const unpacked = fs.mkdtempSync(path.join(home, 'x-'));
    extractPayload(exported, unpacked);
    const appJson = readPayloadAppJson(path.join(unpacked, '.tweakable'));
    expect(appJson.origin).toBe('export');
    expect(appJson.lineage?.pointer).toEqual({ slug: PAID_APP, major });
    await closeCore(core);
    core = null;
    killStrays(ud);

    // ---- Import, through the headless receiver: a personal `local-*` app,
    //      gated as the source
    const installed = spawnSync(
      electronBinary,
      [
        CORE_DIR,
        ...FLAGS,
        `--user-data-dir=${ud}`,
        '--install-app',
        exported,
        '--headless',
        '--personal-confirmed',
      ],
      { env, encoding: 'utf8', timeout: 180_000 },
    );
    const installLog = `${installed.stdout}\n${installed.stderr}`;
    expect(installed.status, installLog).toBe(0);
    expect(installLog).toContain(`is gated as ${PAID_APP} v${major}`);
    const locals = fs.readdirSync(appsRoot).filter((n) => n.startsWith('local-'));
    expect(locals, installLog).toHaveLength(1);
    localSlug = locals[0];
    expect(fs.existsSync(appLineagePath(kitTweak, localSlug)), installLog).toBe(true);

    // ---- The imported copy's launch: still the source's trial (shared clock),
    //      never a free app
    accept(localSlug);
    core = await electron.launch({
      args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${mainOf(localSlug)}`],
      env,
      timeout: 60_000,
    });
    out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    expect(await out.sawMarker(onTrial, 5_000), out.dump()).toBe(true);
  } finally {
    if (core) await closeCore(core).catch(() => {});
    if (localSlug) killStrays(localSlug);
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
