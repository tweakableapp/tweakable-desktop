// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The bundled musl build toolchain (build-toolchain.ts) - what compiles a
// native dependency on Linux when it has no usable prebuilt binary. Pure fs:
// the resolver against a fake install tree, and the shims + env the Apply build
// carries. The real compile (zig building an addon against the bundled headers)
// is exercised by the end-to-end tests, not here.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  toolchainTarget,
  missingToolchainPieces,
  resolveBuildToolchain,
  writeToolchainShims,
  MISSING_TOOLCHAIN_MESSAGE,
} from '../src/build-toolchain.ts';
import type { NodeRuntime } from '../src/node-runtime.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-toolchain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Lay out a complete fake install dir: every file the resolver checks for.
 */
function fakeInstall(installDir: string, archDir: string): void {
  const tc = path.join(installDir, 'native', 'toolchain');
  for (const f of [
    path.join(tc, archDir, 'zig', 'zig'),
    path.join(tc, archDir, 'python', 'bin', 'python3'),
    path.join(tc, 'make', archDir, 'make'),
    path.join(installDir, 'native', 'node', 'headers', 'include', 'node', 'common.gypi'),
  ]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
  }
}

const runtime: NodeRuntime = {
  dir: '/core/native/node/linux-x86_64',
  binDir: '/core/native/node/linux-x86_64/bin',
  launch: 'loader',
  loader: '/core/native/node/linux-x86_64/bin/ld-musl-x86_64.so.1',
  node: '/core/native/node/linux-x86_64/bin/node',
  opensslConf: '/core/native/node/linux-x86_64/bin/openssl.cnf',
};

test('toolchainTarget: Linux x64/arm64 map to musl triples; everything else is null', () => {
  assert.deepEqual(toolchainTarget('linux', 'x64'), {
    dir: 'linux-x86_64',
    zigTarget: 'x86_64-linux-musl',
  });
  assert.deepEqual(toolchainTarget('linux', 'arm64'), {
    dir: 'linux-arm64',
    zigTarget: 'aarch64-linux-musl',
  });
  assert.equal(toolchainTarget('linux', 'ia32'), null);
  assert.equal(toolchainTarget('win32', 'x64'), null, 'Windows uses the host toolchain (rung 3)');
  assert.equal(toolchainTarget('darwin', 'arm64'), null, 'macOS uses the host toolchain (rung 3)');
});

test('resolveBuildToolchain: complete tree resolves; any missing piece -> null', (t) => {
  const installDir = tmpDir(t);
  fakeInstall(installDir, 'linux-x86_64');
  const tc = resolveBuildToolchain(installDir, 'linux', 'x64');
  assert.ok(tc);
  assert.equal(tc.zig, path.join(installDir, 'native', 'toolchain', 'linux-x86_64', 'zig', 'zig'));
  assert.equal(tc.zigTarget, 'x86_64-linux-musl');
  assert.equal(
    tc.python,
    path.join(installDir, 'native', 'toolchain', 'linux-x86_64', 'python', 'bin', 'python3'),
  );
  assert.equal(
    tc.make,
    path.join(installDir, 'native', 'toolchain', 'make', 'linux-x86_64', 'make'),
  );
  assert.equal(tc.nodeHeadersDir, path.join(installDir, 'native', 'node', 'headers'));

  // The arm64 tree is not laid out -> null (not the x86_64 one by accident).
  assert.equal(resolveBuildToolchain(installDir, 'linux', 'arm64'), null);
  assert.equal(resolveBuildToolchain(installDir, 'win32', 'x64'), null);

  // Headers gone (a node bump without the matching headers) -> null: node-gyp
  // must never fall back to downloading them.
  fs.rmSync(path.join(installDir, 'native', 'node', 'headers'), { recursive: true });
  assert.equal(resolveBuildToolchain(installDir, 'linux', 'x64'), null);
});

test('missingToolchainPieces: names exactly the absent pieces (absolute paths), empty when complete', (t) => {
  const installDir = tmpDir(t);
  fakeInstall(installDir, 'linux-x86_64');
  assert.deepEqual(missingToolchainPieces(installDir, 'linux', 'x64'), []);
  // Off Linux x64/arm64 the reason is the platform, not a path.
  assert.deepEqual(missingToolchainPieces(installDir, 'win32', 'x64'), [
    'no bundled toolchain for win32/x64 (Linux x64/arm64 only)',
  ]);
  // Drop make + the headers: both are named, nothing else.
  fs.rmSync(path.join(installDir, 'native', 'toolchain', 'make'), { recursive: true });
  fs.rmSync(path.join(installDir, 'native', 'node', 'headers'), { recursive: true });
  assert.deepEqual(missingToolchainPieces(installDir, 'linux', 'x64'), [
    path.join(installDir, 'native', 'toolchain', 'make', 'linux-x86_64', 'make'),
    path.join(installDir, 'native', 'node', 'headers', 'include', 'node', 'common.gypi'),
  ]);
  assert.equal(resolveBuildToolchain(installDir, 'linux', 'x64'), null);
});

