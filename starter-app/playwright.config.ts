import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Playwright END-TO-END tests (see e2e/). Playwright builds the app and starts
// its REAL Node server - the same adapter-node server (build/index.js) the core
// launches - then drives it in a real browser. So an e2e test covers the whole
// stack: browser -> the app's own backend -> its SQLite database -> back.
//
// ONE-TIME setup on your machine (downloads the browser Playwright drives;
// needs internet):
//
//     npx playwright install chromium
//
// Then run them from a terminal:  npm run test:e2e
//
// Unlike the unit tests, these need a real browser, so they are NOT what the
// assistant's "Run tests" button runs - run them yourself. (The assistant can
// still WRITE e2e tests for you; it just cannot launch a browser from its
// sandbox.)

const PORT = 4390;

/**
 * A throwaway database folder, so e2e runs never touch the app's real data.db
 * (db.ts reads TWEAKABLE_APP_DIR for where data.db lives).
 */
const testDataDir = mkdtempSync(join(tmpdir(), 'tweakable-app-e2e-'));

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
  },
  webServer: {
    // Build the app, then start its adapter-node server. `reuseExistingServer`
    // lets a repeated local run attach to an already-running server instead of
    // rebuilding every time.
    command: 'npm run build && node build',
    port: PORT,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      TWEAKABLE_APP_DIR: testDataDir,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      ORIGIN: `http://127.0.0.1:${PORT}`,
    },
  },
});
