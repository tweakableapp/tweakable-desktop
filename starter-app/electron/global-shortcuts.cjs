//==============================================================================
// electron/global-shortcuts.cjs - the app's GLOBAL shortcuts: keys that work
// from anywhere, even while another app has the focus. The one place to add
// one: never call Electron's globalShortcut.register() directly.
//
//   const shortcuts = createGlobalShortcuts({ prefs, savePrefs,
//     getMainWindow });
//   shortcuts.define({
//     id: 'new-note',                 // stable, never shown
//     label: () => t('New note', 'Nouvelle note', 'Neue Notiz',
//       'Nueva nota', '新しいメモ'),   // shown in Settings
//     key: 'Control+Alt+N',           // the default key
//     run: () => { ... },             // optional, in the main process
//   });
//
// A press also reaches the page (window.tweakable.shortcuts.onPressed), so a
// shortcut whose effect is in the page needs no `run`. Every defined shortcut
// shows in Settings > Shortcuts, where the user changes or removes its key
// (kept in the app's preferences, `prefs.shortcuts`).
//
// Who holds the keys:
//   - Windows, macOS, an X11 session: Electron's globalShortcut, a key grab by
//     the app. It is exclusive there.
//   - Linux in a Wayland session (the app is an X11 window served by Xwayland):
//     that grab is NOT exclusive - on KDE the key also reaches the app in
//     front, on GNOME it may not come at all. The DESKTOP can hold the key
//     instead (desktop-shortcuts.cjs), but it asks the user in a dialog of its
//     own. So that this dialog never comes out of the blue:
//       * at launch, only the keys the desktop already confirmed are bound
//         (silently); the others keep the app's own grab ('shared');
//       * the desktop is asked only when the user does something for it:
//         "Confirm with the system" in Settings > Shortcuts, or a key changed
//         once the system already holds keys for the app.
//     A key the desktop confirmed is remembered in `prefs.shortcutSystemIds`
//     ({ id: { key, systemId } }); each ask uses a new systemId, because a
//     desktop keeps what it once knew under an id, even a refusal.
//     When the desktop's portal cannot be used, the keys stay with the grab
//     (`waylandFallback`): they then may not come while another program is in
//     front, and Settings > Shortcuts says so.
//
// Plain CommonJS. main.cjs creates it before the app is ready (a Wayland
// switch is set then), registers its IPC, starts it once the window exists and
// releases it at quit.
//==============================================================================

const crypto = require('node:crypto');
const {
  accelToTrigger,
  displayIsXwayland,
  findDesktopEntryId,
  createDesktopShortcuts,
} = require('./desktop-shortcuts.cjs');

/**
 * Once more than this many portal sessions are lost in a row (a portal that
 * keeps restarting), the keys stay with the app's grab until the app restarts.
 */
const MAX_DESKTOP_LOSSES = 3;

/**
 * The desktop's side of the shortcuts for this process, or null when the app
 * holds its keys itself: Linux, the app not a native Wayland client, its X
 * display served by Xwayland (checked on the X server, so an X11 remote
 * session keeps its grabs).
 */
function desktopFor(app, handlers) {
  if (process.platform !== 'linux') return null;
  if (app.commandLine.getSwitchValue('ozone-platform') === 'wayland') return null;
  if (!displayIsXwayland()) return null;
  // The app's session at the portal: the same token at every launch, one per
  // copy of the app (its data folder).
  const copy = crypto.createHash('sha256').update(app.getPath('userData')).digest('hex');
  return createDesktopShortcuts({
    token: `${app.getName().replace(/[^A-Za-z0-9]+/g, '_')}_${copy.slice(0, 8)}`,
    // The menu entry the Kit made for the app: its window class is the app's
    // name.
    appId: findDesktopEntryId({ wmClass: app.getName() }),
    ...handlers,
  });
}

/**
 * The app as a NATIVE Wayland client (launched with --ozone-platform=wayland,
 * not our default): Chromium's Wayland backend cannot grab keys, Electron
 * registers them through the desktop's portal once this feature is on. Merged
 * into any enable-features the launcher passed. Must run before app 'ready'.
 */
