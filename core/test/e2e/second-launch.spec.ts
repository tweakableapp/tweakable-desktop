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
    const secondOut: string[] = [];
    const second = spawn(
      electronBinary,
      [CORE_DIR, ...FLAGS, `--user-data-dir=${path.join(home, 'ud')}`],
      { env: coreLaunchEnv(home, stagedAppDir(home)), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    second.stdout.on('data', (b: Buffer) => secondOut.push(b.toString('utf8')));
    second.stderr.on('data', (b: Buffer) => secondOut.push(b.toString('utf8')));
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
    const secondDump = '\n--- second core output ---\n' + secondOut.join('');

    // 1. The second core recognized the running copy, handed off, and exited
    //    cleanly - fast.
    expect(exit.timedOut, 'the second core must exit on its own' + secondDump).toBe(false);
    expect(exit.code, 'the second core must exit 0' + secondDump).toBe(0);
    expect(secondOut.join('')).toContain('is already running');
    // 2. It never got as far as an app of its own or a recovery dialog.
    expect(secondOut.join('')).not.toContain('Opening recovery');
    expect(secondOut.join('')).not.toContain('[app] window shown');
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
  } finally {
    await closeCore(first);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
