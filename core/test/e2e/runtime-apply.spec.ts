// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the apply gate (manual vs hot) and the runtime (stable vs
// edit) are INDEPENDENT axes, and this proves they compose correctly in
// EDIT-MODE (the dev server + HMR runtime) - the two combinations the other
// specs don't cover (hot-apply.spec covers hot + stable; runtime-mode.spec
// covers the switch itself):
//
//   1. APPROVAL GATE HOLDS in edit-mode (manual + dev). The dev server watches
//      the approved dist tree, NEVER the work tree - so an agent edit in manual
//      mode stays PENDING and is NOT promoted into dist (not served/HMR'd)
//      until the user approves. Edit-mode changes the SPEED of an approved
//      change, never WHETHER approval is required.
//   2. AN APPROVED CHANGE LANDS IN PLACE (manual + dev). Clicking Apply
//      promotes the change into dist and the running app picks it up WITHOUT
//      respawning its MAIN process (no full relaunch). A plain module (`.ts`)
//      reloads the page (runtime-mode.ts devApplyNeedsPageReload - objects its
//      old version built must not survive); a component (`.svelte`) is swapped
//      in place via HMR. The module case is applied right after the switch into
//      edit-mode, while the app may still be warming Vite: its page reload must
//      not reload the stopped stable-mode server.
//   3. HOT AUTO-APPLIES VIA HMR (hot + dev). With auto-apply on, a component
//      edit is promoted + HMR'd with no Apply step - still no full relaunch.
//
// Signals: the promoted dist copy of the edited file (present <=> approved +
// promoted), the discriminating core logs `Applying changes - reloading the
// page (a module changed...` and `Applying changes - live-updating in place
// (HMR...`, the apply state (pending/mode), the app's page-load errors, and the
// app MAIN pid (unchanged across every in-place apply).
//==============================================================================

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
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
  closeCore,
} from './core-harness';

/**
 * The shell bridge surface this spec drives (shell-preload.ts). Compile-time
 * only - the arrows passed to page.evaluate run in the assistant renderer,
 * where window.shell is the real bridge.
 */
type Bridge = {
  getRuntimeMode: () => Promise<{ mode: 'prod' | 'dev' }>;
  setRuntimeMode: (
    m: 'prod' | 'dev',
  ) => Promise<{ mode: 'prod' | 'dev'; ok: boolean; error?: string }>;
  getApplyState: () => Promise<{ mode: 'hot' | 'manual'; pending: boolean; count: number }>;
  setApplyMode: (m: 'hot' | 'manual') => Promise<{ mode: 'hot' | 'manual'; pending: boolean }>;
  restartApp: () => Promise<{ ok: boolean; message?: string }>;
};
const shell = (p: Page) => ({
  setRuntime: (m: 'prod' | 'dev') =>
    p.evaluate((mode) => (window as unknown as { shell: Bridge }).shell.setRuntimeMode(mode), m),
  getRuntime: () =>
    p.evaluate(() => (window as unknown as { shell: Bridge }).shell.getRuntimeMode()),
  setApplyMode: (m: 'hot' | 'manual') =>
    p.evaluate((mode) => (window as unknown as { shell: Bridge }).shell.setApplyMode(mode), m),
  getApplyState: () =>
    p.evaluate(() => (window as unknown as { shell: Bridge }).shell.getApplyState()),
  apply: () => p.evaluate(() => (window as unknown as { shell: Bridge }).shell.restartApp()),
});