function enableElectronPortal(app) {
  const wayland =
    process.platform === 'linux' &&
    (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY);
  if (!wayland) return;
  const features = app.commandLine.getSwitchValue('enable-features');
  app.commandLine.appendSwitch(
    'enable-features',
    features ? `${features},GlobalShortcutsPortal` : 'GlobalShortcutsPortal',
  );
}

/**
 * The app's global shortcuts. `prefs` / `savePrefs` are main.cjs's own
 * preferences (app-prefs.json); `getMainWindow` returns the app window (or
 * null). `electron` and `createDesktop` are for the tests.
 *
 * Returns:
 *   define(shortcut)  - add (or replace) a shortcut: { id, label, key, run }
 *   registerIpc()     - the Settings section's channels (shortcuts:*)
 *   start()           - take the keys (once the window exists)
 *   release()         - give them back (the quit)
 *   state()           - what Settings shows: { shortcuts: [{ id, label, key,
 *                       defaultKey, status, systemKey }], system,
 *                       waylandFallback }
 *   setKey(id, accel) - a key set in Settings ('' removes it, anything but a
 *                       string = the default); returns state()
 *   suspend(on)       - release every key while Settings captures a new one
 *                       (on), take them again (off); returns state()
 *   confirm()         - "Confirm with the system": the desktop is asked to
 *                       hold the shared keys; returns state()
 *
 * A shortcut's status: 'ok' (held: nothing else gets the key) | 'shared' (the
 * app's own grab under Wayland: works, but the desktop did not confirm it) |
 * 'taken' (another app owns the key, or it is not a valid key) | 'off' (no
 * key) | 'paused' (Settings is capturing a new key) | 'pending' (waiting for
 * the desktop, maybe for the user in its dialog) | 'unset' (the desktop knows
 * it, with no key in its settings). `system` is null when the app holds the
 * keys itself, else { canConfigure: the desktop's keyboard settings can be
 * opened from here, toConfirm: how many shortcuts are 'shared' }.
 * `waylandFallback`: a Wayland session whose desktop cannot hold the keys (no
 * usable portal) - the app's own grab, which may not get a key while another
 * program is in front (GNOME gives it only while an X11 window is).
 */
