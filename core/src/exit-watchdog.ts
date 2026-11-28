// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Hard-exit watchdogs: a guarantee that the core cannot outlive its own exit.
// The worker one below guards the FATAL paths (a failed `--install-app`, a Core
// installed in the wrong folder, no app to launch); the outside one
// (armExternalExitWatchdog, further down) guards EVERY exit.
//
// Why a worker thread, not a timer: `app.exit()` can block the main thread
// inside Chromium's teardown (on Windows on a copy switch; on Linux a failed
// install receiver can linger at 100% CPU). Once the main loop is wedged, NO
// main-thread fallback ever runs - a `setTimeout(process.exit)` armed before
// the call never fires. A worker thread has its own OS thread and its own event
// loop, so it keeps counting while the main thread is stuck; when the deadline
// passes it SIGKILLs the whole process (`process.kill(process.pid)` from a
// worker kills the process, unlike `process.exit()`, which only ends the
// worker). SIGKILL cannot be caught or blocked, and on Windows it maps to
// TerminateProcess.
//
// LIMIT: this covers a main thread blocked while Node still runs (a hang in the
// teardown before the exit, a sync dialog loop). It does NOT cover a wedge
// INSIDE app.exit: Electron tears Node down first - stopping every worker, this
// one included - and only THEN hangs in Chromium's teardown. The app's quit is
// therefore ended by the core from outside (app-process.ts EXIT_MARKER). The
// core has no parent to do that for it, so it starts its own outside watchdog
// right before it exits: armExternalExitWatchdog below (a separate process).
//
// Electron-free (plain node) so it unit-tests under node --test.
//==============================================================================

import { spawn, type ChildProcess } from 'node:child_process';
import { Worker } from 'node:worker_threads';

/**
 * How long a fatal path gets to exit on its own before the watchdog kills the
 * process.
 */
export const HARD_EXIT_WATCHDOG_MS = 5000;

/**
 * The worker's whole program: sleep `ms` on its own thread (Atomics.wait is
 * allowed in a worker and needs no event loop), then kill the process.
 * `require` is available because an `eval` worker runs as CommonJS. Keep this
 * self-contained: it must not depend on anything the main thread could hold.
 */
const WATCHDOG_SOURCE = `
const { workerData } = require('node:worker_threads');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.ms);
try { process.kill(process.pid, 'SIGKILL'); } catch {}
`;

/**
 * Arm the hard-exit watchdog: after `ms`, the process is SIGKILLed if it is
 * still alive. Call it right BEFORE the polite exit (`app.exit(code)` /
 * teardown), never after - the point is to survive a polite exit that wedges.
 * The worker is unref'd, so it never keeps a process alive that exits normally
 * (a normal exit ends the worker with the process, and the kill never happens).
 * Returns the worker so a caller that changes its mind can `terminate()` it.
 */
export function armHardExitWatchdog(ms: number = HARD_EXIT_WATCHDOG_MS): Worker {
  const worker = new Worker(WATCHDOG_SOURCE, { eval: true, workerData: { ms } });
  worker.unref();
  // A watchdog that fails to start must never crash the exit path it protects.
  worker.on('error', () => {});
  return worker;
}

/**
 * How long armHardExitWatchdogOnline waits for the worker to start before going
 * on without it.
 */
export const WATCHDOG_ONLINE_WAIT_MS = 1000;

/**
 * armHardExitWatchdog, resolved once the worker is RUNNING (its 'online' event;
 * an error or WATCHDOG_ONLINE_WAIT_MS also resolve, so an exit never waits on
 * it for long). Use it before an exit that may follow at once: `app.exit()`
 * while a worker is still starting can crash Electron (SIGSEGV) or hang it -
 * never once the worker is online.
 */
export async function armHardExitWatchdogOnline(
  ms: number = HARD_EXIT_WATCHDOG_MS,
  waitMs: number = WATCHDOG_ONLINE_WAIT_MS,
): Promise<Worker> {
  const worker = armHardExitWatchdog(ms);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    worker.once('online', done);
    worker.once('error', done);
  });
  return worker;
}

