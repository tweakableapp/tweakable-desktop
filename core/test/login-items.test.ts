// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: an app's own "start at login" entry (login-items.ts).
//
// Checks the entry names of the contract, the parsing of each OS's entry (a Run
// value's command line, a LaunchAgent plist, an autostart `.desktop` file) and
// the removal rule: only a `--background` entry of THIS app whose program is
// gone or is this Core - never another app's, a foreground one, or another Kit
// major's live entry.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isRemovableLoginItem,
  linuxLoginItemPath,
  type LoginItemProbe,
  macLoginItemPath,
  plistProgramArguments,
  regQueryValue,
  winCommandProgram,
  winLoginItemName,
} from '../src/login-items';

const WIN_CORE =
  'C:\\Users\\u\\AppData\\Local\\Tweakable\\tweakable-desktop\\cores\\1\\tweakable.exe';
const WIN_OTHER_CORE =
  'C:\\Users\\u\\AppData\\Local\\Tweakable\\tweakable-desktop\\cores\\2\\tweakable.exe';
const LINUX_CORE = '/home/u/.local/share/tweakable/tweakable-desktop/cores/1/tweakable-desktop';
const MAC_CORE = '/Applications/Tweakable Desktop v1.app/Contents/MacOS/Tweakable Desktop';
const MAC_LAUNCHER = '/Users/u/Applications/Tweakable Alarms.app/Contents/MacOS/launch';

/**
 * A probe where `present` exist and `core` is this Core.
 */
function probe(
  core: string,
  present: string[],
  scripts: Record<string, string> = {},
): LoginItemProbe {
  return {
    isThisCore: (p) => p === core,
    exists: (p) => present.includes(p),
    readScript: (p) => scripts[p] ?? null,
  };
}

test('entry names follow the app contract', () => {
  assert.equal(winLoginItemName('tweakable-alarms'), 'tweakable-app-tweakable-alarms');
  assert.equal(
    macLoginItemPath('tweakable-alarms', '/Users/u'),
    '/Users/u/Library/LaunchAgents/com.tweakable.app.tweakable-alarms.plist',
  );
  assert.equal(
    linuxLoginItemPath('tweakable-alarms', {}, '/home/u'),
    '/home/u/.config/autostart/tweakable-app-tweakable-alarms-autostart.desktop',
  );
  assert.equal(
    linuxLoginItemPath('a', { XDG_CONFIG_HOME: '/cfg' }, '/home/u'),
    '/cfg/autostart/tweakable-app-a-autostart.desktop',
  );
});

test('winCommandProgram: quoted path (backslashes kept), bare word, broken quote', () => {
  assert.equal(winCommandProgram(`"${WIN_CORE}" --app=x --background`), WIN_CORE);
  assert.equal(winCommandProgram('C:\\t.exe --app=x'), 'C:\\t.exe');
  assert.equal(winCommandProgram('"C:\\t.exe --app=x'), null);
  assert.equal(winCommandProgram('   '), null);
});

test('regQueryValue reads the data of the named value only', () => {
  const out = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    `    tweakable-app-tweakable-alarms    REG_SZ    "${WIN_CORE}" --app=tweakable-alarms --background`,
    '',
  ].join('\r\n');
  assert.equal(
    regQueryValue(out, 'tweakable-app-tweakable-alarms'),
    `"${WIN_CORE}" --app=tweakable-alarms --background`,
  );
  assert.equal(regQueryValue(out, 'tweakable-app-other'), null);
});

test('Windows: this Core or a missing program -> removed', () => {
  const cmd = `"${WIN_CORE}" --app=tweakable-alarms --background`;
  assert.equal(
    isRemovableLoginItem('win32', cmd, 'tweakable-alarms', probe(WIN_CORE, [WIN_CORE])),
    true,
  );
  // The 2026-11-28 case: the Kit was wiped and reinstalled elsewhere / gone.
  assert.equal(
    isRemovableLoginItem('win32', cmd, 'tweakable-alarms', probe('C:\\x.exe', [])),
    true,
  );
});

test('Windows: another live Core, another app, a foreground entry -> kept', () => {
  const other = `"${WIN_OTHER_CORE}" --app=tweakable-alarms --background`;
  assert.equal(
    isRemovableLoginItem(
      'win32',
      other,
      'tweakable-alarms',
      probe(WIN_CORE, [WIN_CORE, WIN_OTHER_CORE]),
    ),
    false,
  );
  const p = probe(WIN_CORE, [WIN_CORE]);
  assert.equal(
    isRemovableLoginItem(
      'win32',
      `"${WIN_CORE}" --app=tweakable-alarms-2 --background`,
      'tweakable-alarms',
      p,
    ),
    false,
  );
  assert.equal(
    isRemovableLoginItem('win32', `"${WIN_CORE}" --app=tweakable-alarms`, 'tweakable-alarms', p),
    false,
  );
  assert.equal(
    isRemovableLoginItem('win32', `"${WIN_CORE}" --background`, 'tweakable-alarms', p),
    false,
  );
});

