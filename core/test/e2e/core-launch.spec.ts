// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end core launch: launch the CORE as its own Electron process,
// offscreen, and let IT do the real boot - open core.db, resolve the airgap
// launch baseline, build the approved dist, and SPAWN THE APP (a separate
// Electron process) whose backend goes healthy. This is the path
// app-launch.spec.ts deliberately does NOT exercise: that spec runs the app
// directly, so it never boots the core, never opens core.db, and never runs the
// promote + build + spawn chain. In particular this is the only E2E that boots
// **core.db on better-sqlite3** (the app's own backend uses node:sqlite;
// core.db does not).
//
// Playwright's `_electron.launch` attaches to ONE process - the core - so it
// cannot drive the app window (a different process the core spawned). What it
// CAN see is (a) the core's MAIN process, via `app.evaluate` (to prove a real
// Electron main + the isolated userData took), and (b) the core's STDOUT, which
// relays the app child's markers. Asserting on those proves the whole core ->
// app -> backend chain end to end. Shared boot helpers live in ./core-harness.
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { launchCore, collectOutput, APP_ID, closeCore } from './core-harness';

test('the core boots (core.db + airgap baseline), builds the approved dist, and spawns the app whose backend goes healthy', async () => {
  // A fresh install root: userData (core.db, dist, history.git) is derived from
  // HOME, so every run is a clean first-run. A cold npm cache would make the
  // first dist build slower, hence the generous timeout; with a warm cache the
  // whole boot is a few seconds.
  test.setTimeout(150_000);
  // Symlink-free (realpath): Electron reports userData canonicalized, and on
  // macOS os.tmpdir() goes through /var -> /private/var, so the
  // startsWith(home) check below needs the same form.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-core-e2e-')));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump } = collectOutput(app);

  try {
    // NOTE ON TIMING: `electron.launch` only resolves once the core is already
    // well into its boot, so the earliest `[core] launch:` stdout lines
    // (core.db at ~0.3s) are gone before the listener can attach. So the early
    // facts are asserted from durable MAIN-process / filesystem state
    // (timing-independent + stronger than a log line); stdout is used only for
    // the reliably-late app child markers.

    // 1. A real Electron MAIN process, and the isolated userData took (proves
    //    --user-data-dir / HOME redirection worked - the boot state below is
    //    about THIS throwaway dir). `evaluate` only needs to return userData;
    //    the filesystem checks then run HOST-side (`require` is not in scope
    //    inside an evaluated function).
    const procType = await app.evaluate(() => process.type);
    expect(procType).toBe('browser'); // the Electron main process, not a node/renderer
    const userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    expect(userData.startsWith(home), dump()).toBe(true);
    const appRoot = path.join(userData, 'apps', APP_ID);

    // 2. THE POINT: the core spawned the app (a SEPARATE Electron process),
    //    which spawned its musl-node backend that passed the health-gate, and
    //    the app opened its window. Both markers are the app child's, visible
    //    here only because the core relays its stdio - the end-to-end core ->
    //    app -> backend chain the app-only spec cannot reach. Waiting on these
    //    first also guarantees the boot has fully completed before the
    //    filesystem assertions below (the dist build finishes only just before
    //    the backend comes up).
    expect(
      await sawMarker('[app] backend listening on http://127.0.0.1', 90_000),
      'the core must spawn the app and its backend must go healthy' + dump(),
    ).toBe(true);
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);

    // 3. core.db opened on better-sqlite3 (the headline risk of the core-launch
    //    path). The file exists <=> better-sqlite3's native module loaded AND
    //    opened the DB - initDb throws "FATAL: could not open core.db"
    //    otherwise, before the file is created. The app-only path never
    //    exercises this (the app's own backend uses node:sqlite, not
    //    better-sqlite3).
    expect(
      fs.existsSync(path.join(userData, 'core.db')),
      'core.db must exist -> better-sqlite3 loaded + opened it' + dump(),
    ).toBe(true);

    // 4. The airgap set up the app's external history gitdir (agent-git.ts
    //    ensureRepo) and staged + built an approved dist tree (adapter-node's
    //    build/index.js, the entry the app's main.cjs spawns). A fail-closed
    //    baseline skips the build entirely, so a built dist also confirms the
    //    launch baseline resolved to a promotable, approved commit.
    expect(
      fs.existsSync(path.join(appRoot, 'history.git')),
      'app history gitdir must exist' + dump(),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(appRoot, 'dist', 'build', 'index.js')),
      'the approved dist must be built (build/index.js)' + dump(),
    ).toBe(true);
  } finally {
    // Closing the core triggers its will-quit, which stops the app child - no
    // orphaned app or backend process outlives the test.
    await closeCore(app);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
