// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end (Linux): a core whose stdout and stderr are /dev/null - what
// Electron's relauncher gives a core it restarts ("Restart now" after a core
// update) - logs to `<userData>/logs/core-*.log` from its first line
// (core-log-file.ts, started in boot.ts), so a relaunch that never shows its
// app leaves a trace of how far it got.
//
// The cores are raw spawns with stdio 'ignore' (= /dev/null): Playwright's
// electron.launch pipes them. Checked:
//   1. a full launch: the file holds the boot lines, each startup step up to
//      the app's window, the app's own relayed lines included;
//   2. a second launch of the running copy (the fast hand-over) logs its own
//      file, with the hand-over line;
//   3. a launch whose stdout is a pipe (a terminal, the journal) writes none.
//==============================================================================

import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { coreLaunchEnv, stageAppCopy, stagedAppDir, CORE_DIR, FLAGS } from './core-harness';

/**
 * The Electron binary the harness launches (the `electron` package resolves to
 * its path in node).
 */
const electronBinary = createRequire(__filename)('electron') as string;

/**
 * Start a core of the copy staged in `home`, its stdout / stderr `stdio`
 * ('ignore' = /dev/null), in its own process group (so the test can end it
 * with its app).
 */
function startCore(home: string, stdio: 'ignore' | 'pipe'): ChildProcess {
  return spawn(electronBinary, [CORE_DIR, ...FLAGS, `--user-data-dir=${path.join(home, 'ud')}`], {
    env: coreLaunchEnv(home, stagedAppDir(home)),
    stdio,
    detached: true,
  });
}

/**
 * The log files of the core in `home`, oldest first.
 */
function logFiles(home: string): string[] {
  const dir = path.join(home, 'ud', 'logs');
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .sort()
        .map((f) => path.join(dir, f))
    : [];
}

/**
 * Wait until a log file of `home` contains `marker`; its text (or the last
 * seen, on a timeout).
 */
async function waitForLogLine(
  home: string,
  marker: string,
  timeoutMs: number,
  index = 0,
): Promise<string> {
  const end = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < end) {
    const file = logFiles(home)[index];
    if (file) text = fs.readFileSync(file, 'utf8');
    if (text.includes(marker)) return text;
    await new Promise((r) => setTimeout(r, 500));
  }
  return text;
}

function exitOf(child: ChildProcess, timeoutMs: number): Promise<number | null | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('a core with stdout = /dev/null logs to a file; one with a real stdout does not', async () => {
  test.skip(process.platform !== 'linux', 'the core log file is for Linux cores');
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-core-log-file-'));
  stageAppCopy(home, { debug: false });
  const first = startCore(home, 'ignore');
  try {
    // 1. A full launch, up to the app's window.
    await waitForLogLine(home, '[core] the app showed its window', 180_000);
    // The app's own line is relayed through the core's output, maybe a moment
    // later.
    const text = await waitForLogLine(home, '[app] window shown', 10_000);
    const dump = '\n--- log file ---\n' + text;
    expect(text, 'the app must show its window' + dump).toContain(
      '[core] the app showed its window',
    );
    const steps = [
      `[core] boot: pid=${first.pid} `,
      'stdout goes nowhere, logging to',
      '[core] boot: argv=',
      '[core] boot: no running copy to hand over to - loading the core',
      '[core] launch: Electron is ready',
      '[core] launch: core database opened',
      '[core] launch: claiming the instance lock of',
      '[core] launch: instance lock claimed',
      '[app] window shown',
    ];
    let at = -1;
    for (const step of steps) {
      const next = text.indexOf(step);
      expect(next, `"${step}" must be in the file, after the step before` + dump).toBeGreaterThan(
        at,
      );
      at = next;
    }
    // Every line starts with its time stamp.
    for (const line of text.split('\n').filter(Boolean))
      expect(line).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} /);

    // 2. A second launch of the running copy: its own file, with the hand-over.
    const second = startCore(home, 'ignore');
    expect(await exitOf(second, 30_000), 'the second core must exit 0').toBe(0);
    expect(logFiles(home)).toHaveLength(2);
    const secondText = await waitForLogLine(home, 'is already running', 1_000, 1);
    expect(secondText).toContain(`[core] boot: pid=${second.pid} `);
    expect(secondText).toContain('(fast hand-over)');

    // 3. A launch whose stdout is a pipe writes no file.
    const piped = startCore(home, 'pipe');
    piped.stdout!.resume();
    piped.stderr!.resume();
    expect(await exitOf(piped, 30_000), 'the piped core must exit 0').toBe(0);
    expect(logFiles(home)).toHaveLength(2);
  } finally {
    try {
      process.kill(-first.pid!, 'SIGTERM');
    } catch {
      // already gone
    }
    await exitOf(first, 15_000);
    try {
      process.kill(-first.pid!, 'SIGKILL');
    } catch {
      // the whole group is gone
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
