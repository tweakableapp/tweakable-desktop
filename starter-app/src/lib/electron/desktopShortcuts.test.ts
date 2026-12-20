//==============================================================================
// Unit tests for the shortcuts held by the desktop
// (electron/desktop-shortcuts.cjs): the key names, the Xwayland check, then
// the whole portal conversation against a stand-in portal on a real bus. The
// stand-in answers like KDE's (version 2: a dialog for the shortcuts it does
// not know, which it then remembers), with switches for the other behaviours.
// Beside it, a stand-in for KDE's own shortcut service, which drops the rows no
// session holds when asked to.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { dbus, desktopShortcuts, HAS_DBUS, startTestBus, type TestBus } from './testBus';

const { MESSAGE, variant } = dbus;
const {
  PORTAL_NAME,
  PORTAL_PATH,
  SHORTCUTS_INTERFACE,
  REQUEST_INTERFACE,
  SESSION_INTERFACE,
  REGISTRY_INTERFACE,
  KDE_SHORTCUTS_NAME,
  KDE_SHORTCUTS_PATH,
  KDE_SHORTCUTS_INTERFACE,
  KDE_COMPONENT_INTERFACE,
  findDesktopEntryId,
  accelToTrigger,
  displayIsXwayland,
  createDesktopShortcuts,
} = desktopShortcuts;

describe('accelToTrigger', () => {
  it('names modifiers and keys the portal way', () => {
    expect(accelToTrigger('Control+Alt+Right')).toBe('CTRL+ALT+Right');
    expect(accelToTrigger('Control+Alt+Space')).toBe('CTRL+ALT+space');
    expect(accelToTrigger('Control+Shift+K')).toBe('CTRL+SHIFT+k');
    expect(accelToTrigger('Super+5')).toBe('LOGO+5');
    expect(accelToTrigger('Alt+F12')).toBe('ALT+F12');
    expect(accelToTrigger('Control+PageDown')).toBe('CTRL+Next');
    expect(accelToTrigger("Control+'")).toBe('CTRL+apostrophe');
    expect(accelToTrigger('MediaPlayPause')).toBe('XF86AudioPlay');
    expect(accelToTrigger('MediaNextTrack')).toBe('XF86AudioNext');
  });

  it('marks the number pad', () => {
    expect(accelToTrigger('Control+Alt+num0')).toBe('CTRL+ALT+NUM+KP_0');
    expect(accelToTrigger('Control+numadd')).toBe('CTRL+NUM+KP_Add');
  });

  it('gives no trigger for what it cannot name', () => {
    expect(accelToTrigger('')).toBe('');
    expect(accelToTrigger('Control+VolumeUp')).toBe('');
    expect(accelToTrigger('Hyper+K')).toBe('');
    expect(accelToTrigger('Control++')).toBe('');
  });
});

// Not on Windows: the check compares file owners, and Windows has none (every
// file reads as owned by 0). No desktop portal exists there either.
describe.skipIf(process.platform === 'win32')('displayIsXwayland', () => {
  const procDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-proc-'));
  const addProcess = (pid: number, ...args: string[]) => {
    fs.mkdirSync(path.join(procDir, String(pid)));
    fs.writeFileSync(path.join(procDir, String(pid), 'cmdline'), args.join('\0') + '\0');
  };
  addProcess(100, '/usr/bin/Xwayland', ':1', '-auth', '/run/user/1000/xauth', '-rootless');
  addProcess(200, '/usr/lib/Xorg', ':10', '-auth', '.Xauthority');
  addProcess(300, 'grep', 'Xwayland', ':10');
  fs.mkdirSync(path.join(procDir, 'self'));
  afterAll(() => fs.rmSync(procDir, { recursive: true, force: true }));

  it('is true for the display an Xwayland serves', () => {
    expect(displayIsXwayland({ display: ':1', procDir })).toBe(true);
    expect(displayIsXwayland({ display: ':1.0', procDir })).toBe(true);
    expect(displayIsXwayland({ display: 'unix:1', procDir })).toBe(true);
  });

  it('is false for another X server, another host, or no display', () => {
    expect(displayIsXwayland({ display: ':10', procDir })).toBe(false);
    expect(displayIsXwayland({ display: ':0', procDir })).toBe(false);
    expect(displayIsXwayland({ display: 'remote:1', procDir })).toBe(false);
    expect(displayIsXwayland({ display: '', procDir })).toBe(false);
    expect(displayIsXwayland({ display: ':1', procDir: '/nonexistent' })).toBe(false);
  });
});

