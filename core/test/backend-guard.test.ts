// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The backend parent-death watchdog (starter-app/electron/backend-guard.cjs).
//
// This tests APP-TEMPLATE code but lives on the CORE side ON PURPOSE: these
// tests are the core's regression net, and the app is the malleable,
// reshareable payload the end user reshapes. If the suite lived in the app
// folder, it would be a tracked file promoted across the airgap into the
// running app's dist - shipped, reshared, and agent-editable - so a user
// reshaping their app could break our provided tests. Keeping it here
// (core/test never ships) means the provided guarantees stay independent of
// whatever the user does to their app. (If the user adds their OWN tests inside
// their app, those are theirs.)
//
// The watchdog: the app's main process kills the backend on a clean shutdown,
// but a hard crash or an external SIGKILL (the core's recovery force-killing a
// wedged app) leaves the backend orphaned, holding its loopback port. The
// guard - loaded via `node --require` before the backend entry - records its
// parent PID and exits the moment it changes (reparenting = the original parent
// is gone). This test reproduces that: a grandparent (this test) spawns a
// parent, the parent spawns a guarded child that would otherwise run forever,
// we SIGKILL the parent, and assert the reparented child exits on its own.
//
// The spawner hands the guard its own PID (TWEAKABLE_BACKEND_PARENT_PID, as
// main.cjs does). This closes the BOOT WINDOW: node takes tens of ms to boot
// before the guard runs, and a parent that dies inside that window has already
// been replaced by init when the guard would observe `process.ppid` - it would
// record the wrong parent and never exit (the second test pins this; without it
// the first test is also flaky under a loaded suite, where the child boots
// late).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/**
 * core/test -> ../../starter-app/electron: the app template's watchdog we
 * ship.
 */
const GUARD = path.join(here, '..', '..', 'starter-app', 'electron', 'backend-guard.cjs');

/**
 * The stand-in parent: spawns the guarded child exactly as the app's main.cjs
 * does (the guard preloaded via --require, the parent's PID passed in
 * TWEAKABLE_BACKEND_PARENT_PID), publishes the child's PID, then stays alive
 * until the test kills it.
 */
const parentScriptSource = (childScript: string, pidFile: string): string =>
  `const { spawn } = require('node:child_process');
   const fs = require('node:fs');
   const child = spawn(process.execPath, ['--require', ${JSON.stringify(GUARD)}, ${JSON.stringify(childScript)}], {
     stdio: 'ignore',
     env: { ...process.env, TWEAKABLE_BACKEND_PARENT_PID: String(process.pid) },
   });
   fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
   setInterval(() => {}, 1000);\n`;

/**
 * Is the process still actually running? An orphaned child reparents to init,
 * and some init processes (notably PID 1 in a minimal container) do not reap
 * it - so after the guard makes it exit it lingers as a <defunct> ZOMBIE, and
 * process.kill(pid, 0) would still report it "alive" (the PID stays in the
 * table until reaped). So on Linux we read /proc/<pid>/stat and treat the 'Z'
 * (zombie) state as terminated - the process HAS exited, which is all the guard
 * promises.
 * Off Linux (no /proc) orphans reparent to a reaping init, so a plain signal
 * probe is right.
 */
const alive = (pid: number): boolean => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).trim()[0]; // comm can hold ')' - split last
    return state !== 'Z';
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(50);
  }
  return false;
};

test('backend-guard.cjs exists (it is preloaded before the backend entry)', () => {
  assert.ok(fs.existsSync(GUARD), 'the watchdog must ship with the app template');
});

