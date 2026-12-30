// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The airgapped build's install decision (app-build.ts). The dist tree's
// node_modules is the ONLY code that runs UNCONFINED at build time (vite.config
// / svelte.config / postinstall), so how deps are installed is
// security-critical. `npm ci` is STRICT + fail-closed (installs exactly the
// reviewed, integrity-pinned lockfile; errors on a package.json/lockfile
// mismatch); `npm install` reconciles - it resolves versions from ranges AT
// BUILD TIME, so a package.json dep change whose lockfile was never
// updated/reviewed would install unreviewed code. These pin the selection: use
// `npm ci` whenever a lockfile is present, and only bootstrap with `npm
// install` when there is none. (The actual npm run needs the node runtime +
// network - covered by the end-to-end tests.)
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveNodeRuntime } from '../src/node-runtime.ts';
import {
  npmInstallArgs,
  installFingerprint,
  needsInstall,
  readBuildCommand,
  checkApp,
  runAppTests,
  appTestsOffered,
  appDeclaresCheck,
  detectNativeInstallFailure,
  explainNativeInstallFailure,
  findOnPath,
  probeBuildTools,
} from '../src/app-build.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('checkApp degrades gracefully (ran:false, never throws) when the runtime/deps are absent', async (t) => {
  const dir = tmpDir(t);
  // No bundled node under installDir + no node_modules in appDir: checkApp must
  // NOT throw and must report ran:false so the Cleanup flow quietly falls back
  // to a plain tidy pass. (The happy path - actually running `npm run
  // check`/`lint` - needs the node runtime and is covered by the end-to-end
  // tests, like the note at the top of this file.)
  const res = await checkApp({ dir, installDir: dir, scratchDir: dir });
  // installDir has no bundled node -> resolveNodeRuntime is null -> ran:false
  // with the 'no-runtime' reason.
  assert.deepEqual(res, { ran: false, ok: true, output: '', reason: 'no-runtime' });
});

test('"Run tests" is offered on dev launches only (a packaged core hides it and refuses it)', () => {
  assert.equal(appTestsOffered({ packaged: false }), true);
  assert.equal(appTestsOffered({ packaged: true }), false);
});

test('runAppTests reports no-script when the app declares no "test" script (nothing is run)', async (t) => {
  const coreRoot = path.resolve(import.meta.dirname, '..');
  if (!resolveNodeRuntime(coreRoot)) return t.skip('no bundled node runtime for this machine/arch');
  const dir = tmpDir(t);
  // Deps present, but only a build script: the button then says the app has no
  // unit tests yet.
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'x' } }));
  const res = await runAppTests({ dir, installDir: coreRoot, scratchDir: dir });
  assert.deepEqual(res, { ran: false, ok: true, output: '', reason: 'no-script' });
});

test('runAppTests degrades gracefully (ran:false, never throws) when the runtime/deps are absent', async (t) => {
  const dir = tmpDir(t);
  // Peer of checkApp: no bundled node under installDir + no node_modules in
  // appDir, so the "Run tests" flow must NOT throw and must report ran:false
  // (the button then shows "no tests to run" rather than a spurious failure).
  // The happy path - actually running `npm test` - needs the node runtime and
  // is covered by the end-to-end tests, like the note at the top of this file.
  const res = await runAppTests({ dir, installDir: dir, scratchDir: dir });
  // installDir has no bundled node -> resolveNodeRuntime is null -> ran:false
  // with the 'no-runtime' reason.
  assert.deepEqual(res, { ran: false, ok: true, output: '', reason: 'no-runtime' });
});

test('appDeclaresCheck is true with a check OR lint script, false with neither', (t) => {
  const dir = tmpDir(t);
  const write = (scripts: Record<string, string>) =>
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }), 'utf8');
  write({ check: 'svelte-check' });
  assert.equal(appDeclaresCheck(dir), true, 'a check script counts');
  write({ lint: 'eslint .' });
  assert.equal(appDeclaresCheck(dir), true, 'a lint script counts');
  write({ build: 'vite build' });
  assert.equal(appDeclaresCheck(dir), false, 'neither check nor lint -> not checkable');
});