describe('findDesktopEntryId', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-home-'));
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
  entry(userApps, 'tweakable-app-player-2', [
    'Name=Player',
    'Exec="/opt/kit2/core" --app=player %U',
    'StartupWMClass=My Player',
  ]);
  entry(userApps, 'tweakable-app-player-1', [
    'Name=Player',
    'Exec="/opt/kit1/core" --app=player %U',
    'StartupWMClass=My Player',
    '',
    '[Desktop Action New]',
    'StartupWMClass=Other App',
  ]);
  entry(userApps, 'hidden-one', ['StartupWMClass=Hidden App', 'Hidden=true']);
  entry(systemApps, 'org.example.Viewer', ['Exec=viewer %f', 'StartupWMClass=Viewer']);
  fs.writeFileSync(
    path.join(userApps, 'a-link.desktop'),
    '[Desktop Entry]\nType=Link\nStartupWMClass=Viewer\n',
  );
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

  const find = (wmClass: string, execPath = '') =>
    findDesktopEntryId({
      wmClass,
      execPath,
      home,
      env: { XDG_DATA_DIRS: `${system}:/nonexistent` },
    });

  it('finds the entry by its window class, in the user and the system folders', () => {
    expect(find('Viewer')).toBe('org.example.Viewer');
    expect(find('My Player')).toBe('tweakable-app-player-1');
  });

  it('prefers the entry that starts this program', () => {
    expect(find('My Player', '/opt/kit2/core')).toBe('tweakable-app-player-2');
    expect(find('My Player', '/opt/kit1/core')).toBe('tweakable-app-player-1');
  });

  it('finds nothing for an app without a launcher', () => {
    expect(find('Nobody')).toBe('');
    expect(find('')).toBe('');
    expect(find('Hidden App')).toBe('');
    expect(find('Other App')).toBe('');
    expect(findDesktopEntryId({ wmClass: 'Viewer', home: '/nonexistent', env: {} })).toBe('');
  });

  it('follows XDG_DATA_HOME', () => {
    const env = { XDG_DATA_HOME: system, XDG_DATA_DIRS: '/nonexistent' };
    expect(findDesktopEntryId({ wmClass: 'Viewer', home: '/nonexistent', env })).toBe(
      'org.example.Viewer',
    );
  });
});

/**
 * How the stand-in portal answers a dialog: accept the new shortcuts, refuse
 * them, or leave the dialog open ('wait').
 */
type Answer = 'accept' | 'reject' | 'wait';

/**
 * A stand-in for the desktop portal, on its own bus connection.
 */
