// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the bundled-node launch contract (node-runtime.ts). Pure argv/env
// construction + fixture resolution - no child spawned. The confined `run` tool
// and the app backend both depend on nodeInvocation() building the right
// loader/direct argv, and on resolveNodeRuntime() reporting a
// missing/incomplete bundle as null (unavailable) rather than failing
// cryptically.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  NODE_PROGRAMS,
  nodeInvocation,
  resolveNodeRuntime,
  nodeRuntimeDir,
  nodeShimScript,
  writeNodeShim,
  execPathEnv,
  type NodeRuntime,
} from '../src/node-runtime.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A stand-in resolved runtime so nodeInvocation() can be tested independent of
 * what this machine actually ships. The two launch shapes ('loader' Linux /
 * 'direct' Windows/macOS) are what we assert.
 */
function fakeRuntime(overrides: Partial<NodeRuntime> = {}): NodeRuntime {
  return {
    dir: '/core/native/node/linux-x86_64',
    binDir: '/core/native/node/linux-x86_64/bin',
    launch: 'loader',
    loader: '/core/native/node/linux-x86_64/bin/ld-musl-x86_64.so.1',
    node: '/core/native/node/linux-x86_64/bin/node',
    opensslConf: '/core/native/node/linux-x86_64/bin/openssl.cnf',
    ...overrides,
  };
}

test('nodeInvocation only knows node / npm / npx', () => {
  assert.deepEqual([...NODE_PROGRAMS].sort(), ['node', 'npm', 'npx']);
  assert.equal(nodeInvocation(fakeRuntime(), 'bash'), null);
  assert.equal(nodeInvocation(fakeRuntime(), 'python'), null);
});

/**
 * Every bundled-node invocation carries the ExperimentalWarning-silencing flag
 * right after the node binary (node:sqlite is by-design, so its experimental
 * warning is noise - node-runtime.ts).
 */
const NODE_FLAG = '--disable-warning=ExperimentalWarning';

test('loader launch (Linux): node runs THROUGH the musl loader with --library-path', () => {
  const rt = fakeRuntime();
  const inv = nodeInvocation(rt, 'node');
  assert.ok(inv);
  assert.equal(inv.file, rt.loader, 'the loader is what we exec, not node directly');
  assert.deepEqual(inv.prefixArgs, ['--library-path', rt.binDir, rt.node, NODE_FLAG]);
  assert.equal(inv.env.OPENSSL_CONF, rt.opensslConf, 'points crypto at the bundled empty cnf');
});

test('loader launch npm/npx append the right cli.js after the node binary + flags', () => {
  const rt = fakeRuntime();
  const npm = nodeInvocation(rt, 'npm');
  assert.ok(npm);
  assert.deepEqual(npm.prefixArgs, [
    '--library-path',
    rt.binDir,
    rt.node,
    NODE_FLAG,
    path.join(rt.dir, 'lib/node_modules/npm/bin/npm-cli.js'),
  ]);
  const npx = nodeInvocation(rt, 'npx');
  assert.ok(npx);
  assert.ok(npx.prefixArgs.at(-1)!.endsWith('npx-cli.js'), 'cli.js is last (after the node flags)');
});

test('direct launch (Windows/macOS): exec the node binary itself, no loader', () => {
  const rt = fakeRuntime({ launch: 'direct', loader: null, node: 'C:/core/node/bin/node.exe' });
  const node = nodeInvocation(rt, 'node');
  assert.ok(node);
  assert.equal(node.file, rt.node);
  assert.deepEqual(node.prefixArgs, [NODE_FLAG], 'node with no cli.js takes just the node flags');
  const npm = nodeInvocation(rt, 'npm');
  assert.ok(npm);
  assert.equal(npm.file, rt.node);
  assert.deepEqual(npm.prefixArgs.slice(0, -1), [NODE_FLAG], 'the node flags precede the cli.js');
  assert.ok(npm.prefixArgs.at(-1)!.endsWith('npm-cli.js'));
});

test('a loader launch with a missing loader path is a build error (null)', () => {
  assert.equal(nodeInvocation(fakeRuntime({ loader: null }), 'node'), null);
});

