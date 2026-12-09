// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the trial clock guard. Setting the computer's date back never
// stretches a paid app's trial: a clock more than 2 days (CLOCK_SLACK_SECONDS)
// before the item's last-seen time puts the trial ON HOLD - the launch is
// blocked with a note on how to resume - and the license store is left
// untouched, so the right date gives the same trial back (nothing lost, nothing
// gained).
//
// The date is moved for the core process only, with libfaketime
// (core-harness.ts fakeTimeEnv, "-5d" = five days earlier) - never the
// machine's clock. Linux and macOS; skipped where libfaketime is not installed
// (apt: faketime, pacman / Homebrew: libfaketime).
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
  installPaidApp,
  CORE_DIR,
  FLAGS,
  LIBFAKETIME,
  fakeTimeEnv,
} from './core-harness';

const PAID_APP = 'notes-pro';
test('a clock set back puts a paid trial on hold; the right date resumes it intact', async () => {
  test.setTimeout(300_000);
  test.skip(
    !LIBFAKETIME,
    'needs libfaketime (apt: faketime, pacman / Homebrew: libfaketime) to move the core clock back',
  );
  const signer = devKitSigningKey();
  test.skip(
    !signer,
    'needs the dev kit signing key (.dev-keys/kit-signing.json or TWEAKABLE_DEV_KIT_SIGNING_KEY)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-clock-guard-'));
  const ud = path.join(home, 'ud');
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    const staged = stageAppCopy(home, { debug: false });
    const env = coreLaunchEnv(home, staged);
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    const { major, mainOf } = installPaidApp(home, staged, env, PAID_APP, signer!);
    const line = `[license] app "${PAID_APP}" m${major}: `;
    const launch = (extraEnv: Record<string, string> = {}) =>
      electron.launch({
        args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${mainOf(PAID_APP)}`],
        env: { ...env, ...extraEnv },
        timeout: 60_000,
      });

    // ---- Today: the trial starts (and records when the app was last seen)
    core = await launch();
    let out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    expect(await out.sawMarker(`${line}trial (14d left)`, 5_000), out.dump()).toBe(true);
    await closeCore(core);
    core = null;
    killStrays(ud);

    // ---- Five days earlier: on hold, the app does not start ----
    core = await launch(fakeTimeEnv('-5d'));
    out = collectOutput(core);
    expect(
      await out.sawMarker(`${line}expired (0d left) - clock set back, trial on hold`, 60_000),
      out.dump(),
    ).toBe(true);
    expect(out.dump()).not.toContain('[app] window shown');
    // Blocked on its dialog: end it outright.
    core.process().kill('SIGKILL');
    await core.close().catch(() => {});
    core = null;
    killStrays(ud);

    // ---- The right date again: the same trial, nothing lost ----
    core = await launch();
    out = collectOutput(core);
    expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
    expect(await out.sawMarker(`${line}trial (14d left)`, 5_000), out.dump()).toBe(true);
  } finally {
    if (core) await closeCore(core).catch(() => {});
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
