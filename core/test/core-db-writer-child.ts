// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Child process for core-db-concurrency.test.ts (not a spec: the runner globs
// *.test.ts). It stands in for ONE core of the Kit: opens the shared core.db,
// waits for the common start time, then writes its own per-app keys as fast as
// it can - the same per-app read-modify-write every core does on its own. argv:
// <userDataDir> <tag> <count> <startAtMs>. Prints one JSON line: { errors:
// string[] }.
//==============================================================================

import { initDb, closeDb } from '../src/db.ts';
import { writeAppliedOid, writeConfig } from '../src/shell-config.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

const [dir, tag, countArg, startArg] = process.argv.slice(2);
initDb(dir);
const count = Number(countArg);
while (Date.now() < Number(startArg)) {
  /*
   * spin until the shared start, so both cores really write at the same moment
   */
}
/**
 * The bug this guards against is "database is locked" thrown AT ONCE (no wait).
 * A write that waited out db.ts's whole 5 s busy timeout is something else: two
 * back-to-back loops of 300 writes can starve one core under a heavy load (seen
 * in the full suite on a Windows VM), which sparse real writes never do.
 * Such a write is retried (a few times, so a lock that never frees still fails)
 * and counted, not reported as an error.
 */
const OUTWAITED_MS = 4000;
const MAX_TRIES = 4;
const errors: string[] = [];
let outwaited = 0;

function write(fn: () => void): void {
  for (let attempt = 1; ; attempt++) {
    const t0 = Date.now();
    try {
      fn();
      return;
    } catch (err) {
      if (Date.now() - t0 >= OUTWAITED_MS && attempt < MAX_TRIES) {
        outwaited++;
        continue;
      }
      errors.push(String((err as Error).message ?? err));
      return;
    }
  }
}
for (let i = 0; i < count; i++) {
  write(() => writeAppliedOid(context, `${tag}-${i}`, `${i}`.padStart(40, '0')));
  // A top-level key both cores write too (like the assistant window-placement
  // save).
  write(() =>
    writeConfig(context, { assistantWinBounds: { x: i, y: i, width: 760, height: 720 } }),
  );
}
closeDb();
process.stdout.write(JSON.stringify({ errors, outwaited }) + '\n');