test('resolveNodeRuntime returns null when the bundle is absent or incomplete', () => {
  // An empty install dir has no bundle for any platform -> unavailable, not a
  // crash.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'nrt-'));
  t: {
    // On a platform we bundle for, nodeRuntimeDir names a dir; with no files
    // there it is null.
    const dir = nodeRuntimeDir(empty);
    if (dir === null) break t; // unbundled platform/arch (e.g. linux ia32): resolve is null too
    assert.equal(resolveNodeRuntime(empty), null, 'no node binary present -> null');
  }
  assert.equal(resolveNodeRuntime(empty), null);
  fs.rmSync(empty, { recursive: true, force: true });
});

test('nodeShimScript: through the musl loader on Linux, the node binary itself elsewhere', () => {
  const rt = fakeRuntime();
  assert.equal(
    nodeShimScript(rt),
    `#!/bin/sh\nexec "${rt.loader}" --library-path "${rt.binDir}" "${rt.node}" "$@"\n`,
  );
  const direct = fakeRuntime({ launch: 'direct', loader: null, node: '/opt/node/bin/node' });
  assert.equal(nodeShimScript(direct), '#!/bin/sh\nexec "/opt/node/bin/node" "$@"\n');
});

test('execPathEnv: the shim + the preload for a loader launch, nothing for a direct one', () => {
  const preload = path.join(coreRoot, 'native', 'node-execpath-preload.cjs');
  const env = execPathEnv(fakeRuntime(), coreRoot, '/scratch/nodebin/node');
  assert.equal(env.TWEAKABLE_NODE_EXEC, '/scratch/nodebin/node');
  assert.equal(env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`);
  // A NODE_OPTIONS the caller already sets is kept, after ours.
  const kept = execPathEnv(fakeRuntime(), coreRoot, '/s/node', '--max-old-space-size=4096');
  assert.equal(kept.NODE_OPTIONS, `--require ${JSON.stringify(preload)} --max-old-space-size=4096`);
  // Windows / macOS: execPath already is node.
  assert.deepEqual(execPathEnv(fakeRuntime({ launch: 'direct' }), coreRoot, '/s/node'), {});
  // No preload shipped in that install: nothing (the launch then runs without
  // it).
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'nrt-'));
  assert.deepEqual(execPathEnv(fakeRuntime(), empty, '/s/node'), {});
  fs.rmSync(empty, { recursive: true, force: true });
});

// The real failure (Linux): a loader-launched node's process.execPath is the
// musl LOADER, so a child it forks (vitest's worker pool, ...) runs the loader
// with no program and dies. With execPathEnv the child starts the bundled node
// through the shim and answers.
test('fork() under the loader-launched bundled node: dies without execPathEnv, works with it', (t) => {
  const rt = resolveNodeRuntime(coreRoot);
  if (!rt) return t.skip('no bundled node runtime for this machine/arch');
  if (rt.launch !== 'loader') return t.skip('only a musl-loader launch (Linux) has this problem');
  const inv = nodeInvocation(rt, 'node');
  assert.ok(inv);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrt-fork-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'fork.cjs');
  fs.writeFileSync(
    script,
    `const { fork } = require('node:child_process');
if (process.argv[2] === 'child') { process.send('child-ok', () => process.exit(0)); }
else {
  const c = fork(__filename, ['child'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let got = '';
  c.on('message', (m) => { got = m; });
  c.on('exit', (code) => { console.log(got || 'no-message exit ' + code); });
}
`,
  );
  const run = (extra: Record<string, string>) =>
    spawnSync(inv.file, [...inv.prefixArgs, script], {
      env: { PATH: process.env.PATH ?? '', ...inv.env, ...extra },
      encoding: 'utf8',
      timeout: 30_000,
    }).stdout.trim();
  assert.match(run({}), /^no-message exit /, 'the bare loader cannot start the child');
  const shim = writeNodeShim(rt, path.join(dir, 'nodebin'));
  assert.equal(run(execPathEnv(rt, coreRoot, shim)), 'child-ok');
});
