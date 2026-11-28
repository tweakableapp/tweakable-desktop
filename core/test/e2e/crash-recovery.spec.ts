// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the crash -> recovery + backend-leak acceptance cases, on
// the core-launch harness. The app runs in its OWN Electron process (the core
// spawns it); this spec boots the core, lets the app come up, then hard-kills
// the app's MAIN process (a crash the core did NOT initiate) and asserts:
//
//   1. the core's supervisor notices the unexpected exit and RAISES RECOVERY -
//      it logs "Opening recovery." and shows the assistant window (showRecovery
//      -> showAssistant), rather than quitting (a clean close after a window
//      was shown = the user closed the app -> quit; a SIGKILL is a crash ->
//      recover). See handleAppExit in core/src/main.ts.
//   2. NO BACKEND LEAK: the app's backend is a child of the killed app main, so
//      it is orphaned; its parent-death watchdog
//      (starter-app/electron/backend-guard.cjs, polls ppid every 2s) makes it
//      exit, freeing its loopback port. Without the watchdog the orphan would
//      linger forever.
//
// Only the core is driven (Playwright attaches to one process); the app's own
// window is not - the crash is injected at the OS level and both effects are
// observed from the core (its stdout + main-process window state) and the
// now-dead backend port.
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  distDirFor,
  findAppMainPid,
  portAlive,
  killStrays,
  visibleWindowCount,
  poll,
  closeCore,
} from './core-harness';

test('a crash of the app process raises the core recovery path and leaks no backend', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-crash-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, out, dump, clear } = collectOutput(app);
  let userData = '';

  try {
    // Boot: wait for the app child's backend + window, and capture the
    // backend's loopback port from its listening marker (relayed through the
    // core's stdout).
    expect(
      await sawMarker('[app] backend listening on http://127.0.0.1', 90_000),
      'the core must spawn the app and its backend must go healthy' + dump(),
    ).toBe(true);
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    const portMatch = out
      .join('')
      .match(/\[app\] backend listening on http:\/\/127\.0\.0\.1:(\d+)/);
    expect(portMatch, 'the backend listening marker must carry a port' + dump()).toBeTruthy();
    const backendPort = Number(portMatch![1]);

    // Pre-crash baseline: the backend is up, and the core is showing no window
    // yet (recovery has not fired - the assistant is only warmed off-window).
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    expect(await portAlive(backendPort), 'backend must be listening before the crash').toBe(true);
    expect(await visibleWindowCount(app), 'no core window should be shown before the crash').toBe(
      0,
    );

    // Inject the crash: SIGKILL the app's MAIN Electron process (the one the
    // core spawned). This is an exit the core did not initiate, so its
    // supervisor treats it as a fault.
    const appPid = findAppMainPid(distDirFor(userData));
    expect(appPid, 'the spawned app main process must be found in /proc' + dump()).toBeTruthy();
    clear(); // so the marker waits below see the POST-crash output only
    process.kill(appPid!, 'SIGKILL');

    // 1. Recovery: the core logs the crash + opens recovery, and raises the
    //    assistant window.
    expect(
      await sawMarker('Opening recovery.', 20_000),
      'the core must raise recovery on an unexpected app exit' + dump(),
    ).toBe(true);
    expect(
      await poll(async () => (await visibleWindowCount(app)) >= 1, 20_000),
      'recovery must show the assistant window' + dump(),
    ).toBe(true);

    // 2. No backend leak: the orphaned backend exits via its parent-death
    //    watchdog (~2s), so its port stops accepting connections. Allow
    //    generous slack over the 2s poll interval.
    expect(
      await poll(async () => !(await portAlive(backendPort)), 15_000),
      'the orphaned backend must exit (no leaked loopback port)' + dump(),
    ).toBe(true);
  } finally {
    await closeCore(app);
    // A SIGKILLed app main can orphan its Electron helper children - clean up
    // anything still referencing this run's throwaway userData so nothing leaks
    // between runs.
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
