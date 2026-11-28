// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the APPLY branch - when the user approves pending changes,
// the core gets the new approved code into the running app with the LEAST
// disruption:
//   - a renderer/backend-only change -> a flicker-free SOFT RELOAD in place
//     (the app's window + process stay; the backend + page reload) -
//     applyToRunningApp -> appProcess.softReload();
//   - a change to the app's MAIN-process code (electron/**, loaded once at
//     spawn) -> a FULL RELAUNCH (the only way new main-process code can take
//     effect) - launchAppProcess().
//
// Apply is triggered from the assistant (window.shell.restartApp), which lives
// in the CORE process as a WebContentsView the _electron connection can drive
// directly (assistantPage) - no CDP second connection needed here. The two
// branches are told apart by the app's MAIN process PID (findAppMainPid):
// unchanged across the apply = soft reload; a new PID = relaunch. An edit is
// staged on-disk first AND committed into the app repo's HEAD
// (snapshotAppEdits) before Apply: the Apply path promotes HEAD's tree VERBATIM
// (it never re-snapshots the work tree at Apply time, so nothing written after
// the review slips in), so the edit is only applied once it is in HEAD, exactly
// as a real agent turn's end-of-turn flush guarantees.
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  distDirFor,
  stagedAppDir,
  findAppMainPid,
  assistantPage,
  poll,
  killStrays,
  snapshotAppEdits,
  closeCore,
} from './core-harness';

test('apply: a renderer-only edit soft-reloads the app in place (same process)', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-apply-soft-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const pidBefore = findAppMainPid(distDir);
    expect(pidBefore, 'the app main process must be found before apply' + dump()).toBeTruthy();

    // A renderer/src edit (NOT electron/**) -> should soft-reload.
    fs.appendFileSync(
      path.join(stagedAppDir(home), 'src', 'lib', 'common', 'context.svelte.ts'),
      '\n// e2e apply soft-reload marker\n',
    );
    // Land it in HEAD (what a real turn's end-of-turn flush does) so Apply,
    // which promotes HEAD's tree verbatim, has a reviewed commit to promote.
    await snapshotAppEdits(home, userData);

    // Trigger Apply from the assistant (the only sender allowed to; its shell
    // preload exposes it).
    const assistant = await assistantPage(app);
    expect(
      await assistant.evaluate(
        () => typeof (window as unknown as { shell?: { restartApp?: unknown } }).shell?.restartApp,
      ),
      'the assistant shell bridge must expose restartApp',
    ).toBe('function');
    await assistant.evaluate(() =>
      (window as unknown as { shell: { restartApp: () => Promise<void> } }).shell.restartApp(),
    );

    // The core applied it as an in-place reload (window/process stay)...
    expect(
      await sawMarker('reloading the app in place', 60_000),
      'a renderer-only change must soft-reload, not relaunch' + dump(),
    ).toBe(true);
    // ...so the app's MAIN process is the SAME one (a relaunch would give a new
    // PID).
    expect(findAppMainPid(distDir), 'soft reload must not respawn the app process' + dump()).toBe(
      pidBefore,
    );
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('apply: a build-breaking edit reports { ok:false } and leaves the app untouched', async () => {
  // A failed Apply must never be silent: restartApp resolves to { ok:false,
  // message, detail } so the panel can keep Review open + surface the cause
  // instead of reporting "applied"; the running app stays on its previous
  // (working) code (fail-closed airgap). The failure here: a dangling import of
  // a package that was never installed -> vite build fails to resolve it.
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-apply-fail-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const pidBefore = findAppMainPid(distDir);
    expect(pidBefore, 'the app main process must be found before apply' + dump()).toBeTruthy();

    // A dangling import of a package that is NOT installed -> vite build cannot
    // resolve it.
    fs.appendFileSync(
      path.join(stagedAppDir(home), 'src', 'lib', 'common', 'context.svelte.ts'),
      "\nimport '_tweakable_e2e_missing_pkg_';\n",
    );
    await snapshotAppEdits(home, userData);

    // Apply. restartApp resolves to the ApplyResult - capture it.
    const assistant = await assistantPage(app);
    const result = await assistant.evaluate(() =>
      (
        window as unknown as {
          shell: { restartApp: () => Promise<{ ok: boolean; message?: string; detail?: string }> };
        }
      ).shell.restartApp(),
    );

    // The apply FAILED, and it says so (plain message + the build error detail
    // for the AI fix).
    expect(result.ok, 'a build-breaking apply must report failure, not success' + dump()).toBe(
      false,
    );
    expect(typeof result.message, 'a failed apply must carry a cause message' + dump()).toBe(
      'string',
    );
    expect((result.message ?? '').length, dump()).toBeGreaterThan(0);
    // The captured build log should name the unresolved module (fed to "Ask the
    // assistant to fix it").
    expect(result.detail ?? '', dump()).toContain('_tweakable_e2e_missing_pkg_');

    // Fail-closed: the running app never switched to the broken code - same
    // process, still up.
    expect(
      findAppMainPid(distDir),
      'a failed apply must leave the running app on its previous code (same process)' + dump(),
    ).toBe(pidBefore);
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('apply: an electron/ (main-process) edit triggers a full relaunch (new process)', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-apply-relaunch-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump, clear } = collectOutput(app);
  let userData = '';

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const pidBefore = findAppMainPid(distDir);
    expect(pidBefore, 'the app main process must be found before apply' + dump()).toBeTruthy();

    // A MAIN-process edit (electron/main.cjs, appended comment - still valid)
    // -> must full-relaunch.
    fs.appendFileSync(
      path.join(stagedAppDir(home), 'electron', 'main.cjs'),
      '\n// e2e apply relaunch marker\n',
    );
    // Land it in HEAD before Apply (Apply promotes HEAD verbatim). electron/ is
    // outside the core's src/ watcher, so nothing else snapshots it - this is
    // the only writer.
    await snapshotAppEdits(home, userData);

    clear(); // so the window-shown wait below sees the RELAUNCH's marker, not the boot one
    const assistant = await assistantPage(app);
    await assistant.evaluate(() =>
      (window as unknown as { shell: { restartApp: () => Promise<void> } }).shell.restartApp(),
    );

    // The relaunch brings the app back up (a fresh window-shown marker)...
    expect(
      await sawMarker('[app] window shown', 60_000),
      'a main-process change must relaunch the app' + dump(),
    ).toBe(true);
    // ...as a DIFFERENT process (new PID) - the defining property of a relaunch
    // vs a soft reload.
    expect(
      await poll(async () => {
        const pid = findAppMainPid(distDir);
        return !!pid && pid !== pidBefore;
      }, 15_000),
      'relaunch must respawn the app as a new process' + dump(),
    ).toBe(true);
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
