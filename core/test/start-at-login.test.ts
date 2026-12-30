// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Core-owned "start at login" (src/start-at-login.ts) - the
// app's request line (untrusted: app code), the reply line, the entries per
// OS, the launcher a Linux entry copies, and the launch / Apply decision.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRemovableLoginItem, winStartupApprovedBlocked } from '../src/login-items.ts';
import {
  declaresStartAtLogin,
  linuxLauncherForLogin,
  linuxStartAtLoginDesktop,
  macStartAtLoginPlist,
  parseStartAtLoginRequest,
  planStartAtLogin,
  type StartAtLoginFacts,
  startAtLoginReplyLine,
  winStartAtLoginCommand,
} from '../src/start-at-login.ts';

test('parseStartAtLoginRequest: the three actions', () => {
  for (const action of ['status', 'on', 'off'] as const) {
    assert.deepEqual(
      parseStartAtLoginRequest(`[app] start at login {"id":"a_1","action":"${action}"}`),
      { id: 'a_1', action },
    );
  }
});

test('parseStartAtLoginRequest: anything else is not a request', () => {
  for (const line of [
    '[app] start at login',
    '[app] start at login {not json}',
    '[app] start at login {"id":"1","action":"toggle"}',
    '[app] start at login {"id":"1"}',
    '[app] start at login {"id":"","action":"on"}',
    '[app] start at login {"id":"has space","action":"on"}',
    `[app] start at login {"id":"${'x'.repeat(33)}","action":"on"}`,
    '[app] start at login {"id":1,"action":"on"}',
    '[app] start at login ["on"]',
    '[app] default handler {"id":"1","action":"on"}',
  ]) {
    assert.equal(parseStartAtLoginRequest(line), null, line);
  }
});

test('startAtLoginReplyLine: one line, the reply as JSON', () => {
  assert.equal(
    startAtLoginReplyLine({ id: '1', state: 'on', blocked: true }),
    'tweakable:start-at-login {"id":"1","state":"on","blocked":true}',
  );
});

test('declaresStartAtLogin: true only', () => {
  assert.equal(declaresStartAtLogin({ startAtLogin: true }), true);
  for (const v of [false, 'true', 1, undefined, null, {}]) {
    assert.equal(declaresStartAtLogin({ startAtLogin: v }), false, String(v));
  }
});

/**
 * The entries the Core writes must be ones login-items.ts recognizes as its
 * own (it removes them with the app).
 */
const coreExe = '/opt/tweakable/cores/1/tweakable';
const ours = {
  isThisCore: (p: string) => p === coreExe || p === `${coreExe}-launch`,
  exists: () => true,
};

test('Windows: the Run value runs the Core with the app in the background', () => {
  const cmd = winStartAtLoginCommand('C:\\Tw\\tweakable.exe', 'tweakable-image-viewer');
  assert.equal(cmd, '"C:\\Tw\\tweakable.exe" --app=tweakable-image-viewer --background');
  assert.equal(
    isRemovableLoginItem('win32', cmd, 'tweakable-image-viewer', {
      isThisCore: (p) => p === 'C:\\Tw\\tweakable.exe',
      exists: () => true,
    }),
    true,
  );
});

test('Windows: Task Manager switched it off when the first byte is odd', () => {
  assert.equal(winStartupApprovedBlocked(null), false);
  assert.equal(winStartupApprovedBlocked(''), false);
  assert.equal(winStartupApprovedBlocked('020000000000000000000000'), false);
  assert.equal(winStartupApprovedBlocked('030000000000000000000000'), true);
  assert.equal(winStartupApprovedBlocked('07000000A1B2C3D4E5F60000'), true);
  assert.equal(winStartupApprovedBlocked('zz'), false);
});

