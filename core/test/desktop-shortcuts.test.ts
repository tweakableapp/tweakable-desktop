// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the shortcuts held by the desktop (desktop-shortcuts.ts): the
// key names, the Xwayland check, the menu entry the core registers as, then
// the whole portal conversation against a stand-in portal on a real bus
// (portal-stand-in.ts).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { connectSessionBus, variant } from '../src/dbus.ts';
import {
  SESSION_INTERFACE,
  accelToTrigger,
  createDesktopShortcuts,
  displayIsXwayland,
  findDesktopEntryId,
  type DesktopBindResult,
} from '../src/desktop-shortcuts.ts';
import { HAS_DBUS, startTestBus, until, type TestBus } from './dbus-test-bus.ts';
import {
  startKdeShortcuts,
  startPortal,
  type KdeShortcutsStandIn,
  type PortalStandIn,
} from './portal-stand-in.ts';

/**
 * A bind's answer when the portal could be used (the test fails otherwise).
 */
function bound(result: DesktopBindResult) {
  assert.equal(result.available, true, JSON.stringify(result));
  if (!result.available) throw new Error('unreachable');
  return result;
}

/**
 * Why the portal could not be used (the test fails when it could).
 */
function refusal(result: DesktopBindResult): string {
  assert.equal(result.available, false, JSON.stringify(result));
  return result.available === false ? result.reason : '';
}

test('accelToTrigger names modifiers and keys the portal way', () => {
  assert.equal(accelToTrigger('CommandOrControl+Shift+Alt+A'), 'CTRL+SHIFT+ALT+a');
  assert.equal(accelToTrigger('Control+Alt+Right'), 'CTRL+ALT+Right');
  assert.equal(accelToTrigger('Control+Alt+Space'), 'CTRL+ALT+space');
  assert.equal(accelToTrigger('Control+Shift+K'), 'CTRL+SHIFT+k');
  assert.equal(accelToTrigger('Super+5'), 'LOGO+5');
  assert.equal(accelToTrigger('Alt+F12'), 'ALT+F12');
  assert.equal(accelToTrigger('Control+PageDown'), 'CTRL+Next');
  assert.equal(accelToTrigger("Control+'"), 'CTRL+apostrophe');
  assert.equal(accelToTrigger('MediaPlayPause'), 'XF86AudioPlay');
  assert.equal(accelToTrigger('MediaNextTrack'), 'XF86AudioNext');
});

test('accelToTrigger marks the number pad', () => {
  assert.equal(accelToTrigger('Control+Alt+num0'), 'CTRL+ALT+NUM+KP_0');
  assert.equal(accelToTrigger('Control+numadd'), 'CTRL+NUM+KP_Add');
});

test('accelToTrigger gives no trigger for what it cannot name', () => {
  assert.equal(accelToTrigger(''), '');
  assert.equal(accelToTrigger('Control+VolumeUp'), '');
  assert.equal(accelToTrigger('Hyper+K'), '');
  assert.equal(accelToTrigger('Control++'), '');
  assert.equal(accelToTrigger(undefined), '');
});

describe('displayIsXwayland', { skip: process.platform === 'win32' }, () => {
  const procDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proc-'));
  const addProcess = (pid: number, ...args: string[]) => {
    fs.mkdirSync(path.join(procDir, String(pid)));
    fs.writeFileSync(path.join(procDir, String(pid), 'cmdline'), args.join('\0') + '\0');
  };
  addProcess(100, '/usr/bin/Xwayland', ':1', '-auth', '/run/user/1000/xauth', '-rootless');
  addProcess(200, '/usr/lib/Xorg', ':10', '-auth', '.Xauthority');
  addProcess(300, 'grep', 'Xwayland', ':10');
  fs.mkdirSync(path.join(procDir, 'self'));
  after(() => fs.rmSync(procDir, { recursive: true, force: true }));

  test('is true for the display an Xwayland serves', () => {
    assert.equal(displayIsXwayland({ display: ':1', procDir }), true);
    assert.equal(displayIsXwayland({ display: ':1.0', procDir }), true);
    assert.equal(displayIsXwayland({ display: 'unix:1', procDir }), true);
  });

  test('is false for another X server, another host, or no display', () => {
    assert.equal(displayIsXwayland({ display: ':10', procDir }), false);
    assert.equal(displayIsXwayland({ display: ':0', procDir }), false);
    assert.equal(displayIsXwayland({ display: 'remote:1', procDir }), false);
    assert.equal(displayIsXwayland({ display: '', procDir }), false);
    assert.equal(displayIsXwayland({ display: ':1', procDir: '/nonexistent' }), false);
  });
});

