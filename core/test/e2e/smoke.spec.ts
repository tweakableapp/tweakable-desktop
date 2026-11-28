// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end smoke test: prove Playwright can launch + drive a real Electron
// GUI process offscreen (under xvfb on Linux), and can reach BOTH the main
// process (evaluate) and the renderer (a Page). This minimal fixture isolates
// the Playwright<->Electron<->Xvfb path from the real app; app-launch.spec.ts
// then drives the actual app dist.
//==============================================================================

import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import path from 'node:path';

/**
 * ELECTRON_RUN_AS_NODE=1 (an Electron-based editor's terminal can leave it set)
 * makes the electron binary start as plain node instead of a GUI app. Strip it
 * (and pass root/headless-friendly flags).
 */
function launchEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

const FLAGS = [
  '--no-sandbox',
  '--disable-gpu',
  ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []),
];

test('Playwright launches Electron offscreen and reaches main + renderer', async () => {
  const app: ElectronApplication = await electron.launch({
    args: [path.join(__dirname, 'fixtures', 'mini'), ...FLAGS],
    env: launchEnv(),
  });
  try {
    // Renderer reach FIRST: firstWindow() WAITS for a window to exist. Window
    // creation can lag behind app-ready (observed on Windows, where counting
    // immediately saw 0 windows), so the wait must precede the count.
    const win = await app.firstWindow();

    // Main-process reach: exactly one BrowserWindow, and it is a real Electron
    // app (not node).
    const windowCount = await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    );
    expect(windowCount).toBe(1);
    await expect(win.locator('#hi')).toHaveText('hello');
    expect(await win.title()).toBe('Mini');

    // Screenshot so a human (or the agent, via Read) can eyeball the offscreen
    // render.
    await win.screenshot({ path: path.join(__dirname, 'artifacts', 'mini.png') });
  } finally {
    await app.close();
  }
});
