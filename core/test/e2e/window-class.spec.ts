// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end, Linux: every window carries the X11 class its launcher expects,
// so the taskbar / Dock shows the right icon. The desktop ties a window to a
// `.desktop` entry ONLY by matching its class against StartupWMClass:
//   - an app's window -> the app's manifest name (install-app.ts
//     buildLinuxDesktopEntry, launcher-sync.ts);
//   - the core's own windows (assistant, splash, license gate) -> the core
//     package.json `name` (the Kit's hidden core-window entry,
//     build-linux-kit.mjs coreWmClass).
// Electron does not derive the class from app.setName, so without more every
// app window would take the core's class and show the Kit's icon: main.ts sets
// it through app.setDesktopName (runAppMain for an app, startup for the core).
// This spec guards it on every Electron update. It also checks the app window
// HAS an icon (_NET_WM_ICON): Electron silently drops our apps' own 1024 px
// window icon, so the core sets a 128 px one (main.ts giveAppWindowsTheirIcon,
// app-window-icon.ts) - a taskbar that uses the window's icon showed a generic
// one without it.
//
// It reads the real classes with `xwininfo -root -tree` (x11-utils, skipped
// when absent) on the harness's offscreen X display, the app started by the
// core like a user's (through --run-app-dist).
//==============================================================================

import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { launchCore, collectOutput, closeCore, poll, APP_DIR, CORE_DIR } from './core-harness';

/**
 * Every window's id, title and (res_name, res_class) pair, as xwininfo prints
 * it: `0x... "title": ("name" "Class")  ...` (or `(has no name)` for an
 * untitled one).
 */
function windowClasses(): { id: string; title: string; name: string; cls: string }[] {
  const r = spawnSync('xwininfo', ['-root', '-tree'], { encoding: 'utf8' });
  const out: { id: string; title: string; name: string; cls: string }[] = [];
  for (const m of (r.stdout ?? '').matchAll(
    /(0x[0-9a-f]+) (?:"((?:[^"\\]|\\.)*)"|\(has no name\)): \("([^"]*)" "([^"]*)"\)/g,
  ))
    out.push({ id: m[1], title: m[2] ?? '', name: m[3], cls: m[4] });
  return out;
}

/**
 * The sizes of a window's _NET_WM_ICON images (xprop prints each as
 * `Icon (W x H):`); empty when the window has no icon or xprop is absent.
 */
function windowIconSizes(id: string): string[] {
  const r = spawnSync('xprop', ['-id', id, '_NET_WM_ICON'], { encoding: 'utf8' });
  return [...(r.stdout ?? '').matchAll(/Icon \((\d+ x \d+)\)/g)].map((m) => m[1]);
}

test('Linux: an app window carries its manifest name as its class, the core windows the core package name', async () => {
  test.skip(process.platform !== 'linux', 'X11 window classes are a Linux concern');
  test.skip(
    spawnSync('xwininfo', ['-version']).error !== undefined,
    'needs xwininfo (x11-utils) to read the window classes',
  );
  test.setTimeout(150_000);
  const appName = (
    JSON.parse(fs.readFileSync(path.join(APP_DIR, 'tweakable.json'), 'utf8')) as { name: string }
  ).name;
  const coreName = (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { name: string }
  ).name;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-wmclass-e2e-')));
  const core = await launchCore(home);
  const { sawMarker, dump } = collectOutput(core);
  try {
    expect(await sawMarker('[app] window shown', 120_000), dump()).toBe(true);
    // A window of the CORE process (the class is per process: the assistant's
    // would be the same). At this point the core shows none - the splash has
    // closed and the assistant is not open yet.
    await core.evaluate(({ BrowserWindow }) => {
      new BrowserWindow({ width: 200, height: 100, title: 'window-class-probe' }).show();
    });
    let classes = windowClasses();
    await poll(
      async () => (classes = windowClasses()).some((c) => c.title === 'window-class-probe'),
      10_000,
    );
    // (Chromium's own helper windows - titled "electron", class "Electron",
    // never shown in a taskbar - are there on every Electron version and are
    // not ours to name.)
    const seen = `\nwindows: ${JSON.stringify(classes)}`;
    expect(
      classes.find((c) => c.title === appName)?.cls,
      `the app window's class = its manifest name (its launcher's StartupWMClass)${seen}`,
    ).toBe(appName);
    expect(
      classes.find((c) => c.title === 'window-class-probe')?.cls,
      `a core window's class = the core package name (the Kit's core-window entry)${seen}`,
    ).toBe(coreName);
    // The app window's own icon, set by the core at a size Electron keeps.
    if (spawnSync('xprop', ['-version']).error === undefined) {
      const appWin = classes.find((c) => c.title === appName && c.cls === appName);
      expect(windowIconSizes(appWin!.id), `the app window's _NET_WM_ICON${seen}`).toContain(
        '128 x 128',
      );
    }
  } finally {
    await closeCore(core);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
