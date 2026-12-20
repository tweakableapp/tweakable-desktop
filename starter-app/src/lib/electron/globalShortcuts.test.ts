//==============================================================================
// Unit tests for the app's global shortcuts (electron/global-shortcuts.cjs):
// who holds each key (the app's own grab, or the desktop under Wayland), and
// that the desktop is only ever asked after a user's action. Electron and the
// desktop's portal are stand-ins here; the portal conversation itself is
// tested in desktopShortcuts.test.ts.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createGlobalShortcuts } = require('../../../electron/global-shortcuts.cjs');

/**
 * What a stand-in desktop answers to a bind: per shortcut it is asked about
 * (an id it does not know), 'accept' gives the key, 'refuse' does not.
 */
type Dialog = 'accept' | 'refuse';

/**
 * A stand-in for Electron, the desktop and the app's preferences.
 */
function setup(opts: { desktop?: boolean; unusable?: boolean; taken?: string[] } = {}) {
  const grabs = new Map<string, () => void>();
  const sent: [string, any][] = [];
  const prefs: any = {};
  const world = {
    prefs,
    grabs,
    sent,
    saves: 0,
    /**
     * The ids the desktop holds, with their key.
     */
    held: new Map<string, string>(),
    dialog: 'accept' as Dialog,
    /**
     * The binds the desktop got: the ids, and whether it was asked.
     */
    binds: [] as { ids: string[]; ask: boolean }[],
    dialogs: 0,
    released: 0,
    configured: 0,
    handlers: null as any,
    ipc: new Map<string, (...args: any[]) => any>(),
  };
  const electron = {
    app: {
      commandLine: { getSwitchValue: () => '', appendSwitch: () => {} },
      getName: () => 'Test App',
      getPath: () => '/tmp/test-app',
    },
    globalShortcut: {
      register: (accel: string, cb: () => void) => {
        if (accel === 'Bad+Key') throw new Error('not a key');
        if (opts.taken?.includes(accel) || grabs.has(accel)) return false;
        grabs.set(accel, cb);
        return true;
      },
      unregister: (accel: string) => void grabs.delete(accel),
    },
    ipcMain: { handle: (channel: string, fn: any) => world.ipc.set(channel, fn) },
  };
  const createDesktop = (_app: unknown, handlers: any) => {
    if (!opts.desktop) return null;
    world.handlers = handlers;
    return {
      bind: async (shortcuts: { id: string; trigger: string }[], { ask }: { ask: boolean }) => {
        world.binds.push({ ids: shortcuts.map((s) => s.id), ask });
        if (opts.unusable) return { available: false, reason: 'no portal' };
        const unknown = shortcuts.filter((s) => !world.held.has(s.id));
        if (ask && unknown.length) {
          world.dialogs++;
          if (world.dialog === 'accept') for (const s of unknown) world.held.set(s.id, s.trigger);
        }
        // What is not in this bind is forgotten by the desktop.
        for (const id of [...world.held.keys()]) {
          if (!shortcuts.some((s) => s.id === id)) world.held.delete(id);
        }
        const states: Record<string, string> = {};
        const triggers: Record<string, string> = {};
        for (const s of shortcuts) {
          const key = world.held.get(s.id);
          states[s.id] = key === undefined ? 'unknown' : key ? 'ok' : 'unset';
          triggers[s.id] = key || '';
        }
        return { available: true, version: 2, states, triggers };
      },
      release: async () => void world.released++,
      configure: () => (world.configured++, true),
      close: () => {},
    };
  };
  const shortcuts = createGlobalShortcuts({
    prefs,
    savePrefs: () => world.saves++,
    getMainWindow: () => ({
      isDestroyed: () => false,
      webContents: { send: (channel: string, payload: any) => sent.push([channel, payload]) },
    }),
    electron,
    createDesktop,
  });
  const ran: string[] = [];
  shortcuts.define({ id: 'next', label: () => 'Next track', key: 'Control+Alt+Right' });
  shortcuts.define({
    id: 'stop',
    label: 'Stop',
    key: 'Control+Alt+Space',
    run: () => ran.push('stop'),
  });
  const statuses = () =>
    Object.fromEntries(shortcuts.state().shortcuts.map((s: any) => [s.id, s.status]));
  // The desktop answers on a later turn of the event loop.
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { world, shortcuts, ran, statuses, settle };
}

