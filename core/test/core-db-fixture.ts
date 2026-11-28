// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Shared fixture for the DB-backed unit tests (shell-config, conversations).
// The core owns a better-sqlite3 `core.db`, a native module the unit-test run
// does without. The test loader (test/hooks/loader.mjs, wired into `npm test`)
// transparently redirects the `better-sqlite3` import to a node:sqlite-backed
// shim, so the core's OWN db.ts/shell-config.ts/conversations.ts run unchanged
// over the same SQLite - no source change, no injection seam.
//
// This is a test-side fixture (like helpers.ts), not a spec file - the runner
// globs *.test.ts.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { initDb, closeDb } from '../src/db.ts';

/**
 * Open a FRESH core.db (schema migrated, config row seeded from {}) in a
 * throwaway dir, and register cleanup. db.ts holds the client in a module
 * singleton, so we close any prior one first - each test that calls this starts
 * from an empty, isolated database.
 */
export function freshCoreDb(t: { after: (fn: () => void) => void }): void {
  closeDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-coredb-'));
  initDb(dir); // opens <dir>/core.db via the shimmed better-sqlite3 (node:sqlite under the hood)
  t.after(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

export { test };
