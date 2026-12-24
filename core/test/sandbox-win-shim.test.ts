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
//     ARM64 node they start (cage-pipe-shim/shim-pick.h);
//   - a job per command (CAGE_SHIM_COMMAND_JOBS=1, what the core sets for
//     Claude Code): the cage's first program stops a command it started with
//     `taskkill /PID <pid> /T /F` and the command's whole tree ends, a
//     detached grandchild included, while its other commands run on; a call
//     for a process that is not its own child, or without /T, runs as it is
//     (refused in the AppContainer). Without the switch every one of those
//     calls is refused and the trees run on - the negative control;
//   - the same job per command when the first program and its command are
//     of two CPUs on Windows on ARM (an ARM64 node stopping an x64 command,
//     an x64 program stopping an ARM64 one): the tree ends, and the first
//     program alone makes jobs - the mark it leaves in its children crosses
//     between the x64 and the ARM64 shim;
//   - the job per command held by a NAMED program
//     (CAGE_SHIM_COMMAND_JOBS=vibe-app-server.exe, what the core sets for
//     Mistral Vibe, whose commands come from a child of its first program): a
//     program of that name, started by the first program, stops its command
//     tree with taskkill; with `1` the same call is refused - the negative
//     control;
//   - hidden names (CAGE_SHIM_HIDE_NAMES=bash.exe|pwsh.exe, what the core sets
//     for Mistral Vibe): a caged node finds no file of those names (any case,
//     any folder) while a neighbour stays there; without the switch it finds
//     them;
//   - private ACLs (CAGE_SHIM_PRIVATE_ACL=1, what the core sets for Mistral
//     Vibe): a caged program uses the folder and reopens the file it has just
//     made with a protected "SYSTEM, Administrators, owner" list built from
//     SDDL (Python's os.mkdir(mode=0o700) and the filelock package's lock
//     files), and each list holds one more entry, this container with
//     Modify, nothing inherited; without the switch both are refused to the
//     program that made them - the negative control.
// Skips off Windows or without the prebuilt helper + shim / the bundled node.
//==============================================================================

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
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
import { removeDir } from './helpers.ts';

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

const NO_CSC = 'no C# compiler (.NET Framework 4) on this Windows';

/**
 * The C# compiler every Windows ships with the .NET Framework 4.
 */
function findCsc(): string | undefined {
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  return ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
}

/**
 * Compile a C# source into `<work>\<name>.exe` for that platform (`x64`,
 * `anycpu`, `arm64`) and return the program. The .NET Framework's compiler
 * knows no `arm64`: that one is an x64 build whose header is then marked
 * ARM64 - such a program holds no machine code, so Windows on ARM runs it as
 * a native ARM64 process (what a newer compiler's `-platform:arm64` writes).
 */
function compileCs(csc: string, work: string, name: string, cs: string, platform: string): string {
  const source = path.join(work, `${name}.cs`);
  const exe = path.join(work, `${name}.exe`);
  fs.writeFileSync(source, cs);
  const arm64 = platform === 'arm64';
  const target = arm64 ? 'x64' : platform;
  const c = spawnSync(csc, ['-nologo', `-platform:${target}`, `-out:${exe}`, source], {
    encoding: 'utf8',
  });
  assert.equal(c.status, 0, `csc: ${c.stdout}${c.stderr}`);
  if (arm64) {
    // The "machine" field of the PE header, 4 bytes after its signature.
    const image = fs.readFileSync(exe);
    image.writeUInt16LE(0xaa64, image.readUInt32LE(0x3c) + 4);
    fs.writeFileSync(exe, image);
  }
  return exe;
}

