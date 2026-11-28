// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The end-to-end suite: Playwright drives the core and its apps as real
// Electron processes. Kept apart from the unit suite - Playwright owns
// test/e2e/**/*.spec.ts, `npm test` (node --test) owns test/**/*.test.ts, so
// neither runner picks up the other's files.
//
// `npm run test:e2e` runs it under xvfb-run (a virtual X server: no real
// desktop needed); on Windows, `npm run test:e2e:win`. The specs start Electron
// with --no-sandbox (required as root) and --disable-gpu, and without
// ELECTRON_RUN_AS_NODE (an Electron-based editor's terminal can leave it set,
// and Electron would then start as plain node instead of an app).
//==============================================================================

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/e2e',
  testMatch: '**/*.spec.ts',
  // Windows: drop the "Open with" registry entries the run's cores left
  // pointing into deleted temp homes.
  globalTeardown: './test/e2e/global-teardown.ts',
  workers: 1, // Electron GUI processes: run one at a time, don't contend for the display
  fullyParallel: false,
  // A real app start = the core, the app's build, then its backend's health
  // check. Windows gets 3x: the first app build (npm install + vite build) is
  // much slower there under Windows Defender's scanning.
  timeout: process.platform === 'win32' ? 180_000 : 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
});
