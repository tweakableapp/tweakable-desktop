// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The macOS side of the throwaway app copy (app-repro.ts): the clone of the app
// bundle the copy runs from (macReproBundle), its cage scope + profile
// (reproCageScope / macReproCage / macProfile's macGui, localUnix and
// listenTcpPorts), the caged work-tree reader, and the controller's pinned
// backend port. The bundle tests run everywhere (the system tools are
// injected); the ones that build a real profile need /usr/bin/sandbox-exec, so
// they run on a Mac only.
//==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  macBundleRoot,
  macReproBundle,
  macReproCage,
  REPRO_BUNDLE_DIR,
  reproCageScope,
  reproReaderLaunch,
} from '../src/app-repro';
import { macProfile } from '../src/sandbox';
import type { ContainmentScope } from '../src/containment';
import { SYMLINK_TEST } from './helpers.ts';

const MAC = process.platform === 'darwin';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tw-repro-mac-'));
}

/**
 * A stand-in app bundle: an "executable", an Info.plist, a framework with a
 * relative symlink (so the tests that build one need SYMLINK_TEST: skipped
 * where the OS user cannot make a symlink).
 */
function fakeBundle(root: string, name = 'Electron.app'): { app: string; exe: string } {
  const app = path.join(root, name);
  const macos = path.join(app, 'Contents', 'MacOS');
  const fw = path.join(app, 'Contents', 'Frameworks', 'Fw.framework', 'Versions', 'A');
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(fw, { recursive: true });
  fs.writeFileSync(path.join(fw, 'Fw'), 'framework');
  fs.symlinkSync(
    'A',
    path.join(app, 'Contents', 'Frameworks', 'Fw.framework', 'Versions', 'Current'),
  );
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist/>');
  const exe = path.join(macos, 'Electron');
  fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
  return { app, exe };
}

/**
 * The injected system tools: cp copies (a stand-in for the clone), plutil
 * answers the bundle id, every call is recorded.
 */
function tools(sourceId = 'com.example.app'): {
  calls: string[][];
  run: (f: string, a: string[]) => string;
} {
  const calls: string[][] = [];
  return {
    calls,
    run: (file, args) => {
      calls.push([path.basename(file), ...args]);
      if (file === '/bin/cp') {
        fs.cpSync(args[1], args[2], { recursive: true, verbatimSymlinks: true });
      }
      return args[0] === '-extract' ? `${sourceId}\n` : '';
    },
  };
}

test('macBundleRoot: the nearest .app ancestor, the innermost of nested bundles, null outside one', () => {
  assert.equal(macBundleRoot('/Applications/Foo.app/Contents/MacOS/foo'), '/Applications/Foo.app');
  assert.equal(
    macBundleRoot('/x/Outer.app/Contents/Frameworks/Inner.app/Contents/MacOS/inner'),
    '/x/Outer.app/Contents/Frameworks/Inner.app',
  );
  assert.equal(macBundleRoot('/usr/bin/true'), null);
});

