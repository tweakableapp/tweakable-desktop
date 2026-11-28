// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the runtime toggle switches the RUNNING app between
// stable-mode (the built adapter-node server) and edit-mode (a `vite dev`
// server + HMR) LIVE - stop one server, start the other, reload the window -
// with NO full Electron relaunch. Both serve only the approved dist tree, so
// the airgap is unchanged; only the runtime differs.
//
// The chain under test: boot in stable-mode (prod) -> the shell bridge's
// setRuntimeMode('dev') (shell-gated in main) -> the core builds what dev
// needs + sends `tweakable:set-runtime dev` over the app's stdin -> the app's
// main.cjs flips RUNTIME_MODE and soft-reloads onto a `vite dev` server -> back
// to stable-mode (which runs a real `vite build` first, then swaps to the built
// server).
//
// The discriminating signals: the app prints `[app] runtime mode: <mode>` from
// its setRuntime() each time it swaps (proving the switch reached the running
// app), and its MAIN Electron pid stays the SAME across both switches (proving
// a live server swap, not a full relaunch). getRuntimeMode() reflects the
// live + persisted per-app setting.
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
  assistantPage,
  killStrays,
  closeCore,
} from './core-harness';

/**
 * The shell bridge surface this spec drives (shell-preload.ts). Compile-time
 * only - the arrow passed to page.evaluate runs in the assistant renderer,
 * where window.shell is the real bridge.
 */
type RuntimeBridge = {
  getRuntimeMode: () => Promise<{ mode: 'prod' | 'dev' }>;
  setRuntimeMode: (
    m: 'prod' | 'dev',
  ) => Promise<{ mode: 'prod' | 'dev'; ok: boolean; error?: string }>;
};
const bridge = (p: import('@playwright/test').Page) => ({
  get: () =>
    p.evaluate(() => (window as unknown as { shell: RuntimeBridge }).shell.getRuntimeMode()),
  set: (m: 'prod' | 'dev') =>
    p.evaluate(
      (mode) => (window as unknown as { shell: RuntimeBridge }).shell.setRuntimeMode(mode),
      m,
    ),
});

test('runtime toggle switches edit-mode <-> stable-mode live, without a full relaunch', async () => {
  // The switch itself is fast (dev boot is instant; the switch back runs a real
  // vite build, ~2-3s), but the FIRST launch in a cold environment pays a
  // one-time app npm-ci + build - so give generous headroom well above the 60s
  // default.
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-runtime-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { out, sawMarker, dump, clear } = collectOutput(app);
  let userData = '';

  try {
    // Boot in the DEFAULT stable-mode (prod = the built adapter-node server).
    expect(await sawMarker('[app] runtime mode: prod', 180_000), dump()).toBe(true);
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 180_000), dump()).toBe(
      true,
    );
    expect(await sawMarker('[app] window shown', 30_000), dump()).toBe(true);

    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const pidBefore = findAppMainPid(distDir);
    expect(pidBefore, 'the app main process must be found before switching' + dump()).toBeTruthy();

    const assistant = await assistantPage(app);
    const rt = bridge(assistant);
    // The shell bridge exposes the runtime toggle (shell-gated in main, so only
    // the shell can flip it - the agent-editable app never can).
    expect(
      await assistant.evaluate(
        () =>
          typeof (window as unknown as { shell?: { setRuntimeMode?: unknown } }).shell
            ?.setRuntimeMode,
      ),
      'the assistant shell bridge must expose setRuntimeMode',
    ).toBe('function');
    expect((await rt.get()).mode, 'the default runtime is stable-mode' + dump()).toBe('prod');

    // --- Switch to EDIT-MODE (dev = Vite dev server + HMR) ---
    clear(); // drop the launch output so the markers below are the SWITCH's own
    const toDev = await rt.set('dev');
    expect(toDev.ok, `switching to edit-mode should succeed: ${toDev.error ?? ''}` + dump()).toBe(
      true,
    );
    expect(toDev.mode).toBe('dev');
    // The switch reached the RUNNING app: its main.cjs flipped RUNTIME_MODE and
    // swapped its server.
    expect(
      await sawMarker('[app] runtime mode: dev', 120_000),
      'the running app must switch to the dev runtime live' + dump(),
    ).toBe(true);
    // The dev server came up healthy (the app's soft reload never logged its
    // unhealthy fallback).
    expect(
      out.join('').includes('soft reload: the backend did not come back healthy'),
      'the dev server should come up healthy' + dump(),
    ).toBe(false);
    expect((await rt.get()).mode, 'getRuntimeMode reflects the live switch to dev' + dump()).toBe(
      'dev',
    );
    // The KEY claim: NO full Electron relaunch - the app MAIN process is the
    // SAME one (only its backend server was swapped in place).
    expect(
      findAppMainPid(distDir),
      'a runtime switch must NOT respawn the app process' + dump(),
    ).toBe(pidBefore);

    // --- Switch back to STABLE-MODE (prod). This runs a real `vite build`
    //     before swapping.
    clear();
    const toProd = await rt.set('prod');
    expect(
      toProd.ok,
      `switching back to stable-mode should succeed: ${toProd.error ?? ''}` + dump(),
    ).toBe(true);
    expect(toProd.mode).toBe('prod');
    expect(
      await sawMarker('[app] runtime mode: prod', 150_000),
      'the running app must switch back to the built runtime live' + dump(),
    ).toBe(true);
    expect(
      (await rt.get()).mode,
      'getRuntimeMode reflects the live switch back to prod' + dump(),
    ).toBe('prod');
    expect(
      findAppMainPid(distDir),
      'switching back must also NOT respawn the app process' + dump(),
    ).toBe(pidBefore);
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