// -----------------------------------------------------------------------------
// The OUTSIDE watchdog: a separate process that ends a core wedged INSIDE
// app.exit (the case the worker above cannot see, because Electron stops it
// first). Armed right before every core exit - the normal quit ('will-quit'), a
// relaunch, a fatal path - by core-exit.ts exitCore.
//
// It runs the core's own binary as plain node (ELECTRON_RUN_AS_NODE=1: always
// there, dev or packaged; the Kit sets no fuse that disables it). Two rules
// keep it from ever killing the wrong process:
//   - it learns that the core is gone from its STDIN pipe: the core holds the
//     other end, and the OS closes it when the core dies (however it dies), so
//     the watchdog sees end-of-file and quits at once. A pid is only reused
//     after its process is gone, and by then the watchdog has stopped.
//   - it kills ONLY the core's pid (TerminateProcess on Windows, SIGKILL
//     elsewhere), never a tree: the watchdog is itself a child of the core, so
//     a tree-kill could end it before the core. The core's app process is
//     already stopped by the teardown that runs before the exit.
// stdin is read as raw fd 0 (fs, not process.stdin): on Windows the Electron
// binary's process.stdin may never deliver a pipe's events (seen for the main
// process), while a plain read of fd 0 always returns end-of-file
// (ERROR_BROKEN_PIPE) when the writer dies.

const EXTERNAL_WATCHDOG_SOURCE = `
const fs = require('node:fs');
const pid = Number(process.env.TWEAKABLE_EXIT_WATCHDOG_PID);
const ms = Number(process.env.TWEAKABLE_EXIT_WATCHDOG_MS);
const done = () => process.exit(0);
setTimeout(() => {
  try {
    process.kill(pid, 'SIGKILL');
    process.stderr.write('[core] exit watchdog: the core (pid ' + pid + ') was still running ' + ms +
      'ms after its exit began - killed it.\\n');
  } catch {}
  done();
}, ms);
const stdin = fs.createReadStream(null, { fd: 0 });
stdin.on('data', () => {});
stdin.on('end', done);
stdin.on('close', done);
stdin.on('error', done);
`;

let externalWatchdog: ChildProcess | null = null;

/**
 * Arm the outside exit watchdog: if this process is still alive `ms` after the
 * call, a separate watchdog process kills it. Call it right BEFORE the polite
 * exit (`app.exit(code)` / the quit). It never keeps this process alive
 * (unref'd, stdin pipe unref'd) and quits on its own as soon as this process is
 * gone, so a normal exit costs one short-lived process and kills nothing. Armed
 * at most once per process (a second call returns the same watchdog). `exe` is
 * the binary to run it with (default: this process's own, as plain node). Never
 * throws: a watchdog that fails to start must not block the exit it protects
 * (returns null then).
 */
export function armExternalExitWatchdog(
  ms: number = HARD_EXIT_WATCHDOG_MS,
  exe: string = process.execPath,
): ChildProcess | null {
  if (externalWatchdog) return externalWatchdog;
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    TWEAKABLE_EXIT_WATCHDOG_PID: String(process.pid),
    TWEAKABLE_EXIT_WATCHDOG_MS: String(ms),
  };
  const start = (stderr: 'inherit' | 'ignore'): ChildProcess =>
    spawn(exe, ['-e', EXTERNAL_WATCHDOG_SOURCE], {
      env,
      // stderr inherited so a kill is logged where the core logs; a GUI process
      // with no valid stderr may refuse that, so fall back to no output.
      stdio: ['pipe', 'ignore', stderr],
      detached: true,
      windowsHide: true,
    });
  let child: ChildProcess;
  try {
    child = start('inherit');
  } catch {
    try {
      child = start('ignore');
    } catch {
      return null;
    }
  }
  child.on('error', () => {});
  child.stdin?.on('error', () => {});
  child.unref();
  // The pipe is a handle of its own: unref it too, or it holds a plain-node
  // process open.
  (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  externalWatchdog = child;
  return child;
}
