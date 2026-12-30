// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The first config of a brand-new core.db (db.ts initDb): what the caller
// gives (first-config.ts: the assistant in the system's language) lands only
// when initDb creates the config row - an existing install keeps its config,
// so an update never changes the language of a user who never chose one.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { closeDb, initDb } from '../src/db.ts';
import { readConfig } from '../src/shell-config.ts';

/**
 * A fresh, empty user-data folder for one test.
 */
function freshDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-db-first-'));
  t.after(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('a new core.db starts with the given config', (t) => {
  const dir = freshDir(t);
  initDb(dir, { assistantLang: 'ja' });
  assert.equal(readConfig().assistantLang, 'ja');
});

test('an existing core.db keeps its config: no language added on the next launch', (t) => {
  const dir = freshDir(t);
  initDb(dir); // an install from before: the row starts empty
  assert.equal(readConfig().assistantLang, undefined);
  closeDb();
  initDb(dir, { assistantLang: 'de' });
  assert.equal(readConfig().assistantLang, undefined);
});

test('a language chosen later is never replaced by the first config', (t) => {
  const dir = freshDir(t);
  initDb(dir, { assistantLang: 'es' });
  closeDb();
  initDb(dir, { assistantLang: 'fr' });
  assert.equal(readConfig().assistantLang, 'es');
});