test(
  'macReproBundle clones the bundle, marks it background-only with its own id, re-signs it, and keeps it',
  SYMLINK_TEST,
  () => {
    const root = tmp();
    const { app, exe } = fakeBundle(root);
    const reproRoot = path.join(root, 'store', 'repro');
    const t = tools();
    const made = macReproBundle({ exe, reproRoot, coreVersion: '1.0.223', run: t.run });
    const clone = path.join(reproRoot, REPRO_BUNDLE_DIR, 'Electron.app');
    assert.equal(made.file, path.join(clone, 'Contents', 'MacOS', 'Electron'));
    assert.deepEqual(made.preArgs, []);
    assert.equal(made.bundleId, 'com.example.app.repro');
    assert.ok(fs.existsSync(made.file));
    // (Windows keeps no POSIX mode bits.)
    if (process.platform !== 'win32') {
      assert.ok(
        (fs.statSync(made.file).mode & 0o111) !== 0,
        'the executable bit survives the clone',
      );
    }
    // A symlink stays a symlink (never a copied folder), with its relative
    // target.
    const link = path.join(clone, 'Contents', 'Frameworks', 'Fw.framework', 'Versions', 'Current');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.readlinkSync(link), 'A');
    const plist = path.join(clone, 'Contents', 'Info.plist');
    assert.deepEqual(t.calls, [
      ['cp', '-Rc', fs.realpathSync(app), clone],
      ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist],
      ['plutil', '-replace', 'LSBackgroundOnly', '-bool', 'true', plist],
      ['plutil', '-replace', 'CFBundleIdentifier', '-string', 'com.example.app.repro', plist],
      ['codesign', '-s', '-', '-f', clone],
    ]);
    // The source is untouched.
    assert.equal(fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8'), '<plist/>');
    // Same source + core version: reused as is, no tool runs.
    const again = macReproBundle({ exe, reproRoot, coreVersion: '1.0.223', run: t.run });
    assert.deepEqual(again, made);
    assert.equal(t.calls.length, 5);
    // A new core version (or a changed source) remakes it.
    macReproBundle({ exe, reproRoot, coreVersion: '1.0.224', run: t.run });
    assert.equal(t.calls.length, 10);
    fs.utimesSync(exe, new Date(), new Date(Date.now() + 5000));
    macReproBundle({ exe, reproRoot, coreVersion: '1.0.224', run: t.run });
    assert.equal(t.calls.length, 15);
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test(
  'macReproBundle refuses an executable outside a bundle or an unusable bundle id, and leaves nothing behind',
  SYMLINK_TEST,
  () => {
    const root = tmp();
    const bare = path.join(root, 'tweakable');
    fs.writeFileSync(bare, '');
    const reproRoot = path.join(root, 'repro');
    assert.throws(
      () => macReproBundle({ exe: bare, reproRoot, coreVersion: '1', run: () => '' }),
      /app bundle/,
    );
    const { exe } = fakeBundle(root);
    const t = tools('com.example."evil"');
    assert.throws(
      () => macReproBundle({ exe, reproRoot, coreVersion: '1', run: t.run }),
      /identifier/,
    );
    assert.ok(!fs.existsSync(path.join(reproRoot, REPRO_BUNDLE_DIR)));
    // A tool that fails: nothing kept either.
    assert.throws(
      () =>
        macReproBundle({
          exe,
          reproRoot,
          coreVersion: '1',
          run: () => {
            throw new Error('codesign failed');
          },
        }),
      /codesign failed/,
    );
    assert.ok(!fs.existsSync(path.join(reproRoot, REPRO_BUNDLE_DIR)));
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test('reproCageScope (macOS): the whole bundle clone + the core readable, only the instance + its temp + /dev/null writable', () => {
  const s = reproCageScope({
    platform: 'darwin',
    installDir: '/Users/u/dev/core',
    electronDir: '/Users/u/Library/Application Support/x/repro/bundle/Electron.app',
    instanceDir: '/Users/u/Library/Application Support/x/repro/r-1',
    tmpDir: '/tmp/twk-repro-1',
    hosts: ['registry.npmjs.org'],
    isRealDir: () => true,
  });
  assert.equal(s.unconfined, false);
  assert.deepEqual(s.read, [
    '/Users/u/dev/core',
    '/Users/u/Library/Application Support/x/repro/bundle/Electron.app',
    '/Users/u/Library/Application Support/x/repro/r-1',
    '/tmp/twk-repro-1',
  ]);
  assert.deepEqual(s.write, [
    '/Users/u/Library/Application Support/x/repro/r-1',
    '/tmp/twk-repro-1',
    '/dev/null',
  ]);
  assert.equal(s.winProfile, undefined);
  // No Linux system set: the profile carries the macOS floor itself.
  assert.ok(!s.read.includes('/usr') && !s.read.includes('/etc'));
});

const scope: ContainmentScope = {
  level: 'confined',
  unconfined: false,
  read: ['/Users/u/core'],
  write: ['/Users/u/store/repro/r-1', '/tmp/twk-repro-1'],
  hosts: [],
  grants: [],
};

test('macProfile macGui: the measured GUI rules, the rendezvous port of that bundle id only, never LaunchServices', () => {
  const p = macProfile(scope, { denyTcp: true, macGui: { bundleId: 'com.github.Electron.repro' } });
  assert.ok(p.includes('(allow mach-lookup (global-name "com.apple.windowserver.active"))'));
  assert.ok(
    p.includes('(allow iokit-open-user-client (iokit-user-client-class "RootDomainUserClient"))'),
  );
  assert.ok(p.includes('(allow signal (target children))'));
  const rendezvous =
    '(global-name-regex #"^com\\.github\\.Electron\\.repro\\.MachPortRendezvousServer\\.[0-9]+$")';
  assert.ok(p.includes(`(allow mach-register ${rendezvous})`));
  assert.ok(p.includes(`(allow mach-lookup ${rendezvous})`));
  // AppKit's files: the re-allow follows the profile's own deny (last match
  // wins).
  const deny = p.indexOf('(deny file-read* (subpath "/System/Library"))');
  const allow = p.indexOf('(allow file-read* (subpath "/System/Library"))');
  assert.ok(deny >= 0 && allow > deny);
  for (const svc of ['launchservicesd', 'lsd.', 'coreservicesd', 'pasteboard', 'tccd']) {
    assert.ok(!p.includes(svc), `${svc} is never granted`);
  }
  // Without the option none of it is there.
  const plain = macProfile(scope, { denyTcp: true });
  assert.ok(!plain.includes('windowserver') && !plain.includes('RootDomainUserClient'));
  assert.ok(!plain.includes('(allow file-read* (subpath "/System/Library"))'));
  assert.throws(() => macProfile(scope, { macGui: { bundleId: 'com.x"' } }), /bundle id/);
});

test('macProfile localUnix + listenTcpPorts: the tree makes its own sockets there and listens on that port only', () => {
  const p = macProfile(scope, {
    denyTcp: true,
    allowTcpPorts: [4242],
    listenTcpPorts: [45678, 0, 70000],
    localUnix: ['/tmp/twk-repro-1'],
  });
  const deny = p.indexOf('(deny network*)');
  for (const rule of [
    '(allow network-bind network-inbound (local ip "localhost:45678"))',
    '(allow network-outbound (remote ip "localhost:45678"))',
    '(allow network-outbound (remote ip "localhost:4242"))',
    '(allow network-bind network-inbound (local unix-socket (subpath "/tmp/twk-repro-1")))',
    '(allow network-outbound (remote unix-socket (subpath "/tmp/twk-repro-1")))',
  ]) {
    assert.ok(p.includes(rule), rule);
    assert.ok(p.indexOf(rule) > deny, `${rule} after the deny`);
  }
  assert.ok(!p.includes('localhost:0') && !p.includes('localhost:70000'));
  assert.ok(!p.includes('localhost:*'), 'never every loopback port');
});

test('macReproCage: sandbox-exec with the GUI profile, the pinned port, the copy temp and the broker; refuses without them', () => {
  const extras = { tmpDir: '/tmp/twk-repro-1', loopbackPort: 45678, bundleId: 'com.x.repro' };
  const broker = {
    port: 4242,
    unixPath: null,
    proxyEnv: { HTTPS_PROXY: 'http://x@127.0.0.1:4242' },
  };
  const args = ['/Users/u/core', '--run-app-dist=/i/app', '--repro-driver'];
  assert.throws(
    () =>
      macReproCage({
        scope,
        command: '/E',
        args,
        broker,
        extras: { ...extras, loopbackPort: null },
      }),
    /loopback port/,
  );
  assert.throws(
    () =>
      macReproCage({ scope, command: '/E', args, broker, extras: { ...extras, bundleId: null } }),
    /bundle id/,
  );
  if (!MAC) return; // needs /usr/bin/sandbox-exec
  const c = macReproCage({ scope, command: '/E', args, broker, extras });
  assert.equal(c.file, '/usr/bin/sandbox-exec');
  assert.equal(c.args[0], '-p');
  assert.deepEqual(c.args.slice(2), ['/E', ...args]);
  assert.deepEqual(c.proxyEnv, broker.proxyEnv);
  const p = c.args[1];
  assert.ok(p.includes('(deny network*)'));
  assert.ok(p.includes('(allow network-outbound (remote ip "localhost:4242"))'));
  assert.ok(p.includes('(allow network-bind network-inbound (local ip "localhost:45678"))'));
  assert.ok(p.includes('(local unix-socket (subpath "/tmp/twk-repro-1"))'));
  assert.ok(p.includes('MachPortRendezvousServer'));
  assert.ok(!p.includes('launchservicesd'));
});

test('reproReaderLaunch (macOS): the reader under sandbox-exec, read-only, no network, realpath flags', () => {
  if (!MAC) return; // needs /usr/bin/sandbox-exec
  const agent: ContainmentScope = {
    level: 'confined',
    unconfined: false,
    read: ['/usr', '/Users/u/core'],
    write: ['/Users/u/apps/main', '/Users/u/scratch'],
    hosts: ['example.com'],
    grants: [],
  };
  const r = reproReaderLaunch({
    platform: 'darwin',
    installDir: '/Users/u/core',
    agentScope: agent,
    node: {
      file: '/Users/u/core/native/node/darwin-arm64/bin/node',
      prefixArgs: ['--x'],
      env: { OPENSSL_CONF: '/c' },
    },
    script: '/Users/u/core/dist/repro-tree-reader.js',
  });
  assert.equal(r.file, '/usr/bin/sandbox-exec');
  assert.deepEqual(r.args.slice(2), [
    '/Users/u/core/native/node/darwin-arm64/bin/node',
    '--x',
    '/Users/u/core/dist/repro-tree-reader.js',
  ]);
  const p = r.args[1];
  assert.ok(p.includes('(deny network*)') && !p.includes('allow network'));
  // Every path of the agent's scope is readable, none writable.
  for (const d of ['/Users/u/apps/main', '/Users/u/scratch']) {
    assert.ok(p.includes(`(allow file-read* (subpath "${d}"))`), d);
    assert.ok(!p.includes(`(allow file-write* file-read* (subpath "${d}"))`), `${d} read-only`);
  }
  assert.equal(r.env.OPENSSL_CONF, '/c');
  assert.match(r.env.NODE_OPTIONS, /--preserve-symlinks/);
  assert.equal(r.env.HOME, undefined, 'built from scratch');
});