describe('findDesktopEntryId', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-home-'));
  const system = path.join(home, 'system');
  const userApps = path.join(home, '.local', 'share', 'applications');
  const systemApps = path.join(system, 'applications');
  fs.mkdirSync(userApps, { recursive: true });
  fs.mkdirSync(systemApps, { recursive: true });
  const entry = (dir: string, id: string, lines: string[]) =>
    fs.writeFileSync(
      path.join(dir, `${id}.desktop`),
      ['[Desktop Entry]', 'Type=Application', ...lines, ''].join('\n'),
    );
  // What the Kit's install leaves: the visible entry (the starter's slug as
  // its class), and the hidden entries of the app's window and of the core's
  // own windows - per Kit major.
  for (const major of [1, 2]) {
    entry(userApps, `tweakable-desktop-${major}`, [
      `Name=Tweakable Desktop v${major}`,
      `Exec="/opt/kit${major}/core" --app=starter %U`,
      'StartupWMClass=starter',
    ]);
    entry(userApps, `tweakable-desktop-${major}-core-window`, [
      'Name=Tweakable Desktop',
      `Exec="/opt/kit${major}/core" --app=starter %U`,
      'NoDisplay=true',
      'StartupWMClass=tweakable-desktop-core',
      '',
      '[Desktop Action New]',
      'StartupWMClass=Other App',
    ]);
  }
  entry(userApps, 'hidden-one', ['StartupWMClass=Hidden App', 'Hidden=true']);
  entry(systemApps, 'org.example.Viewer', ['Exec=viewer %f', 'StartupWMClass=Viewer']);
  fs.writeFileSync(
    path.join(userApps, 'a-link.desktop'),
    '[Desktop Entry]\nType=Link\nStartupWMClass=Viewer\n',
  );
  after(() => fs.rmSync(home, { recursive: true, force: true }));

  const find = (wmClass: string, execPath = '') =>
    findDesktopEntryId({
      wmClass,
      execPath,
      home,
      env: { XDG_DATA_DIRS: `${system}:/nonexistent` },
    });

  test('finds the entry by its window class, in the user and the system folders', () => {
    assert.equal(find('Viewer'), 'org.example.Viewer');
    // The core's own windows: the Kit's hidden (NoDisplay) entry for them.
    assert.equal(find('tweakable-desktop-core'), 'tweakable-desktop-1-core-window');
  });

  test('prefers the entry that starts this program', () => {
    assert.equal(
      find('tweakable-desktop-core', '/opt/kit2/core'),
      'tweakable-desktop-2-core-window',
    );
    assert.equal(
      find('tweakable-desktop-core', '/opt/kit1/core'),
      'tweakable-desktop-1-core-window',
    );
  });

  test('finds nothing for a program without a launcher', () => {
    assert.equal(find('Nobody'), '');
    assert.equal(find(''), '');
    assert.equal(find('Hidden App'), '');
    assert.equal(find('Other App'), '');
    assert.equal(findDesktopEntryId({ wmClass: 'Viewer', home: '/nonexistent', env: {} }), '');
  });

  test('follows XDG_DATA_HOME', () => {
    const env = { XDG_DATA_HOME: system, XDG_DATA_DIRS: '/nonexistent' };
    assert.equal(
      findDesktopEntryId({ wmClass: 'Viewer', home: '/nonexistent', env }),
      'org.example.Viewer',
    );
  });
});