async function startPortal(
  address: string,
  opts: {
    version?: number;
    noShortcuts?: boolean;
    /**
     * A recent portal: no session for an app that did not register its id.
     */
    requireAppId?: boolean;
    /**
     * An old portal: it has no registry.
     */
    noRegistry?: boolean;
    /**
     * KDE's way: a bind does not make the desktop forget the ids it is no
     * longer given (they stay listed until its shortcut service is asked to
     * tidy).
     */
    remembersAll?: boolean;
  } = {},
) {
  const bus = await dbus.connectSessionBus({ address });
  const version = opts.version ?? 2;
  // What the "desktop" remembers for the app: id -> its key ('' = none).
  const known = new Map<string, string>();
  const sessions = new Set<string>();
  // The ids each open session bound, and those of the sessions closed since
  // the last clean-up of the KDE stand-in.
  const held = new Map<string, string[]>();
  const released: string[] = [];
  // Per connection: the app id it registered, and whether it already asked
  // the portal something (a registration must come first).
  const registered = new Map<string, string>();
  const spoke = new Set<string>();
  const state = {
    registered,
    bus,
    known,
    sessions,
    held,
    released,
    /**
     * How the next dialogs are answered.
     */
    answer: 'accept' as Answer,
    /**
     * A refused dialog cancels the whole bind even when known shortcuts came
     * with it (GNOME's way); KDE answers "done" then.
     */
    strictCancel: false,
    /**
     * The response ListShortcuts gives (not 0: the portal could not tell).
     */
    listResponse: 0,
    /**
     * The ids each dialog asked about.
     */
    dialogs: [] as string[][],
    binds: 0,
    closedRequests: [] as string[],
    configured: [] as string[],
    emit(
      member: string,
      signature: string,
      body: unknown[],
      iface = SHORTCUTS_INTERFACE,
      at = PORTAL_PATH,
    ) {
      bus.send({ type: MESSAGE.SIGNAL, path: at, interface: iface, member, signature, body });
    },
    activate(session: string, id: string) {
      state.emit('Activated', 'osta{sv}', [session, id, 0, {}]);
    },
    stop: () => bus.close(),
  };
  const described = () =>
    variant(
      'a(sa{sv})',
      [...known].map(([id, key]) => [
        id,
        { description: variant('s', id), trigger_description: variant('s', key) },
      ]),
    );
  const respond = (request: string, response: number, results: Record<string, unknown> = {}) =>
    state.emit('Response', 'ua{sv}', [response, results], REQUEST_INTERFACE, request);

  bus.onCall((m: any) => {
    const reply = (signature = '', body: unknown[] = []) =>
      bus.send({
        type: MESSAGE.RETURN,
        replySerial: m.serial,
        destination: m.sender,
        signature,
        body,
      });
    const fail = (name: string) =>
      bus.send({
        type: MESSAGE.ERROR,
        errorName: name,
        replySerial: m.serial,
        destination: m.sender,
      });
    const sender = m.sender.slice(1).replace(/\./g, '_');
    const requestPath = (options: any) =>
      `${PORTAL_PATH}/request/${sender}/${options.handle_token}`;

    if (m.interface === REGISTRY_INTERFACE) {
      if (opts.noRegistry) return false;
      if (spoke.has(m.sender) || registered.has(m.sender)) {
        return (fail('org.freedesktop.portal.Error.Failed'), true);
      }
      registered.set(m.sender, m.body[0]);
      return (reply(), true);
    }
    spoke.add(m.sender);
    if (m.interface === 'org.freedesktop.DBus.Properties' && m.member === 'Get') {
      if (opts.noShortcuts || m.body[0] !== SHORTCUTS_INTERFACE) {
        return (fail('org.freedesktop.DBus.Error.InvalidArgs'), true);
      }
      return (reply('v', [variant('u', version)]), true);
    }
    if (m.interface === SESSION_INTERFACE && m.member === 'Close') {
      sessions.delete(m.path);
      released.push(...(held.get(m.path) ?? []));
      held.delete(m.path);
      return (reply(), true);
    }
    if (m.interface === REQUEST_INTERFACE && m.member === 'Close') {
      state.closedRequests.push(m.path);
      return (reply(), true);
    }
    if (m.interface !== SHORTCUTS_INTERFACE) return false;
    if (m.member === 'CreateSession') {
      if (opts.requireAppId && !registered.has(m.sender)) {
        return (fail('org.freedesktop.portal.Error.NotAllowed'), true);
      }
      const [options] = m.body;
      const session = `${PORTAL_PATH}/session/${sender}/${options.session_handle_token}`;
      const request = requestPath(options);
      reply('o', [request]);
      if (sessions.has(session)) return (respond(request, 2), true);
      sessions.add(session);
      return (respond(request, 0, { session_handle: variant('s', session) }), true);
    }
    if (m.member === 'ListShortcuts') {
      const request = requestPath(m.body[1]);
      reply('o', [request]);
      if (state.listResponse !== 0) return (respond(request, state.listResponse), true);
      return (respond(request, 0, { shortcuts: described() }), true);
    }
    if (m.member === 'ConfigureShortcuts') {
      state.configured.push(m.body[0]);
      return (reply(), true);
    }
    if (m.member === 'BindShortcuts') {
      const [session, shortcuts, , options] = m.body as [string, [string, any][], string, any];
      const request = requestPath(options);
      reply('o', [request]);
      state.binds++;
      const ids = shortcuts.map(([id]) => id);
      const fresh = shortcuts.filter(([id]) => !known.has(id));
      const returning = ids.filter((id) => known.has(id));
      // The bind replaces what is remembered: the rest is forgotten (unless
      // the desktop remembers everything).
      const finish = (accepted: boolean) => {
        if (!opts.remembersAll) {
          for (const id of [...known.keys()]) if (!ids.includes(id)) known.delete(id);
        }
        if (!accepted && state.strictCancel) return respond(request, 1);
        for (const [id, props] of fresh)
          known.set(id, accepted ? props.preferred_trigger || '' : '');
        if (!accepted && !returning.length) return respond(request, 1);
        return respond(request, 0, { shortcuts: described() });
      };
      // The session holds what it asks about from now on, refused or not.
      held.set(session, ids);
      if (!fresh.length) return (finish(true), true);
      state.dialogs.push(fresh.map(([id]) => id));
      if (state.answer !== 'wait') finish(state.answer === 'accept');
      return true;
    }
    return false;
  });
  await bus.call({
    destination: dbus.BUS_NAME,
    path: dbus.BUS_PATH,
    interface: dbus.BUS_NAME,
    member: 'RequestName',
    signature: 'su',
    body: [PORTAL_NAME, 0],
  });
  return state;
}

