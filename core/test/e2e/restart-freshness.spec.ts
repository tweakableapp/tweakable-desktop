// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end regression guard (main.ts fullRestartApp): a user-invoked FULL
// restart ("Restart app") must respawn the app on a prod bundle that reflects
// the CURRENT approved source - never a stale one left behind by an edit-mode
// session.
//
// WHY THIS CAN GO STALE. Edit-mode (dev) applies are provision-only: they
// promote the approved source into the dist tree and HMR it, but they DO NOT
// run the prod `vite build` (buildMs:0), so dist/build/ lags the source. So
// every path that spawns the app in stable-mode rebuilds first (cold launch, an
// Apply, a restore, the runtime switch itself, and fullRestartApp). A full
// restart that just relaunched would respawn on the stale bundle and serve
// pre-revert code ("I reverted the change but it stayed after Restart"); this
// test locks the rebuild in.
//
// THE ONE STATE THAT REACHES IT. Switching edit->stable while the app IS
// running rebuilds the bundle (so a plain Edit->apply->revert->Stable->Restart
// is already fresh by the Stable step - it would NOT catch a regression). The
// bundle survives stale into stable-mode only when the app is NOT running at
// the switch (setRuntimeMode's `!appProcess.running` early-return persists the
// mode without building) - exactly a real crash/close during an edit-mode
// session. So this test:
//   1. applies a marker in edit-mode and makes it live in stable (the "pink"
//      change),
//   2. reverts it in edit-mode (dist/build/ now stale: it still carries the
//      marker),
//   3. crashes the app (SIGKILL its main process),
//   4. switches to stable-mode with the app dead (no rebuild - the stale bundle
//      stays),
//   5. full-restarts and asserts the SERVED stable bundle matches the reverted
//      source (no marker).
// Without the rebuild, step 5 respawns on the stale bundle and serves the
// marker -> the final assertion fails.
//==============================================================================

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import {
  launchCore,
  collectOutput,
  distDirFor,
  stagedAppDir,
  findAppMainPid,
  assistantPage,
  poll,
  killStrays,
  closeCore,
} from './core-harness';

/**
 * The shell bridge surface this spec drives (shell-preload.ts). Compile-time
 * only - the arrows run in the assistant renderer, where window.shell is the
 * real (shell-gated) bridge.
 */
type Bridge = {
  setRuntimeMode: (
    m: 'prod' | 'dev',
  ) => Promise<{ mode: 'prod' | 'dev'; ok: boolean; error?: string }>;
  getApplyState: () => Promise<{ mode: 'hot' | 'manual'; pending: boolean; count: number }>;
  setApplyMode: (m: 'hot' | 'manual') => Promise<{ mode: 'hot' | 'manual'; pending: boolean }>;
  restartApp: () => Promise<{ ok: boolean; message?: string }>;
  fullRestartApp: () => Promise<void>;
};
const shell = (p: Page) => ({
  setRuntime: (m: 'prod' | 'dev') =>
    p.evaluate((mode) => (window as unknown as { shell: Bridge }).shell.setRuntimeMode(mode), m),
  setApplyMode: (m: 'hot' | 'manual') =>
    p.evaluate((mode) => (window as unknown as { shell: Bridge }).shell.setApplyMode(mode), m),
  getApplyState: () =>
    p.evaluate(() => (window as unknown as { shell: Bridge }).shell.getApplyState()),
  apply: () => p.evaluate(() => (window as unknown as { shell: Bridge }).shell.restartApp()),
  fullRestart: () =>
    p.evaluate(() => (window as unknown as { shell: Bridge }).shell.fullRestartApp()),
});

/**
 * GET the running app's home page over loopback (the truest "served bundle"
 * signal). '' on failure.
 */
function getHome(port: number): Promise<string> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(body));
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => {
      req.destroy();
      resolve('');
    });
  });
}

/**
 * The port of the newest "[app] backend listening on http://127.0.0.1:PORT" in
 * the core output.
 */
function latestPort(out: string[]): number | null {
  const m = out.join('').match(/backend listening on http:\/\/127\.0\.0\.1:(\d+)/g);
  if (!m || !m.length) return null;
  const last = m[m.length - 1].match(/:(\d+)$/);
  return last ? Number(last[1]) : null;
}

/**
 * Does anything under distDir/build (the compiled prod bundle) contain the
 * marker string?
 */
function buildHas(distDir: string, needle: string): boolean {
  const stack = [path.join(distDir, 'build')];
  while (stack.length) {
    const d = stack.pop() as string;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else {
        try {
          if (fs.readFileSync(full, 'utf8').includes(needle)) return true;
        } catch {
          /* binary / gone */
        }
      }
    }
  }
  return false;
}

/**
 * The marker is injected into BOTH sides of a rendered `context.t('en','fr')`
 * call on the home page, so it shows in the served HTML regardless of the app's
 * language. Reverting restores the original strings verbatim.
 */
const MARKER = 'E2E_STALE_BUNDLE_MARKER_Q7';
const ORIG = "'My notes', 'Mes notes'";
const EDIT = `'${MARKER}', '${MARKER}'`;

