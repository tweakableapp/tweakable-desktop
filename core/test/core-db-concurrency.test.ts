// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Two cores writing core.db at the same moment. Every open app of the Kit runs
// its OWN core process on the SAME core.db. Two failures are possible there:
//  - "database is locked" thrown at once: a deferred transaction reads under a
//    shared lock, then upgrades; two processes doing that together make SQLite
//    refuse one without waiting (deadlock avoidance). Both cores saving their
//    assistant window placement after one summon is enough, and the throw
//    freezes one core behind Electron's main-process error box.
//  - a lost update: per-app helpers that build their map from a read taken
//    BEFORE the write transaction let one core write back a map missing the
//    entry the other just added (an applied baseline lost).
// So shell-config.ts updateConfig does the read inside one IMMEDIATE
// transaction (+ db.ts busy timeout).
// With a deferred writeConfig + a read outside the transaction, this test
// fails. A write that waited out the whole busy timeout (one core starved under
// a heavy load) is retried by the child, not an error - see
// core-db-writer-child.ts.
//
// Runs headless: each child loads the core's own db.ts / shell-config.ts over
// the node:sqlite shim.
//==============================================================================

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { initDb, closeDb } from '../src/db.ts';
import { readConfig } from '../src/shell-config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(here, 'core-db-writer-child.ts');
/**
 * A file:// URL: on Windows `--import` takes no `C:\` path.
 */
const REGISTER = pathToFileURL(path.join(here, 'hooks', 'register.mjs')).href;
const COUNT = 150;

function runCore(
  dir: string,
  tag: string,
  startAt: number,
): Promise<{ errors: string[]; outwaited: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        '--import',
        REGISTER,
        CHILD,
        dir,
        tag,
        String(COUNT),
        String(startAt),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`child ${tag} exited ${code}: ${err}`));
      resolve(
        JSON.parse(out.trim().split('\n').pop() ?? '{}') as { errors: string[]; outwaited: number },
      );
    });
  });
}

test('two cores writing core.db at once: no "database is locked", no lost per-app entry', async (t) => {
  closeDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-coredb-race-'));
  t.after(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  initDb(dir); // migrate + seed once, before the two cores open it
  closeDb();

  const startAt = Date.now() + 1500; // both children are up by then
  const [a, b] = await Promise.all([runCore(dir, 'a', startAt), runCore(dir, 'b', startAt)]);
  if (a.outwaited + b.outwaited > 0)
    t.diagnostic(
      `writes retried after the whole busy timeout (load): ${a.outwaited + b.outwaited}`,
    );
  assert.deepEqual(a.errors, [], 'core a: no write failed');
  assert.deepEqual(b.errors, [], 'core b: no write failed');

  initDb(dir);
  const applied = readConfig().appliedOid ?? {};
  for (const tag of ['a', 'b']) {
    for (let i = 0; i < COUNT; i++) {
      assert.ok(
        applied[`${tag}-${i}`],
        `the ${tag}-${i} baseline survived the other core's writes`,
      );
    }
  }
});