/**
 * A stand-in for KDE's own shortcut service (KGlobalAccel), over what the
 * stand-in `portal` remembers: it knows an app by the id it registered at the
 * portal (and those of `others`), and its clean-up makes the portal forget the
 * ids no open session holds.
 */
async function startKdeShortcuts(
  address: string,
  portal: Awaited<ReturnType<typeof startPortal>>,
  others: string[] = [],
) {
  const bus = await dbus.connectSessionBus({ address });
  const componentPath = (id: string) => `/component/${id.replace(/[^A-Za-z0-9]/g, '_')}`;
  const state = {
    /**
     * The object of each clean-up asked for, in order.
     */
    cleanUps: [] as string[],
    /**
     * How many open sessions there were at each clean-up.
     */
    sessionsAtCleanUp: [] as number[],
    /**
     * For how many more clean-ups the ids of the sessions just closed still
     * count as held (KDE lets go of a session a moment after its end).
     */
    lag: 0,
    stop: () => bus.close(),
  };
  bus.onCall((m: any) => {
    const reply = (signature: string, body: unknown[]) =>
      bus.send({
        type: MESSAGE.RETURN,
        replySerial: m.serial,
        destination: m.sender,
        signature,
        body,
      });
    const components = [...portal.registered.values(), ...others];
    if (m.interface === KDE_SHORTCUTS_INTERFACE && m.member === 'getComponent') {
      // An app it holds nothing for is not known to it.
      const unknown = !components.includes(m.body[0]) || !portal.known.size;
      if (m.path !== KDE_SHORTCUTS_PATH || unknown) {
        bus.send({
          type: MESSAGE.ERROR,
          errorName: 'org.kde.kglobalaccel.NoSuchComponent',
          replySerial: m.serial,
          destination: m.sender,
        });
        return true;
      }
      return (reply('o', [componentPath(m.body[0])]), true);
    }
    if (m.interface === KDE_COMPONENT_INTERFACE && m.member === 'cleanUp') {
      if (!components.some((id) => componentPath(id) === m.path)) return false;
      state.cleanUps.push(m.path);
      state.sessionsAtCleanUp.push(portal.sessions.size);
      const inUse = new Set([...portal.held.values()].flat());
      if (state.lag > 0) {
        state.lag--;
        for (const id of portal.released) inUse.add(id);
      } else {
        portal.released.length = 0;
      }
      let changed = false;
      for (const id of [...portal.known.keys()]) {
        if (!inUse.has(id)) changed = portal.known.delete(id) || changed;
      }
      return (reply('b', [changed]), true);
    }
    return false;
  });
  await bus.call({
    destination: dbus.BUS_NAME,
    path: dbus.BUS_PATH,
    interface: dbus.BUS_NAME,
    member: 'RequestName',
    signature: 'su',
    body: [KDE_SHORTCUTS_NAME, 0],
  });
  return state;
}

