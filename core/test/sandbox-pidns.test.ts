// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: the helper's own PID namespace (sandbox-helper --pidns) + its
// fresh /proc (--private-proc), through the REAL prebuilt helper and the
// bundled node. A process that leaves the caged tree's process group (setsid)
// dies with the program (negative control: without --pidns it outlives it); the
// helper ends the way the program did and passes SIGTERM on; with
// --private-proc the tree sees only its own processes. The private /proc part
// needs a host (a container's masked /proc refuses a new procfs mount) -
// skipped elsewhere. Skips without Landlock / unprivileged user namespaces /
// the bundled node.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probe, helperNetnsUsable, linuxConfinedArgv } from '../src/sandbox.ts';
import { resolveNodeRuntime, nodeInvocation } from '../src/node-runtime.ts';
import { computeScope } from '../src/containment.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function setup(t: { skip: (m: string) => void; after: (f: () => void) => void }) {
  if (process.platform !== 'linux') return t.skip('the helper PID namespace is Linux-only');
  if (!probe(coreRoot).available) return t.skip('no Landlock cage on this machine');
  if (!helperNetnsUsable(coreRoot)) return t.skip('unprivileged user namespaces unavailable here');
  const rt = resolveNodeRuntime(coreRoot);
  const node = rt ? nodeInvocation(rt, 'node') : null;
  if (!node) return t.skip('no bundled node runtime for this machine/arch');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-pidns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: dir,
    scratchDir: dir,
  });
  // The escapee's stdio: 'ignore' opens /dev/null (granted the same way in the
  // app copy's cage).
  scope.write.push('/dev/null');
  return { node, dir, scope };
}

/**
 * The caged program: starts an escapee in its OWN session (setsid, so out of
 * the process group) that writes the pid the test sees (/proc/self as the
 * host's procfs resolves it), then exits 7.
 */
function escapeeScript(node: { file: string; prefixArgs: string[] }, pidFile: string): string {
  const escapee = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, require('fs').readlinkSync('/proc/self')); setInterval(() => {}, 1000)`;
  return `
const { spawn } = require('child_process');
spawn(${JSON.stringify(node.file)}, ${JSON.stringify([...node.prefixArgs, '-e', escapee])}, { detached: true, stdio: 'ignore' }).unref();
const fs = require('fs'), end = Date.now() + 8000;
(function wait() { if (fs.existsSync(${JSON.stringify(pidFile)}) || Date.now() > end) process.exit(7); setTimeout(wait, 20); })();
`;
}

function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
}

function run(
  child: ChildProcess,
): Promise<{ code: number | null; signal: string | null; out: string }> {
  let out = '';
  child.stdout?.on('data', (b: Buffer) => (out += b.toString()));
  child.stderr?.on('data', (b: Buffer) => (out += b.toString()));
  return new Promise((r) => child.on('close', (code, signal) => r({ code, signal, out })));
}

test('e2e: --pidns: an escapee that left the process group dies with the program (and outlives it without)', async (t) => {
  const s = setup(t);
  if (!s) return;
  const { node, dir, scope } = s;
  for (const pidns of [false, true]) {
    const pidFile = path.join(dir, `escapee-${pidns}.txt`);
    const confined = linuxConfinedArgv(
      coreRoot,
      scope,
      node.file,
      [...node.prefixArgs, '-e', escapeeScript(node, pidFile)],
      { privateProc: false },
    );
    const args = pidns ? ['--pidns', ...confined.args] : confined.args;
    const r = await run(
      spawn(confined.file, args, {
        env: { ...process.env, ...node.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    assert.equal(r.code, 7, `the helper ends with the program's exit code: ${r.out}`);
    assert.ok(fs.existsSync(pidFile), `the escapee never started: ${r.out}`);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 300));
    if (pidns) {
      assert.equal(alive(pid), false, 'with --pidns the escapee must die with the program');
    } else {
      assert.equal(alive(pid), true, 'negative control: without --pidns the escapee outlives it');
      process.kill(pid, 'SIGKILL');
    }
  }
});

