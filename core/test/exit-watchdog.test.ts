// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The hard-exit watchdog (exit-watchdog.ts) behind every FATAL core path.
//
// The guarantee under test: a fatal path must not be able to outlive its own
// error even when the main thread is wedged. So each case runs a REAL child
// node process (the watchdog kills a process, and the test runner is not a
// process we want killed):
//   1. a child arms the watchdog then BLOCKS its main thread forever
//      (Atomics.wait on the main thread, the closest stand-in for a wedged
//      Chromium teardown) -> it must die by SIGKILL, promptly;
//   2. a child arms the watchdog and exits normally -> the unref'd worker must
//      not hold it open, and its own exit code must win (no stray kill).
// The same two cases for the OUTSIDE watchdog process
// (armExternalExitWatchdog), which must also quit as soon as its process is
// gone.
//==============================================================================

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODULE_URL = pathToFileURL(path.join(ROOT, 'src', 'exit-watchdog.ts')).href;
/**
 * A file URL, not a bare path: on Windows `--import C:\...` is rejected (the
 * `c:` "scheme"), which would make every child die at startup with code 1
 * before the watchdog ever ran.
 */
const REGISTER = pathToFileURL(path.join(ROOT, 'test', 'hooks', 'register.mjs')).href;

function runChild(
  body: string,
): Promise<{ code: number | null; signal: string | null; ms: number }> {
  const script = `import(${JSON.stringify(MODULE_URL)}).then((m) => { ${body} });`;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', REGISTER, '-e', script], {
      cwd: ROOT,
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - started }));
  });
}

test('armHardExitWatchdog kills a process whose main thread is wedged', async () => {
  const r = await runChild(
    'm.armHardExitWatchdog(400); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
  );
  if (process.platform === 'win32') {
    // Windows has no signals: a process that TerminateProcess-es itself reports
    // code 1, signal null. The child would otherwise block forever, so a prompt
    // exit with that code IS the watchdog's kill.
    assert.equal(
      r.code,
      1,
      `expected the watchdog kill (code 1), got code=${r.code} signal=${r.signal}`,
    );
  } else {
    assert.equal(r.signal, 'SIGKILL', `expected a SIGKILL, got code=${r.code} signal=${r.signal}`);
  }
  assert.ok(r.ms < 10_000, `took ${r.ms}ms - the watchdog did not fire promptly`);
});

test('armHardExitWatchdog never holds open or kills a process that exits on its own', async () => {
  const r = await runChild('m.armHardExitWatchdog(5000); process.exit(3);');
  assert.equal(r.signal, null);
  assert.equal(r.code, 3);
  assert.ok(r.ms < 4000, `took ${r.ms}ms - the unref'd worker kept the process alive`);
});

test('armHardExitWatchdogOnline resolves once the worker runs, and still kills a later wedge', async () => {
  const r = await runChild(
    'm.armHardExitWatchdogOnline(400).then(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));',
  );
  // Windows has no signals: the watchdog's TerminateProcess reports code 1 (as
  // in the test above).
  if (process.platform === 'win32') assert.equal(r.code, 1);
  else assert.equal(r.signal, 'SIGKILL');
});

/**
 * The OUTSIDE watchdog (armExternalExitWatchdog) is the one that ends a wedge
 * INSIDE app.exit, where Electron has already stopped the worker. A blocked
 * main thread with NO worker armed is the stand-in: only a separate process can
 * end it. Each case runs with plain node AND, when installed, with the real
 * Electron binary as plain node (ELECTRON_RUN_AS_NODE) - the way the core runs
 * it.
 */
let electronExe: string | null = null;
try {
  const require = createRequire(import.meta.url);
  const exe = require('electron') as unknown;
  if (typeof exe === 'string' && fs.existsSync(exe)) electronExe = exe;
} catch {
  electronExe = null;
}
const WATCHDOG_EXES: Array<[string, string | null]> = [
  ['node', null],
  ['electron', electronExe],
];

/**
 * Whether `pid` still RUNS. An exited process whose parent is gone waits for
 * PID 1 to reap it, and until then kill(pid, 0) still succeeds on it - a
 * container whose PID 1 is not an init (e.g. `tail -f /dev/null`) never reaps,
 * so an outside watchdog that DID quit would read as alive forever. On Linux a
 * zombie (state Z in /proc/<pid>/stat, read after the `(comm)` field, which may
 * hold spaces) counts as gone.
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false; // gone between the two checks
  }
}

function runChildReportingWatchdog(body: string): Promise<{
  code: number | null;
  signal: string | null;
  ms: number;
  watchdogPid: number | null;
}> {
  const script = `import(${JSON.stringify(MODULE_URL)}).then((m) => { ${body} });`;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', REGISTER, '-e', script], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      const m = /watchdog=(\d+)/.exec(out);
      resolve({ code, signal, ms: Date.now() - started, watchdogPid: m ? Number(m[1]) : null });
    });
  });
}

for (const [name, exe] of WATCHDOG_EXES) {
  const exeArg = exe ? `, ${JSON.stringify(exe)}` : '';
  const skip = exe === null && name !== 'node' ? 'electron is not installed' : false;

  test(
    `armExternalExitWatchdog (${name}) kills a process wedged past its deadline`,
    { skip },
    async () => {
      const r = await runChildReportingWatchdog(
        `const w = m.armExternalExitWatchdog(600${exeArg}); console.log('watchdog=' + w.pid); ` +
          'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
      );
      assert.ok(r.watchdogPid, 'the watchdog did not start');
      if (process.platform === 'win32') {
        assert.equal(
          r.code,
          1,
          `expected the watchdog kill (code 1), got code=${r.code} signal=${r.signal}`,
        );
      } else {
        assert.equal(
          r.signal,
          'SIGKILL',
          `expected a SIGKILL, got code=${r.code} signal=${r.signal}`,
        );
      }
      assert.ok(r.ms < 10_000, `took ${r.ms}ms - the watchdog did not fire promptly`);
    },
  );

  test(
    `armExternalExitWatchdog (${name}) quits with its process and kills nothing`,
    { skip },
    async () => {
      // A deadline far away: if the watchdog is still there long before it, it
      // did not see the exit.
      const r = await runChildReportingWatchdog(
        `const w = m.armExternalExitWatchdog(20000${exeArg}); console.log('watchdog=' + w.pid); ` +
          'setTimeout(() => process.exit(3), 300);',
      );
      assert.equal(r.code, 3);
      assert.ok(r.ms < 8000, `took ${r.ms}ms - the watchdog kept its process alive`);
      assert.ok(r.watchdogPid, 'the watchdog did not start');
      const t0 = Date.now();
      while (isAlive(r.watchdogPid) && Date.now() - t0 < 8000) {
        await new Promise((res) => setTimeout(res, 100));
      }
      const lingering = isAlive(r.watchdogPid);
      // Never leave it armed: its deadline would kill whatever reused the pid.
      if (lingering) process.kill(r.watchdogPid, 'SIGKILL');
      assert.equal(lingering, false, 'the watchdog outlived its process');
    },
  );
}

test('armExternalExitWatchdog arms once per process', async () => {
  const r = await runChildReportingWatchdog(
    'const a = m.armExternalExitWatchdog(20000); const b = m.armExternalExitWatchdog(20000); ' +
      "console.log('watchdog=' + (a === b ? a.pid : 'two')); process.exit(0);",
  );
  assert.ok(r.watchdogPid, 'a second call started a second watchdog');
});
