// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: the Windows cage's cage-pipe-shim + the helper's run-mode
// extras (native/sandbox-helper/BUILD.md "The cage-pipe-shim"), through the
// REAL prebuilt sandbox-helper.exe + cage-pipe-shim.dll and the bundled node:
//   - a caged node spawns a child with PIPED stdio: with the shim
//     (spawnConfined adds it - the `run` cage) it works; without it the spawn
//     hangs (libuv retries the refused pipe create forever) - the negative
//     control;
//   - with the shim the cage's parent folders (C:\, the temp folder above it)
//     read as EMPTY, while a file outside the cage stays unreadable, a write
//     next to it stays refused and a direct TCP connection stays refused;
//   - --watch-pid: the caged program (and what it started) ends when the
//     watched process ends (exit 9), and a watched process already gone refuses
//     the run (exit 9);
//   - killing the helper ends the whole caged tree (its kill-on-close job: what
//     the core's stop does);
//   - a pipe the CORE made for the cage (a bridge: the egress broker, the agent
//     hook channel) still opens from a shimmed caged node - the shim's LOCAL\
//     rewrite falls back to the global name - while a bridge made for ANOTHER
//     container stays refused (the fallback widens nothing). Without the
//     fallback, the first case fails with ENOENT;
//   - an x64 and an Any CPU .NET program (both emulated x64 on Windows on
//     ARM) run caged with the shim built for their CPU, and so does the
//     ARM64 node they start (cage-pipe-shim/shim-pick.h).
// Skips off Windows or without the prebuilt helper + shim / the bundled node.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ensureWinCoreGrant,
  spawnConfined,
  startPipeBridgeForProfile,
  winConfinedArgv,
  winGuiCageUsable,
  winHelperArgv,
  winProfileName,
  winShimPath,
} from '../src/sandbox.ts';
import { computeScope } from '../src/containment.ts';
import { CAGED_REALPATH_FLAGS, resolveNodeRuntime } from '../src/node-runtime.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helper = path.join(
  coreRoot,
  'native',
  'sandbox-helper',
  'prebuilt',
  process.arch === 'arm64' ? 'win-arm64' : 'win-x64',
  'sandbox-helper.exe',
);

function skipReason(): string | null {
  if (process.platform !== 'win32') return 'the AppContainer cage is Windows-only';
  if (!winGuiCageUsable(coreRoot)) return `no prebuilt helper + shim for arch "${process.arch}"`;
  if (!resolveNodeRuntime(coreRoot)) return 'no bundled node runtime for this machine/arch';
  const g = ensureWinCoreGrant(coreRoot);
  if (!g?.ok) return `the core install grant failed: ${g?.detail}`;
  return null;
}

/**
 * Removed after the test, retried: a caged process the job is still ending
 * keeps its working folder undeletable (EPERM) for a moment, and rmSync's own
 * maxRetries does not cover that (node 24).
 */
function tmpWork(t: { after: (fn: () => Promise<void>) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    for (let i = 0; ; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (i >= 50) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });
  return dir;
}

const scopeFor = (work: string) =>
  computeScope('confined', { installDir: coreRoot, appLocationDir: work, scratchDir: work });

/**
 * The bundled node on a script (its realpath off: the cage cannot stat the
 * drive root).
 */
function nodeCmd(script: string): [string, string[]] {
  return [resolveNodeRuntime(coreRoot)!.node, [...CAGED_REALPATH_FLAGS, script]];
}

function collect(p: ChildProcess): { out: () => string; exit: Promise<number | null> } {
  let out = '';
  p.stdout?.on('data', (d) => (out += d));
  p.stderr?.on('data', (d) => (out += d));
  return { out: () => out, exit: new Promise((r) => p.on('exit', (c) => r(c))) };
}

