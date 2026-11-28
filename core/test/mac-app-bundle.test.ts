// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: macOS, each app runs from its own app bundle (mac-app-bundle.ts).
//
// Checks the pure rules: the menu-bar name (shortName, else name), a name made
// safe as a file name, the helper renaming Electron's helper lookup needs, the
// launch script (forwards a login item's arguments), the Kit executable read
// back from the bundle's Info.plist (the hand-over), and the stamp (what
// triggers a rebuild).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildMacAppBundleLaunchScript,
  clearMacWrapperKeepingAppBundle,
  macAppBundleKitExe,
  macAppBundleStamp,
  macAppFileName,
  macAppHelperName,
  macAppMenuName,
  macKitExeFromPlist,
  MAC_APP_BUNDLE_DIR,
  MAC_KIT_EXE_KEY,
  type MacAppBundleSource,
} from '../src/mac-app-bundle.ts';

test('macAppMenuName: shortName first, then name, then the fallback - one line', () => {
  assert.equal(macAppMenuName({ name: 'Tweakable Alarms', shortName: 'Alarms' }, 'x'), 'Alarms');
  assert.equal(
    macAppMenuName({ name: 'Tweakable Alarms', shortName: '  ' }, 'x'),
    'Tweakable Alarms',
  );
  assert.equal(macAppMenuName({ name: 'Notes', shortName: 42 }, 'x'), 'Notes');
  assert.equal(macAppMenuName({}, 'my-app'), 'my-app');
  assert.equal(macAppMenuName({ shortName: 'Two\nlines\tapp' }, 'x'), 'Two lines app');
});

test('macAppFileName: no path separators, no leading dot, never empty', () => {
  assert.equal(macAppFileName('Alarms'), 'Alarms');
  assert.equal(macAppFileName('A/B: C'), 'A-B- C');
  assert.equal(macAppFileName('..hidden'), 'hidden');
  assert.equal(macAppFileName('   '), 'App');
  assert.equal(macAppFileName('x'.repeat(300)).length, 100);
});

test('macAppHelperName: renames the Kit helpers after the menu name, ignores everything else', () => {
  assert.equal(macAppHelperName('Tweakable Helper.app', 'Tweakable', 'Alarms'), 'Alarms Helper');
  assert.equal(
    macAppHelperName('Tweakable Helper (GPU).app', 'Tweakable', 'Alarms'),
    'Alarms Helper (GPU)',
  );
  assert.equal(
    macAppHelperName('Starter App Helper (Renderer).app', 'Starter App', 'Notes'),
    'Notes Helper (Renderer)',
  );
  assert.equal(macAppHelperName('Electron Framework.framework', 'Tweakable', 'Notes'), null);
  assert.equal(macAppHelperName('Other Helper.app', 'Tweakable', 'Notes'), null);
});