test('e2e (Windows): an x64 and an Any CPU program get the shim of their own CPU, and so do their children', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const csc = findCsc();
  if (!csc) return t.skip(NO_CSC);
  const work = tmpWork(t, 'tw-wshim-arch-');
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
    const exe = compileCs(csc, work, `launcher-${platform}`, LAUNCHER_CS, platform);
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

/**
 * The cage's first program for the job-per-command test (the agent CLI's
 * part): starts two commands, each a node "shell" with a DETACHED grandchild
 * (outside node's own kill-on-close job), then stops them with taskkill, the
 * way Claude Code does. After each step it writes `<step>.json` (the taskkill
 * exit codes) and waits for the test's `<step>.go`.
 */
const COMMAND_JOBS_ROOT = `const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const work = __dirname;
const idle = [...process.execArgv, '-e', 'setInterval(() => {}, 1000)'];
if (process.argv[2] === 'shell') {
  const g = spawn(process.execPath, idle, { stdio: 'ignore', detached: true });
  fs.writeFileSync(path.join(work, process.argv[3] + '.leaf'), String(g.pid));
  setInterval(() => {}, 1000);
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (name) => { while (!fs.existsSync(path.join(work, name))) await sleep(50); };
  const step = async (name, data) => {
    fs.writeFileSync(path.join(work, name + '.tmp'), JSON.stringify(data));
    fs.renameSync(path.join(work, name + '.tmp'), path.join(work, name + '.json'));
    await until(name + '.go');
  };
  const command = (tag) => spawn(process.execPath, [...process.execArgv, __filename, 'shell', tag], { stdio: 'ignore' });
  const taskkill = (file, args) => spawnSync(file, args, { encoding: 'utf8', timeout: 20000 }).status;
  const system = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
  (async () => {
    const a = command('a'), b = command('b');
    await until('a.leaf');
    await until('b.leaf');
    const leafB = fs.readFileSync(path.join(work, 'b.leaf'), 'utf8');
    await step('first', { a: a.pid, b: b.pid, tree: taskkill(system, ['/PID', String(a.pid), '/T', '/F']) });
    await step('second', {
      notOurs: taskkill(system, ['/PID', leafB, '/T', '/F']),
      noTree: taskkill(system, ['/PID', String(b.pid), '/F']),
    });
    await step('third', { tree: taskkill('taskkill', ['/f', '/t', '/pid', String(b.pid)]) });
    process.exit(0);
  })();
}
`;

/**
 * The named-holder variant's first program: it starts a copy of the node
 * runtime named jobs-holder.exe on root.cjs (whose commands then run on the
 * real node, TW_REAL_NODE) and ends with it.
 */
const HOLDER_LAUNCHER = `const { spawn } = require('node:child_process');
const path = require('node:path');
const h = spawn(path.join(__dirname, 'jobs-holder.exe'), [...process.execArgv, path.join(__dirname, 'root.cjs')], {
  stdio: 'inherit',
  env: { ...process.env, TW_REAL_NODE: process.execPath },
});
h.on('exit', (c) => process.exit(c === null ? 1 : c));
`;

/**
 * One run of COMMAND_JOBS_ROOT in the cage, checked step by step: `jobsEnv`
 * = CAGE_SHIM_COMMAND_JOBS (none = off); `holder` = root.cjs runs in a
 * jobs-holder.exe its first program starts; `jobs` = whether its tree kills
 * should work.
 */
async function commandJobsRun(
  t: TestContext,
  label: string,
  opts: { jobsEnv: string | null; holder: boolean; jobs: boolean },
): Promise<void> {
  const { jobs } = opts;
  const work = tmpWork(t, 'tw-wshim-jobs-');
  const script = path.join(work, 'root.cjs');
  let entry = script;
  if (opts.holder) {
    fs.writeFileSync(
      script,
      COMMAND_JOBS_ROOT.replaceAll('process.execPath', 'process.env.TW_REAL_NODE'),
    );
    fs.copyFileSync(resolveNodeRuntime(coreRoot)!.node, path.join(work, 'jobs-holder.exe'));
    entry = path.join(work, 'launcher.cjs');
    fs.writeFileSync(entry, HOLDER_LAUNCHER);
  } else {
    fs.writeFileSync(script, COMMAND_JOBS_ROOT);
  }
  const [file, args] = nodeCmd(entry);
  const confined = winConfinedArgv(coreRoot, scopeFor(work), file, args);
  const run = spawn(confined.file, confined.args, {
    cwd: work,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(opts.jobsEnv ? { CAGE_SHIM_COMMAND_JOBS: opts.jobsEnv } : {}) },
  });
  const r = collect(run);
  // Whatever fails below, the helper's end takes the caged tree with it.
  t.after(async () => {
    run.kill('SIGKILL');
    await r.exit;
  });
  const step = async (name: string): Promise<Record<string, number>> => {
    const result = path.join(work, `${name}.json`);
    assert.ok(await waitFor(() => fs.existsSync(result), 30000), `${label}, ${name}: ${r.out()}`);
    return JSON.parse(fs.readFileSync(result, 'utf8')) as Record<string, number>;
  };
  const go = (name: string) => fs.writeFileSync(path.join(work, `${name}.go`), '');
  const leaf = (tag: string) => Number(fs.readFileSync(path.join(work, `${tag}.leaf`), 'utf8'));

  // Claude Code's call on command a: with the jobs its shell and its
  // detached grandchild end, and command b runs on.
  const first = await step('first');
  const [a, b] = [first.a!, first.b!];
  const [leafA, leafB] = [leaf('a'), leaf('b')];
  if (jobs) {
    assert.equal(first.tree, 0, `${label}: ${r.out()}`);
    assert.ok(await waitFor(() => !alive(a) && !alive(leafA), 5000), 'command a ended, whole tree');
  } else {
    assert.notEqual(first.tree, 0, 'the AppContainer refuses taskkill');
    assert.ok(alive(a) && alive(leafA), 'without the jobs command a runs on');
  }
  assert.ok(alive(b) && alive(leafB), `${label}: command b runs on`);
  go('first');

  // Not a tree kill of one of its own children: the call runs as it is.
  const second = await step('second');
  assert.notEqual(second.notOurs, 0, `${label}: a process that is not its child`);
  assert.notEqual(second.noTree, 0, `${label}: no /T`);
  assert.ok(alive(b) && alive(leafB), `${label}: command b still runs`);
  go('second');

  // Other spellings of the same call (by name, lower case, another order).
  const third = await step('third');
  if (jobs) {
    assert.equal(third.tree, 0, `${label}: ${r.out()}`);
    assert.ok(await waitFor(() => !alive(b) && !alive(leafB), 5000), 'command b ended, whole tree');
  } else {
    assert.notEqual(third.tree, 0);
    assert.ok(alive(b) && alive(leafB), 'without the jobs command b runs on');
  }
  go('third');
  assert.equal(await r.exit, 0, `${label}: ${r.out()}`);
}

