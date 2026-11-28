// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: launch the REAL app as its own Electron process, offscreen,
// exactly as the core does - with the process-level env contract that hands it
// the BUNDLED MUSL NODE to spawn its backend on. It checks that the bundled
// Electron boots offscreen and that the musl-node backend actually spawns and
// becomes healthy. We assert on the app's own stdout markers (the same lines
// the core's supervisor watches) plus the rendered window.
//
// The app is launched from its source tree (starter-app/), which main.cjs
// treats the same as a promoted dist (relative paths from electron/main.cjs):
// its build/ (the adapter-node backend) and node_modules must already exist -
// run the app's own `npm install` and `npm run build` first.
//==============================================================================

import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

// This spec hands the app the LINUX bundled node (musl loader) directly - it
// cannot run elsewhere. On Windows/macOS the same ground is covered by
// core-launch.spec.ts, which boots the core end to end and lets it resolve THIS
// platform's bundled node itself.
test.skip(process.platform !== 'linux', 'the musl-node fixture is Linux-only');

/**
 * core/test/e2e -> the Kit root, then the app + the
 * bundled musl node.
 */
const KIT_ROOT = path.resolve(__dirname, '..', '..', '..');
const APP_DIR = path.join(KIT_ROOT, 'starter-app');
const MUSL_BIN = path.join(KIT_ROOT, 'core', 'native', 'node', 'linux-x86_64', 'bin');
const MUSL_LOADER = path.join(MUSL_BIN, 'ld-musl-x86_64.so.1');
const MUSL_NODE = path.join(MUSL_BIN, 'node');
const FLAGS = [
  '--no-sandbox',
  '--disable-gpu',
  ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []),
];

/**
 * The env the core would hand the app: strip ELECTRON_RUN_AS_NODE (an
 * Electron-based editor's terminal can set it), and supply the bundled-node
 * contract so the app spawns its backend on the musl node THROUGH its loader
 * (node-runtime.ts's loader launch), exactly as production does.
 */
function appLaunchEnv(dataDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.ELECTRON_RUN_AS_NODE;
  env.TWEAKABLE_APP_DIR = dataDir;
  env.TWEAKABLE_NODE_FILE = MUSL_LOADER;
  env.TWEAKABLE_NODE_ARGS = JSON.stringify(['--library-path', MUSL_BIN, MUSL_NODE]);
  env.TWEAKABLE_NODE_ENV = JSON.stringify({ OPENSSL_CONF: path.join(MUSL_BIN, 'openssl.cnf') });
  // NO TWEAKABLE_CORE_VERSION: it tells main.cjs a core drove it, and then the
  // app quits as soon as its stdin (the core-command pipe) closes - which
  // Playwright's launch does at once. This is a STANDALONE run.
  return env;
}

test('the real app boots offscreen, its musl-node backend goes healthy, and its window renders', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-app-e2e-'));
  const app: ElectronApplication = await electron.launch({
    args: [APP_DIR, ...FLAGS],
    env: appLaunchEnv(dataDir),
    timeout: 45_000,
  });

  // Collect the app's stdout/stderr so we can assert on its markers (the
  // app->core signal channel). These are the same lines main.cjs prints; the
  // backend-listening one is the definitive "the musl-node backend came up
  // healthy" signal.
  const out: string[] = [];
  const proc = app.process();
  proc.stdout?.on('data', (b: Buffer) => out.push(b.toString('utf8')));
  proc.stderr?.on('data', (b: Buffer) => out.push(b.toString('utf8')));
  const sawMarker = async (needle: string, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (out.join('').includes(needle)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  try {
    // 1. The window is a real Electron window (main-process reach).
    const win = await app.firstWindow();
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

    // 2. The musl-node backend spawned and became healthy on loopback.
    expect(
      await sawMarker('[app] backend listening on http://127.0.0.1', 30_000),
      'the bundled musl-node backend must spawn and pass the health-gate\n--- app output ---\n' +
        out.join(''),
    ).toBe(true);

    // 3. The window came up and is showing the backend (not an error/recovery
    //    page).
    expect(await sawMarker('[app] window shown', 10_000)).toBe(true);
    await win.waitForLoadState('domcontentloaded');
    expect(win.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);

    // 4. A screenshot of the real app for a human (or the agent via Read) to
    //    eyeball.
    fs.mkdirSync(path.join(__dirname, 'artifacts'), { recursive: true });
    await win.screenshot({ path: path.join(__dirname, 'artifacts', 'app.png') });
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