test('an orphaned guarded child exits on its own after its parent dies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-guard-'));
  const pidFile = path.join(dir, 'child.pid');
  const childScript = path.join(dir, 'child.js');
  const parentScript = path.join(dir, 'parent.js');

  // The child would run forever (a ref'd interval) if the guard did not stop
  // it. The guard is preloaded via --require, so no change to this script is
  // needed - just like the real backend.
  fs.writeFileSync(childScript, `setInterval(() => {}, 1000);\n`);

  // The parent spawns the guarded child (handing it its own PID, like
  // main.cjs), records the child's PID, then stays alive until we kill it.
  fs.writeFileSync(parentScript, parentScriptSource(childScript, pidFile));

  // De-flake the TIMING (not the correctness) of this scenario: under the
  // heavily parallel suite the orphaned child's event loop can be starved for
  // CPU (starvation, not a real failure). Two independent, harmless levers,
  // both of which only shorten how fast a WORKING guard reacts - a broken guard
  // (never notices the ppid change) still never exits and still fails below:
  //  1. Run the guard with a short poll (env, honoured by backend-guard.cjs;
  //     prod default stays 2s) so it notices the dead parent on the child's
  //     NEXT scheduling slice, not up to a full 2s later.
  //  2. Raise the child's scheduling priority so a saturated machine still runs
  //     its poll promptly.
  const parent = spawn(process.execPath, [parentScript], {
    stdio: 'ignore',
    env: { ...process.env, TWEAKABLE_BACKEND_GUARD_POLL_MS: '200' },
  });
  try {
    // Wait for the child to come up and publish its PID.
    assert.ok(await waitFor(() => fs.existsSync(pidFile), 5000), 'child never started');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(childPid > 0);
    assert.ok(await waitFor(() => alive(childPid), 2000), 'child should be running');
    // Best-effort: raising priority needs privilege for a negative nice, so
    // ignore EPERM (an unprivileged run is typically far less contended
    // anyway). Lever 2 above.
    try {
      os.setPriority(childPid, -15);
    } catch {
      /*
       * not permitted - default scheduling; lever 1 (fast poll) still applies
       */
    }

    // Kill ONLY the parent (the crash / external-SIGKILL scenario). The child
    // is orphaned and reparented; the guard must notice its ppid changed and
    // exit. With the two levers above a working guard exits within a couple of
    // seconds even under load, so the budget below is comfortable; it is
    // correctness, not speed - a genuinely broken guard never exits and still
    // fails here.
    parent.kill('SIGKILL');
    const exited = await waitFor(() => !alive(childPid), 30_000);
    assert.ok(exited, 'the orphaned child must exit itself, never leaking the backend port');
  } finally {
    if (parent.pid && alive(parent.pid)) parent.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a parent that dies while the child is still BOOTING is still detected (the boot window)', async () => {
  // The exact race that would leak backends: kill the parent the instant the
  // child PID is known, i.e. while the child's node is still starting up and
  // the guard has not run yet. By the time the guard loads, the child's ppid is
  // already init's. Only an EXPECTED parent PID handed over by the spawner lets
  // the guard tell that apart from "nothing happened" - the very first check
  // exits.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-guard-boot-'));
  const pidFile = path.join(dir, 'child.pid');
  const childScript = path.join(dir, 'child.js');
  const parentScript = path.join(dir, 'parent.js');
  fs.writeFileSync(childScript, `setInterval(() => {}, 1000);\n`);
  fs.writeFileSync(parentScript, parentScriptSource(childScript, pidFile));

  const parent = spawn(process.execPath, [parentScript], {
    stdio: 'ignore',
    env: { ...process.env, TWEAKABLE_BACKEND_GUARD_POLL_MS: '200' },
  });
  let childPid = 0;
  try {
    assert.ok(await waitFor(() => fs.existsSync(pidFile), 5000), 'child never started');
    childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(childPid > 0);
    // No "is the child running yet" wait: kill the parent NOW, inside the
    // child's boot window.
    parent.kill('SIGKILL');
    const exited = await waitFor(() => !alive(childPid), 30_000);
    assert.ok(exited, 'a child whose parent died during its boot must still exit (never leak)');
  } finally {
    if (parent.pid && alive(parent.pid)) parent.kill('SIGKILL');
    if (childPid > 0 && alive(childPid)) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