test('edit-mode composes with both apply gates: manual keeps the gate + HMRs on Apply, hot auto-HMRs', async () => {
  // A cold first launch pays a one-time app npm-ci + build; the switch +
  // applies themselves are fast.
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-runtime-apply-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump, clear } = collectOutput(app);
  let userData = '';

  // The renderer-only source files we edit (frontend changes -> the dev
  // page-reload / HMR paths, never an electron/** relaunch), and their promoted
  // copies in the dist tree the app actually runs.
  const moduleRel = ['src', 'lib', 'common', 'context.svelte.ts'];
  // A plain component, never a route one (+page / +layout.svelte): those reload
  // the page instead of HMR (runtime-mode.ts devApplyNeedsPageReload).
  const componentRel = ['src', 'lib', 'client', 'Titlebar.svelte'];
  const moduleSrc = path.join(stagedAppDir(home), ...moduleRel);
  const componentSrc = path.join(stagedAppDir(home), ...componentRel);

  try {
    // Boot in stable-mode, then move to EDIT-MODE (dev = vite dev + HMR) for
    // the whole test.
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 180_000), dump()).toBe(
      true,
    );
    expect(await sawMarker('[app] window shown', 30_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const moduleDist = path.join(distDir, ...moduleRel);
    const componentDist = path.join(distDir, ...componentRel);
    const pidBefore = findAppMainPid(distDir);
    expect(pidBefore, 'the app main process must be found' + dump()).toBeTruthy();

    const sh = shell(await assistantPage(app));
    const toDev = await sh.setRuntime('dev');
    expect(toDev.ok, `switch to edit-mode: ${toDev.error ?? ''}` + dump()).toBe(true);
    expect(
      await sawMarker('[app] runtime mode: dev', 120_000),
      'app must be in edit-mode' + dump(),
    ).toBe(true);
    expect((await sh.getRuntime()).mode).toBe('dev');

    // 1) APPROVAL GATE HOLDS in edit-mode: a manual-mode edit stays PENDING +
    //    is NOT promoted.
    //    Edited right after the switch, so its Apply below can land while the
    //    app still warms Vite.
    await sh.setApplyMode('manual');
    const markerA = '// e2e runtime-apply manual+dev module marker A';
    expect(
      fs.readFileSync(moduleDist, 'utf8').includes(markerA),
      'the marker must not be in dist before the edit' + dump(),
    ).toBe(false);
    fs.appendFileSync(moduleSrc, `\n${markerA}\n`);

    // The edit registers as PENDING (the core committed it to HEAD + recomputed
    // the pending set)...
    expect(
      await poll(async () => (await sh.getApplyState()).pending, 60_000),
      'a manual-mode edit must become pending' + dump(),
    ).toBe(true);
    // ...but it is NOT promoted into dist - the dev server serves only approved
    // dist, so the running app never sees this unapproved edit. THIS is the
    // approval gate holding in edit-mode.
    expect(
      fs.readFileSync(moduleDist, 'utf8').includes(markerA),
      'an UNAPPROVED edit must NOT reach dist in edit-mode (the gate holds)' + dump(),
    ).toBe(false);

    // 2a) APPROVED MODULE CHANGE: Apply promotes it + reloads the page (no
    //     relaunch), and the reload reaches the running server - never the
    //     stable-mode one the switch just stopped.
    clear();
    const applied = await sh.apply();
    expect(applied.ok, `Apply should succeed: ${applied.message ?? ''}` + dump()).toBe(true);
    // The discriminating log: the dev page-reload path (a module changed - HMR
    // would keep its old objects).
    expect(
      await sawMarker('Applying changes - reloading the page (a module changed', 120_000),
      'a manual Apply of a module in edit-mode must reload the page' + dump(),
    ).toBe(true);
    expect(
      await poll(async () => fs.readFileSync(moduleDist, 'utf8').includes(markerA), 30_000),
      'the approved change must be promoted into dist' + dump(),
    ).toBe(true);
    expect(
      findAppMainPid(distDir),
      'a page-reload apply must not respawn the app process' + dump(),
    ).toBe(pidBefore);
    expect(
      await poll(async () => !(await sh.getApplyState()).pending, 15_000),
      'the pending set must clear after Apply' + dump(),
    ).toBe(true);
    // Give the reloaded page time to load (the app retries a failed load before
    // giving up), then check it never tried the stopped stable-mode server. Not
    // "never signalled ready": in a container with the default 64 MB /dev/shm,
    // Chromium fails the edit-mode page's many module requests
    // (net::ERR_INSUFFICIENT_RESOURCES) on ANY switch into edit-mode, apply or
    // not.
    await new Promise((r) => setTimeout(r, 10_000));
    for (const bad of ['ERR_CONNECTION_REFUSED', 'page failed to load']) {
      expect(
        dump().includes(bad),
        `the reloaded page must load cleanly (saw "${bad}")` + dump(),
      ).toBe(false);
    }

    // 2b) APPROVED COMPONENT CHANGE: Apply promotes it + the app HMRs it in
    //     place (no page reload).
    const markerB = '<!-- e2e runtime-apply manual+dev component marker B -->';
    fs.appendFileSync(componentSrc, `\n${markerB}\n`);
    expect(
      await poll(async () => (await sh.getApplyState()).pending, 60_000),
      'a manual-mode component edit must become pending' + dump(),
    ).toBe(true);
    expect(
      fs.readFileSync(componentDist, 'utf8').includes(markerB),
      'an UNAPPROVED component edit must NOT reach dist' + dump(),
    ).toBe(false);
    clear();
    const appliedB = await sh.apply();
    expect(appliedB.ok, `Apply should succeed: ${appliedB.message ?? ''}` + dump()).toBe(true);
    // The discriminating log: the dev HMR path (not a page reload, not a soft
    // reload, not a relaunch).
    expect(
      await sawMarker('Applying changes - live-updating in place (HMR', 120_000),
      'a manual Apply of a component in edit-mode must deliver via HMR' + dump(),
    ).toBe(true);
    expect(
      await poll(async () => fs.readFileSync(componentDist, 'utf8').includes(markerB), 30_000),
      'the approved component change must be promoted into dist' + dump(),
    ).toBe(true);
    // No full relaunch: the app MAIN process is the same one.
    expect(findAppMainPid(distDir), 'HMR apply must not respawn the app process' + dump()).toBe(
      pidBefore,
    );
    expect(
      await poll(async () => !(await sh.getApplyState()).pending, 15_000),
      'the pending set must clear after Apply' + dump(),
    ).toBe(true);

    // 3) HOT + edit-mode: a component edit auto-applies via HMR with NO Apply
    //    step, still no relaunch.
    await sh.setApplyMode('hot');
    clear();
    const markerC = '<!-- e2e runtime-apply hot+dev component marker C -->';
    fs.appendFileSync(componentSrc, `\n${markerC}\n`);
    // Auto-applied: it reaches dist with no Apply click, and via the same HMR
    // path.
    expect(
      await sawMarker('Applying changes - live-updating in place (HMR', 120_000),
      'a hot-mode edit in edit-mode must auto-deliver via HMR' + dump(),
    ).toBe(true);
    expect(
      await poll(async () => fs.readFileSync(componentDist, 'utf8').includes(markerC), 30_000),
      'a hot-mode edit must auto-promote into dist' + dump(),
    ).toBe(true);
    expect(
      findAppMainPid(distDir),
      'a hot HMR apply must not respawn the app process' + dump(),
    ).toBe(pidBefore);
    // Hot mode leaves nothing pending. Polled: the change is in dist a moment
    // before the core marks it applied.
    expect(
      await poll(async () => !(await sh.getApplyState()).pending, 15_000),
      'hot mode leaves nothing pending' + dump(),
    ).toBe(true);
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
