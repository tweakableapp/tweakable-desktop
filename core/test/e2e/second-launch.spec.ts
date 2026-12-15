// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: a SECOND launch of a copy that is already running (the user
// re-opens the app from the Start menu / Dock / a launcher while its window is
// up) must bring the running app to the front and quit quietly - never spawn a
// second app process, never raise the recovery dialog.
//
// Without the per-copy instance lock (src/instance-lock.ts) the second core
// would go all the way to spawning a second app process, which loses the app's
// own Electron single-instance lock and quits with no window; the second core
// would read that as "The app failed to start" and show the recovery dialog
// over a visibly running app.
//
// The first core is driven through the harness; the second is a raw spawn of
// the same Electron binary with the same args + env (Playwright's
// electron.launch expects an app that stays up, and this one is supposed to
// exit at once). The proof: the second core exits 0 with the "already running"
// line and WITHOUT any recovery, and the FIRST core's relayed app stdout shows
// the app's focus marker (the running app received `tweakable:focus`).
//
// The second core answers from its first tick, before the core is loaded (the
// fast hand-over, src/launch-forward.ts): checked here too, with a file to
// open, and with it turned off (the whole startup then answers, as before).
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  launchCore,
  collectOutput,
  coreLaunchEnv,
  stagedAppDir,
  CORE_DIR,
  FLAGS,
  closeCore,
} from './core-harness';

/**
 * The Electron binary the harness launches (the `electron` package resolves to
 * its path in node).
 */
const electronBinary = createRequire(__filename)('electron') as string;

/**
 * Launch the SAME copy a second time, as a launcher would (a raw spawn: this
 * core is supposed to exit at once), with extra arguments (files to open) and
 * environment. Resolves with its exit and everything it printed.
 */
async function secondLaunch(
  home: string,
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {},
): Promise<{ exit: { code: number | null; timedOut: boolean }; out: string }> {
  const chunks: string[] = [];
  const second = spawn(
    electronBinary,
    [CORE_DIR, ...FLAGS, `--user-data-dir=${path.join(home, 'ud')}`, ...extraArgs],
    {
      env: { ...coreLaunchEnv(home, stagedAppDir(home)), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  second.stdout.on('data', (b: Buffer) => chunks.push(b.toString('utf8')));
  second.stderr.on('data', (b: Buffer) => chunks.push(b.toString('utf8')));
  const exit = await new Promise<{ code: number | null; timedOut: boolean }>((resolve) => {
    const timer = setTimeout(() => {
      second.kill('SIGKILL');
      resolve({ code: null, timedOut: true });
    }, 30_000);
    second.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
  });
  return { exit, out: chunks.join('') };
}

test('a second launch of a running copy focuses it and quits - no second app, no recovery dialog', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-second-launch-'));
  const first: ElectronApplication = await launchCore(home);
  const firstOut = collectOutput(first);

  try {
    // The first core is fully up: its app spawned, built, and showed its window
    // (this is the slow part - a cold dist build). Only now does a second
    // launch mean "re-open a running copy".
    expect(
      await firstOut.sawMarker('[app] window shown', 150_000),
      'the first core must spawn the app and show its window' + firstOut.dump(),
    ).toBe(true);
    firstOut.clear();

    // The second core: the SAME copy (same KIT_APP_DIR, same userData root),
    // launched like the launcher would.
    const { exit, out: secondText } = await secondLaunch(home);
    const secondDump = '\n--- second core output ---\n' + secondText;

    // 1. The second core recognized the running copy, handed off, and exited
    //    cleanly - fast.
    expect(exit.timedOut, 'the second core must exit on its own' + secondDump).toBe(false);
    expect(exit.code, 'the second core must exit 0' + secondDump).toBe(0);
    expect(secondText).toContain('is already running');
    // 2. It never got as far as an app of its own or a recovery dialog.
    expect(secondText).not.toContain('Opening recovery');
    expect(secondText).not.toContain('[app] window shown');
    // It handed over before loading the core (launch-forward.ts) - everywhere
    // but macOS, where a second launch is not how a running app is reached.
    if (process.platform !== 'darwin') expect(secondText).toContain('(fast hand-over)');
    // 3. The FIRST core received the focus request and forwarded it to its
    //    running app, which acted on it (the app's own log line, relayed
    //    through the first core's stdout).
    expect(
      await firstOut.sawMarker('[core] a second launch of this copy asked for focus', 10_000),
      firstOut.dump(),
    ).toBe(true);
    expect(
      await firstOut.sawMarker('[app] focus requested (second launch of this app)', 10_000),
      'the running app must receive tweakable:focus' + firstOut.dump(),
    ).toBe(true);
    // 4. And the first core is untouched: no crash, no recovery on its side
    //    either.
    expect(firstOut.out.join('')).not.toContain('Opening recovery');
    const alive = await first.evaluate(() => process.pid);
    expect(alive).toBeGreaterThan(0);

    // 5. "Open with" on the running copy: the second launch carries a file,
    //    which reaches the running app (its own log line, a count only).
    firstOut.clear();
    const picture = path.join(home, 'a picture.png');
    fs.writeFileSync(picture, 'not really a picture');
    const withFile = await secondLaunch(home, [picture]);
    const withFileDump = '\n--- second core output (a file) ---\n' + withFile.out;
    expect(withFile.exit.code, 'the second core must exit 0' + withFileDump).toBe(0);
    expect(withFile.out).toContain('and open 1 file(s)');
    expect(
      await firstOut.sawMarker(
        '[core] a second launch of this copy asked to open 1 file(s)',
        10_000,
      ),
      firstOut.dump(),
    ).toBe(true);
    expect(
      await firstOut.sawMarker('[app] opened with this app: 1 file(s)', 10_000),
      'the running app must receive the file' + firstOut.dump(),
    ).toBe(true);

    // 6. With the fast hand-over turned off, the whole startup still answers a
    //    second launch (the full startup, which every launch takes when the
    //    fast one declines).
    firstOut.clear();
    const slow = await secondLaunch(home, [], { TWEAKABLE_NO_FAST_HANDOVER: '1' });
    const slowDump = '\n--- second core output (no fast hand-over) ---\n' + slow.out;
    expect(slow.exit.code, 'the second core must exit 0' + slowDump).toBe(0);
    expect(slow.out).toContain('is already running');
    expect(slow.out).not.toContain('(fast hand-over)');
    expect(
      await firstOut.sawMarker('[app] focus requested (second launch of this app)', 10_000),
      firstOut.dump(),
    ).toBe(true);
  } finally {
    await closeCore(first);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