test(
  'writeToolchainShims: every compiler name -> zig, python through the musl loader, env set',
  {
    // The shims are Linux shell scripts over real host paths (the musl build
    // toolchain is Linux-only).
    skip: process.platform === 'win32' && 'the musl build-toolchain shims are Linux-only',
  },
  (t) => {
    const installDir = tmpDir(t);
    fakeInstall(installDir, 'linux-x86_64');
    const tc = resolveBuildToolchain(installDir, 'linux', 'x64');
    assert.ok(tc);
    const shimDir = path.join(tmpDir(t), 'nodebin');
    const cacheDir = path.join(tmpDir(t), 'cache');
    const env = writeToolchainShims({
      toolchain: tc,
      runtime,
      shimDir,
      cacheDir,
      platform: 'linux',
    });

    const read = (n: string) => fs.readFileSync(path.join(shimDir, n), 'utf8');
    const exec = (n: string) => (fs.statSync(path.join(shimDir, n)).mode & 0o111) !== 0;
    for (const n of ['cc', 'gcc', 'clang']) {
      assert.match(read(n), /exec ".*zig\/zig" cc -target x86_64-linux-musl "\$@"/, n);
      assert.ok(exec(n), `${n} executable`);
    }
    for (const n of ['c++', 'g++', 'clang++'])
      assert.match(read(n), /exec ".*zig\/zig" c\+\+ -target x86_64-linux-musl "\$@"/, n);
    assert.match(read('ar'), /zig" ar "\$@"/);
    assert.match(read('make'), /exec ".*make\/linux-x86_64\/make" "\$@"/);
    // python-build-standalone's musl CPython runs THROUGH the bundled loader,
    // like node.
    const py = read('python3');
    assert.match(
      py,
      /exec ".*ld-musl-x86_64\.so\.1" --library-path ".*linux-x86_64\/bin" ".*python\/bin\/python3" "\$@"/,
    );
    assert.equal(read('python'), py);

    assert.equal(env.CC, path.join(shimDir, 'cc'));
    assert.equal(env.CXX, path.join(shimDir, 'c++'));
    assert.equal(env.AR, path.join(shimDir, 'ar'));
    assert.equal(env.MAKE, path.join(shimDir, 'make'));
    assert.equal(env.PYTHON, path.join(shimDir, 'python3'));
    assert.equal(env.npm_config_python, env.PYTHON);
    // sys.executable must be the shim (node-gyp runs whatever Python reports
    // there).
    assert.equal(env.PYTHONPATH, path.join(shimDir, 'python-site'));
    assert.equal(env.PYTHONNOUSERSITE, '1');
    const site = fs.readFileSync(path.join(shimDir, 'python-site', 'sitecustomize.py'), 'utf8');
    assert.ok(site.includes(`sys.executable = ${JSON.stringify(env.PYTHON)}`), site);
    assert.equal(
      env.npm_config_nodedir,
      tc.nodeHeadersDir,
      'node-gyp compiles against the bundled headers',
    );
    assert.equal(env.ZIG_GLOBAL_CACHE_DIR, path.join(cacheDir, 'zig-global'));
    assert.equal(env.ZIG_LOCAL_CACHE_DIR, path.join(cacheDir, 'zig-local'));
    assert.ok(fs.existsSync(cacheDir), 'the cache dir is created');
  },
);

test('writeToolchainShims: no toolchain -> compiler shims fail with the explanation, never the host cc', (t) => {
  const shimDir = path.join(tmpDir(t), 'nodebin');
  const env = writeToolchainShims({
    toolchain: null,
    runtime,
    shimDir,
    cacheDir: path.join(tmpDir(t), 'cache'),
    platform: 'linux',
  });
  for (const n of ['cc', 'gcc', 'clang', 'c++', 'g++', 'clang++']) {
    const body = fs.readFileSync(path.join(shimDir, n), 'utf8');
    assert.match(body, /^#!\/bin\/sh\n/, n);
    assert.match(body, /exit 1\n$/, `${n} fails`);
    assert.ok(body.includes('never used'), `${n} explains`);
    assert.doesNotMatch(body, /exec /, `${n} execs nothing`);
  }
  assert.equal(env.CC, path.join(shimDir, 'cc'));
  assert.equal(env.CXX, path.join(shimDir, 'c++'));
  assert.equal(env.npm_config_nodedir, undefined);
  assert.ok(!fs.existsSync(path.join(shimDir, 'python3')), 'no python shim without a toolchain');
  assert.match(MISSING_TOOLCHAIN_MESSAGE, /musl-linked/);
});

test('writeToolchainShims: Windows/macOS write nothing and return {}', (t) => {
  for (const platform of ['win32', 'darwin'] as const) {
    const shimDir = path.join(tmpDir(t), 'nodebin');
    const env = writeToolchainShims({
      toolchain: null,
      runtime,
      shimDir,
      cacheDir: path.join(tmpDir(t), 'cache'),
      platform,
    });
    assert.deepEqual(env, {});
    assert.ok(!fs.existsSync(path.join(shimDir, 'cc')), `${platform}: no cc shim`);
  }
});
