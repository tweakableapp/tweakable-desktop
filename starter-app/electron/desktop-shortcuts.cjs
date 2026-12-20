//==============================================================================
// electron/desktop-shortcuts.cjs - global shortcuts held by the DESKTOP itself
// (Linux, a Wayland session), through its GlobalShortcuts portal
// (org.freedesktop.portal.GlobalShortcuts: KDE Plasma, GNOME 48+, ...).
//
// Why: the app runs on X11, which under Wayland means XWayland. There an X11
// key grab (what Electron's globalShortcut does) is not exclusive: KDE hands
// the key to the app AND to the window that has the focus, so the key also
// acts in the window in front; GNOME does not hand it over at all while a
// Wayland window has the focus. A shortcut the desktop holds is a real
// one: taken from every app, listed in the system's keyboard settings. Electron
// only talks to the portal when it runs as a native Wayland client, so this
// file does it for the app on XWayland.
//
// How the portal works (version 1 and 2):
//   - a SESSION holds a set of shortcuts: { id, description, preferred key };
//   - binding them may open a system dialog where the user confirms (or
//     changes) the keys of the shortcuts the desktop does not know yet;
//   - a session binds ONCE: a changed set means a new session (same token, so
//     the desktop recognizes the app);
//   - the desktop, not the app, has the last word on the key, and it keeps
//     what it once knew under an id (KDE even a refused one, without a key):
//     so the caller gives a NEW id to every key it asks about
//     (global-shortcuts.cjs), and binding without `ask` never shows a dialog;
//   - a press comes back as the `Activated` signal;
//   - the portal wants to know WHICH app asks ("An app id is required"): it
//     guesses it from how the desktop started the process, which fails for an
//     app the core starts, so the app first registers under its own menu entry
//     (org.freedesktop.host.portal.Registry, findDesktopEntryId);
//   - KDE Plasma lists every id it ever knew in its Shortcuts settings, under
//     the app's menu entry: a row per key once asked about, the refused ones
//     too. The portal cannot remove them, KDE's own shortcut service can:
//     after a bind it is asked to drop the rows no session holds (tidy).
//
// Plain CommonJS, no Electron: global-shortcuts.cjs decides when to use it and
// falls back to Electron's globalShortcut when the portal cannot be used.
//==============================================================================

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BUS_NAME, BUS_PATH, connectSessionBus, variant } = require('./dbus.cjs');

/**
 * The portal: its bus name, its object and the interfaces used here.
 */
const PORTAL_NAME = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const SHORTCUTS_INTERFACE = 'org.freedesktop.portal.GlobalShortcuts';
const REGISTRY_INTERFACE = 'org.freedesktop.host.portal.Registry';
const REQUEST_INTERFACE = 'org.freedesktop.portal.Request';
const SESSION_INTERFACE = 'org.freedesktop.portal.Session';

/**
 * KDE Plasma's own shortcut service (KGlobalAccel), which its portal stores the
 * shortcuts in: its bus name, its object, and the interfaces used here.
 */
const KDE_SHORTCUTS_NAME = 'org.kde.kglobalaccel';
const KDE_SHORTCUTS_PATH = '/kglobalaccel';
const KDE_SHORTCUTS_INTERFACE = 'org.kde.KGlobalAccel';
const KDE_COMPONENT_INTERFACE = 'org.kde.kglobalaccel.Component';

/**
 * How long the portal may take to answer a request that shows nothing to the
 * user. (The one that may show a dialog waits for the user, with no limit.)
 */
const QUIET_REQUEST_MS = 15_000;

/**
 * How long KDE's shortcut service may take to tidy its rows: a bind never
 * waits longer for it.
 */
const TIDY_MS = 3000;

/**
 * With no session left, every row of the app must go, but KDE lets go of a
 * session a moment after it is closed: its service is asked again, this many
 * times at most and this far apart, until nothing of the app is left.
 */
const TIDY_ROUNDS = 5;
const TIDY_RETRY_MS = 200;