describe.skipIf(!HAS_DBUS)('the portal conversation', () => {
  let testBus: TestBus;
  let portal: Awaited<ReturnType<typeof startPortal>> | null = null;
  let kde: Awaited<ReturnType<typeof startKdeShortcuts>> | null = null;
  const apps: { close: () => void }[] = [];

  beforeAll(async () => {
    testBus = await startTestBus();
  });
  afterAll(() => testBus.stop());
  afterEach(async () => {
    for (const app of apps.splice(0)) app.close();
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

  /**
   * The app's side, with everything it reports recorded.
   */
  function startApp(appId = '') {
    const seen = {
      activated: [] as string[],
      changed: [] as Record<string, string>[],
      lost: 0,
    };
    const shortcuts = createDesktopShortcuts({
      token: 'test_app',
      appId,
      connect: () => dbus.connectSessionBus({ address: testBus.address }),
      onActivated: (id: string) => seen.activated.push(id),
      onChanged: (t: Record<string, string>) => seen.changed.push(t),
      onLost: () => seen.lost++,
    });
    apps.push(shortcuts);
    return { shortcuts, seen };
  }

  /**
   * A bind that may open the desktop's dialog (what a user's action does).
   */
  const ASK = { ask: true };

  const session = () => [...portal!.sessions][0];
  // KDE's own shortcut service beside the portal, which then remembers every
  // id it was given (KDE's way).
  const startKde = async () => {
    const p = (portal = await startPortal(testBus.address, { remembersAll: true }));
    const k = (kde = await startKdeShortcuts(testBus.address, p));
    return { p, k };
  };
  const APP_ENTRY = 'tweakable-app-player-1';
  const APP_COMPONENT = '/component/tweakable_app_player_1';

  it('binds the shortcuts and relays their presses', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    const result = await shortcuts.bind([NEXT, STOP], ASK);
    expect(result).toEqual({
      available: true,
      version: 2,
      states: { [NEXT.id]: 'ok', [STOP.id]: 'ok' },
      triggers: { [NEXT.id]: 'CTRL+ALT+Right', [STOP.id]: 'CTRL+ALT+space' },
    });
    expect(portal.dialogs).toEqual([[NEXT.id, STOP.id]]);
    expect(session()).toMatch(/\/session\/\d+_\d+\/test_app$/);

    portal.activate(session(), STOP.id);
    portal.activate(session(), 'someone-else');
    portal.activate('/another/session', NEXT.id);
    await expect.poll(() => seen.activated).toEqual([STOP.id]);
  });

  it('registers under its menu entry, first, for a portal that wants an app id', async () => {
    portal = await startPortal(testBus.address, { requireAppId: true });
    const { shortcuts } = startApp('tweakable-app-player-1');
    const result = await shortcuts.bind([NEXT], ASK);
    expect(result.states).toEqual({ [NEXT.id]: 'ok' });
    expect([...portal.registered.values()]).toEqual(['tweakable-app-player-1']);
  });

  it('says why when the portal wants an app id and there is none to give', async () => {
    portal = await startPortal(testBus.address, { requireAppId: true });
    const result = await startApp().shortcuts.bind([NEXT], ASK);
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/NotAllowed.*no menu entry found/);
  });

  it('goes on without a registry on an old portal', async () => {
    portal = await startPortal(testBus.address, { noRegistry: true });
    const result = await startApp('tweakable-app-player-1').shortcuts.bind([NEXT], ASK);
    expect(result.states).toEqual({ [NEXT.id]: 'ok' });

    portal.stop();
    await new Promise((r) => setTimeout(r, 30));
    portal = await startPortal(testBus.address, { noRegistry: true, requireAppId: true });
    const refused = await startApp('tweakable-app-player-1').shortcuts.bind([NEXT], ASK);
    expect(refused.reason).toMatch(
      /registering as "tweakable-app-player-1" failed: .*UnknownMethod/,
    );
  });

  it('is not asked again at the next launch', async () => {
    portal = await startPortal(testBus.address);
    await startApp().shortcuts.bind([NEXT, STOP], ASK);
    apps.splice(0).forEach((a) => a.close());
    await expect.poll(() => portal!.sessions.size >= 0).toBe(true);
    portal.sessions.clear(); // the first app's connection is gone

    const result = await startApp().shortcuts.bind([NEXT, STOP], ASK);
    expect(result.states).toEqual({ [NEXT.id]: 'ok', [STOP.id]: 'ok' });
    expect(portal.dialogs).toHaveLength(1);
  });

  it('asks about a changed key only, in a new session', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts } = startApp();
    await shortcuts.bind([NEXT, STOP], ASK);
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = await shortcuts.bind([moved, STOP], ASK);
    expect(result.states).toEqual({ [moved.id]: 'ok', [STOP.id]: 'ok' });
    expect(portal.dialogs[1]).toEqual([moved.id]);
    // One bind per session; the old key is forgotten by the desktop.
    expect(portal.sessions.size).toBe(1);
    expect([...portal.known.keys()].sort()).toEqual([moved.id, STOP.id].sort());
  });

  it('shows nothing without `ask`: only what the desktop already knows is bound', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    const nothing = await shortcuts.bind([NEXT, STOP]);
    expect(nothing.states).toEqual({ [NEXT.id]: 'unknown', [STOP.id]: 'unknown' });
    expect(portal.dialogs).toEqual([]);
    expect(portal.binds).toBe(0);
    expect(portal.sessions.size).toBe(0);

    await shortcuts.bind([STOP], ASK);
    const partial = await shortcuts.bind([NEXT, STOP]);
    expect(partial.states).toEqual({ [NEXT.id]: 'unknown', [STOP.id]: 'ok' });
    expect(portal.dialogs).toEqual([[STOP.id]]);
    portal.activate(session(), STOP.id);
    portal.activate(session(), NEXT.id);
    await expect.poll(() => seen.activated).toEqual([STOP.id]);
  });

  it('leaves a refused shortcut unknown, with nothing left open', async () => {
    portal = await startPortal(testBus.address);
    portal.answer = 'reject';
    const { shortcuts } = startApp();
    const result = await shortcuts.bind([NEXT, STOP], ASK);
    expect(result).toMatchObject({
      available: true,
      states: { [NEXT.id]: 'unknown', [STOP.id]: 'unknown' },
    });
    expect(portal.sessions.size).toBe(0);
  });

  it('reports a shortcut the desktop knows without a key (a refusal KDE remembers)', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts } = startApp();
    await shortcuts.bind([STOP], ASK);
    portal.answer = 'reject';
    const result = await shortcuts.bind([NEXT, STOP], ASK);
    expect(result.states).toEqual({ [NEXT.id]: 'unset', [STOP.id]: 'ok' });
    expect(result.triggers[NEXT.id]).toBe('');
  });

  it('keeps the known shortcuts when the desktop cancels the whole bind', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    await shortcuts.bind([STOP], ASK);
    portal.answer = 'reject';
    portal.strictCancel = true;
    const result = await shortcuts.bind([NEXT, STOP], ASK);
    // Refused once, then bound again without the refused one.
    expect(result.states).toEqual({ [NEXT.id]: 'unknown', [STOP.id]: 'ok' });
    expect(portal.binds).toBe(3);
    portal.activate(session(), STOP.id);
    await expect.poll(() => seen.activated).toEqual([STOP.id]);
  });

  it('does not bind again on a version 1 portal that already lists everything', async () => {
    portal = await startPortal(testBus.address, { version: 1 });
    await startApp().shortcuts.bind([NEXT, STOP], ASK);
    expect(portal.binds).toBe(1);
    apps.splice(0).forEach((a) => a.close());
    portal.sessions.clear();

    const { shortcuts, seen } = startApp();
    const result = await shortcuts.bind([NEXT, STOP], ASK);
    expect(result).toMatchObject({ version: 1, states: { [NEXT.id]: 'ok', [STOP.id]: 'ok' } });
    expect(portal.binds).toBe(1);
    expect(shortcuts.configure()).toBe(false);
    portal.activate(session(), NEXT.id);
    await expect.poll(() => seen.activated).toEqual([NEXT.id]);
  });

  it('has KDE drop the rows of the keys it no longer binds', async () => {
    const { p, k } = await startKde();
    const { shortcuts, seen } = startApp(APP_ENTRY);
    await shortcuts.bind([NEXT, STOP], ASK);
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = await shortcuts.bind([moved, STOP], ASK);
    expect(result.states).toEqual({ [moved.id]: 'ok', [STOP.id]: 'ok' });
    // The old key's row is gone, what the session holds is kept - and it was
    // asked while the session held its keys, each time.
    expect([...p.known.keys()].sort()).toEqual([moved.id, STOP.id].sort());
    expect(k.cleanUps).toEqual([APP_COMPONENT, APP_COMPONENT]);
    expect(k.sessionsAtCleanUp).toEqual([1, 1]);
    p.activate(session(), moved.id);
    await expect.poll(() => seen.activated).toEqual([moved.id]);
  });

  it('has KDE drop a refused key, and the one it replaced', async () => {
    const { p, k } = await startKde();
    const { shortcuts } = startApp(APP_ENTRY);
    await shortcuts.bind([NEXT], ASK);
    // The key is changed (a new id, alone), and the dialog refused.
    p.answer = 'reject';
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = await shortcuts.bind([moved], ASK);
    expect(result.states).toEqual({ [moved.id]: 'unknown' });
    expect(p.sessions.size).toBe(0);
    expect([...p.known.keys()]).toEqual([]);
    expect(k.sessionsAtCleanUp).toEqual([1, 0]);
  });

  it('asks KDE again while it still holds the session just closed', async () => {
    const { p, k } = await startKde();
    const { shortcuts } = startApp(APP_ENTRY);
    await shortcuts.bind([NEXT], ASK);
    p.answer = 'reject';
    k.lag = 2;
    const moved = { ...NEXT, id: 'next-Control_Alt_N', trigger: 'CTRL+ALT+n' };
    const result = await shortcuts.bind([moved], ASK);
    expect(result.available).toBe(true);
    // Once while the first session held its key, then until nothing is left.
    expect([...p.known.keys()]).toEqual([]);
    expect(k.cleanUps).toHaveLength(4);
  });

  it('has KDE drop what is left when nothing is bound', async () => {
    const { p, k } = await startKde();
    p.known.set('old-one', 'CTRL+ALT+o');
    const result = await startApp(APP_ENTRY).shortcuts.bind([]);
    expect(result.available).toBe(true);
    expect([...p.known.keys()]).toEqual([]);
    expect(k.cleanUps).toEqual([APP_COMPONENT]);
  });

  it('keeps what the desktop holds when it cannot tell what that is', async () => {
    const { p, k } = await startKde();
    await startApp(APP_ENTRY).shortcuts.bind([NEXT], ASK);
    apps.splice(0).forEach((a) => a.close());
    p.sessions.clear();
    p.listResponse = 2;
    k.cleanUps.length = 0;

    const result = await startApp(APP_ENTRY).shortcuts.bind([NEXT]);
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/could not list the keys \(2\)/);
    // Not taken for "the desktop knows nothing": KDE's row stays.
    expect([...p.known.keys()]).toEqual([NEXT.id]);
    expect(k.cleanUps).toEqual([]);
  });

  it('leaves KDE alone without a menu entry to name the app', async () => {
    const { p, k } = await startKde();
    p.known.set('old-one', 'CTRL+ALT+o');
    const result = await startApp().shortcuts.bind([NEXT], ASK);
    expect(result.available).toBe(true);
    expect(k.cleanUps).toEqual([]);
    expect([...p.known.keys()].sort()).toEqual([NEXT.id, 'old-one'].sort());
  });

  it('leaves KDE alone when the portal did not take its registration', async () => {
    const p = (portal = await startPortal(testBus.address, {
      noRegistry: true,
      remembersAll: true,
    }));
    const k = (kde = await startKdeShortcuts(testBus.address, p, [APP_ENTRY]));
    p.known.set('old-one', 'CTRL+ALT+o');
    const result = await startApp(APP_ENTRY).shortcuts.bind([NEXT], ASK);
    expect(result.available).toBe(true);
    expect(k.cleanUps).toEqual([]);
    expect([...p.known.keys()].sort()).toEqual([NEXT.id, 'old-one'].sort());
  });

  it('does not have KDE tidy on a version 1 portal it did not bind again', async () => {
    const p = (portal = await startPortal(testBus.address, { version: 1, remembersAll: true }));
    const k = (kde = await startKdeShortcuts(testBus.address, p));
    await startApp(APP_ENTRY).shortcuts.bind([NEXT, STOP], ASK);
    expect(k.cleanUps).toHaveLength(1);
    apps.splice(0).forEach((a) => a.close());
    p.sessions.clear();
    p.held.clear();

    const result = await startApp(APP_ENTRY).shortcuts.bind([NEXT, STOP], ASK);
    expect(result.available).toBe(true);
    expect(p.binds).toBe(1);
    expect(k.cleanUps).toHaveLength(1);
    expect([...p.known.keys()].sort()).toEqual([NEXT.id, STOP.id].sort());
  });

  it('gives up a bind that waits on its dialog when a newer one comes', async () => {
    portal = await startPortal(testBus.address);
    portal.answer = 'wait';
    const { shortcuts } = startApp();
    const first = shortcuts.bind([NEXT], ASK);
    await expect.poll(() => portal!.dialogs.length).toBe(1);
    portal.answer = 'accept';
    const second = shortcuts.bind([STOP], ASK);
    await expect(first).resolves.toEqual({ superseded: true });
    expect((await second).states).toEqual({ [STOP.id]: 'ok' });
    // The waiting dialog was closed, and one session is left.
    await expect.poll(() => portal!.closedRequests.length).toBe(1);
    expect(portal.sessions.size).toBe(1);
  });

  it('gives the keys back on release', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    await shortcuts.bind([NEXT], ASK);
    const bound = session();
    await shortcuts.release();
    expect(portal.sessions.size).toBe(0);
    portal.activate(bound, NEXT.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.activated).toEqual([]);
    expect(seen.lost).toBe(0);
    // And takes them again.
    expect((await shortcuts.bind([NEXT], ASK)).states).toEqual({ [NEXT.id]: 'ok' });
  });

  it('opens the system settings and follows a key changed there', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    await shortcuts.bind([NEXT, STOP], ASK);
    expect(shortcuts.configure()).toBe(true);
    await expect.poll(() => portal!.configured).toEqual([session()]);

    portal.emit('ShortcutsChanged', 'oa(sa{sv})', [
      session(),
      [
        [NEXT.id, { trigger_description: variant('s', 'Meta+N') }],
        ['not-ours', { trigger_description: variant('s', 'X') }],
      ],
    ]);
    await expect.poll(() => seen.changed).toEqual([{ [NEXT.id]: 'Meta+N' }]);
  });

  it('tells when the portal goes away with the shortcuts', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    await shortcuts.bind([NEXT], ASK);
    portal.stop();
    await expect.poll(() => seen.lost).toBe(1);
    // Nothing to reach any more.
    expect(await shortcuts.bind([NEXT], ASK)).toMatchObject({ available: false });
    expect(seen.lost).toBe(1);
  });

  it('tells when the desktop closes the session', async () => {
    portal = await startPortal(testBus.address);
    const { shortcuts, seen } = startApp();
    await shortcuts.bind([NEXT], ASK);
    portal.emit('Closed', 'a{sv}', [{}], SESSION_INTERFACE, session());
    await expect.poll(() => seen.lost).toBe(1);
    expect(shortcuts.configure()).toBe(false);
  });

  it('reports a desktop without the portal, or without its shortcuts', async () => {
    const { shortcuts } = startApp();
    expect(await shortcuts.bind([NEXT], ASK)).toMatchObject({ available: false });

    portal = await startPortal(testBus.address, { noShortcuts: true });
    const result = await shortcuts.bind([NEXT], ASK);
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/InvalidArgs/);
  });

  it('tells whether the portal can be used even with nothing to bind', async () => {
    portal = await startPortal(testBus.address, { requireAppId: true });
    expect(await startApp('tweakable-app-player-1').shortcuts.bind([])).toMatchObject({
      available: true,
      states: {},
    });
    expect(await startApp().shortcuts.bind([])).toMatchObject({ available: false });
    expect(portal.sessions.size).toBe(0);
  });

  it('reports no session bus at all', async () => {
    const shortcuts = createDesktopShortcuts({
      token: 'test_app',
      connect: () => dbus.connectSessionBus({ address: 'unix:path=/nonexistent/bus' }),
    });
    expect(await shortcuts.bind([NEXT], ASK)).toMatchObject({ available: false });
  });

  it('stops quietly when closed during a bind', async () => {
    portal = await startPortal(testBus.address);
    portal.answer = 'wait';
    const { shortcuts, seen } = startApp();
    const pending = shortcuts.bind([NEXT], ASK);
    await expect.poll(() => portal!.dialogs.length).toBe(1);
    shortcuts.close();
    await expect(pending).resolves.toEqual({ superseded: true });
    expect(seen.lost).toBe(0);
  });
});