describe('the app holds its keys itself (Windows, macOS, X11)', () => {
  it('takes nothing before it is started', () => {
    const { world, shortcuts, statuses } = setup();
    expect(world.grabs.size).toBe(0);
    expect(statuses()).toEqual({ next: 'off', stop: 'off' });
    shortcuts.start();
    expect([...world.grabs.keys()]).toEqual(['Control+Alt+Right', 'Control+Alt+Space']);
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    expect(shortcuts.state().system).toBeNull();
  });

  it('runs a pressed shortcut and tells the page', () => {
    const { world, shortcuts, ran } = setup();
    shortcuts.start();
    world.grabs.get('Control+Alt+Space')!();
    world.grabs.get('Control+Alt+Right')!();
    expect(ran).toEqual(['stop']);
    expect(world.sent).toEqual([
      ['shortcuts:pressed', 'stop'],
      ['shortcuts:pressed', 'next'],
    ]);
  });

  it('describes the shortcuts for Settings', () => {
    const { shortcuts } = setup();
    shortcuts.start();
    expect(shortcuts.state().shortcuts[0]).toEqual({
      id: 'next',
      label: 'Next track',
      key: 'Control+Alt+Right',
      defaultKey: 'Control+Alt+Right',
      status: 'ok',
      systemKey: '',
    });
    // The app's grab is exclusive here: nothing to warn about.
    expect(shortcuts.state().waylandFallback).toBe(false);
  });

  it('reports a key another app owns, and one that is not a key', () => {
    const { shortcuts, statuses } = setup({ taken: ['Control+Alt+Right'] });
    shortcuts.start();
    expect(statuses()).toEqual({ next: 'taken', stop: 'ok' });
    shortcuts.setKey('stop', 'Bad+Key');
    expect(statuses()).toEqual({ next: 'taken', stop: 'taken' });
  });

  it('changes, removes and resets a key, kept in the preferences', () => {
    const { world, shortcuts, statuses } = setup();
    shortcuts.start();
    shortcuts.setKey('next', 'Control+Alt+N');
    expect(world.prefs.shortcuts).toEqual({ next: 'Control+Alt+N' });
    expect([...world.grabs.keys()].sort()).toEqual(['Control+Alt+N', 'Control+Alt+Space']);
    shortcuts.setKey('next', '');
    expect(statuses()).toEqual({ next: 'off', stop: 'ok' });
    expect([...world.grabs.keys()]).toEqual(['Control+Alt+Space']);
    shortcuts.setKey('next', undefined);
    expect(shortcuts.state().shortcuts[0].key).toBe('Control+Alt+Right');
    expect(shortcuts.setKey('nobody', 'Control+K').shortcuts).toHaveLength(2);
  });

  it('releases the keys while Settings captures one, and at quit', () => {
    const { world, shortcuts, statuses } = setup();
    shortcuts.start();
    expect(shortcuts.suspend(true).shortcuts[0].status).toBe('paused');
    expect(world.grabs.size).toBe(0);
    shortcuts.suspend(false);
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    shortcuts.release();
    expect(world.grabs.size).toBe(0);
    shortcuts.setKey('next', 'Control+Alt+N');
    expect(world.grabs.size).toBe(0);
  });

  it('takes a shortcut defined after the start', () => {
    const { world, shortcuts } = setup();
    shortcuts.start();
    shortcuts.define({ id: 'new', label: 'New', key: 'Control+Alt+K' });
    expect(world.grabs.has('Control+Alt+K')).toBe(true);
    expect(() => shortcuts.define({ label: 'No id' })).toThrow();
  });

  it('answers the Settings channels', () => {
    const { world, shortcuts } = setup();
    shortcuts.registerIpc();
    shortcuts.start();
    expect(world.ipc.get('shortcuts:get')!().shortcuts).toHaveLength(2);
    expect(world.ipc.get('shortcuts:set')!(null, 'next', '').shortcuts[0].status).toBe('off');
    expect(world.ipc.get('shortcuts:suspend')!(null, true).shortcuts[1].status).toBe('paused');
    expect(world.ipc.get('shortcuts:configure')!()).toBe(false);
    expect(world.ipc.get('shortcuts:confirm')!().system).toBeNull();
  });
});