test('npmInstallArgs uses strict `npm ci` when a lockfile is present, `npm install` only to bootstrap', () => {
  assert.deepEqual(npmInstallArgs(true), ['ci', '--no-audit', '--no-fund']);
  assert.deepEqual(npmInstallArgs(false), ['install', '--no-audit', '--no-fund']);
});

test('needsInstall triggers on a missing node_modules, and on a package.json OR lockfile change', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}');

  // No node_modules yet -> must install.
  assert.equal(needsInstall(dir), true, 'missing node_modules needs an install');

  // Simulate a completed install: node_modules with npm's marker, newer than
  // the inputs.
  const nm = path.join(dir, 'node_modules');
  fs.mkdirSync(nm);
  const marker = path.join(nm, '.package-lock.json');
  fs.writeFileSync(marker, '{}');
  const future = Date.now() / 1000 + 100; // marker strictly newer than package.json/lockfile
  fs.utimesSync(marker, future, future);
  assert.equal(needsInstall(dir), false, 'a fresh install with an up-to-date marker needs nothing');

  // A LOCKFILE change (agent updated deps) must re-trigger install even if
  // package.json did not move
  // - needsInstall checks the lockfile mtime, since the install is
  //   lockfile-driven.
  const later = future + 100;
  fs.utimesSync(path.join(dir, 'package-lock.json'), later, later);
  assert.equal(needsInstall(dir), true, 'a newer lockfile needs a reinstall');
});

test('needsInstall: with a recorded fingerprint, a version-only bump reinstalls nothing - any other change does', (t) => {
  const dir = tmpDir(t);
  const pkg = (version: string, deps: Record<string, string> = { a: '1.0.0' }): string =>
    JSON.stringify({ name: 'x', version, dependencies: deps, scripts: { build: 'b' } });
  const lock = (version: string, a = '1.0.0'): string =>
    JSON.stringify({
      name: 'x',
      version,
      lockfileVersion: 3,
      packages: { '': { name: 'x', version }, 'node_modules/a': { version: a } },
    });
  fs.writeFileSync(path.join(dir, 'package.json'), pkg('1.0.0'));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), lock('1.0.0'));
  // A completed install that recorded its fingerprint (buildAppServer does it
  // after a successful install). npm's own marker is OLDER than the inputs on
  // purpose: the fingerprint decides, not the dates.
  const nm = path.join(dir, 'node_modules');
  fs.mkdirSync(nm);
  const marker = path.join(nm, '.package-lock.json');
  fs.writeFileSync(marker, '{}');
  fs.utimesSync(marker, 1000, 1000);
  fs.writeFileSync(path.join(nm, '.tweakable-install-fingerprint'), installFingerprint(dir)!);
  assert.equal(needsInstall(dir), false, 'the fingerprint matches');

  // The app's version, in package.json and the lockfile (its two places).
  fs.writeFileSync(path.join(dir, 'package.json'), pkg('1.0.1'));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), lock('1.0.1'));
  assert.equal(needsInstall(dir), false, 'a version-only bump needs no reinstall');

  // A dependency's version in the lockfile.
  fs.writeFileSync(path.join(dir, 'package-lock.json'), lock('1.0.1', '1.0.2'));
  assert.equal(needsInstall(dir), true, 'a changed lockfile entry needs a reinstall');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), lock('1.0.1'));

  // A new dependency in package.json.
  fs.writeFileSync(path.join(dir, 'package.json'), pkg('1.0.1', { a: '1.0.0', b: '2.0.0' }));
  assert.equal(needsInstall(dir), true, 'a new dependency needs a reinstall');

  // An install script (npm ci runs it).
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'x',
      version: '1.0.1',
      dependencies: { a: '1.0.0' },
      scripts: { build: 'b', postinstall: 'p' },
    }),
  );
  assert.equal(needsInstall(dir), true, 'a changed script needs a reinstall');

  // Not JSON: its text counts (npm ci then fails closed on it).
  fs.writeFileSync(path.join(dir, 'package.json'), '{ broken');
  assert.equal(needsInstall(dir), true, 'an unreadable package.json needs a reinstall');
});