test('a full restart after an edit-mode session serves the reverted source, not a stale prod bundle', async () => {
  // A cold first launch pays a one-time app npm-ci + build; the
  // switches/applies are fast after.
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-restart-fresh-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { out, sawMarker, dump, clear } = collectOutput(app);
  let userData = '';
  const srcRel = ['src', 'routes', '+page.svelte'];
  const srcFile = path.join(stagedAppDir(home), ...srcRel);
  const setMarker = (on: boolean) =>
    fs.writeFileSync(
      srcFile,
      fs.readFileSync(srcFile, 'utf8').replace(on ? ORIG : EDIT, on ? EDIT : ORIG),
    );

  try {
    // Boot in stable-mode (prod). The home page serves the original strings;
    // the prod bundle is fresh.
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 180_000), dump()).toBe(
      true,
    );
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const distSrc = path.join(distDir, ...srcRel); // the approved copy the prod build compiles from
    const sh = shell(await assistantPage(app));
    await sh.setApplyMode('manual');

    // 1) Apply the marker ("pink") in edit-mode, then make it live in
    //    stable-mode.
    expect((await sh.setRuntime('dev')).ok, 'switch to edit-mode' + dump()).toBe(true);
    expect(await sawMarker('[app] runtime mode: dev', 120_000), dump()).toBe(true);

    setMarker(true);
    expect(
      await poll(async () => (await sh.getApplyState()).pending, 60_000),
      'edit pending' + dump(),
    ).toBe(true);
    expect((await sh.apply()).ok, 'apply the marker (edit-mode)' + dump()).toBe(true);
    // The approved source now carries the marker (promoted into dist), but the
    // edit-mode apply did NOT run the prod build - dist/build/ is stale (no
    // marker).
    expect(
      await poll(async () => fs.readFileSync(distSrc, 'utf8').includes(MARKER), 30_000),
      'the marker must be promoted into the approved dist source' + dump(),
    ).toBe(true);

    // Switch to stable-mode WHILE RUNNING - this rebuilds, so the marker goes
    // live in the prod bundle.
    expect((await sh.setRuntime('prod')).ok, 'switch to stable-mode' + dump()).toBe(true);
    expect(await sawMarker('[app] runtime mode: prod', 150_000), dump()).toBe(true);
    expect(
      await poll(async () => buildHas(distDir, MARKER), 60_000),
      'switching to stable-mode must rebuild the marker into the prod bundle' + dump(),
    ).toBe(true);

    // 2) Revert the marker in edit-mode. The prod bundle is now STALE (it still
    //    carries the marker).
    expect((await sh.setRuntime('dev')).ok, 'switch back to edit-mode' + dump()).toBe(true);
    expect(await sawMarker('[app] runtime mode: dev', 120_000), dump()).toBe(true);

    setMarker(false);
    expect(
      await poll(async () => (await sh.getApplyState()).pending, 60_000),
      'revert pending' + dump(),
    ).toBe(true);
    expect((await sh.apply()).ok, 'apply the revert (edit-mode)' + dump()).toBe(true);
    expect(
      await poll(async () => !fs.readFileSync(distSrc, 'utf8').includes(MARKER), 30_000),
      'the revert must be promoted into the approved dist source' + dump(),
    ).toBe(true);
    // The edit-mode revert skipped the prod build, so dist/build/ still carries
    // the marker.
    expect(
      buildHas(distDir, MARKER),
      'the prod bundle must still be stale (carry the marker) after an edit-mode revert' + dump(),
    ).toBe(true);

    // 3) The app crashes (SIGKILL), so it is NOT running when we return to
    //    stable-mode.
    const appPid = findAppMainPid(distDir);
    expect(appPid, 'the app main process must be found before killing it' + dump()).toBeTruthy();
    clear();
    process.kill(appPid as number, 'SIGKILL');
    // The core registers the exit (appProcess -> null) and opens recovery. This
    // is what makes the next runtime switch take the no-rebuild path.
    expect(
      await sawMarker('Opening recovery', 30_000),
      'the core must register the app crash before we switch runtime' + dump(),
    ).toBe(true);

    // 4) Switch to stable-mode with the app DEAD - persists the mode WITHOUT
    //    rebuilding.
    expect((await sh.setRuntime('prod')).ok, 'switch to stable-mode (app dead)' + dump()).toBe(
      true,
    );
    // Setup integrity: the switch must NOT have rebuilt (the app was dead), so
    // the bundle is still stale. If this fails, the test is not exercising the
    // stale-bundle path.
    expect(
      buildHas(distDir, MARKER),
      'a stable switch with the app dead must not rebuild - the bundle stays stale' + dump(),
    ).toBe(true);

    // 5) Full restart. It rebuilds before respawning, so the served bundle
    //    matches the reverted source. Without that rebuild it would respawn on
    //    the stale bundle and serve the marker.
    clear();
    await sh.fullRestart();
    expect(
      await sawMarker('[app] backend listening on http://127.0.0.1', 150_000),
      'the app must come back up after the full restart' + dump(),
    ).toBe(true);

    // The restart rebuilt the prod bundle: dist/build/ is free of the marker...
    expect(
      await poll(async () => !buildHas(distDir, MARKER), 60_000),
      'a full restart must rebuild the prod bundle from the current source (no stale marker)' +
        dump(),
    ).toBe(true);
    // ...and, decisively, the SERVED stable bundle reflects the reverted source
    // (no marker).
    const served = await poll(async () => {
      const port = latestPort(out);
      if (!port) return false;
      const html = await getHome(port);
      return html.length > 0 && !html.includes(MARKER);
    }, 60_000);
    const port = latestPort(out);
    const finalHtml = port ? await getHome(port) : '';
    expect(
      served && finalHtml.length > 0 && !finalHtml.includes(MARKER),
      'the restarted stable app must serve the reverted source, not the stale "pink" bundle' +
        dump(),
    ).toBe(true);
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