test('e2e (Windows): with command jobs, taskkill /PID <pid> /T /F from the first program ends that command tree', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  await commandJobsRun(t, 'command jobs on', { jobsEnv: '1', holder: false, jobs: true });
  await commandJobsRun(t, 'command jobs off', { jobsEnv: null, holder: false, jobs: false });
});

test('e2e (Windows): with command jobs held by a named program, its taskkill /T /F ends its command tree; with 1 it does not', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  await commandJobsRun(t, 'held by jobs-holder.exe', {
    jobsEnv: 'other.exe|JOBS-HOLDER.EXE',
    holder: true,
    jobs: true,
  });
  await commandJobsRun(t, 'held by the first program only', {
    jobsEnv: '1',
    holder: true,
    jobs: false,
  });
});

/**
 * The hidden-names probe: what a caged node sees of bash.exe, Sub\BASH.EXE,
 * pwsh.exe and keep.exe (exists, stat, access), one JSON line.
 */
const HIDE_PROBE = `const fs = require('node:fs'), path = require('node:path');
const look = (p) => {
  const r = { exists: fs.existsSync(p) };
  try { fs.statSync(p); r.stat = 'ok'; } catch (e) { r.stat = e.code; }
  try { fs.accessSync(p); r.access = 'ok'; } catch (e) { r.access = e.code; }
  return r;
};
const out = {};
for (const n of ['bash.exe', path.join('Sub', 'BASH.EXE'), 'pwsh.exe', 'keep.exe']) out[n] = look(path.join(__dirname, n));
console.log('RESULT ' + JSON.stringify(out));
`;