function createGlobalShortcuts({
  prefs,
  savePrefs,
  getMainWindow,
  electron = require('electron'),
  createDesktop = desktopFor,
}) {
  const { app, globalShortcut, ipcMain } = electron;
  enableElectronPortal(app);

  // id -> { id, label, key, run }, in the order they were defined.
  const defined = new Map();
  // Per id, after the last registration.
  let status = {};
  let systemKeys = {};
  // The accelerators the app grabbed itself, to release only those.
  const grabbed = new Set();
  // The desktop's shortcut id -> ours, for the keys it holds.
  let systemIds = new Map();
  let desktopVersion = 0;
  // The desktop's portal turned out unusable: the app's grab for this run.
  let desktopUnusable = false;
  let desktopLosses = 0;
  // Counts the registrations: an answer of the desktop to an older one is
  // dropped.
  let registration = 0;
  let started = false;
  let quitting = false;

  const appWindow = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  const desktop = createDesktop(app, {
    onActivated: (systemId) => {
      const id = systemIds.get(systemId);
      if (id) pressed(id);
    },
    // A key changed in the system's settings.
    onChanged: (triggers) => {
      for (const [systemId, trigger] of Object.entries(triggers)) {
        const id = systemIds.get(systemId);
        if (!id) continue;
        systemKeys[id] = trigger;
        status[id] = trigger ? 'ok' : 'unset';
      }
      notify();
    },
    // The portal restarted: bind again, unless it keeps doing so.
    onLost: () => {
      if (quitting) return;
      if (++desktopLosses > MAX_DESKTOP_LOSSES) desktopUnusable = true;
      console.warn('[app] global shortcuts: the desktop portal went away, registering again');
      setTimeout(() => !quitting && register(false), 2000);
    },
  });
  const desktopHolds = () => !!desktop && !desktopUnusable;

  function pressed(id) {
    const shortcut = defined.get(id);
    if (!shortcut) return;
    try {
      if (typeof shortcut.run === 'function') shortcut.run();
    } catch (err) {
      console.error(`[app] global shortcut ${id} failed:`, err && err.message);
    }
    appWindow()?.webContents.send('shortcuts:pressed', id);
  }

  // The key of a shortcut: the user's own when set ('' = removed), else its
  // default.
  function keyOf(id) {
    const saved = prefs.shortcuts && typeof prefs.shortcuts === 'object' ? prefs.shortcuts : {};
    return typeof saved[id] === 'string' ? saved[id] : defined.get(id).key || '';
  }

  // A shortcut's name, in the app's language of the moment.
  function labelOf(id) {
    const { label } = defined.get(id);
    return String(typeof label === 'function' ? label() : (label ?? id));
  }

  // The keys the desktop confirmed: { id: { key, systemId } }.
  function confirmed() {
    const saved = prefs.shortcutSystemIds;
    return saved && typeof saved === 'object' ? saved : {};
  }

  function state() {
    const shortcuts = [...defined.values()].map((s) => ({
      id: s.id,
      label: labelOf(s.id),
      key: keyOf(s.id),
      defaultKey: s.key || '',
      status: status[s.id] || 'off',
      systemKey: systemKeys[s.id] || '',
    }));
    return {
      shortcuts,
      system: desktopHolds()
        ? {
            canConfigure: desktopVersion >= 2,
            toConfirm: shortcuts.filter((s) => s.status === 'shared').length,
          }
        : null,
      waylandFallback: !!desktop && desktopUnusable && shortcuts.some((s) => s.key),
    };
  }

  // The desktop answers after shortcuts:get / set returned: the page is told.
  function notify() {
    appWindow()?.webContents.send('shortcuts:changed', state());
  }

  function releaseGrabs() {
    for (const accel of grabbed) {
      try {
        globalShortcut.unregister(accel);
      } catch {
        /* not a valid key: it was never registered */
      }
    }
    grabbed.clear();
  }

  // The app's own grab of a shortcut's key; `held` is the status it gets when
  // the grab worked.
  function grab(id, held) {
    const accel = keyOf(id);
    let ok = false;
    try {
      ok = globalShortcut.register(accel, () => pressed(id));
    } catch (err) {
      console.warn(`[app] global shortcut ${accel} is not a valid key:`, err && err.message);
    }
    if (ok) grabbed.add(accel);
    else console.warn(`[app] global shortcut ${accel} (${id}) could not be registered`);
    status[id] = ok ? held : 'taken';
  }

  function logStatus(holder) {
    console.log(
      `[app] global shortcuts (electron ${process.versions.electron}, ${holder}):`,
      JSON.stringify(status),
    );
  }

  // Take the keys. `ask`: also have the desktop confirm the keys it does not
  // hold yet (its dialog opens) - only ever after a user's action.
  function register(ask) {
    if (!started || quitting) return;
    const mine = ++registration;
    releaseGrabs();
    status = {};
    systemKeys = {};
    const withKey = [];
    for (const id of defined.keys()) {
      if (keyOf(id)) withKey.push(id);
      else status[id] = 'off';
    }
    // No shortcut with a key (the app as it ships): nothing is contacted.
    if (!withKey.length) {
      if (desktopHolds()) void desktop.release();
      return;
    }
    if (!desktopHolds()) {
      for (const id of withKey) grab(id, 'ok');
      logStatus(`${process.platform}, the app's own grab`);
      return;
    }

    // What the desktop is given: the keys it confirmed before and, when
    // asking, the others under a new id each.
    const known = confirmed();
    const wanted = [];
    const ids = new Map();
    for (const id of withKey) {
      const key = keyOf(id);
      const before = known[id] && known[id].key === key ? known[id].systemId : '';
      if (!before && !ask) {
        grab(id, 'shared');
        continue;
      }
      const systemId = before || `${id}-${crypto.randomBytes(4).toString('hex')}`;
      ids.set(systemId, id);
      status[id] = 'pending';
      wanted.push({ id: systemId, description: labelOf(id), trigger: accelToTrigger(key) });
    }
    systemIds = ids;
    // Bound even when empty: the answer also tells whether the desktop's
    // portal can be used, before Settings offers to confirm the keys with it.
    desktop.bind(wanted, { ask }).then((result) => {
      if (result.superseded || mine !== registration || quitting) return;
      if (!result.available) {
        console.warn(
          `[app] global shortcuts: the desktop portal cannot be used (${result.reason}), ` +
            'the app grabs the keys itself',
        );
        desktopUnusable = true;
        register(false);
        notify();
        return;
      }
      desktopLosses = 0;
      desktopVersion = result.version;
      const kept = {};
      for (const [systemId, id] of ids) {
        const held = result.states[systemId];
        const wasConfirmed = known[id] && known[id].systemId === systemId;
        // Held by the desktop: remembered. Known to it without a key: the
        // user's own doing when it was confirmed before ('unset'), a refusal
        // when it was just asked.
        if (held === 'ok' || (held === 'unset' && wasConfirmed)) {
          kept[id] = { key: keyOf(id), systemId };
          status[id] = held;
          systemKeys[id] = result.triggers[systemId] || '';
        } else {
          ids.delete(systemId);
          grab(id, 'shared');
        }
      }
      // Keys confirmed for shortcuts not bound this time are forgotten with
      // their shortcut (removed, or its key changed).
      prefs.shortcutSystemIds = kept;
      savePrefs();
      logStatus(`desktop portal v${result.version}`);
      notify();
    });
  }

  function define(shortcut) {
    if (!shortcut || typeof shortcut.id !== 'string' || !shortcut.id) {
      throw new TypeError('A global shortcut needs an id');
    }
    defined.set(shortcut.id, shortcut);
    register(false);
  }

  function start() {
    started = true;
    register(false);
  }

  // Settings captures a new key: release them all meanwhile, so the combination
  // being typed reaches the page (a held key never does) instead of running
  // its shortcut.
  function suspend(on) {
    if (on) {
      registration++;
      releaseGrabs();
      if (desktopHolds()) void desktop.release();
      for (const id of defined.keys()) status[id] = 'paused';
    } else {
      register(false);
    }
    return state();
  }

  // A key set in Settings ('' removes it, anything but a string = the default).
  // Once the system holds keys for the app, the new key is asked to it at once:
  // the user is acting on the shortcuts, its dialog comes as no surprise.
  function setKey(id, accel) {
    if (!defined.has(id)) return state();
    const next = typeof accel === 'string' ? accel.trim() : defined.get(id).key || '';
    prefs.shortcuts = { ...(prefs.shortcuts || {}), [id]: next };
    savePrefs();
    register(Object.keys(confirmed()).length > 0);
    return state();
  }

  // "Confirm with the system": the desktop is asked to hold the shared keys.
  function confirm() {
    if (desktopHolds()) register(true);
    return state();
  }

  // At quit: free the keys right away. Never blocks the quit.
  function release() {
    quitting = true;
    registration++;
    try {
      releaseGrabs();
      // Dropping the connection ends the desktop's session with it.
      desktop?.close();
    } catch {
      /* the app is quitting anyway */
    }
  }

  function registerIpc() {
    ipcMain.handle('shortcuts:get', () => state());
    ipcMain.handle('shortcuts:set', (_e, id, accel) => setKey(String(id), accel));
    ipcMain.handle('shortcuts:suspend', (_e, on) => suspend(!!on));
    ipcMain.handle('shortcuts:confirm', () => confirm());
    // Open the system's keyboard settings on the app's shortcuts (when the
    // desktop holds them and can do it); true if it was asked.
    ipcMain.handle('shortcuts:configure', () => (desktopHolds() ? desktop.configure() : false));
  }

  return { define, registerIpc, start, release, state, setKey, suspend, confirm };
}

module.exports = { createGlobalShortcuts };