/**
 * The D-Bus message flag "do not start the service for this call": KDE's
 * shortcut service is only ever talked to when it already runs.
 */
const NO_AUTO_START = 2;

/**
 * Electron accelerator modifiers -> the modifiers of a portal trigger (the XDG
 * "shortcuts" notation: CTRL+ALT+Right).
 */
const TRIGGER_MODIFIERS = {
  control: 'CTRL',
  ctrl: 'CTRL',
  commandorcontrol: 'CTRL',
  cmdorctrl: 'CTRL',
  alt: 'ALT',
  option: 'ALT',
  shift: 'SHIFT',
  super: 'LOGO',
  meta: 'LOGO',
  command: 'LOGO',
  cmd: 'LOGO',
};

/**
 * Electron accelerator keys -> the key names of a portal trigger (xkb key
 * names), for the keys that are not a letter, a digit or an F-key. A number
 * pad key also takes the NUM modifier (numberPadTrigger).
 */
const TRIGGER_KEYS = {
  space: 'space',
  left: 'Left',
  right: 'Right',
  up: 'Up',
  down: 'Down',
  enter: 'Return',
  return: 'Return',
  tab: 'Tab',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pagedown: 'Next',
  insert: 'Insert',
  delete: 'Delete',
  backspace: 'BackSpace',
  escape: 'Escape',
  esc: 'Escape',
  '-': 'minus',
  '=': 'equal',
  '[': 'bracketleft',
  ']': 'bracketright',
  '\\': 'backslash',
  ';': 'semicolon',
  "'": 'apostrophe',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
  '`': 'grave',
  mediaplaypause: 'XF86AudioPlay',
  mediastop: 'XF86AudioStop',
  medianexttrack: 'XF86AudioNext',
  mediaprevioustrack: 'XF86AudioPrev',
};

/**
 * The number pad's keys other than its digits: Electron's name -> xkb's.
 */
const NUMBER_PAD_KEYS = {
  numadd: 'KP_Add',
  numsub: 'KP_Subtract',
  nummult: 'KP_Multiply',
  numdiv: 'KP_Divide',
  numdec: 'KP_Decimal',
};

/**
 * The xkb name of a number pad key ('num0' -> 'KP_0'), or '' for another key.
 */
function numberPadTrigger(key) {
  if (/^num[0-9]$/.test(key)) return `KP_${key.slice(3)}`;
  return NUMBER_PAD_KEYS[key] || '';
}

/**
 * An Electron accelerator ('Control+Alt+num0') as a portal trigger
 * ('CTRL+ALT+NUM+KP_0'): the key the desktop is asked to give the shortcut.
 * '' when the key has no such name - the desktop then lets the user pick one.
 */
function accelToTrigger(accel) {
  if (typeof accel !== 'string' || !accel) return '';
  // The key is the last part; "+" itself as a key ends the string with "++".
  const parts = accel.endsWith('++') ? [...accel.slice(0, -2).split('+'), '+'] : accel.split('+');
  const key = parts.pop().toLowerCase();
  const modifiers = [];
  for (const part of parts) {
    const modifier = TRIGGER_MODIFIERS[part.toLowerCase()];
    if (!modifier) return '';
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  const numberPad = numberPadTrigger(key);
  if (numberPad) modifiers.push('NUM');
  const name =
    numberPad ||
    (/^[a-z0-9]$/.test(key) && key) ||
    (/^f([1-9]|1[0-9]|2[0-4])$/.test(key) && key.toUpperCase()) ||
    TRIGGER_KEYS[key] ||
    '';
  return name ? [...modifiers, name].join('+') : '';
}

/**
 * True when the X display this process draws on is served by Xwayland, i.e. the
 * app is an X11 client inside a Wayland session. Checked on the X server
 * itself (a running Xwayland of this user that serves this display number),
 * not on the session's environment: an X11 remote-desktop session of the same
 * user inherits Wayland variables of the local one, and there the keys must
 * stay X11 grabs.
 */
function displayIsXwayland({ display = process.env.DISPLAY, procDir = '/proc' } = {}) {
  // ':1', ':1.0', 'unix:1' - a display on another host is not ours to check.
  const match = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display || '');
  if (!match) return false;
  const displayArg = `:${match[1]}`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  let entries;
  try {
    entries = fs.readdirSync(procDir);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const dir = path.join(procDir, entry);
      if (fs.statSync(dir).uid !== uid) continue;
      const args = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8').split('\0');
      if (path.basename(args[0] || '') === 'Xwayland' && args.includes(displayArg)) return true;
    } catch {
      // The process ended meanwhile, or is not ours to read.
    }
  }
  return false;
}

