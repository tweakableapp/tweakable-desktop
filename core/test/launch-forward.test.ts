// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the fast hand-over of a launch to a copy that already runs
// (launch-forward.ts).
//
// It runs before the rest of the core is loaded and ends the launch when the
// running core took the request - so the tests are mostly about when it must
// NOT: any doubt about the launch's mode, its app folder or the lock's holder
// leaves the launch to the normal startup.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { appStoreDirOf, tweakableKitAppsRoot } from '../src/app-location.ts';
import { listInstalledAppDirs } from '../src/clones.ts';
import {
  INSTANCE_FOCUS_COMMAND,
  INSTANCE_PING_COMMAND,
  type InstanceLockRecord,
  instanceLockPath,
} from '../src/instance-lock.ts';
import {
  findLaunchForwardTarget,
  forwardLaunch,
  type LaunchForwardInputs,
  NO_FAST_HANDOVER_ENV,
} from '../src/launch-forward.ts';
import { decodeOpenFiles } from '../src/open-files.ts';

const KIT = 'tweakable-desktop';
const MAJOR = 1;

/**
 * A machine in a temp folder: a home, the core's userData, and a dev app
 * folder (`slug` in its manifest). The inputs are those of a DEV launch of
 * that folder (KIT_APP_DIR), `electron <core>` style.
 */
function machine(t: { after: (fn: () => void) => void }, slug = 'my-app') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-forward-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const userData = path.join(root, 'userData');
  const appDir = path.join(root, 'dev-app');
  for (const dir of [home, userData, appDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'tweakable.json'), JSON.stringify({ slug }));
  const inputs: LaunchForwardInputs = {
    env: { KIT_APP_DIR: appDir },
    argv: ['electron', '/core', '--no-sandbox'],
    isPackaged: false,
    platform: 'linux',
    homedir: home,
    kitSlug: KIT,
    major: MAJOR,
    listInstalledApps: listInstalledAppDirs,
    devFallback: () => path.join(root, 'starter-app'),
    defaultAppSlug: null,
    starterAppSlug: 'starter-app',
    realpath: (p) => fs.realpathSync(p),
    defaultApp: true,
    cwd: root,
    userDataDir: () => userData,
  };
  return { root, home, userData, appDir, inputs };
}

/**
 * Write a lock record as a running core would, for the copy whose private
 * store is `storeDir`. Returns it.
 */
function holdLock(storeDir: string, record: Partial<InstanceLockRecord>): InstanceLockRecord {
  const full = { pid: process.pid, port: 4242, token: 'tok', startedAt: 1, ...record };
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(instanceLockPath(storeDir), JSON.stringify(full));
  return full;
}

test('a dev launch of a folder that already runs: focus, the store key, the record', (t) => {
  const m = machine(t);
  const store = appStoreDirOf(m.userData, 'my-app', null);
  holdLock(store, { appDir: m.appDir });
  const target = findLaunchForwardTarget(m.inputs);
  assert.ok(target);
  assert.equal(target.storeKey, 'my-app');
  assert.equal(target.lockFile, instanceLockPath(store));
  assert.equal(target.command, INSTANCE_FOCUS_COMMAND);
  assert.equal(target.files, 0);
  assert.equal(target.background, false);
  assert.deepEqual(
    { pid: target.record.pid, port: target.record.port, token: target.record.token },
    { pid: process.pid, port: 4242, token: 'tok' },
  );
});

test('documents on the command line become one open-files command (existing files and links only)', (t) => {
  const m = machine(t);
  holdLock(appStoreDirOf(m.userData, 'my-app', null), { appDir: m.appDir });
  const picture = path.join(m.root, 'a picture.png');
  fs.writeFileSync(picture, 'x');
  const target = findLaunchForwardTarget({
    ...m.inputs,
    argv: [...m.inputs.argv, 'a picture.png', '/nowhere/missing.png', 'mailto:someone@example.com'],
  });
  assert.ok(target);
  assert.ok(target.command.startsWith('open-files '));
  assert.deepEqual(decodeOpenFiles(target.command.slice('open-files '.length)), [
    picture,
    'mailto:someone@example.com',
  ]);
  assert.equal(target.files, 2);
});

test('a background launch only checks the running copy is alive (ping) - unless it carries files', (t) => {
  const m = machine(t);
  holdLock(appStoreDirOf(m.userData, 'my-app', null), { appDir: m.appDir });
  const background = findLaunchForwardTarget({
    ...m.inputs,
    argv: [...m.inputs.argv, '--background'],
  });
  assert.equal(background?.command, INSTANCE_PING_COMMAND);
  assert.equal(background?.background, true);
  const picture = path.join(m.root, 'a.png');
  fs.writeFileSync(picture, 'x');
  const withFile = findLaunchForwardTarget({
    ...m.inputs,
    argv: [...m.inputs.argv, '--background', picture],
  });
  assert.ok(withFile?.command.startsWith('open-files '));
});