const waitFor = async (cond: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('e2e (Windows): a caged node spawns a child with piped stdio only with the cage-pipe-shim', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wshim-');
  const script = path.join(work, 'spawn.cjs');
  fs.writeFileSync(
    script,
    `const { spawnSync } = require('node:child_process');
const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("child-ok")'], { stdio: 'pipe' });
console.log('CHILD status=' + r.status + ' out=' + r.stdout);
`,
  );
  const [file, args] = nodeCmd(script);
  // With the shim: spawnConfined (the `run` cage) adds it.
  const withShim = collect(
    spawnConfined(coreRoot, scopeFor(work), file, args, {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  assert.equal(await withShim.exit, 0, withShim.out());
  assert.match(withShim.out(), /CHILD status=0 out=child-ok/);

  // The negative control: the same cage without the shim hangs at the spawn.
  const bare = spawn(
    helper,
    [...winHelperArgv(scopeFor(work), {}, coreRoot), '--', file, ...args],
    {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const r = collect(bare);
  const ended = await Promise.race([
    r.exit.then(() => true),
    new Promise((res) => setTimeout(() => res(false), 5000)),
  ]);
  if (!ended) {
    // The helper's end takes the hung node with it (its job); wait for that
    // before the cleanup.
    bare.kill();
    await r.exit;
  }
  assert.equal(ended, false, `without the shim the piped spawn must hang: ${r.out()}`);
  assert.doesNotMatch(r.out(), /CHILD status=0/);
});

/**
 * A C# launcher: runs its first argument with the others (each quoted), its
 * output piped back, and prints that output after "LAUNCHER".
 */
const LAUNCHER_CS = `using System;
using System.Diagnostics;
using System.Linq;
static class Launcher {
  static int Main(string[] a) {
    var psi = new ProcessStartInfo(a[0], string.Join(" ", a.Skip(1).Select(s => "\\"" + s + "\\"")));
    psi.UseShellExecute = false;
    psi.RedirectStandardOutput = true;
    using (var p = Process.Start(psi)) {
      Console.Write("LAUNCHER " + p.StandardOutput.ReadToEnd());
      p.WaitForExit();
      return p.ExitCode;
    }
  }
}
`;

test('e2e (Windows): an x64 and an Any CPU program get the shim of their own CPU, and so do their children', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
  if (!csc) return t.skip('no C# compiler (.NET Framework 4) on this Windows');
  const work = tmpWork(t, 'tw-wshim-arch-');
  const source = path.join(work, 'launcher.cs');
  fs.writeFileSync(source, LAUNCHER_CS);
  const script = path.join(work, 'spawn.cjs');
  fs.writeFileSync(
    script,
    `const { spawnSync } = require('node:child_process');
const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("child-ok")'], { stdio: 'pipe', timeout: 20000 });
console.log('CHILD status=' + r.status + ' out=' + r.stdout);
`,
  );
  const [node, nodeArgs] = nodeCmd(script);
  // On Windows on ARM both launchers run as emulated x64 (Windows starts an
  // Any CPU .NET program as x64): an ARM64 shim in them kills them at load
  // (0xC000007B), and the ARM64 node they start needs the ARM64 one back
  // (without a shim its piped spawn hangs, here until the 20 s timeout). On
  // x64 Windows the same runs are all native.
  for (const platform of ['anycpu', 'x64']) {
    const exe = path.join(work, `launcher-${platform}.exe`);
    const c = spawnSync(csc, ['-nologo', `-platform:${platform}`, `-out:${exe}`, source], {
      encoding: 'utf8',
    });
    assert.equal(c.status, 0, `csc: ${c.stdout}${c.stderr}`);
    const r = collect(
      spawnConfined(coreRoot, scopeFor(work), exe, [node, ...nodeArgs], {
        cwd: work,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    assert.equal(await r.exit, 0, `${platform}: ${r.out()}`);
    assert.match(r.out(), /LAUNCHER CHILD status=0 out=child-ok/, platform);
  }
});

test('e2e (Windows): with the shim the parent folders read as empty, and the cage still holds', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wshim-anc-');
  const outside = tmpWork(t, 'tw-wshim-out-');
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'SECRET');
  const listener = net.createServer((c) => c.end('OPEN'));
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', () => r()));
  t.after(() => listener.close());
  const port = (listener.address() as net.AddressInfo).port;
  const script = path.join(work, 'probe.cjs');
  const parent = path.dirname(work);
  fs.writeFileSync(
    script,
    `const fs = require('node:fs'), net = require('node:net');
const log = (k, v) => console.log(k + ' ' + v);
const tryIt = (k, fn) => { try { log(k, fn()); } catch (e) { log(k, e.code); } };
tryIt('ROOT', () => JSON.stringify(fs.readdirSync('C:\\\\')));
tryIt('PARENT', () => JSON.stringify(fs.readdirSync(${JSON.stringify(parent)})));
tryIt('ROOTSTAT', () => fs.statSync('C:\\\\').isDirectory());
tryIt('SECRET', () => fs.readFileSync(${JSON.stringify(secret)}, 'utf8'));
tryIt('WRITE', () => { fs.writeFileSync(${JSON.stringify(path.join(parent, `tw-escape-${process.pid}.txt`))}, 'x'); return 'WROTE'; });
const c = net.connect(${port}, '127.0.0.1');
c.on('data', (b) => { log('TCP', String(b)); process.exit(0); });
c.on('error', (e) => { log('TCP', e.code); process.exit(0); });
`,
  );
  const [file, args] = nodeCmd(script);
  const r = collect(
    spawnConfined(coreRoot, scopeFor(work), file, args, {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  assert.equal(await r.exit, 0, r.out());
  const out = r.out();
  assert.match(out, /^ROOT \[\]\r?$/m, 'C:\\ reads as an empty folder');
  assert.match(out, /^PARENT \[\]\r?$/m, 'the folder above the cage reads as empty');
  assert.match(out, /^ROOTSTAT true\r?$/m);
  assert.doesNotMatch(out, /SECRET SECRET/, 'a file outside the cage stays unreadable');
  assert.doesNotMatch(out, /WRITE WROTE/, 'a write next to the cage stays refused');
  assert.ok(!fs.existsSync(path.join(parent, `tw-escape-${process.pid}.txt`)));
  assert.doesNotMatch(out, /TCP OPEN/, 'a direct TCP connection stays refused');
});

test('e2e (Windows): --watch-pid ends the caged tree with the watched process; a gone one refuses', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wwatch-');
  const pidFile = path.join(work, 'grandchild.pid');
  const script = path.join(work, 'tree.cjs');
  fs.writeFileSync(
    script,
    `const { spawn } = require('node:child_process'), fs = require('node:fs');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
setInterval(() => {}, 1000);
`,
  );
  const watched = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  t.after(() => watched.kill());
  const [file, args] = nodeCmd(script);
  const confined = winConfinedArgv(coreRoot, scopeFor(work), file, args, { watchPid: watched.pid });
  assert.ok(confined.args.includes('--shim'), 'winConfinedArgv injects the shim when shipped');
  const run = spawn(confined.file, confined.args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
  const r = collect(run);
  assert.ok(
    await waitFor(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0, 15000),
    r.out(),
  );
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(grandchild));
  watched.kill();
  assert.equal(await r.exit, 9, r.out());
  assert.ok(
    await waitFor(() => !alive(grandchild), 5000),
    'the caged tree ended with the watched process',
  );

  // A watched process that is already gone: refused before anything runs.
  const gone = winConfinedArgv(coreRoot, scopeFor(work), file, args, { watchPid: 999_999_996 });
  const g = collect(spawn(gone.file, gone.args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(await g.exit, 9, g.out());
  assert.match(g.out(), /watched process .* is gone/);
});

test('e2e (Windows): killing the helper ends the whole caged tree (its kill-on-close job)', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wkill-');
  const pidFile = path.join(work, 'grandchild.pid');
  const script = path.join(work, 'tree.cjs');
  fs.writeFileSync(
    script,
    `const { spawn } = require('node:child_process'), fs = require('node:fs');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
setInterval(() => {}, 1000);
`,
  );
  const [file, args] = nodeCmd(script);
  const confined = winConfinedArgv(coreRoot, scopeFor(work), file, args);
  const run = spawn(confined.file, confined.args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
  const r = collect(run);
  assert.ok(
    await waitFor(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0, 15000),
    r.out(),
  );
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(grandchild));
  run.kill('SIGKILL');
  await r.exit;
  assert.ok(
    await waitFor(() => !alive(grandchild), 5000),
    'a detached grandchild dies with the helper',
  );
});

test('winShimPath: the shim ships beside the helper (none for an arch without one)', (t) => {
  if (process.platform !== 'win32') return t.skip('Windows-only');
  const shim = winShimPath(coreRoot);
  if (!shim) return t.skip(`no prebuilt shim for arch "${process.arch}"`);
  assert.equal(path.dirname(shim), path.dirname(helper));
  assert.equal(path.basename(shim), 'cage-pipe-shim.dll');
});

test('e2e (Windows): with the shim a caged node opens a bridge the core made for its container, not another one', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wshim-bridge-');
  const echo = net.createServer((c) => c.once('data', (b) => c.end(`ECHO:${b}`)));
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
  const port = (echo.address() as net.AddressInfo).port;
  const scope = scopeFor(work);
  const ours = await startPipeBridgeForProfile(coreRoot, winProfileName(scope), port);
  const theirs = await startPipeBridgeForProfile(coreRoot, 'Tweakable.Test.OtherContainer', port);
  t.after(() => {
    ours.close();
    theirs.close();
    echo.close();
  });
  const script = path.join(work, 'dial.cjs');
  fs.writeFileSync(
    script,
    `const net = require('node:net');
const c = net.connect(process.argv[2]);
c.on('connect', () => c.write('hello'));
c.on('data', (b) => { console.log('REPLY ' + b); process.exit(0); });
c.on('error', (e) => { console.log('ERR ' + e.code); process.exit(0); });
`,
  );
  const dial = async (pipe: string): Promise<string> => {
    const [file, args] = nodeCmd(script);
    const r = collect(
      spawnConfined(coreRoot, scope, file, [...args, pipe], {
        cwd: work,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    assert.equal(await r.exit, 0, r.out());
    return r.out();
  };
  assert.match(await dial(ours.pipePath), /REPLY ECHO:hello/, 'the bridge made for this container');
  const refused = await dial(theirs.pipePath);
  assert.doesNotMatch(refused, /REPLY/, 'a bridge made for another container');
  assert.match(refused, /ERR E(ACCES|PERM)/);
});