/**
 * The keys of a `.desktop` file's [Desktop Entry] group, or null for a file
 * that cannot be read.
 */
function readDesktopEntry(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const keys = {};
  let inEntry = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('[')) inEntry = line.trim() === '[Desktop Entry]';
    else if (inEntry) {
      const equals = line.indexOf('=');
      if (equals > 0 && !line.startsWith('#')) {
        keys[line.slice(0, equals).trim()] = line.slice(equals + 1).trim();
      }
    }
  }
  return keys;
}

/**
 * The id of the app's own menu entry (its `.desktop` file's name without the
 * extension), which is how the portal names an app; '' when there is none (an
 * app run from its sources, without a launcher).
 *
 * The entry is found the way a desktop ties a window to its launcher: its
 * `StartupWMClass` is the window class, which Electron sets to the app's name
 * (`wmClass`). Among several (the app installed on two Kits), the one that
 * starts THIS program (`execPath` in its Exec line) wins, then the first by
 * name. Searched in the applications folders of the XDG data directories, the
 * user's first.
 */
function findDesktopEntryId({
  wmClass,
  execPath = process.execPath,
  env = process.env,
  home = os.homedir(),
}) {
  if (!wmClass) return '';
  const dataDirs = [
    env.XDG_DATA_HOME || path.join(home, '.local', 'share'),
    ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(Boolean),
  ];
  const found = [];
  for (const dataDir of dataDirs) {
    const dir = path.join(dataDir, 'applications');
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.desktop'));
    } catch {
      continue;
    }
    for (const file of files.sort()) {
      const entry = readDesktopEntry(path.join(dir, file));
      // A hidden entry does not exist for the desktop (nor for the portal).
      if (!entry || entry.StartupWMClass !== wmClass || entry.Hidden === 'true') continue;
      if (entry.Type && entry.Type !== 'Application') continue;
      found.push({ id: file.slice(0, -'.desktop'.length), exec: entry.Exec || '' });
    }
  }
  const ours = found.find((entry) => execPath && entry.exec.includes(execPath));
  return (ours || found[0] || { id: '' }).id;
}

/**
 * Thrown inside a bind that a newer request replaced.
 */
const SUPERSEDED = Symbol('superseded');

/**
 * The shortcuts a portal reply lists ('a(sa{sv})', read as [id, properties]
 * pairs) as a Map id -> properties. Anything else: an empty Map.
 */
function shortcutsMap(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    if (Array.isArray(item) && typeof item[0] === 'string') map.set(item[0], item[1] || {});
  }
  return map;
}