test('e2e (Windows): with hidden names a caged node finds no file of those names, a neighbour stays', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  for (const hide of [true, false]) {
    const work = tmpWork(t, 'tw-wshim-hide-');
    fs.mkdirSync(path.join(work, 'Sub'));
    for (const n of ['bash.exe', path.join('Sub', 'BASH.EXE'), 'pwsh.exe', 'keep.exe']) {
      fs.writeFileSync(path.join(work, n), 'x');
    }
    const script = path.join(work, 'probe.cjs');
    fs.writeFileSync(script, HIDE_PROBE);
    const [file, args] = nodeCmd(script);
    const confined = winConfinedArgv(coreRoot, scopeFor(work), file, args);
    const run = spawn(confined.file, confined.args, {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(hide ? { CAGE_SHIM_HIDE_NAMES: 'bash.exe|PWSH.exe' } : {}) },
    });
    const r = collect(run);
    assert.equal(await r.exit, 0, r.out());
    const line = r
      .out()
      .split(/\r?\n/)
      .find((l) => l.startsWith('RESULT '));
    assert.ok(line, r.out());
    const seen = JSON.parse(line.slice(7)) as Record<
      string,
      { exists: boolean; stat: string; access: string }
    >;
    const there = { exists: true, stat: 'ok', access: 'ok' };
    const gone = { exists: false, stat: 'ENOENT', access: 'ENOENT' };
    for (const n of ['bash.exe', path.join('Sub', 'BASH.EXE'), 'pwsh.exe']) {
      assert.deepEqual(seen[n], hide ? gone : there, `${hide ? 'hidden' : 'not hidden'}: ${n}`);
    }
    assert.deepEqual(seen['keep.exe'], there, 'the neighbour stays');
  }
});

/**
 * The private-ACL probe (its argument: a folder of the cage): makes
 * `private\` with the protected list Python's os.mkdir(mode=0o700) passes and
 * `private.lock` with the filelock package's, both converted from SDDL, then
 * uses the folder (a file written, read, deleted) and reopens the file; one
 * "RESULT folder=<ok | error> file=<ok | error> cpu=<X64 | Arm64>" line (the
 * CPU the probe runs as).
 */
const PRIVATE_ACL_CS = `using System;
using System.IO;
using System.Runtime.InteropServices;
static class Probe {
  [StructLayout(LayoutKind.Sequential)]
  struct SA { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, int rev, out IntPtr sd, IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateDirectoryW(string path, ref SA sa);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string path, uint access, uint share, ref SA sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  static SA Private(string sddl) {
    IntPtr sd;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) throw new Exception("sddl");
    SA sa = new SA();
    sa.nLength = Marshal.SizeOf(typeof(SA));
    sa.lpSecurityDescriptor = sd;
    return sa;
  }
  static string Try(Action a) { try { a(); return "ok"; } catch (Exception e) { return e.GetType().Name; } }
  static int Main(string[] a) {
    string dir = Path.Combine(a[0], "private");
    SA forDir = Private("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)");
    string folder = !CreateDirectoryW(dir, ref forDir) ? "not-made" : Try(() => {
      string f = Path.Combine(dir, "f.txt");
      File.WriteAllText(f, "x");
      File.ReadAllText(f);
      File.Delete(f);
    });
    string lockFile = Path.Combine(a[0], "private.lock");
    SA forFile = Private("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)");
    IntPtr h = CreateFileW(lockFile, 0xC0000000, 3, ref forFile, 1, 0x80, IntPtr.Zero);
    string file = "not-made";
    if (h != new IntPtr(-1)) {
      CloseHandle(h);
      file = Try(() => File.AppendAllText(lockFile, "x"));
    }
    Console.WriteLine("RESULT folder=" + folder + " file=" + file + " cpu=" + RuntimeInformation.ProcessArchitecture);
    return 0;
  }
}
`;

/**
 * The entries `icacls` prints for a file or folder, one string each (the
 * integrity label left out: no access entry).
 */
function aclEntries(target: string): string[] {
  const r = spawnSync('icacls', [target], { encoding: 'utf8' });
  assert.equal(r.status, 0, `icacls: ${r.stdout}${r.stderr}`);
  return r.stdout
    .split(/\r?\n/)
    .map((l) => (l.startsWith(target) ? l.slice(target.length) : l).trim())
    .filter((l) => /:(\([A-Z,]+\))+$/.test(l) && !/\(NW\)$/.test(l));
}