/**
 * The framework-neutral build seam (the core / app contract): the core runs the
 * app's OWN declared build.command instead of a hardcoded svelte-kit + vite.
 * readBuildCommand is how it reads that declaration from the app's manifest.
 */
function writeManifest(dir: string, obj: unknown): void {
  fs.writeFileSync(path.join(dir, 'tweakable.json'), JSON.stringify(obj));
}

test('readBuildCommand splits a declared build command into argv', (t) => {
  const dir = tmpDir(t);
  writeManifest(dir, { build: { command: 'npm run build' } });
  assert.deepEqual(readBuildCommand(dir), ['npm', 'run', 'build']);
});

test('readBuildCommand collapses surrounding + repeated whitespace', (t) => {
  const dir = tmpDir(t);
  writeManifest(dir, { build: { command: '  npm   run   build  ' } });
  assert.deepEqual(readBuildCommand(dir), ['npm', 'run', 'build']);
});

test('readBuildCommand returns null when the app declares no build command', (t) => {
  const dir = tmpDir(t);
  // No manifest at all.
  assert.equal(readBuildCommand(dir), null, 'missing manifest');
  // Manifest present but without a build.command.
  writeManifest(dir, { id: 'app.tweakable.starter', server: { entry: 'build/index.js' } });
  assert.equal(readBuildCommand(dir), null, 'no build.command');
  // A non-string / empty command is ignored (never run).
  writeManifest(dir, { build: { command: '' } });
  assert.equal(readBuildCommand(dir), null, 'empty command');
  writeManifest(dir, { build: { command: 42 } });
  assert.equal(readBuildCommand(dir), null, 'non-string command');
});

test('readBuildCommand returns null on a malformed manifest rather than throwing', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'tweakable.json'), '{ not json');
  assert.equal(readBuildCommand(dir), null);
});

// --- The native-dependency pre-flight message (the last fallback for a native
//     dependency): when `npm ci` fails because a user-added package compiles at
//     install (node-gyp), the core must recognize it, probe the machine, and
//     explain - not print a lockfile hint.

function writeNativePkg(nodeModules: string, name: string, withInstallScript = true): void {
  const dir = path.join(nodeModules, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'binding.gyp'), '{ "targets": [] }');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      scripts: withInstallScript ? { install: 'node-gyp rebuild' } : {},
    }),
  );
}

test('detectNativeInstallFailure returns null for an ordinary npm failure (lockfile mismatch)', (t) => {
  const dir = tmpDir(t);
  const out = [
    'npm error code EUSAGE',
    'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.',
  ].join('\n');
  assert.equal(detectNativeInstallFailure(dir, out), null);
});

test('detectNativeInstallFailure attributes a node-gyp failure to the package from the gyp/npm cwd lines', (t) => {
  const dir = tmpDir(t);
  const nm = path.join(dir, 'node_modules');
  writeNativePkg(nm, 'bcrypt');
  // a binding.gyp but NO install script -> not compiled at install
  writeNativePkg(nm, 'esbuild', false);
  const out = [
    'npm error code 1',
    `npm error path ${path.join(nm, 'bcrypt')}`,
    'npm error command failed',
    'npm error command sh -c node-gyp rebuild',
    'npm error gyp ERR! find Python',
    'npm error gyp ERR! stack Error: Could not find any Python installation to use',
    `npm error gyp ERR! cwd ${path.join(nm, 'bcrypt')}`,
    'npm error gyp ERR! node -v v22.23.2',
  ].join('\n');
  assert.deepEqual(detectNativeInstallFailure(dir, out), ['bcrypt']);
});

