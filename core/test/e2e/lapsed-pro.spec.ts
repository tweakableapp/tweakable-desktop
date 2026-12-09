// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: a LAPSED Tweakable Pro (its `updatesUntil` is in the past) and
// what ships after it ("keep what you bought", license-gate.ts). On the real
// launch gate, with two installed paid apps (dev-signed markers):
// - an app released INSIDE the window runs, unlocked by the serial, today and
//   after any number of days;
// - an app released AFTER the window runs its own trial, then is blocked once
//   the trial is over (not a clock set back);
// - a new Kit major released after the window (a paid Kit, made paid on this
//   dev launch by TWEAKABLE_PAID + TWEAKABLE_PRO_SINCE) runs its trial, then
//   blocks the launch even of the included app; the Kit major the window
//   included still runs it;
// - a renewal (a serial whose window includes the release) unlocks the later
//   app.
// Fifteen days later = the core process only, with libfaketime
// (core-harness.ts fakeTimeEnv, "+15d"), never the machine's clock. Linux and
// macOS; skipped where libfaketime is not installed (apt: faketime, pacman /
// Homebrew: libfaketime) or the dev keys are missing.
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  stageAppCopy,
  coreLaunchEnv,
  collectOutput,
  closeCore,
  killStrays,
  devKitSigningKey,
  devProSerial,
  installPaidApp,
  CORE_DIR,
  FLAGS,
  KIT_SLUG,
  LIBFAKETIME,
  fakeTimeEnv,
} from './core-harness';

/**
 * The lapsed serial's last day of included updates, and the release days of
 * what shipped inside it and after it.
 */
const UPDATES_UNTIL = '2026-10-15';
const INSIDE = '2026-10-01';
const AFTER = '2026-11-01';
const INCLUDED_APP = 'notes-included';
const LATER_APP = 'notes-later';

test('a lapsed Pro keeps what it included; a later app or Kit major trials, then is blocked; a renewal unlocks', async () => {
  test.setTimeout(600_000);
  test.skip(
    !LIBFAKETIME,
    'needs libfaketime (apt: faketime, pacman / Homebrew: libfaketime) to move the core clock',
  );
  const signer = devKitSigningKey();
  const lapsed = devProSerial({ updatesUntil: UPDATES_UNTIL });
  const renewal = devProSerial({ updatesUntil: '2099-12-31' });
  test.skip(
    !signer || !lapsed || !renewal,
    'needs the dev kit + serial signing keys (.dev-keys/ or their TWEAKABLE_* variables)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-lapsed-pro-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    const staged = stageAppCopy(home, { debug: false });
    const env = coreLaunchEnv(home, staged);
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    // No serial check with a website: the serial's own window decides.
    delete env.TWEAKABLE_SERIAL_CHECK_URL;
    env.TWEAKABLE_SERIAL = lapsed!;
    const included = installPaidApp(home, staged, env, INCLUDED_APP, signer!, INSIDE);
    const later = installPaidApp(home, staged, env, LATER_APP, signer!, AFTER);
    const appLine = (slug: string) => `[license] app "${slug}" m${included.major}: `;
    const coreMajor = Number(
      (
        JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as {
          version: string;
        }
      ).version.split('.')[0],
    );
    const kitLine = `[license] kit "${KIT_SLUG}" m${coreMajor}: `;
    const in15Days = fakeTimeEnv('+15d');

    // One launch of `slug`: every gate line in `expected` printed, then the app
    // window shown (`runs`) or never shown (blocked on its dialog). A launch
    // under libfaketime is not waited on: on Linux the app's musl backend
    // cannot load it, so only the core-side gate is checked.
    const launch = async (
      slug: string,
      extraEnv: Record<string, string>,
      expected: string[],
      runs: boolean,
    ) => {
      core = await electron.launch({
        args: [
          CORE_DIR,
          ...FLAGS,
          `--user-data-dir=${ud}`,
          `--app-dir=${(slug === LATER_APP ? later : included).mainOf(slug)}`,
        ],
        env: { ...env, ...extraEnv },
        timeout: 60_000,
      });
      const out = collectOutput(core);
      for (const line of expected) {
        expect(await out.sawMarker(line, 120_000), out.dump()).toBe(true);
      }
      expect(out.dump()).not.toContain('clock set back');
      if (runs && !extraEnv.FAKETIME) {
        expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
        await closeCore(core);
      } else {
        if (!runs) {
          // The blocked dialog is up; the app was never started.
          expect(out.dump()).not.toContain('[app] window shown');
        }
        core.process().kill('SIGKILL');
        await core.close().catch(() => {});
      }
      core = null;
      killStrays(ud);
    };

    // ---- Today: the included app is unlocked, the later one starts a trial
    await launch(INCLUDED_APP, {}, [`${appLine(INCLUDED_APP)}unlocked-serial`], true);
    await launch(LATER_APP, {}, [`${appLine(LATER_APP)}trial (14d left)`], true);

    // ---- Fifteen days later: the later app's trial is over -> blocked; the
    // included app is still unlocked.
    await launch(LATER_APP, in15Days, [`${appLine(LATER_APP)}expired (0d left)`], false);
    await launch(INCLUDED_APP, in15Days, [`${appLine(INCLUDED_APP)}unlocked-serial`], true);

    // ---- A new Kit major released after the window: its own trial, today
    const newKit = { TWEAKABLE_PAID: '1', TWEAKABLE_PRO_SINCE: AFTER };
    await launch(
      INCLUDED_APP,
      newKit,
      [`${kitLine}trial (14d left)`, `${appLine(INCLUDED_APP)}unlocked-serial`],
      true,
    );
    // ... over fifteen days later: the included app is blocked by the Kit.
    await launch(
      INCLUDED_APP,
      { ...newKit, ...in15Days },
      [`${kitLine}expired (0d left)`, `${appLine(INCLUDED_APP)}unlocked-serial`],
      false,
    );
    // The Kit major the window included still runs it.
    await launch(
      INCLUDED_APP,
      { ...newKit, ...in15Days, TWEAKABLE_PRO_SINCE: INSIDE },
      [`${kitLine}unlocked-serial`, `${appLine(INCLUDED_APP)}unlocked-serial`],
      true,
    );

    // ---- A renewal (last: the store keeps every serial entered) unlocks the
    // later app, its trial long over.
    await launch(
      LATER_APP,
      { ...in15Days, TWEAKABLE_SERIAL: renewal! },
      [`${appLine(LATER_APP)}unlocked-serial`],
      true,
    );
  } finally {
    if (core) await closeCore(core).catch(() => {});
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