test('an invalid app slug never matches', () => {
  const cmd = `"${WIN_CORE}" --app=.* --background`;
  assert.equal(isRemovableLoginItem('win32', cmd, '.*', probe(WIN_CORE, [WIN_CORE])), false);
});

/**
 * A LaunchAgent plist like the Alarms app writes.
 */
function plist(args: string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>com.tweakable.app.tweakable-alarms</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => `    <string>${a.replace(/&/g, '&amp;')}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key><true/>',
    '</dict>',
    '</plist>',
  ].join('\n');
}

test('plistProgramArguments unescapes the strings', () => {
  assert.deepEqual(plistProgramArguments(plist(['/a & b', '--background'])), [
    '/a & b',
    '--background',
  ]);
  assert.equal(plistProgramArguments('<plist></plist>'), null);
});

test('macOS: the Core run directly', () => {
  const text = plist([MAC_CORE, '--app=tweakable-alarms', '--background']);
  assert.equal(
    isRemovableLoginItem('darwin', text, 'tweakable-alarms', probe(MAC_CORE, [MAC_CORE])),
    true,
  );
  assert.equal(
    isRemovableLoginItem('darwin', text, 'tweakable-alarms', probe('/other', [MAC_CORE, '/other'])),
    false,
  );
});

test("macOS: the app's wrapper launch script", () => {
  const text = plist([MAC_LAUNCHER, '--background']);
  const script = `#!/bin/sh\nexec "${MAC_CORE}" --app=tweakable-alarms "$@"\n`;
  // The wrapper is gone (removed with the app's launchers): stale.
  assert.equal(
    isRemovableLoginItem('darwin', text, 'tweakable-alarms', probe(MAC_CORE, [MAC_CORE])),
    true,
  );
  // The wrapper runs this Core: removed.
  assert.equal(
    isRemovableLoginItem(
      'darwin',
      text,
      'tweakable-alarms',
      probe(MAC_CORE, [MAC_CORE, MAC_LAUNCHER], { [MAC_LAUNCHER]: script }),
    ),
    true,
  );
  // It runs another live Core, another app, or cannot be read: kept.
  const other = probe('/x', [MAC_CORE, MAC_LAUNCHER, '/x'], { [MAC_LAUNCHER]: script });
  assert.equal(isRemovableLoginItem('darwin', text, 'tweakable-alarms', other), false);
  const otherApp = probe(MAC_CORE, [MAC_CORE, MAC_LAUNCHER], {
    [MAC_LAUNCHER]: script.replace('tweakable-alarms', 'tweakable-email-client'),
  });
  assert.equal(isRemovableLoginItem('darwin', text, 'tweakable-alarms', otherApp), false);
  assert.equal(
    isRemovableLoginItem(
      'darwin',
      text,
      'tweakable-alarms',
      probe(MAC_CORE, [MAC_CORE, MAC_LAUNCHER]),
    ),
    false,
  );
  // Not a background entry: kept.
  assert.equal(
    isRemovableLoginItem('darwin', plist([MAC_LAUNCHER]), 'tweakable-alarms', probe(MAC_CORE, [])),
    false,
  );
});

/**
 * An XDG autostart entry like the Alarms app writes.
 */
function desktop(exec: string): string {
  return `[Desktop Entry]\nType=Application\nName=Alarms\nExec=${exec}\nTerminal=false\n`;
}

test('Linux: the autostart entry', () => {
  const launcher = `${LINUX_CORE}-launch`;
  const text = desktop(`"${launcher}" --app=tweakable-alarms --background`);
  assert.equal(
    isRemovableLoginItem('linux', text, 'tweakable-alarms', probe(launcher, [launcher])),
    true,
  );
  assert.equal(isRemovableLoginItem('linux', text, 'tweakable-alarms', probe('/x', [])), true);
  assert.equal(
    isRemovableLoginItem('linux', text, 'tweakable-alarms', probe('/x', [launcher, '/x'])),
    false,
  );
  assert.equal(
    isRemovableLoginItem(
      'linux',
      desktop(`"${launcher}" --app=tweakable-alarms`),
      'tweakable-alarms',
      probe(launcher, [launcher]),
    ),
    false,
  );
  assert.equal(
    isRemovableLoginItem('linux', '[Desktop Entry]\n', 'tweakable-alarms', probe('/x', [])),
    false,
  );
});