test('detectNativeInstallFailure falls back to the on-disk tree scan (incl. scoped packages) when npm named nothing', (t) => {
  const dir = tmpDir(t);
  const nm = path.join(dir, 'node_modules');
  writeNativePkg(nm, '@scope/native-thing');
  writeNativePkg(nm, 'zlib-sync');
  // a prebuilt-shipping package with an install script but no binding.gyp is
  // NOT flagged
  fs.mkdirSync(path.join(nm, 'esbuild'), { recursive: true });
  fs.writeFileSync(
    path.join(nm, 'esbuild', 'package.json'),
    JSON.stringify({ name: 'esbuild', scripts: { postinstall: 'node install.js' } }),
  );
  const out = 'npm error gyp ERR! build error\nnpm error gyp ERR! stack Error: not found: make';
  assert.deepEqual(detectNativeInstallFailure(dir, out), ['@scope/native-thing', 'zlib-sync']);
});

test('detectNativeInstallFailure survives a missing node_modules (npm failed before extracting)', (t) => {
  const dir = tmpDir(t);
  assert.deepEqual(detectNativeInstallFailure(dir, 'gyp ERR! configure error'), []);
});

test('detectNativeInstallFailure names a file:/in-place package built OUTSIDE node_modules (via its package.json)', (t) => {
  // A `file:` (or linked) dependency compiles in its OWN source dir, not under
  // node_modules, so node-gyp's `cwd` line carries no package name. The name
  // must be recovered from that dir's package.json - otherwise a
  // #error-at-compile failure is attributed to nobody and the panel falls back
  // to the generic "A dependency ..." wording.
  const dir = tmpDir(t);
  const pkgDir = path.join(dir, 'linked-native'); // outside node_modules on purpose
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'broken-native-fixture', version: '1.0.0' }),
  );
  const out = [
    'npm error code 1',
    `npm error path ${pkgDir}`,
    'npm error command sh -c node-gyp rebuild',
    'npm error ../src/fail.cc:1:2: error: "intentional compile failure"',
    'npm error gyp ERR! build error',
    `npm error gyp ERR! cwd ${pkgDir}`,
    'npm error gyp ERR! not ok',
  ].join('\n');
  assert.deepEqual(detectNativeInstallFailure(dir, out), ['broken-native-fixture']);
});

test('findOnPath / probeBuildTools find executables in an injected PATH and report absence', async (t) => {
  const bin = tmpDir(t);
  fs.writeFileSync(path.join(bin, 'cc'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'python3.exe'), '', { mode: 0o755 });
  const empty = tmpDir(t);
  const pathEnv = [empty, bin].join(path.delimiter);

  assert.equal(findOnPath(['gcc', 'cc'], pathEnv), path.join(bin, 'cc'));
  assert.equal(findOnPath(['clang'], pathEnv), null);
  assert.equal(findOnPath(['cc'], undefined), null, 'no PATH at all -> nothing found');

  const posix = await probeBuildTools({ pathEnv, platform: 'linux' });
  assert.deepEqual(posix, { compiler: path.join(bin, 'cc'), python: null });

  // Windows: cl.exe absent on PATH -> vswhere (injected) decides the compiler;
  // python via *.exe names.
  const win = await probeBuildTools({
    pathEnv,
    platform: 'win32',
    vswhere: () => Promise.resolve('C:\\BuildTools'),
  });
  assert.deepEqual(win, { compiler: 'C:\\BuildTools', python: path.join(bin, 'python3.exe') });
  const winNone = await probeBuildTools({
    pathEnv: empty,
    platform: 'win32',
    vswhere: () => Promise.resolve(null),
  });
  assert.deepEqual(winNone, { compiler: null, python: null });
});