test('e2e (Windows): with private ACLs a caged program uses the private folder and file it makes, closed to others', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const csc = findCsc();
  if (!csc) return t.skip(NO_CSC);

  // x64 everywhere (emulated on Windows on ARM: the x64 shim); there, a native
  // ARM64 build too (the ARM64 shim).
  for (const platform of process.arch === 'arm64' ? ['x64', 'arm64'] : ['x64']) {
    for (const on of [true, false]) {
      const work = tmpWork(t, 'tw-wshim-acl-');
      const exe = compileCs(csc, work, 'probe', PRIVATE_ACL_CS, platform);
      const run = spawnConfined(coreRoot, scopeFor(work), exe, [work], {
        cwd: work,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(on ? { CAGE_SHIM_PRIVATE_ACL: '1' } : {}) },
      });
      const r = collect(run);
      const label = `${platform}, ${on ? 'on' : 'off'}`;
      assert.equal(await r.exit, 0, `${label}: ${r.out()}`);
      const denied = 'UnauthorizedAccessException';
      const each = on ? 'ok' : denied;
      const cpu = platform === 'arm64' ? 'Arm64' : 'X64';
      assert.match(r.out(), new RegExp(`RESULT folder=${each} file=${each} cpu=${cpu}\\b`), label);

      // From outside the cage: each list is still protected (nothing
      // inherited) and holds SYSTEM, Administrators, the owner - and, with the
      // switch, this container alone with Modify (inherited by what the
      // folder gets, plain on the file).
      for (const [name, modify] of [
        ['private', '(OI)(CI)(M,DC)'],
        ['private.lock', '(M,DC)'],
      ]) {
        const entries = aclEntries(path.join(work, name));
        assert.equal(entries.length, on ? 4 : 3, `${label} ${name}: ${entries.join(' | ')}`);
        assert.ok(!entries.some((e) => e.includes('(I)')), `${label} ${name}: inherited`);
        const containers = entries.filter((e) => /^S-1-15-2-[\d-]+:/.test(e));
        assert.equal(containers.length, on ? 1 : 0, `${label} ${name}: ${entries.join(' | ')}`);
        if (on)
          assert.ok(containers[0].endsWith(`:${modify}`), `${label} ${name}: ${containers[0]}`);
      }
    }
  }
});

/**
 * The two-CPU job test's node part. As the cage's first program (its argument:
 * the LAUNCHER_CS program) it starts the launcher on itself as a "shell",
 * stops that command the way Claude Code does once the tree is up, writes
 * `result.json` (the command's pid, taskkill's exit code) and waits for `go`.
 * As the "shell": a node with a DETACHED grandchild, their pids in `shell`
 * and `leaf`.
 */
const TWO_CPU_ROOT = `const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const work = __dirname;
if (process.argv[2] === 'shell') {
  const idle = [...process.execArgv, '-e', 'setInterval(() => {}, 1000)'];
  const g = spawn(process.execPath, idle, { stdio: 'ignore', detached: true });
  fs.writeFileSync(path.join(work, 'shell'), String(process.pid));
  fs.writeFileSync(path.join(work, 'leaf'), String(g.pid));
  setInterval(() => {}, 1000);
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (name) => { while (!fs.existsSync(path.join(work, name))) await sleep(50); };
  (async () => {
    const shell = [process.execPath, ...process.execArgv, __filename, 'shell'];
    const c = spawn(process.argv[2], shell, { stdio: 'ignore' });
    await until('leaf');
    const system = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    const k = spawnSync(system, ['/PID', String(c.pid), '/T', '/F'], { timeout: 20000 });
    fs.writeFileSync(path.join(work, 'result.tmp'), JSON.stringify({ command: c.pid, status: k.status }));
    fs.renameSync(path.join(work, 'result.tmp'), path.join(work, 'result.json'));
    await until('go');
    process.exit(0);
  })();
}
`;

/**
 * The same first program in C#, for an x64 one: its first argument is the work
 * folder, the others the command to start (the node "shell" above).
 */