test('buildMacAppBundleLaunchScript: runs the Kit core for the app, forwarding arguments, safely quoted', () => {
  const s = buildMacAppBundleLaunchScript({
    coreExe: '/Applications/Tweakable Kit v1.app/Contents/MacOS/tweakable',
    appSlug: 'tweakable-alarms',
  });
  assert.equal(
    s,
    '#!/bin/sh\nexec "/Applications/Tweakable Kit v1.app/Contents/MacOS/tweakable" --app=tweakable-alarms "$@"\n',
  );
  const q = buildMacAppBundleLaunchScript({ coreExe: '/x/a"$`\\b', appSlug: 's' });
  assert.match(q, /exec "\/x\/a\\"\\\$\\`\\\\b" --app=s "\$@"/);
});

test('macKitExeFromPlist: reads the recorded Kit executable, unescaping XML', () => {
  const plist = `<dict>\n  <key>CFBundleName</key>\n  <string>Alarms</string>\n  <key>${MAC_KIT_EXE_KEY}</key>\n  <string>/Applications/A &amp; B.app/Contents/MacOS/tweakable</string>\n</dict>`;
  assert.equal(macKitExeFromPlist(plist), '/Applications/A & B.app/Contents/MacOS/tweakable');
  assert.equal(macKitExeFromPlist('<dict><key>CFBundleName</key><string>x</string></dict>'), null);
});

test('macAppBundleKitExe: hands over only from an app bundle, to an existing other executable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-app-bundle-'));
  try {
    const kitExe = path.join(root, 'Kit.app', 'Contents', 'MacOS', 'tweakable');
    fs.mkdirSync(path.dirname(kitExe), { recursive: true });
    fs.writeFileSync(kitExe, '');
    fs.writeFileSync(path.join(root, 'Kit.app', 'Contents', 'Info.plist'), '<dict></dict>');
    const copyExe = path.join(root, 'App.app', 'Contents', 'MacOS', 'tweakable');
    fs.mkdirSync(path.dirname(copyExe), { recursive: true });
    fs.writeFileSync(copyExe, '');
    const plist = (exe: string): string =>
      `<dict><key>${MAC_KIT_EXE_KEY}</key><string>${exe}</string></dict>`;
    fs.writeFileSync(path.join(root, 'App.app', 'Contents', 'Info.plist'), plist(kitExe));
    assert.equal(macAppBundleKitExe(copyExe), kitExe); // a copy: hand over
    assert.equal(macAppBundleKitExe(kitExe), null); // the Kit itself: no key
    fs.writeFileSync(path.join(root, 'App.app', 'Contents', 'Info.plist'), plist(copyExe));
    assert.equal(macAppBundleKitExe(copyExe), null); // never to itself
    fs.writeFileSync(path.join(root, 'App.app', 'Contents', 'Info.plist'), plist('/no/such/exe'));
    assert.equal(macAppBundleKitExe(copyExe), null); // a Kit that is missing: run as is
    assert.equal(macAppBundleKitExe(path.join(root, 'none', 'x')), null); // no Info.plist
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('macAppBundleStamp: any change of what the bundle is made from changes the stamp', () => {
  const base: MacAppBundleSource = {
    kitExe: '/Applications/Kit.app/Contents/MacOS/tweakable',
    kitSize: 68368,
    kitMtimeMs: 1792350000000,
    kitVersion: '1.0.188',
    appSlug: 'tweakable-alarms',
    name: 'Tweakable Alarms',
    menuName: 'Alarms',
    bundleId: 'com.tweakable.app.k.tweakable-alarms.m1.run',
    iconHash: 'abc',
  };
  const stamp = macAppBundleStamp(base);
  assert.equal(macAppBundleStamp({ ...base }), stamp);
  for (const [k, v] of Object.entries({
    kitSize: 1,
    kitMtimeMs: 2,
    kitVersion: '1.0.189',
    name: 'Other',
    menuName: 'Other',
    iconHash: 'def',
  })) {
    assert.notEqual(macAppBundleStamp({ ...base, [k]: v }), stamp, k);
  }
});

test('clearMacWrapperKeepingAppBundle: empties the wrapper but keeps the app bundle a running copy executes', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-wrapper-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const wrapper = path.join(base, 'My app.app');
  const write = (rel: string): void => {
    fs.mkdirSync(path.dirname(path.join(wrapper, rel)), { recursive: true });
    fs.writeFileSync(path.join(wrapper, rel), rel);
  };
  for (const rel of [
    'Contents/Info.plist',
    'Contents/MacOS/launch',
    'Contents/Resources/icon.icns',
    'Contents/Library/other.txt',
    'Contents/Library/AppBundle/stamp.json',
    'Contents/Library/AppBundle/My app.app/Contents/MacOS/tweakable',
    'stray.txt',
  ]) {
    write(rel);
  }
  clearMacWrapperKeepingAppBundle(wrapper);
  const left: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else left.push(path.relative(wrapper, p).split(path.sep).join('/'));
    }
  };
  walk(wrapper);
  assert.deepEqual(left.sort(), [
    'Contents/Library/AppBundle/My app.app/Contents/MacOS/tweakable',
    'Contents/Library/AppBundle/stamp.json',
  ]);
  assert.ok(fs.existsSync(path.join(wrapper, MAC_APP_BUNDLE_DIR)));

  // No app bundle inside (never launched, or another OS's leftovers): the whole
  // wrapper goes; none at all: no error.
  const bare = path.join(base, 'Bare.app');
  fs.mkdirSync(path.join(bare, 'Contents', 'MacOS'), { recursive: true });
  clearMacWrapperKeepingAppBundle(bare);
  assert.equal(fs.existsSync(bare), false);
  clearMacWrapperKeepingAppBundle(path.join(base, 'Missing.app'));
});