test('explainNativeInstallFailure names the packages, reports the probe, and gives per-OS options', () => {
  const linux = explainNativeInstallFailure(en, {
    packages: ['bcrypt'],
    platform: 'linux',
    compiler: '/usr/bin/cc',
    python: null,
  });
  assert.match(linux, /The package "bcrypt" needs to be compiled on this machine \(node-gyp\)/);
  assert.match(linux, /C compiler found \(\/usr\/bin\/cc\); Python not found/);
  assert.match(linux, /pure-JavaScript/);
  assert.match(linux, /musl-linked/, 'Linux must explain the musl caveat');
  assert.match(
    linux,
    /system compiler is never used/,
    'the host compiler is never consulted on Linux',
  );
  assert.doesNotMatch(
    linux,
    /would NOT help|cannot load/,
    'never claim a glibc addon cannot load: it DOES load (by accident) in the musl node',
  );
  assert.doesNotMatch(linux, /lockfile|out of sync/, 'never the misleading lockfile hint');

  // The bundled musl toolchain (the Linux path) compiled it -> a real build
  // error; the host probe is never mentioned (it is irrelevant: nothing from
  // the machine is used).
  const bundled = explainNativeInstallFailure(en, {
    packages: ['unix-dgram'],
    platform: 'linux',
    compiler: '/usr/bin/cc',
    python: '/usr/bin/python3',
    toolchain: 'bundled',
  });
  assert.match(bundled, /The package "unix-dgram" needs to be compiled on this machine/);
  assert.match(bundled, /bundled musl toolchain \(zig \+ Python \+ make/);
  assert.match(bundled, /build error in the package's C\/C\+\+ code/);
  assert.match(bundled, /ask the assistant to read the compiler output and fix the build/);
  assert.doesNotMatch(bundled, /On this machine: C compiler/, 'the host probe is not shown');
  assert.doesNotMatch(
    bundled,
    /[Ii]nstall(ing)? a C/,
    'never tells a Linux user to install a compiler',
  );

  const missing = explainNativeInstallFailure(en, {
    packages: ['unix-dgram'],
    platform: 'linux',
    compiler: null,
    python: null,
    toolchain: 'missing',
  });
  assert.match(missing, /no bundled build toolchain extracted/);
  assert.match(missing, /native\/toolchain\/BUILD\.md/);
  assert.match(missing, /system compiler is never used/);

  // The NEEDED guard: the install succeeded but an addon is linked against
  // glibc -> refused.
  const glibc = explainNativeInstallFailure(en, {
    packages: ['@scope/pkg'],
    platform: 'linux',
    compiler: null,
    python: null,
    toolchain: 'bundled',
    glibcLinked: [
      {
        package: '@scope/pkg',
        file: '@scope/pkg/prebuilds/linux-x64/node.napi.node',
        sonames: ['libc.so.6'],
      },
    ],
  });
  assert.match(
    glibc,
    /The install succeeded, but it left native addon linked against the system C library \(glibc\)/,
  );
  assert.match(
    glibc,
    /"@scope\/pkg" \(@scope\/pkg\/prebuilds\/linux-x64\/node\.napi\.node: libc\.so\.6\)/,
  );
  assert.match(glibc, /was not applied/);
  assert.match(glibc, /musl prebuilds/);

  const win = explainNativeInstallFailure(en, {
    packages: ['bcrypt', 'sharp'],
    platform: 'win32',
    compiler: null,
    python: null,
  });
  assert.match(win, /The packages "bcrypt", "sharp" need to be compiled/);
  assert.match(win, /Visual Studio Build Tools/);
  assert.match(win, /Python 3/);

  const mac = explainNativeInstallFailure(en, {
    packages: [],
    platform: 'darwin',
    compiler: null,
    python: '/usr/bin/python3',
  });
  assert.match(mac, /A dependency needs to be compiled/);
  assert.match(mac, /xcode-select --install/);

  // In the user's language (the recovery dialog shows it): the packages in
  // that language's quotes and list.
  const ja = explainNativeInstallFailure(translator('ja'), {
    packages: ['bcrypt', 'sharp'],
    platform: 'win32',
    compiler: null,
    python: null,
  });
  assert.match(
    ja,
    /^パッケージ「bcrypt」、「sharp」はこのコンピューターでのコンパイル（node-gyp）が必要ですが、/,
  );
  assert.match(ja, /Cコンパイラー：なし、Python：なし/);
  assert.match(ja, /Visual Studio Build Tools/);
});