const TWO_CPU_ROOT_CS = `using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
static class Root {
  static int Main(string[] a) {
    string work = a[0];
    var psi = new ProcessStartInfo(a[1], string.Join(" ", a.Skip(2).Select(s => "\\"" + s + "\\"")));
    psi.UseShellExecute = false;
    var p = Process.Start(psi);
    while (!File.Exists(Path.Combine(work, "leaf"))) Thread.Sleep(50);
    var system = Path.Combine(Environment.GetEnvironmentVariable("SystemRoot"), "System32", "taskkill.exe");
    var kill = new ProcessStartInfo(system, "/PID " + p.Id + " /T /F");
    kill.UseShellExecute = false;
    var k = Process.Start(kill);
    k.WaitForExit();
    File.WriteAllText(Path.Combine(work, "result.tmp"), "{\\"command\\":" + p.Id + ",\\"status\\":" + k.ExitCode + "}");
    File.Move(Path.Combine(work, "result.tmp"), Path.Combine(work, "result.json"));
    while (!File.Exists(Path.Combine(work, "go"))) Thread.Sleep(50);
    return 0;
  }
}
`;

test('e2e (Windows): with command jobs, a first program and a command of two CPUs - the tree ends, only the first program makes jobs', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const csc = findCsc();
  if (!csc) return t.skip(NO_CSC);
  const node = resolveNodeRuntime(coreRoot)!.node;
  // On Windows on ARM the C# programs run as emulated x64 and the bundled node
  // as ARM64: the first program's mark has to cross from the ARM64 shim to the
  // x64 one and back. On x64 Windows the same runs are all native.
  const cases: { label: string; argv: (work: string, script: string) => [string, string[]] }[] = [
    {
      label: 'a node stops an x64 command',
      argv: (work, script) => [
        node,
        [...CAGED_REALPATH_FLAGS, script, compileCs(csc, work, 'launcher', LAUNCHER_CS, 'x64')],
      ],
    },
    {
      label: 'an x64 program stops a node command',
      argv: (work, script) => [
        compileCs(csc, work, 'root', TWO_CPU_ROOT_CS, 'x64'),
        [work, node, ...CAGED_REALPATH_FLAGS, script, 'shell'],
      ],
    },
  ];
  for (const { label, argv } of cases) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-wshim-cpus-'));
    const cage: { run?: ChildProcess } = {};
    // One hook, in this order: the helper's end takes the caged tree with it,
    // and only then can the folder go.
    t.after(async () => {
      const started = cage.run;
      if (started && started.exitCode === null) {
        const ended = new Promise((r) => started.on('exit', r));
        started.kill('SIGKILL');
        await ended;
      }
      await removeDir(work);
    });
    const script = path.join(work, 'root.cjs');
    fs.writeFileSync(script, TWO_CPU_ROOT);
    const [file, args] = argv(work, script);
    const confined = winConfinedArgv(coreRoot, scopeFor(work), file, args);
    const log = path.join(work, 'shim.log');
    const run = spawn(confined.file, confined.args, {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CAGE_SHIM_COMMAND_JOBS: '1', CAGE_SHIM_LOG: log },
    });
    cage.run = run;
    const r = collect(run);
    const result = path.join(work, 'result.json');
    assert.ok(await waitFor(() => fs.existsSync(result), 40000), `${label}: ${r.out()}`);
    const { command, status } = JSON.parse(fs.readFileSync(result, 'utf8')) as {
      command: number;
      status: number;
    };
    const pid = (name: string) => Number(fs.readFileSync(path.join(work, name), 'utf8'));
    const [shell, leaf] = [pid('shell'), pid('leaf')];
    assert.equal(status, 0, `${label}: ${r.out()}`);
    assert.ok(
      await waitFor(() => !alive(command) && !alive(shell) && !alive(leaf), 5000),
      `${label}: the command ended, whole tree`,
    );
    fs.writeFileSync(path.join(work, 'go'), '');
    assert.equal(await r.exit, 0, `${label}: ${r.out()}`);

    // Every process of the run had the shim, of one CPU or the other; the
    // first program alone found no mark and made jobs.
    const shimLog = fs.readFileSync(log, 'utf8');
    assert.equal((shimLog.match(/command jobs: on/g) ?? []).length, 1, `${label}: ${shimLog}`);
  }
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