describe('the portal conversation', { skip: !HAS_DBUS }, () => {
  let testBus: TestBus;
  let portal: PortalStandIn | null = null;
  let kde: KdeShortcutsStandIn | null = null;
  const programs: { close: () => void }[] = [];

  before(async () => {
    testBus = await startTestBus();
  });
  after(() => testBus.stop());
  afterEach(async () => {
    for (const program of programs.splice(0)) program.close();
    portal?.stop();
    portal = null;
    kde?.stop();
    kde = null;
    // The bus gives the portal's name back once its connection is gone.
    await new Promise((r) => setTimeout(r, 30));
  });

  const NEXT = {
    id: 'next-Control_Alt_Right',
    description: 'Next track',
    trigger: 'CTRL+ALT+Right',
  };
  const STOP = { id: 'stop-Control_Alt_Space', description: 'Stop', trigger: 'CTRL+ALT+space' };
  const CORE_ENTRY = 'tweakable-desktop-1-core-window';

  /**
   * The program's side, with everything it reports recorded.
   */
  function startProgram(appId = '') {
    const seen = {
      activated: [] as string[],
      changed: [] as Record<string, string>[],
      lost: 0,
    };
    const shortcuts = createDesktopShortcuts({
      token: 'test_app',
      appId,
      connect: () => connectSessionBus({ address: testBus.address }),
      onActivated: (id) => seen.activated.push(id),
      onChanged: (t) => seen.changed.push(t),
      onLost: () => seen.lost++,
    });
    programs.push(shortcuts);
    return { shortcuts, seen };
  }

  /**
   * A bind that may open the desktop's dialog (what a user's action does).
   */
  const ASK = { ask: true };

  const start = async (opts: Parameters<typeof startPortal>[1] = {}) =>
    (portal = await startPortal(testBus.address, opts));
  const session = () => [...(portal as PortalStandIn).sessions][0];
  // KDE's own shortcut service beside the portal, which then remembers every
  // id it was given (KDE's way).
  const startKde = async () => {
    const p = await start({ remembersAll: true });
    kde = await startKdeShortcuts(testBus.address, p);
    return { p, kde };
  };
  const CORE_COMPONENT = '/component/tweakable_desktop_1_core_window';

  test('binds the shortcuts and relays their presses', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    const result = await shortcuts.bind([NEXT, STOP], ASK);
    assert.deepEqual(result, {
      available: true,
      version: 2,
      states: { [NEXT.id]: 'ok', [STOP.id]: 'ok' },
      triggers: { [NEXT.id]: 'CTRL+ALT+Right', [STOP.id]: 'CTRL+ALT+space' },
    });
    assert.deepEqual(p.dialogs, [[NEXT.id, STOP.id]]);
    assert.match(session(), /\/session\/\d+_\d+\/test_app$/);

    p.activate(session(), STOP.id);
    p.activate(session(), 'someone-else');
    p.activate('/another/session', NEXT.id);
    await until(() => seen.activated.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seen.activated, [STOP.id]);
  });

  test('registers under its menu entry, first, for a portal that wants an app id', async () => {
    const p = await start({ requireAppId: true });
    const { shortcuts } = startProgram(CORE_ENTRY);
    const result = bound(await shortcuts.bind([NEXT], ASK));
    assert.deepEqual(result.states, { [NEXT.id]: 'ok' });
    assert.deepEqual([...p.registered.values()], [CORE_ENTRY]);
  });

  test('says why when the portal wants an app id and there is none to give', async () => {
    await start({ requireAppId: true });
    const reason = refusal(await startProgram().shortcuts.bind([NEXT], ASK));
    assert.match(reason, /NotAllowed.*no menu entry found/);
  });

  test('goes on without a registry on an old portal', async () => {
    const p = await start({ noRegistry: true });
    const result = bound(await startProgram(CORE_ENTRY).shortcuts.bind([NEXT], ASK));
    assert.deepEqual(result.states, { [NEXT.id]: 'ok' });

    p.stop();
    await new Promise((r) => setTimeout(r, 30));
    await start({ noRegistry: true, requireAppId: true });
    const reason = refusal(await startProgram(CORE_ENTRY).shortcuts.bind([NEXT], ASK));
    assert.match(reason, new RegExp(`registering as "${CORE_ENTRY}" failed: .*UnknownMethod`));
  });

  test('is not asked again at the next launch', async () => {
    const p = await start();
    await startProgram().shortcuts.bind([NEXT, STOP], ASK);
    programs.splice(0).forEach((a) => a.close());
    p.sessions.clear(); // the first program's connection is gone

    const result = bound(await startProgram().shortcuts.bind([NEXT, STOP]));
    assert.deepEqual(result.states, { [NEXT.id]: 'ok', [STOP.id]: 'ok' });
    assert.equal(p.dialogs.length, 1);
  });

  test('asks about a changed key only, in a new session', async () => {
    const p = await start();
    const { shortcuts } = startProgram();
    await shortcuts.bind([NEXT, STOP], ASK);
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = bound(await shortcuts.bind([moved, STOP], ASK));
    assert.deepEqual(result.states, { [moved.id]: 'ok', [STOP.id]: 'ok' });
    assert.deepEqual(p.dialogs[1], [moved.id]);
    // One bind per session; the old key is forgotten by the desktop.
    assert.equal(p.sessions.size, 1);
    assert.deepEqual([...p.known.keys()].sort(), [moved.id, STOP.id].sort());
  });

  test('shows nothing without `ask`: only what the desktop already knows is bound', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    const nothing = bound(await shortcuts.bind([NEXT, STOP]));
    assert.deepEqual(nothing.states, { [NEXT.id]: 'unknown', [STOP.id]: 'unknown' });
    assert.deepEqual(p.dialogs, []);
    assert.equal(p.binds, 0);
    assert.equal(p.sessions.size, 0);

    await shortcuts.bind([STOP], ASK);
    const partial = bound(await shortcuts.bind([NEXT, STOP]));
    assert.deepEqual(partial.states, { [NEXT.id]: 'unknown', [STOP.id]: 'ok' });
    assert.deepEqual(p.dialogs, [[STOP.id]]);
    p.activate(session(), STOP.id);
    p.activate(session(), NEXT.id);
    await until(() => seen.activated.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seen.activated, [STOP.id]);
  });

  test('leaves a refused shortcut unknown, with nothing left open', async () => {
    const p = await start();
    p.answer = 'reject';
    const { shortcuts } = startProgram();
    const result = bound(await shortcuts.bind([NEXT, STOP], ASK));
    assert.deepEqual(result.states, { [NEXT.id]: 'unknown', [STOP.id]: 'unknown' });
    assert.equal(p.sessions.size, 0);
  });

  test('reports a shortcut the desktop knows without a key (a refusal KDE remembers)', async () => {
    const p = await start();
    const { shortcuts } = startProgram();
    await shortcuts.bind([STOP], ASK);
    p.answer = 'reject';
    const result = bound(await shortcuts.bind([NEXT, STOP], ASK));
    assert.deepEqual(result.states, { [NEXT.id]: 'unset', [STOP.id]: 'ok' });
    assert.equal(result.triggers[NEXT.id], '');
  });

  test('keeps the known shortcuts when the desktop cancels the whole bind', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    await shortcuts.bind([STOP], ASK);
    p.answer = 'reject';
    p.strictCancel = true;
    const result = bound(await shortcuts.bind([NEXT, STOP], ASK));
    // Refused once, then bound again without the refused one.
    assert.deepEqual(result.states, { [NEXT.id]: 'unknown', [STOP.id]: 'ok' });
    assert.equal(p.binds, 3);
    p.activate(session(), STOP.id);
    await until(() => seen.activated.length > 0);
    assert.deepEqual(seen.activated, [STOP.id]);
  });

  test('does not bind again on a version 1 portal that already lists everything', async () => {
    const p = await start({ version: 1 });
    await startProgram().shortcuts.bind([NEXT, STOP], ASK);
    assert.equal(p.binds, 1);
    programs.splice(0).forEach((a) => a.close());
    p.sessions.clear();

    const { shortcuts, seen } = startProgram();
    const result = bound(await shortcuts.bind([NEXT, STOP], ASK));
    assert.equal(result.version, 1);
    assert.deepEqual(result.states, { [NEXT.id]: 'ok', [STOP.id]: 'ok' });
    assert.equal(p.binds, 1);
    assert.equal(shortcuts.configure(), false);
    p.activate(session(), NEXT.id);
    await until(() => seen.activated.length > 0);
    assert.deepEqual(seen.activated, [NEXT.id]);
  });

  test('has KDE drop the rows of the keys it no longer binds', async () => {
    const { p, kde } = await startKde();
    const { shortcuts, seen } = startProgram(CORE_ENTRY);
    await shortcuts.bind([NEXT, STOP], ASK);
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = bound(await shortcuts.bind([moved, STOP], ASK));
    assert.deepEqual(result.states, { [moved.id]: 'ok', [STOP.id]: 'ok' });
    // The old key's row is gone, what the session holds is kept - and it was
    // asked while the session held its keys, each time.
    assert.deepEqual([...p.known.keys()].sort(), [moved.id, STOP.id].sort());
    assert.deepEqual(kde.cleanUps, [CORE_COMPONENT, CORE_COMPONENT]);
    assert.deepEqual(kde.sessionsAtCleanUp, [1, 1]);
    p.activate(session(), moved.id);
    await until(() => seen.activated.length > 0);
    assert.deepEqual(seen.activated, [moved.id]);
  });

  test('has KDE drop a refused key, and the one it replaced', async () => {
    const { p, kde } = await startKde();
    const { shortcuts } = startProgram(CORE_ENTRY);
    await shortcuts.bind([NEXT], ASK);
    // The key is changed (a new id, alone), and the dialog refused.
    p.answer = 'reject';
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = bound(await shortcuts.bind([moved], ASK));
    assert.deepEqual(result.states, { [moved.id]: 'unknown' });
    assert.equal(p.sessions.size, 0);
    assert.deepEqual([...p.known.keys()], []);
    assert.deepEqual(kde.sessionsAtCleanUp, [1, 0]);
  });

  test('asks KDE again while it still holds the session just closed', async () => {
    const { p, kde } = await startKde();
    const { shortcuts } = startProgram(CORE_ENTRY);
    await shortcuts.bind([NEXT], ASK);
    p.answer = 'reject';
    kde.lag = 2;
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    bound(await shortcuts.bind([moved], ASK));
    // Once while the first session held its key, then until nothing is left.
    assert.deepEqual([...p.known.keys()], []);
    assert.equal(kde.cleanUps.length, 4);
  });

  test('has KDE drop what is left when nothing is bound', async () => {
    const { p, kde } = await startKde();
    p.known.set('old-one', 'CTRL+ALT+o');
    bound(await startProgram(CORE_ENTRY).shortcuts.bind([]));
    assert.deepEqual([...p.known.keys()], []);
    assert.deepEqual(kde.cleanUps, [CORE_COMPONENT]);
  });

  test('keeps what the desktop holds when it cannot tell what that is', async () => {
    const { p, kde } = await startKde();
    await startProgram(CORE_ENTRY).shortcuts.bind([NEXT], ASK);
    programs.splice(0).forEach((a) => a.close());
    p.sessions.clear();
    p.listResponse = 2;
    kde.cleanUps.length = 0;

    const result = await startProgram(CORE_ENTRY).shortcuts.bind([NEXT]);
    assert.equal(result.available, false);
    assert.match(String('reason' in result && result.reason), /could not list the keys \(2\)/);
    assert.deepEqual([...p.known.keys()], [NEXT.id]);
    assert.deepEqual(kde.cleanUps, []);
  });

  test('leaves KDE alone without a menu entry to name the program', async () => {
    const { p, kde } = await startKde();
    p.known.set('old-one', 'CTRL+ALT+o');
    bound(await startProgram().shortcuts.bind([NEXT], ASK));
    assert.deepEqual(kde.cleanUps, []);
    assert.deepEqual([...p.known.keys()].sort(), [NEXT.id, 'old-one'].sort());
  });

  test('leaves KDE alone when the portal did not take its registration', async () => {
    const p = await start({ noRegistry: true, remembersAll: true });
    kde = await startKdeShortcuts(testBus.address, p, [CORE_ENTRY]);
    p.known.set('old-one', 'CTRL+ALT+o');
    bound(await startProgram(CORE_ENTRY).shortcuts.bind([NEXT], ASK));
    assert.deepEqual(kde.cleanUps, []);
    assert.deepEqual([...p.known.keys()].sort(), [NEXT.id, 'old-one'].sort());
  });

  test('does not have KDE tidy on a version 1 portal it did not bind again', async () => {
    const p = await start({ version: 1, remembersAll: true });
    kde = await startKdeShortcuts(testBus.address, p);
    await startProgram(CORE_ENTRY).shortcuts.bind([NEXT, STOP], ASK);
    assert.equal(kde.cleanUps.length, 1);
    programs.splice(0).forEach((a) => a.close());
    p.sessions.clear();
    p.held.clear();

    bound(await startProgram(CORE_ENTRY).shortcuts.bind([NEXT, STOP], ASK));
    assert.equal(p.binds, 1);
    assert.equal(kde.cleanUps.length, 1);
    assert.deepEqual([...p.known.keys()].sort(), [NEXT.id, STOP.id].sort());
  });

  test('gives up a bind that waits on its dialog when a newer one comes', async () => {
    const p = await start();
    p.answer = 'wait';
    const { shortcuts } = startProgram();
    const first = shortcuts.bind([NEXT], ASK);
    await until(() => p.dialogs.length === 1);
    p.answer = 'accept';
    const second = shortcuts.bind([STOP], ASK);
    assert.deepEqual(await first, { superseded: true });
    assert.deepEqual(bound(await second).states, { [STOP.id]: 'ok' });
    // The waiting dialog was closed, and one session is left.
    await until(() => p.closedRequests.length === 1);
    assert.equal(p.sessions.size, 1);
  });

  test('gives the keys back on release', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    await shortcuts.bind([NEXT], ASK);
    const held = session();
    await shortcuts.release();
    assert.equal(p.sessions.size, 0);
    p.activate(held, NEXT.id);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(seen.activated, []);
    assert.equal(seen.lost, 0);
    // And takes them again.
    assert.deepEqual(bound(await shortcuts.bind([NEXT], ASK)).states, { [NEXT.id]: 'ok' });
  });

  test('opens the system settings and follows a key changed there', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    await shortcuts.bind([NEXT, STOP], ASK);
    assert.equal(shortcuts.configure(), true);
    await until(() => p.configured.length === 1);
    assert.deepEqual(p.configured, [session()]);

    p.emit('ShortcutsChanged', 'oa(sa{sv})', [
      session(),
      [
        [NEXT.id, { trigger_description: variant('s', 'Meta+N') }],
        ['not-ours', { trigger_description: variant('s', 'X') }],
      ],
    ]);
    await until(() => seen.changed.length === 1);
    assert.deepEqual(seen.changed, [{ [NEXT.id]: 'Meta+N' }]);
  });

  test('tells when the portal goes away with the shortcuts', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    await shortcuts.bind([NEXT], ASK);
    p.stop();
    await until(() => seen.lost === 1);
    // Nothing to reach any more.
    refusal(await shortcuts.bind([NEXT], ASK));
    assert.equal(seen.lost, 1);
  });

  test('tells when the desktop closes the session', async () => {
    const p = await start();
    const { shortcuts, seen } = startProgram();
    await shortcuts.bind([NEXT], ASK);
    p.emit('Closed', 'a{sv}', [{}], SESSION_INTERFACE, session());
    await until(() => seen.lost === 1);
    assert.equal(shortcuts.configure(), false);
  });

  test('reports a desktop without the portal, or without its shortcuts', async () => {
    const { shortcuts } = startProgram();
    refusal(await shortcuts.bind([NEXT], ASK));

    await start({ noShortcuts: true });
    assert.match(refusal(await shortcuts.bind([NEXT], ASK)), /InvalidArgs/);
  });

  test('tells whether the portal can be used even with nothing to bind', async () => {
    const p = await start({ requireAppId: true });
    assert.deepEqual(bound(await startProgram(CORE_ENTRY).shortcuts.bind([])).states, {});
    refusal(await startProgram().shortcuts.bind([]));
    assert.equal(p.sessions.size, 0);
  });

  test('reports no session bus at all', async () => {
    const shortcuts = createDesktopShortcuts({
      token: 'test_app',
      connect: () => connectSessionBus({ address: 'unix:path=/nonexistent/bus' }),
    });
    refusal(await shortcuts.bind([NEXT], ASK));
  });

  test('stops quietly when closed during a bind', async () => {
    const p = await start();
    p.answer = 'wait';
    const { shortcuts, seen } = startProgram();
    const pending = shortcuts.bind([NEXT], ASK);
    await until(() => p.dialogs.length === 1);
    shortcuts.close();
    assert.deepEqual(await pending, { superseded: true });
    assert.equal(seen.lost, 0);
  });
});