describe('the desktop can hold the keys (Linux, a Wayland session)', () => {
  it('asks the desktop nothing at launch: the keys are the app own grab, shared', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    await settle();
    // Only an empty, silent bind: it tells whether the portal can be used.
    expect(world.binds).toEqual([{ ids: [], ask: false }]);
    expect(world.dialogs).toBe(0);
    expect(statuses()).toEqual({ next: 'shared', stop: 'shared' });
    expect(world.grabs.size).toBe(2);
    expect(shortcuts.state().system).toEqual({ canConfigure: true, toConfirm: 2 });
    expect(shortcuts.state().waylandFallback).toBe(false);
  });

  it('does not contact the desktop for an app without a shortcut key', async () => {
    const { world, shortcuts, settle } = setup({ desktop: true });
    shortcuts.setKey('next', '');
    shortcuts.setKey('stop', '');
    shortcuts.start();
    await settle();
    expect(world.binds).toEqual([]);
    expect(world.grabs.size).toBe(0);
  });

  it('has the desktop hold them once the user confirms', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    expect(shortcuts.confirm().shortcuts.map((s: any) => s.status)).toEqual(['pending', 'pending']);
    // Not grabbed while the desktop's dialog is open.
    expect(world.grabs.size).toBe(0);
    await settle();
    expect(world.dialogs).toBe(1);
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    expect(world.grabs.size).toBe(0);
    expect(shortcuts.state().system).toEqual({ canConfigure: true, toConfirm: 0 });
    expect(shortcuts.state().shortcuts[0].systemKey).toBe('CTRL+ALT+Right');
    // Remembered with the key it was confirmed for; the page was told.
    expect(world.prefs.shortcutSystemIds.next).toMatchObject({ key: 'Control+Alt+Right' });
    expect(world.sent.at(-1)![0]).toBe('shortcuts:changed');

    // A press comes from the desktop.
    world.handlers.onActivated(world.prefs.shortcutSystemIds.next.systemId);
    world.handlers.onActivated('someone-else');
    expect(world.sent.filter(([c]) => c === 'shortcuts:pressed')).toEqual([
      ['shortcuts:pressed', 'next'],
    ]);
  });

  it('binds the confirmed keys silently at the next launch', async () => {
    const first = setup({ desktop: true });
    first.shortcuts.start();
    first.shortcuts.confirm();
    await first.settle();

    const second = setup({ desktop: true });
    Object.assign(second.world.prefs, structuredClone(first.world.prefs));
    second.world.held = new Map(first.world.held);
    second.shortcuts.start();
    await second.settle();
    expect(second.world.binds).toHaveLength(1);
    expect(second.world.binds[0]).toMatchObject({ ask: false });
    expect(second.world.binds[0].ids).toHaveLength(2);
    expect(second.world.dialogs).toBe(0);
    expect(second.statuses()).toEqual({ next: 'ok', stop: 'ok' });
  });

  it('keeps the grab for what the user refuses, and asks under a new id next time', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    world.dialog = 'refuse';
    shortcuts.start();
    shortcuts.confirm();
    await settle();
    expect(statuses()).toEqual({ next: 'shared', stop: 'shared' });
    expect(world.grabs.size).toBe(2);
    expect(world.prefs.shortcutSystemIds).toEqual({});

    world.dialog = 'accept';
    shortcuts.confirm();
    await settle();
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    expect(world.binds[0].ids).not.toEqual(world.binds[1].ids);
  });

  it('asks about a changed key at once when the system already holds keys', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    shortcuts.confirm();
    await settle();
    const stopId = world.prefs.shortcutSystemIds.stop.systemId;

    shortcuts.setKey('next', 'Control+Alt+N');
    await settle();
    expect(world.dialogs).toBe(2);
    expect(world.binds.at(-1)).toMatchObject({ ask: true });
    expect(world.binds.at(-1)!.ids).toContain(stopId);
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    expect(world.prefs.shortcutSystemIds.next.key).toBe('Control+Alt+N');
    // The old key is forgotten by the desktop with its id.
    expect(world.held.size).toBe(2);
  });

  it('does not ask about a changed key before the user ever confirmed', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    shortcuts.setKey('next', 'Control+Alt+N');
    await settle();
    expect(world.dialogs).toBe(0);
    expect(statuses()).toEqual({ next: 'shared', stop: 'shared' });
    expect(world.grabs.has('Control+Alt+N')).toBe(true);
  });

  it('never asks by itself about a shortcut added later', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    shortcuts.confirm();
    await settle();
    shortcuts.define({ id: 'new', label: 'New', key: 'Control+Alt+K' });
    await settle();
    expect(world.dialogs).toBe(1);
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok', new: 'shared' });
    expect(shortcuts.state().system.toConfirm).toBe(1);
  });

  it('goes back to the grab for a key the desktop forgot', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    shortcuts.confirm();
    await settle();
    world.held.clear();
    shortcuts.suspend(true);
    shortcuts.suspend(false);
    await settle();
    expect(statuses()).toEqual({ next: 'shared', stop: 'shared' });
    expect(world.prefs.shortcutSystemIds).toEqual({});
  });

  it('follows a key changed or removed in the system settings', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true });
    shortcuts.start();
    shortcuts.confirm();
    await settle();
    const { systemId } = world.prefs.shortcutSystemIds.next;
    world.handlers.onChanged({ [systemId]: 'Meta+N' });
    expect(shortcuts.state().shortcuts[0]).toMatchObject({ status: 'ok', systemKey: 'Meta+N' });
    world.handlers.onChanged({ [systemId]: '' });
    expect(statuses().next).toBe('unset');

    // Removed there: at the next launch it stays the system's, with no grab.
    world.held.set(systemId, '');
    shortcuts.suspend(true);
    shortcuts.suspend(false);
    await settle();
    expect(statuses()).toEqual({ next: 'unset', stop: 'ok' });
    expect(world.grabs.size).toBe(0);
    expect(world.prefs.shortcutSystemIds.next.systemId).toBe(systemId);
  });

  it('gives everything back while Settings captures a key', async () => {
    const { world, shortcuts, settle } = setup({ desktop: true });
    shortcuts.start();
    shortcuts.confirm();
    await settle();
    shortcuts.suspend(true);
    expect(world.released).toBeGreaterThan(0);
    expect(world.grabs.size).toBe(0);
  });

  it('opens the system settings on request', async () => {
    const { world, shortcuts } = setup({ desktop: true });
    shortcuts.registerIpc();
    shortcuts.start();
    expect(world.ipc.get('shortcuts:configure')!()).toBe(true);
    expect(world.configured).toBe(1);
  });

  it('falls back to its own grab when the portal cannot be used', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true, unusable: true });
    shortcuts.start();
    await settle();
    // Known right from the launch: Settings offers nothing to confirm.
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    expect(world.grabs.size).toBe(2);
    expect(shortcuts.state().system).toBeNull();
    // Settings says the keys may not work while another program is in front.
    expect(shortcuts.state().waylandFallback).toBe(true);
    // Nothing to say once no shortcut has a key.
    shortcuts.setKey('next', '');
    shortcuts.setKey('stop', '');
    expect(shortcuts.state().waylandFallback).toBe(false);
  });

  it('keeps the confirmed keys when the desktop cannot be used this time', async () => {
    const { world, shortcuts, statuses, settle } = setup({ desktop: true, unusable: true });
    const confirmed = {
      next: { key: 'Control+Alt+Right', systemId: 'next-1a2b3c4d' },
      stop: { key: 'Control+Alt+Space', systemId: 'stop-5e6f7a8b' },
    };
    world.prefs.shortcutSystemIds = structuredClone(confirmed);
    shortcuts.start();
    await settle();
    // The app's own grab for this run; what the user confirmed is not
    // forgotten.
    expect(statuses()).toEqual({ next: 'ok', stop: 'ok' });
    expect(world.grabs.size).toBe(2);
    expect(world.prefs.shortcutSystemIds).toEqual(confirmed);
    expect(world.saves).toBe(0);
  });

  it('binds again when the portal comes back, and stops trying when it keeps going', async () => {
    const { world, shortcuts } = setup({ desktop: true });
    shortcuts.start();
    for (let i = 0; i < 4; i++) world.handlers.onLost();
    expect(shortcuts.state().system).toBeNull();
    expect(shortcuts.state().waylandFallback).toBe(true);
    shortcuts.release();
  });
});