test('macOS: the LaunchAgent runs the program, then the background flag', () => {
  const plist = macStartAtLoginPlist('my-app', [coreExe, '--app=my-app'], 'app.tweakable.desktop');
  assert.match(plist, /<key>Label<\/key><string>com\.tweakable\.app\.my-app<\/string>/);
  assert.match(
    plist,
    /<string>\/opt\/tweakable\/cores\/1\/tweakable<\/string>\s*<string>--app=my-app<\/string>\s*<string>--background<\/string>/,
  );
  assert.match(plist, /<key>AssociatedBundleIdentifiers<\/key>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.equal(isRemovableLoginItem('darwin', plist, 'my-app', ours), true);
  // Escaped, and no bundle id when unknown.
  const odd = macStartAtLoginPlist('my-app', ['/Apps/A & B <x>.app/launch'], null);
  assert.match(odd, /<string>\/Apps\/A &amp; B &lt;x&gt;\.app\/launch<\/string>/);
  assert.doesNotMatch(odd, /AssociatedBundleIdentifiers/);
});

test('Linux: the autostart entry is the launcher command, no field codes, + --background', () => {
  const text = linuxStartAtLoginDesktop(
    `"${coreExe}-launch" --app=my-app %U`,
    'My\nApp',
    'tweakable-custom-my-app-1',
  );
  assert.match(text, /^\[Desktop Entry\]\n/);
  assert.match(text, new RegExp(`\\nExec="${coreExe}-launch" --app=my-app --background\\n`));
  assert.match(text, /\nName=My App\n/);
  // The Comment in every language (the desktop picks its locale's).
  assert.match(text, /\nComment=Start My App in the background at login\n/);
  assert.match(text, /\nComment\[de\]=Startet My App bei der Anmeldung im Hintergrund\n/);
  assert.match(text, /\nComment\[ja\]=ログイン時にMy Appをバックグラウンドで起動します\n/);
  assert.match(text, /\nIcon=tweakable-custom-my-app-1\n/);
  assert.match(text, /\nX-KDE-autostart-after=panel\n/);
  assert.equal(isRemovableLoginItem('linux', text, 'my-app', ours), true);
  assert.doesNotMatch(linuxStartAtLoginDesktop('x --app=my-app', 'A', undefined), /Icon=/);
});

test("Linux: the launcher copied is THIS Core's entry of the app, the visible one first", () => {
  const entry = (exec: string, extra = '') =>
    `[Desktop Entry]\nType=Application\nName=A\nExec=${exec}\nIcon=ic\n${extra}`;
  const entries = [
    { text: entry('"/other/core" --app=my-app %U') },
    { text: entry(`"${coreExe}" --app=my-app-two %U`) },
    { text: entry(`"${coreExe}" --app=my-app --window`, 'NoDisplay=true\n') },
    { text: entry(`"${coreExe}-launch" --app=my-app %U`) },
  ];
  assert.deepEqual(linuxLauncherForLogin(entries, 'my-app', ours.isThisCore), {
    exec: `"${coreExe}-launch" --app=my-app %U`,
    icon: 'ic',
  });
  // Only the hidden one: it still is the app's launcher.
  assert.equal(
    linuxLauncherForLogin([entries[2]], 'my-app', ours.isThisCore)?.exec,
    `"${coreExe}" --app=my-app --window`,
  );
  assert.equal(linuxLauncherForLogin(entries.slice(0, 2), 'my-app', ours.isThisCore), null);
  assert.equal(linuxLauncherForLogin([], 'my-app', ours.isThisCore), null);
});

const facts = (f: Partial<StartAtLoginFacts>): StartAtLoginFacts => ({
  declared: true,
  record: {},
  current: null,
  desired: 'D',
  currentIsOurs: false,
  ...f,
});

test('planStartAtLogin: on by default the first time, then the user decides', () => {
  assert.deepEqual(planStartAtLogin(facts({})), {
    action: 'write',
    record: { defaulted: true, owned: true },
    why: 'on by default (first launch)',
  });
  // The user turned it off later: it stays off.
  const off = planStartAtLogin(facts({ record: { defaulted: true, owned: true } }));
  assert.equal(off.action, 'none');
  assert.deepEqual(off.record, { defaulted: true, owned: true });
  // On and current: nothing to do.
  assert.equal(
    planStartAtLogin(
      facts({ record: { defaulted: true, owned: true }, current: 'D', currentIsOurs: true }),
    ).action,
    'none',
  );
});

test('planStartAtLogin: an entry on an older place of this Core is written again', () => {
  assert.equal(
    planStartAtLogin(
      facts({ record: { defaulted: true, owned: true }, current: 'OLD', currentIsOurs: true }),
    ).action,
    'write',
  );
  // Another Kit major's live entry is left alone.
  assert.equal(
    planStartAtLogin(
      facts({ record: { defaulted: true, owned: true }, current: 'OLD', currentIsOurs: false }),
    ).action,
    'none',
  );
});

test('planStartAtLogin: an entry already there at the first launch is taken over', () => {
  const p = planStartAtLogin(facts({ current: 'OLD', currentIsOurs: true }));
  assert.equal(p.action, 'write');
  assert.deepEqual(p.record, { defaulted: true, owned: true });
  assert.equal(planStartAtLogin(facts({ current: 'D', currentIsOurs: true })).action, 'none');
});

test('planStartAtLogin: a dev launch changes and remembers nothing', () => {
  assert.deepEqual(planStartAtLogin(facts({ desired: null })), {
    action: 'none',
    record: {},
    why: 'not installed',
  });
});

test('planStartAtLogin: the flag dropped removes only the entry the Core wrote', () => {
  const owned = { defaulted: true, owned: true };
  assert.deepEqual(
    planStartAtLogin(
      facts({ declared: false, desired: null, record: owned, current: 'D', currentIsOurs: true }),
    ),
    { action: 'remove', record: {}, why: 'the app no longer declares it' },
  );
  // Already gone, or not ours: the record goes, the entry stays.
  const gone = planStartAtLogin(facts({ declared: false, desired: null, record: owned }));
  assert.deepEqual([gone.action, gone.record], ['none', {}]);
  assert.equal(
    planStartAtLogin(
      facts({ declared: false, desired: null, record: owned, current: 'X', currentIsOurs: false }),
    ).action,
    'none',
  );
  // An app's own entry (the Alarms app writes one, never declared): untouched.
  assert.deepEqual(
    planStartAtLogin(facts({ declared: false, desired: null, current: 'D', currentIsOurs: true })),
    { action: 'none', record: {}, why: 'not declared' },
  );
});