test('e2e: --pidns: SIGTERM to the helper reaches the program; SIGKILL of its group ends everything', async (t) => {
  const s = setup(t);
  if (!s) return;
  const { node, dir, scope } = s;
  const ready = path.join(dir, 'ready.txt');
  const pidFile = path.join(dir, 'escapee.txt');
  const graceful = `
process.on('SIGTERM', () => { console.log('GOT-TERM'); process.exit(5); });
require('fs').writeFileSync(${JSON.stringify(ready)}, 'x'); setInterval(() => {}, 1000);
`;
  const waitFor = async (f: string) => {
    const end = Date.now() + 8000;
    while (!fs.existsSync(f) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.ok(fs.existsSync(f), `never saw ${f}`);
  };
  const c1 = linuxConfinedArgv(coreRoot, scope, node.file, [...node.prefixArgs, '-e', graceful], {
    privateProc: false,
  });
  const child1 = spawn(c1.file, ['--pidns', ...c1.args], {
    env: { ...process.env, ...node.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done1 = run(child1);
  await waitFor(ready);
  child1.kill('SIGTERM');
  const r1 = await done1;
  assert.equal(
    r1.code,
    5,
    `the program's SIGTERM handler ran and its exit code came back: ${r1.out}`,
  );
  assert.match(r1.out, /GOT-TERM/);

  // The app copy's stop: SIGKILL of the helper's process group, while an
  // escapee runs.
  const hold = escapeeScript(node, pidFile).replace(
    'process.exit(7)',
    'setInterval(() => {}, 1000)',
  );
  const c2 = linuxConfinedArgv(coreRoot, scope, node.file, [...node.prefixArgs, '-e', hold], {
    privateProc: false,
  });
  const child2 = spawn(c2.file, ['--pidns', ...c2.args], {
    env: { ...process.env, ...node.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const done2 = run(child2);
  await waitFor(pidFile);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.equal(alive(pid), true);
  process.kill(-child2.pid!, 'SIGKILL');
  const r2 = await done2;
  assert.equal(r2.signal, 'SIGKILL');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(alive(pid), false, 'the escapee must die with the namespace');
});

test('e2e: --private-proc (automatic where it works): only the caged tree is visible in /proc', async (t) => {
  const s = setup(t);
  if (!s) return;
  const probeOut = spawnSync(
    path.join(
      coreRoot,
      'native',
      'sandbox-helper',
      'prebuilt',
      process.arch === 'arm64' ? 'linux-arm64' : 'linux-x86_64',
      'sandbox-helper',
    ),
    ['--probe-pidns'],
    { encoding: 'utf8' },
  );
  assert.match(
    probeOut.stdout + probeOut.stderr,
    /pidns ok (private|shared)-proc|pidns unavailable/,
  );
  if (!/pidns ok private-proc/.test(probeOut.stdout + probeOut.stderr)) {
    return t.skip(
      `no private /proc here (${probeOut.stdout.trim() || 'pidns unavailable'}): needs a host, not a container`,
    );
  }
  const { node, scope } = s;
  // /proc readable, as in the cages that carry the system set (the app copy,
  // the terminal agents): the grant must land on the FRESH procfs (the rule
  // opens /proc after the mount).
  scope.read.push('/proc');
  const script = `
const fs = require('fs');
const pids = fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).map(Number);
console.log(JSON.stringify({ self: fs.readlinkSync('/proc/self'), pid: process.pid, pids, outside: fs.existsSync('/proc/${process.pid}') }));
`;
  const confined = linuxConfinedArgv(coreRoot, scope, node.file, [
    ...node.prefixArgs,
    '-e',
    script,
  ]);
  assert.ok(confined.args.includes('--private-proc'), 'turned on by itself where the probe passes');
  const r = await run(
    spawn(confined.file, confined.args, {
      env: { ...process.env, ...node.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  assert.equal(r.code, 0, r.out);
  const seen = JSON.parse(r.out.trim().split('\n').pop()!);
  assert.equal(seen.self, String(seen.pid), "/proc/self is the program's own pid in its namespace");
  assert.ok(
    seen.pids.every((p: number) => p < 50),
    `only the namespace's processes: ${seen.pids}`,
  );
  assert.ok(seen.pids.includes(1), 'the helper init is pid 1');
  if (process.pid >= 50)
    assert.equal(seen.outside, false, "the test runner's own /proc entry is out of sight");
});
