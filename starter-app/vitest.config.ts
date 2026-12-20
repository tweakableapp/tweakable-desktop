import { defineConfig } from 'vitest/config';

// Vitest config for the app's UNIT tests - the fast, in-process tests under
// `src/` (files named `*.test.ts`). They run on the bundled Node with
// node:sqlite: no browser, no build, no server. That is why these are the tests
// the assistant's "Run tests" button runs (Settings > Malleability in the
// assistant window, offered when the core runs from its source): the core runs
// `npm test` for you, outside the assistant's sandbox, and hands any failures
// back to the assistant to fix.
//
// Browser / full-stack tests use Playwright instead - see
// playwright.config.ts + e2e/.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // No transformed-module cache on disk between runs: it keys a file by its
    // own content, so db.ts kept the migrations/ folder as it was when cached
    // (import.meta.glob) and a NEW migration file never ran in the tests.
    fsModuleCache: false,
  },
});