/**
 * The shortcuts held by the desktop, for one app.
 *
 *   token          - names the app's portal session, the same at every launch
 *                    (letters, digits and '_' only)
 *   appId          - the app's menu entry id (findDesktopEntryId), under which
 *                    it registers at the portal; '' = let the portal guess
 *   onActivated(id)- a shortcut's key was pressed
 *   onChanged(triggers) - the user changed keys in the system settings:
 *                    { id: the key as the desktop writes it }
 *   onLost()       - the session ended on its own (the portal restarted, the
 *                    bus went away): the shortcuts are gone until bound again
 *   connect        - opens the bus connection (tests pass their own)
 *
 * Returns { bind, release, configure, close }:
 *   bind(shortcuts, { ask }) - make `shortcuts` ([{ id, description,
 *     trigger }]) THE set the desktop holds for the app. Without `ask` (the
 *     default) only the shortcuts the desktop already knows are bound, so
 *     nothing is ever shown; with `ask` the unknown ones are bound too, which
 *     opens the desktop's dialog for the user to confirm them. Resolves, once
 *     the desktop (and the user, when asked) answered, to one of:
 *       { available: false, reason }  the portal cannot be used here, or
 *                                     could not tell what it holds
 *       { superseded: true }          a newer bind / release replaced this one
 *       { available: true, version, states, triggers }
 *         states[id]: 'ok' (the desktop holds it) | 'unset' (the desktop knows
 *         it, but with no key) | 'unknown' (the desktop does not hold it: not
 *         asked, or refused); triggers[id]: the key as the desktop writes it
 *         ('' when it does not say)
 *   release() - give the keys back (the session is closed, the bus kept)
 *   configure() - open the system's keyboard settings on the app's shortcuts
 *     (a version 2 portal with bound shortcuts); false when it cannot
 *   close()   - release and drop the bus connection, at once (the quit)
 */
