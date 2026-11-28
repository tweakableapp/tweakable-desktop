// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Static CONTRACT test: the source-only Kit-submission build path must stay
// self-consistent, so a source submission (native/ binaries stripped, then
// reconstruct-native-linux.sh rebuilds them) can still produce the on-device
// native-addon toolchain that build-linux-kit.mjs's assertToolchainComplete
// requires. Without it, the submission drop-regex can strip a piece (the
// zig/CPython/make tarballs, the node headers) that reconstruct-native-linux.sh
// does NOT regenerate, so build-core.mjs has nothing to extract and the kit
// build fails. These checks are STATIC (no network, no build): they cross-check
// the three files + the committed SHA256SUMS so the pieces can never drift
// apart. See native/toolchain/BUILD.md.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => fs.readFileSync(path.join(CORE, rel), 'utf8');

const recon = read('tools/kit-packaging/reconstruct-native-linux.sh');
const buildCore = read('build-core.mjs');
const buildKit = read('tools/kit-packaging/build-linux-kit.mjs');

/**
 * Parse a `NAME=value` (or `NAME=<64-hex>`) from the reconstruction shell
 * script.
 */
function shVar(name: string): string {
  const m = new RegExp(`^\\s*${name}=([^\\s#]+)`, 'm').exec(recon);
  assert.ok(m, `reconstruct-native-linux.sh must define ${name}`);
  return m![1];
}

/**
 * The two per-arch occurrences of a SHA var (x86_64 case block first, aarch64
 * second).
 */
function shArchShas(name: string): { x86_64: string; aarch64: string } {
  const all = [...recon.matchAll(new RegExp(`${name}=([0-9a-f]{64})`, 'g'))].map((m) => m[1]);
  assert.equal(all.length, 2, `${name} must appear once per arch (x86_64 then aarch64)`);
  return { x86_64: all[0], aarch64: all[1] };
}

function parseSums(rel: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of read(rel).split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m) map.set(m[2], m[1]);
  }
  return map;
}

/**
 * The tarball names build-core.mjs pins (what it verifies + extracts).
 */
const buildCoreZig = [...buildCore.matchAll(/zig:\s*'([^']+)'/g)].map((m) => m[1]);
const buildCorePython = [...buildCore.matchAll(/python:\s*'([^']+)'/g)].map((m) => m[1]);
const buildCoreHeaders = /const NODE_HEADERS = '([^']+)'/.exec(buildCore)?.[1];

/**
 * The names the reconstruction script assembles from its pinned versions.
 */
const ZIG_VER = shVar('ZIG_VER');
const PYTHON_VER = shVar('PYTHON_VER');
const PYTHON_REL = shVar('PYTHON_REL');
const NODE_VER = shVar('NODE_VER');
const zigName = (ma: string) => `zig-${ma}-linux-${ZIG_VER}.tar.xz`;
const pythonName = (ma: string) =>
  `cpython-${PYTHON_VER}+${PYTHON_REL}-${ma}-unknown-linux-musl-install_only_stripped.tar.gz`;
const headersName = `node-v${NODE_VER}-headers.tar.gz`;

test('reconstruction produces exactly the toolchain filenames build-core.mjs pins', () => {
  assert.deepEqual(buildCoreZig, [zigName('x86_64'), zigName('aarch64')], 'zig tarball names');
  assert.deepEqual(
    buildCorePython,
    [pythonName('x86_64'), pythonName('aarch64')],
    'CPython tarball names',
  );
  assert.equal(buildCoreHeaders, headersName, 'node headers tarball name');
});

test('reconstruction SHA pins match the committed SHA256SUMS build-core verifies against', () => {
  const toolchainSums = parseSums('native/toolchain/SHA256SUMS');
  const nodeSums = parseSums('native/node/SHA256SUMS');
  const zigSha = shArchShas('ZIG_SHA');
  const pySha = shArchShas('PYTHON_SHA');
  const headersSha = shVar('NODE_HEADERS_SHA');

  assert.equal(toolchainSums.get(zigName('x86_64')), zigSha.x86_64, 'zig x86_64 sha');
  assert.equal(toolchainSums.get(zigName('aarch64')), zigSha.aarch64, 'zig aarch64 sha');
  assert.equal(toolchainSums.get(pythonName('x86_64')), pySha.x86_64, 'cpython x86_64 sha');
  assert.equal(toolchainSums.get(pythonName('aarch64')), pySha.aarch64, 'cpython aarch64 sha');
  assert.equal(nodeSums.get(headersName), headersSha, 'node headers sha');
});

test('reconstruction runs every toolchain step, covering all four guard-required pieces', () => {
  // The guard's required set (build-linux-kit.mjs assertToolchainComplete). If
  // a new piece is added there, this fails until the reconstruction below is
  // extended to produce it - exactly the drift we are guarding against.
  const guardKeys = (() => {
    const block = /const required = \{([\s\S]*?)\n {2}\};/.exec(buildKit);
    assert.ok(block, 'assertToolchainComplete must define a `required` object');
    return [...block![1].matchAll(/^\s*(?:'([^']+)'|([a-z_]+)):/gm)].map((m) => m[1] ?? m[2]);
  })();
  assert.deepEqual(
    [...guardKeys].sort(),
    ['make', 'node headers (common.gypi)', 'python', 'zig'],
    'the guard requires exactly zig + python + make + node headers',
  );

  // Each required piece is produced by a reconstruction step that is actually
  // CALLED (not just defined).
  const called = (fn: string) => new RegExp(`^${fn}\\s*$`, 'm').test(recon);
  assert.ok(called('build_toolchain_zig'), 'zig tarball placement is called');
  assert.ok(called('build_toolchain_python'), 'CPython fetch is called');
  assert.ok(called('build_toolchain_make'), 'static make build is called');
  assert.ok(called('build_node_headers'), 'node headers fetch is called');

  // ...and each writes into the tree build-core.mjs / the guard read from.
  assert.match(recon, /cp "\$ZIG_TAR" "\$NATIVE\/toolchain\//, 'zig placed under native/toolchain');
  assert.match(
    recon,
    /"\$NATIVE\/toolchain\/\$PYTHON_TARBALL"/,
    'CPython placed under native/toolchain',
  );
  assert.match(
    recon,
    /"\$NATIVE\/toolchain\/make\/linux-\$DA\/make"/,
    'make placed under toolchain/make',
  );
  assert.match(
    recon,
    /"\$NATIVE\/node\/\$NODE_HEADERS_TARBALL"/,
    'headers placed under native/node',
  );
});

test('reconstruction refreshes the SHA256SUMS build-core.mjs verifies before extracting', () => {
  assert.match(recon, /refresh_sum "\$NATIVE\/toolchain" "\$ZIG_TARBALL"/, 'zig sum refreshed');
  assert.match(
    recon,
    /refresh_sum "\$NATIVE\/toolchain" "\$PYTHON_TARBALL"/,
    'cpython sum refreshed',
  );
  assert.match(
    recon,
    /refresh_sum "\$NATIVE\/node" "\$NODE_HEADERS_TARBALL"/,
    'headers sum refreshed',
  );
});