test('an installed app (--app=<slug>): its copy, keyed by the install path', (t) => {
  const m = machine(t);
  const appsRoot = tweakableKitAppsRoot(KIT, 'linux', {}, m.home);
  const copy = path.join(appsRoot, 'tweakable-image-viewer', String(MAJOR), 'user-apps', 'main');
  fs.mkdirSync(copy, { recursive: true });
  // The manifest's own slug plays no part for an installed copy.
  fs.writeFileSync(path.join(copy, 'tweakable.json'), JSON.stringify({ slug: 'something-else' }));
  const store = appStoreDirOf(m.userData, 'tweakable-image-viewer', 'main');
  holdLock(store, { appDir: copy });
  const inputs: LaunchForwardInputs = {
    ...m.inputs,
    env: {},
    isPackaged: true,
    defaultApp: false,
    argv: ['/opt/core', '--app=tweakable-image-viewer'],
  };
  const target = findLaunchForwardTarget(inputs);
  assert.ok(target);
  assert.equal(target.storeKey, 'tweakable-image-viewer/main');
  assert.equal(target.lockFile, instanceLockPath(store));
  // Another installed app that does not run: nothing to hand over to.
  assert.equal(
    findLaunchForwardTarget({ ...inputs, argv: ['/opt/core', '--app=other-app'] }),
    null,
  );
  // An installed core ignores KIT_APP_DIR, here too.
  assert.equal(
    findLaunchForwardTarget({ ...inputs, env: { KIT_APP_DIR: m.appDir }, argv: ['/opt/core'] })
      ?.storeKey,
    'tweakable-image-viewer/main',
  );
});

test('no hand-over without proof that the holder runs THIS folder', (t) => {
  const m = machine(t);
  const store = appStoreDirOf(m.userData, 'my-app', null);
  // No lock at all.
  assert.equal(findLaunchForwardTarget(m.inputs), null);
  // A record from a core older than the fast hand-over: no folder in it.
  holdLock(store, {});
  assert.equal(findLaunchForwardTarget(m.inputs), null);
  // A holder that runs ANOTHER folder under the same id (a manifest slug
  // edited to another app's): never talked to.
  holdLock(store, { appDir: path.join(m.root, 'another-app') });
  assert.equal(findLaunchForwardTarget(m.inputs), null);
  // The right folder, but its core is gone.
  holdLock(store, { appDir: m.appDir, pid: 2 ** 30 });
  assert.equal(findLaunchForwardTarget(m.inputs), null);
  // A corrupt record.
  fs.writeFileSync(instanceLockPath(store), '{"pid":');
  assert.equal(findLaunchForwardTarget(m.inputs), null);
});

test('no hand-over for anything but the normal launch of an app, on macOS, or when turned off', (t) => {
  const m = machine(t);
  holdLock(appStoreDirOf(m.userData, 'my-app', null), { appDir: m.appDir });
  assert.ok(findLaunchForwardTarget(m.inputs), 'the baseline hands over');
  const not = (change: Partial<LaunchForwardInputs>, why: string) =>
    assert.equal(findLaunchForwardTarget({ ...m.inputs, ...change }), null, why);
  not({ argv: [...m.inputs.argv, '--reset-app'] }, 'a headless command');
  not({ argv: [...m.inputs.argv, '--uninstall-app=my-app'] }, 'a headless command with a value');
  not({ argv: [...m.inputs.argv, '--run-app-dist=/x/dist'] }, "an app's own process");
  not({ argv: [...m.inputs.argv, '/dl/app.tweakable-desktop'] }, 'an App file to install');
  not({ platform: 'darwin' }, 'macOS');
  not({ env: { ...m.inputs.env, [NO_FAST_HANDOVER_ENV]: '1' } }, 'turned off');
  not({ env: { ...m.inputs.env, TWEAKABLE_EXIT_CODE_FILE: '/t/code' } }, 'an exit code is awaited');
});

test('a manifest that gives no usable id: no hand-over (the launch decides)', (t) => {
  const m = machine(t);
  holdLock(appStoreDirOf(m.userData, 'my-app', null), { appDir: m.appDir });
  for (const manifest of ['{"slug":"../escape"}', '{"slug":42}', '{}', 'not json']) {
    fs.writeFileSync(path.join(m.appDir, 'tweakable.json'), manifest);
    assert.equal(findLaunchForwardTarget(m.inputs), null, manifest);
  }
  fs.rmSync(path.join(m.appDir, 'tweakable.json'));
  assert.equal(findLaunchForwardTarget(m.inputs), null, 'no manifest');
});

test('forwardLaunch: done only on "ok", with the launch\'s own log line', (t) => {
  const m = machine(t);
  holdLock(appStoreDirOf(m.userData, 'my-app', null), { appDir: m.appDir });
  const sent: string[] = [];
  const done = forwardLaunch(m.inputs, (rec, command) => {
    sent.push(`${rec.port} ${command}`);
    return 'ok';
  });
  assert.deepEqual(sent, [`4242 ${INSTANCE_FOCUS_COMMAND}`]);
  assert.equal(done?.pid, process.pid);
  assert.equal(
    done?.message,
    `[core] launch: "my-app" is already running (core pid ${process.pid}) - asked it to come to the front; ` +
      `this launch quits (fast hand-over).`,
  );

  const picture = path.join(m.root, 'a.png');
  fs.writeFileSync(picture, 'x');
  assert.match(
    forwardLaunch({ ...m.inputs, argv: [...m.inputs.argv, picture] }, () => 'ok')?.message ?? '',
    /asked it to come to the front and open 1 file\(s\); this launch quits \(fast hand-over\)\.$/,
  );
  assert.match(
    forwardLaunch({ ...m.inputs, argv: [...m.inputs.argv, '--background'] }, () => 'ok')?.message ??
      '',
    /background launch, left as is; this launch quits \(fast hand-over\)\.$/,
  );

  // A closing holder, no answer, a failing probe: the normal launch handles it.
  assert.equal(
    forwardLaunch(m.inputs, () => 'closing'),
    null,
  );
  assert.equal(
    forwardLaunch(m.inputs, () => null),
    null,
  );
  assert.equal(
    forwardLaunch(m.inputs, () => {
      throw new Error('no worker');
    }),
    null,
  );
  // Nothing running: the probe is never called.
  fs.rmSync(instanceLockPath(appStoreDirOf(m.userData, 'my-app', null)));
  assert.equal(
    forwardLaunch(m.inputs, () => assert.fail('probed with no lock')),
    null,
  );
});