function createDesktopShortcuts({
  token,
  appId = '',
  onActivated = () => {},
  onChanged = () => {},
  onLost = () => {},
  connect = connectSessionBus,
}) {
  let bus = null;
  // The portal's own unique bus name: only its signals are listened to.
  let portalOwner = '';
  let version = 0;
  // Why the portal did not take our registration, for the failure it explains.
  let registrationError = '';
  let sessionPath = '';
  let activeIds = new Set();
  let requestCount = 0;
  // Each bind / release takes the next generation; a bind checks it after
  // every wait and stops when it is no longer the latest.
  let generation = 0;
  let queue = Promise.resolve();
  // Answers waited for: request path -> { resolve, reject }.
  const waiters = new Map();

  const senderPart = (connection) => connection.name.slice(1).replace(/\./g, '_');

  function dropBus() {
    const old = bus;
    bus = null;
    portalOwner = '';
    sessionPath = '';
    activeIds = new Set();
    for (const waiter of waiters.values()) waiter.reject(new Error('The portal went away'));
    waiters.clear();
    if (old) old.close();
  }

  // The portal or the bus went away. The caller is told only when it loses
  // bound shortcuts: a bind in progress reports its own failure.
  function lost() {
    const hadShortcuts = activeIds.size > 0;
    dropBus();
    if (hadShortcuts) onLost();
  }

  function onSignal(message) {
    if (
      message.sender === BUS_NAME &&
      message.member === 'NameOwnerChanged' &&
      message.body[0] === PORTAL_NAME
    ) {
      return lost();
    }
    if (message.sender !== portalOwner) return undefined;
    if (message.interface === REQUEST_INTERFACE && message.member === 'Response') {
      const waiter = waiters.get(message.path);
      if (!waiter) return undefined;
      waiters.delete(message.path);
      return waiter.resolve({ response: message.body[0], results: message.body[1] || {} });
    }
    if (message.interface === SESSION_INTERFACE && message.member === 'Closed') {
      return message.path === sessionPath ? lost() : undefined;
    }
    if (message.interface !== SHORTCUTS_INTERFACE || message.body[0] !== sessionPath) {
      return undefined;
    }
    if (message.member === 'Activated') {
      const id = message.body[1];
      if (activeIds.has(id)) onActivated(id);
    } else if (message.member === 'ShortcutsChanged') {
      const triggers = {};
      for (const [id, properties] of shortcutsMap(message.body[1])) {
        if (activeIds.has(id)) triggers[id] = String(properties.trigger_description ?? '');
      }
      onChanged(triggers);
    }
    return undefined;
  }

  const busCall = (member, signature, body) =>
    bus.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_NAME,
      member,
      signature,
      body,
    });

  // Resolves to the bus connection, once it is up and the portal's offer is
  // known; throws when the portal has no GlobalShortcuts.
  async function ensureBus() {
    if (bus) return bus;
    const connection = await connect();
    bus = connection;
    try {
      connection.onSignal(onSignal);
      connection.onClose(() => {
        if (bus === connection) lost();
      });
      try {
        [portalOwner] = await busCall('GetNameOwner', 's', [PORTAL_NAME]);
      } catch {
        // Not running yet (the app may start before it at login): have the bus
        // start it.
        await busCall('StartServiceByName', 'su', [PORTAL_NAME, 0]);
        [portalOwner] = await busCall('GetNameOwner', 's', [PORTAL_NAME]);
      }
      // Say which app we are, BEFORE anything else is asked to the portal (it
      // takes a registration only then). A portal too old to have a registry,
      // or one that refuses, still gets its chance to recognize us by itself.
      registrationError = '';
      if (appId) {
        try {
          await connection.call({
            destination: PORTAL_NAME,
            path: PORTAL_PATH,
            interface: REGISTRY_INTERFACE,
            member: 'Register',
            signature: 'sa{sv}',
            body: [appId, {}],
          });
        } catch (err) {
          registrationError = String((err && err.message) || err);
        }
      }
      [version] = await connection.call({
        destination: PORTAL_NAME,
        path: PORTAL_PATH,
        interface: 'org.freedesktop.DBus.Properties',
        member: 'Get',
        signature: 'ss',
        body: [SHORTCUTS_INTERFACE, 'version'],
      });
      if (!Number.isInteger(version) || version < 1) throw new Error('no GlobalShortcuts portal');
      // Everything the portal says under its own object: the answers to our
      // requests, the session's end, the key presses.
      await busCall('AddMatch', 's', [
        `type='signal',sender='${PORTAL_NAME}',path_namespace='${PORTAL_PATH}'`,
      ]);
      await busCall('AddMatch', 's', [
        `type='signal',sender='${BUS_NAME}',interface='${BUS_NAME}',` +
          `member='NameOwnerChanged',arg0='${PORTAL_NAME}'`,
      ]);
    } catch (err) {
      if (bus === connection) dropBus();
      throw err;
    }
    return connection;
  }

  // A portal request: the method returns at once with a request object, the
  // real answer comes later as that object's Response signal. `makeBody` gets
  // the options every request carries. Resolves to { response, results }
  // (response 0 = done, 1 = the user cancelled, 2 = ended otherwise).
  async function request(member, signature, makeBody, timeoutMs) {
    const connection = bus;
    if (!connection) throw new Error('The portal went away');
    const handleToken = `r${process.pid}_${++requestCount}`;
    let requestPath = `${PORTAL_PATH}/request/${senderPart(connection)}/${handleToken}`;
    let timer = null;
    const answer = new Promise((resolve, reject) => {
      waiters.set(requestPath, { resolve, reject });
      if (timeoutMs) {
        timer = setTimeout(
          () => reject(new Error(`The portal did not answer ${member}`)),
          timeoutMs,
        );
      }
    });
    // Never an unhandled rejection when the call itself fails below.
    answer.catch(() => {});
    try {
      const [handle] = await connection.call({
        destination: PORTAL_NAME,
        path: PORTAL_PATH,
        interface: SHORTCUTS_INTERFACE,
        member,
        signature,
        body: makeBody({ handle_token: variant('s', handleToken) }),
      });
      // An old portal names the request object itself.
      if (handle !== requestPath && waiters.has(requestPath)) {
        waiters.set(handle, waiters.get(requestPath));
        waiters.delete(requestPath);
        requestPath = handle;
      }
      return await answer;
    } catch (err) {
      // Given up on (replaced, timed out): close the request, which also
      // closes the dialog it may be showing.
      if (waiters.has(requestPath) && bus === connection) {
        connection
          .call({
            destination: PORTAL_NAME,
            path: requestPath,
            interface: REQUEST_INTERFACE,
            member: 'Close',
          })
          .catch(() => {});
      }
      throw err;
    } finally {
      clearTimeout(timer);
      waiters.delete(requestPath);
    }
  }

  // KDE Plasma only: drop the rows its Shortcuts settings keep for the ids no
  // session holds any more (the keys asked about earlier, the refused ones) -
  // they pile up under the app's name, and a key one of them still has gets a
  // warning in the next dialog. KDE files them under the id the app registered
  // as (so nothing is done when that registration did not go through); what
  // the current session holds is kept. `nothingHeld`: no session is left, so
  // every row must go - asked again for a moment, until KDE has nothing of the
  // app (it then no longer knows it, which ends the loop). Best effort: on
  // another desktop the service is not there, and nothing is done.
  async function tidy(nothingHeld = false) {
    const connection = bus;
    if (!appId || registrationError || !connection) return;
    try {
      for (let round = 0; round < (nothingHeld ? TIDY_ROUNDS : 1); round++) {
        if (round) await new Promise((r) => setTimeout(r, TIDY_RETRY_MS));
        const [component] = await connection.call(
          {
            destination: KDE_SHORTCUTS_NAME,
            path: KDE_SHORTCUTS_PATH,
            interface: KDE_SHORTCUTS_INTERFACE,
            member: 'getComponent',
            signature: 's',
            body: [appId],
            flags: NO_AUTO_START,
          },
          TIDY_MS,
        );
        await connection.call(
          {
            destination: KDE_SHORTCUTS_NAME,
            path: component,
            interface: KDE_COMPONENT_INTERFACE,
            member: 'cleanUp',
            flags: NO_AUTO_START,
          },
          TIDY_MS,
        );
      }
    } catch {
      // Not KDE, or it holds nothing for the app: nothing to tidy.
    }
  }

  async function closeSession() {
    const closing = sessionPath;
    sessionPath = '';
    activeIds = new Set();
    if (!closing || !bus) return;
    try {
      await bus.call({
        destination: PORTAL_NAME,
        path: closing,
        interface: SESSION_INTERFACE,
        member: 'Close',
      });
    } catch {
      // Already gone.
    }
  }

  async function createSession(connection) {
    const expected = `${PORTAL_PATH}/session/${senderPart(connection)}/${token}`;
    const { response, results } = await request(
      'CreateSession',
      'a{sv}',
      (options) => [{ ...options, session_handle_token: variant('s', token) }],
      QUIET_REQUEST_MS,
    );
    if (response !== 0) throw new Error(`the portal refused a session (${response})`);
    return typeof results.session_handle === 'string' ? results.session_handle : expected;
  }

  // What the desktop already holds for the app: Map id -> properties. A
  // portal that cannot tell is an error, never an empty list: "the desktop
  // knows nothing" would forget the confirmed keys and tidy their rows away.
  async function listShortcuts() {
    const { response, results } = await request(
      'ListShortcuts',
      'oa{sv}',
      (options) => [sessionPath, options],
      QUIET_REQUEST_MS,
    );
    if (response !== 0) throw new Error(`the portal could not list the keys (${response})`);
    return shortcutsMap(results.shortcuts);
  }

  async function bindNow(wanted, ask, mine) {
    // After every wait: stop when a newer bind / release / close took over
    // (whatever the wait itself ended with).
    const still = async (promise) => {
      let value;
      try {
        value = await promise;
      } catch (err) {
        throw mine !== generation ? SUPERSEDED : err;
      }
      if (mine !== generation) throw SUPERSEDED;
      return value;
    };

    await still(closeSession());
    const states = {};
    const triggers = {};
    for (const s of wanted) {
      states[s.id] = 'unknown';
      triggers[s.id] = '';
    }
    const result = () => ({ available: true, version, states, triggers });

    // Even with nothing to bind, a session is opened once: it tells whether
    // the portal can be used at all (the caller then knows what to offer).
    const connection = await still(ensureBus());
    // The first round binds what was asked for. When that opened the dialog
    // and the user refused it, a second round binds what the desktop already
    // knew, so those keys stay.
    let asking = ask;
    for (;;) {
      sessionPath = await still(createSession(connection));
      const listed = await still(listShortcuts());
      const candidates = asking ? wanted : wanted.filter((s) => listed.has(s.id));
      if (!candidates.length) {
        await still(closeSession());
        await still(tidy(true));
        return result();
      }
      let granted = listed;
      // Whether this session really bound the keys (a version 1 portal that
      // lists them all is not asked): only then is it known to hold them.
      let boundNow = false;
      // A version 1 portal shows its dialog at EVERY bind but keeps the
      // shortcuts it lists active: when it lists them all, there is nothing to
      // bind.
      if (version >= 2 || !candidates.every((s) => listed.has(s.id))) {
        const session = sessionPath;
        const { response, results } = await still(
          request('BindShortcuts', 'oa(sa{sv})sa{sv}', (options) => [
            session,
            candidates.map((s) => [
              s.id,
              {
                description: variant('s', s.description),
                ...(s.trigger ? { preferred_trigger: variant('s', s.trigger) } : {}),
              },
            ]),
            '', // no parent window: the dialog is the desktop's own
            options,
          ]),
        );
        if (response !== 0) {
          await still(closeSession());
          if (!asking) throw new Error(`the portal could not bind the keys (${response})`);
          // The dialog was refused (1) or could not be shown (2).
          if (!wanted.some((s) => listed.has(s.id))) {
            await still(tidy(true));
            return result();
          }
          asking = false;
          continue;
        }
        granted = shortcutsMap(results.shortcuts);
        boundNow = true;
      }
      activeIds = new Set(candidates.map((s) => s.id));
      for (const s of candidates) {
        const properties = granted.get(s.id);
        const trigger = properties ? properties.trigger_description : undefined;
        triggers[s.id] = typeof trigger === 'string' ? trigger : '';
        // Known to the desktop but with no key: the user removed it there, or
        // refused it in a dialog (KDE then keeps it, without a key).
        const noKey = granted.size > 0 && (!properties || trigger === '');
        states[s.id] = noKey ? 'unset' : 'ok';
      }
      // The session holds its keys: what else the desktop lists is old.
      if (boundNow) await still(tidy());
      return result();
    }
  }

  // One at a time, the latest wins: a bind that waits (on the system dialog)
  // is given up when a newer request arrives.
  function enqueue(job) {
    const mine = ++generation;
    for (const waiter of waiters.values()) waiter.reject(SUPERSEDED);
    const run = queue.then(() => job(mine));
    queue = run.catch(() => {});
    return run;
  }

  function bind(shortcuts, { ask = false } = {}) {
    return enqueue(async (mine) => {
      if (mine !== generation) return { superseded: true };
      try {
        return await bindNow(shortcuts, ask, mine);
      } catch (err) {
        if (err === SUPERSEDED) return { superseded: true };
        await closeSession();
        const reason = String((err && err.message) || err);
        const registered = appId
          ? registrationError
            ? `; registering as "${appId}" failed: ${registrationError}`
            : `; registered as "${appId}"`
          : '; no menu entry found to register as';
        return { available: false, reason: reason + registered };
      }
    });
  }

  function release() {
    return enqueue(() => closeSession());
  }

  function configure() {
    if (!bus || !sessionPath || version < 2) return false;
    bus
      .call({
        destination: PORTAL_NAME,
        path: PORTAL_PATH,
        interface: SHORTCUTS_INTERFACE,
        member: 'ConfigureShortcuts',
        signature: 'osa{sv}',
        body: [sessionPath, '', {}],
      })
      .catch(() => {});
    return true;
  }

  function close() {
    generation++;
    dropBus();
  }

  return { bind, release, configure, close };
}

module.exports = {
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
};
