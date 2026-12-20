// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// desktop-shortcuts.ts - global shortcuts held by the DESKTOP itself (Linux, a
// Wayland session), through its GlobalShortcuts portal
// (org.freedesktop.portal.GlobalShortcuts: KDE Plasma, GNOME 48+, ...).
//
// Why: the core runs on X11, which under Wayland means XWayland. There an X11
// key grab (what Electron's globalShortcut does) is not exclusive: KDE hands
// the key to the core AND to the window that has the focus; GNOME does not hand
// it over at all while a Wayland window has the focus. A shortcut the desktop
// holds is a real one: taken from every app, listed in the system's keyboard
// settings. Electron only talks to the portal when it runs as a native Wayland
// client, so this file does it for the core on XWayland. The apps carry the
// same conversation as plain CommonJS (electron/desktop-shortcuts.cjs).
//
// How the portal works (version 1 and 2):
//   - a SESSION holds a set of shortcuts: { id, description, preferred key };
//   - binding them may open a system dialog where the user confirms (or
//     changes) the keys of the shortcuts the desktop does not know yet;
//   - a session binds ONCE: a changed set means a new session (same token, so
//     the desktop recognizes the program);
//   - the desktop, not the program, has the last word on the key, and it keeps
//     what it once knew under an id (KDE even a refused one, without a key):
//     so the caller gives a NEW id to every key it asks about
//     (system-shortcut.ts), and binding without `ask` never shows a dialog;
//   - a press comes back as the `Activated` signal;
//   - the portal wants to know WHICH program asks ("An app id is required"):
//     it guesses it from how the desktop started the process, which fails for
//     ours, so the core first registers under a menu entry
//     (org.freedesktop.host.portal.Registry, findDesktopEntryId);
//   - KDE Plasma lists every id it ever knew in its Shortcuts settings, under
//     the program's menu entry: a row per key once asked about, the refused
//     ones too. The portal cannot remove them, KDE's own shortcut service can:
//     after a bind it is asked to drop the rows no session holds (tidy).
//
// No Electron: system-shortcut.ts decides when to use it and falls back to
// Electron's globalShortcut when the portal cannot be used.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUS_NAME,
  BUS_PATH,
  connectSessionBus,
  variant,
  type DBusConnection,
  type DBusReceived,
  type DBusValue,
} from './dbus';
import { desktopEntryKey, xdgDataDirs } from './desktop-entry';

/**
 * The portal's bus name.
 */
export const PORTAL_NAME = 'org.freedesktop.portal.Desktop';

/**
 * The portal's object.
 */
export const PORTAL_PATH = '/org/freedesktop/portal/desktop';

/**
 * The portal interfaces used here.
 */
export const SHORTCUTS_INTERFACE = 'org.freedesktop.portal.GlobalShortcuts';
export const REGISTRY_INTERFACE = 'org.freedesktop.host.portal.Registry';
export const REQUEST_INTERFACE = 'org.freedesktop.portal.Request';
export const SESSION_INTERFACE = 'org.freedesktop.portal.Session';

/**
 * KDE Plasma's own shortcut service (KGlobalAccel), which its portal stores the
 * shortcuts in: its bus name, its object, and the interfaces used here.
 */
export const KDE_SHORTCUTS_NAME = 'org.kde.kglobalaccel';
export const KDE_SHORTCUTS_PATH = '/kglobalaccel';
export const KDE_SHORTCUTS_INTERFACE = 'org.kde.KGlobalAccel';
export const KDE_COMPONENT_INTERFACE = 'org.kde.kglobalaccel.Component';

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
 * With no session left, every row of the program must go, but KDE lets go of
 * a session a moment after it is closed: its service is asked again, this many
 * times at most and this far apart, until nothing of the program is left.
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
const TRIGGER_MODIFIERS: Readonly<Record<string, string>> = {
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
const TRIGGER_KEYS: Readonly<Record<string, string>> = {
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
const NUMBER_PAD_KEYS: Readonly<Record<string, string>> = {
  numadd: 'KP_Add',
  numsub: 'KP_Subtract',
  nummult: 'KP_Multiply',
  numdiv: 'KP_Divide',
  numdec: 'KP_Decimal',
};

/**
 * The xkb name of a number pad key ('num0' -> 'KP_0'), or '' for another key.
 */
function numberPadTrigger(key: string): string {
  if (/^num[0-9]$/.test(key)) return `KP_${key.slice(3)}`;
  return NUMBER_PAD_KEYS[key] || '';
}

/**
 * An Electron accelerator ('Control+Alt+num0') as a portal trigger
 * ('CTRL+ALT+NUM+KP_0'): the key the desktop is asked to give the shortcut.
 * '' when the key has no such name - the desktop then lets the user pick one.
 */
export function accelToTrigger(accel: unknown): string {
  if (typeof accel !== 'string' || !accel) return '';
  // The key is the last part; "+" itself as a key ends the string with "++".
  const parts = accel.endsWith('++') ? [...accel.slice(0, -2).split('+'), '+'] : accel.split('+');
  const key = (parts.pop() ?? '').toLowerCase();
  const modifiers: string[] = [];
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
 * core is an X11 client inside a Wayland session. Checked on the X server
 * itself (a running Xwayland of this user that serves this display number),
 * not on the session's environment: an X11 remote-desktop session of the same
 * user inherits Wayland variables of the local one, and there the keys must
 * stay X11 grabs.
 */
export function displayIsXwayland({
  display = process.env.DISPLAY,
  procDir = '/proc',
}: { display?: string; procDir?: string } = {}): boolean {
  // ':1', ':1.0', 'unix:1' - a display on another host is not ours to check.
  const match = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display || '');
  if (!match) return false;
  const displayArg = `:${match[1]}`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  let entries: string[];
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
 * The id of a program's own menu entry (its `.desktop` file's name without the
 * extension), which is how the portal names a program; '' when there is none
 * (a core run from its sources, without a launcher).
 *
 * The entry is found the way a desktop ties a window to its launcher: its
 * `StartupWMClass` is the window class (`wmClass`) - for the core's own
 * windows, the hidden entry the Kit's install adds for them. Among several
 * (two Kits installed), the one that starts THIS program (`execPath` in its
 * Exec line) wins, then the first by name. Searched in the applications
 * folders of the XDG data directories, the user's first.
 */
export function findDesktopEntryId({
  wmClass,
  execPath = process.execPath,
  env = process.env,
  home = os.homedir(),
}: {
  wmClass: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): string {
  if (!wmClass) return '';
  const found: { id: string; exec: string }[] = [];
  for (const dataDir of xdgDataDirs(env, home)) {
    const dir = path.join(dataDir, 'applications');
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.desktop'));
    } catch {
      continue;
    }
    for (const file of files.sort()) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(dir, file), 'utf8');
      } catch {
        continue;
      }
      const key = (name: string) => desktopEntryKey(text, name)?.trim();
      // A hidden entry does not exist for the desktop (nor for the portal).
      if (key('StartupWMClass') !== wmClass || key('Hidden') === 'true') continue;
      const type = key('Type');
      if (type && type !== 'Application') continue;
      found.push({ id: file.slice(0, -'.desktop'.length), exec: key('Exec') || '' });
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
function shortcutsMap(list: unknown): Map<string, Record<string, DBusValue>> {
  const map = new Map<string, Record<string, DBusValue>>();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    if (Array.isArray(item) && typeof item[0] === 'string') map.set(item[0], item[1] || {});
  }
  return map;
}

/**
 * A shortcut the desktop is asked to hold: its id at the desktop, the words
 * the system shows for it, and the key asked for (accelToTrigger; '' = the
 * user picks one).
 */
export interface DesktopShortcut {
  id: string;
  description: string;
  trigger: string;
}

/**
 * What the desktop says of one shortcut after a bind: 'ok' (it holds it) |
 * 'unset' (it knows it, but with no key) | 'unknown' (it does not hold it: not
 * asked, or refused).
 */
export type DesktopShortcutState = 'ok' | 'unset' | 'unknown';

/**
 * The answer to a bind.
 */
export type DesktopBindResult =
  | { available: false; reason: string; superseded?: undefined }
  | { superseded: true; available?: undefined }
  | {
      available: true;
      superseded?: undefined;
      version: number;
      states: Record<string, DesktopShortcutState>;
      triggers: Record<string, string>;
    };

/**
 * The shortcuts held by the desktop, for one program (createDesktopShortcuts).
 */
export interface DesktopShortcuts {
  /**
   * Make `shortcuts` THE set the desktop holds for the program. Without `ask`
   * (the default) only the shortcuts the desktop already knows are bound, so
   * nothing is ever shown; with `ask` the unknown ones are bound too, which
   * opens the desktop's dialog for the user to confirm them. Resolves once the
   * desktop (and the user, when asked) answered; `triggers[id]` is the key as
   * the desktop writes it ('' when it does not say).
   */
  bind(shortcuts: DesktopShortcut[], options?: { ask?: boolean }): Promise<DesktopBindResult>;
  /**
   * Give the keys back (the session is closed, the bus kept).
   */
  release(): Promise<void>;
  /**
   * Open the system's keyboard settings on the program's shortcuts (a version
   * 2 portal with bound shortcuts); false when it cannot.
   */
  configure(): boolean;
  /**
   * Release and drop the bus connection, at once (the quit).
   */
  close(): void;
}

/**
 * What createDesktopShortcuts needs.
 */
export interface DesktopShortcutsOptions {
  /**
   * Names the program's portal session, the same at every launch (letters,
   * digits and '_' only).
   */
  token: string;
  /**
   * The menu entry id (findDesktopEntryId) under which the program registers at
   * the portal; '' = let the portal guess.
   */
  appId?: string;
  /**
   * A shortcut's key was pressed.
   */
  onActivated?: (id: string) => void;
  /**
   * The user changed keys in the system settings: { id: the key as the desktop
   * writes it }.
   */
  onChanged?: (triggers: Record<string, string>) => void;
  /**
   * The session ended on its own (the portal restarted, the bus went away): the
   * shortcuts are gone until bound again.
   */
  onLost?: () => void;
  /**
   * Opens the bus connection (tests pass their own).
   */
  connect?: () => Promise<DBusConnection>;
}

/**
 * An answer waited for from the portal.
 */
interface Waiter {
  resolve: (answer: { response: number; results: Record<string, DBusValue> }) => void;
  reject: (err: unknown) => void;
}

/**
 * The shortcuts held by the desktop, for one program.
 */
export function createDesktopShortcuts({
  token,
  appId = '',
  onActivated = () => {},
  onChanged = () => {},
  onLost = () => {},
  connect = connectSessionBus,
}: DesktopShortcutsOptions): DesktopShortcuts {
  let bus: DBusConnection | null = null;
  // The portal's own unique bus name: only its signals are listened to.
  let portalOwner = '';
  let version = 0;
  // Why the portal did not take our registration, for the failure it explains.
  let registrationError = '';
  let sessionPath = '';
  let activeIds = new Set<string>();
  let requestCount = 0;
  // Each bind / release takes the next generation; a bind checks it after
  // every wait and stops when it is no longer the latest.
  let generation = 0;
  let queue: Promise<unknown> = Promise.resolve();
  // Answers waited for, by request path.
  const waiters = new Map<string, Waiter>();

  const senderPart = (connection: DBusConnection) => connection.name.slice(1).replace(/\./g, '_');

  function dropBus(): void {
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
  function lost(): void {
    const hadShortcuts = activeIds.size > 0;
    dropBus();
    if (hadShortcuts) onLost();
  }

  function onSignal(message: DBusReceived): void {
    if (
      message.sender === BUS_NAME &&
      message.member === 'NameOwnerChanged' &&
      message.body[0] === PORTAL_NAME
    ) {
      return lost();
    }
    if (message.sender !== portalOwner) return;
    if (message.interface === REQUEST_INTERFACE && message.member === 'Response') {
      const waiter = waiters.get(message.path ?? '');
      if (!waiter) return;
      waiters.delete(message.path ?? '');
      return waiter.resolve({ response: message.body[0], results: message.body[1] || {} });
    }
    if (message.interface === SESSION_INTERFACE && message.member === 'Closed') {
      if (message.path === sessionPath) lost();
      return;
    }
    if (message.interface !== SHORTCUTS_INTERFACE || message.body[0] !== sessionPath) return;
    if (message.member === 'Activated') {
      const id = message.body[1];
      if (activeIds.has(id)) onActivated(id);
    } else if (message.member === 'ShortcutsChanged') {
      const triggers: Record<string, string> = {};
      for (const [id, properties] of shortcutsMap(message.body[1])) {
        if (activeIds.has(id)) triggers[id] = String(properties.trigger_description ?? '');
      }
      onChanged(triggers);
    }
  }

  const busCall = (
    connection: DBusConnection,
    member: string,
    signature: string,
    body: unknown[],
  ) =>
    connection.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_NAME,
      member,
      signature,
      body,
    });

  // The bus connection and what the portal offers; throws when the portal has
  // no GlobalShortcuts.
  async function ensureBus(): Promise<DBusConnection> {
    if (bus) return bus;
    const connection = await connect();
    bus = connection;
    try {
      connection.onSignal(onSignal);
      connection.onClose(() => {
        if (bus === connection) lost();
      });
      try {
        [portalOwner] = await busCall(connection, 'GetNameOwner', 's', [PORTAL_NAME]);
      } catch {
        // Not running yet (the core may start before it at login): have the bus
        // start it.
        await busCall(connection, 'StartServiceByName', 'su', [PORTAL_NAME, 0]);
        [portalOwner] = await busCall(connection, 'GetNameOwner', 's', [PORTAL_NAME]);
      }
      // Say which program we are, BEFORE anything else is asked to the portal
      // (it takes a registration only then). A portal too old to have a
      // registry, or one that refuses, still gets its chance to recognize us by
      // itself.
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
          registrationError = String((err as Error | null)?.message || err);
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
      await busCall(connection, 'AddMatch', 's', [
        `type='signal',sender='${PORTAL_NAME}',path_namespace='${PORTAL_PATH}'`,
      ]);
      await busCall(connection, 'AddMatch', 's', [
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
  async function request(
    member: string,
    signature: string,
    makeBody: (options: Record<string, DBusValue>) => unknown[],
    timeoutMs?: number,
  ): Promise<{ response: number; results: Record<string, DBusValue> }> {
    const connection = bus;
    if (!connection) throw new Error('The portal went away');
    const handleToken = `r${process.pid}_${++requestCount}`;
    let requestPath = `${PORTAL_PATH}/request/${senderPart(connection)}/${handleToken}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = new Promise<{ response: number; results: Record<string, DBusValue> }>(
      (resolve, reject) => {
        waiters.set(requestPath, { resolve, reject });
        if (timeoutMs) {
          timer = setTimeout(
            () => reject(new Error(`The portal did not answer ${member}`)),
            timeoutMs,
          );
        }
      },
    );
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
      const waiter = waiters.get(requestPath);
      if (handle !== requestPath && waiter) {
        waiters.set(handle, waiter);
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
  // they pile up under the program's name, and a key one of them still has
  // gets a warning in the next dialog. KDE files them under the id the program
  // registered as (so nothing is done when that registration did not go
  // through); what the current session holds is kept. `nothingHeld`: no
  // session is left, so every row must go - asked again for a moment, until
  // KDE has nothing of the program (it then no longer knows it, which ends the
  // loop). Best effort: on another desktop the service is not there, and
  // nothing is done.
  async function tidy(connection: DBusConnection, nothingHeld = false): Promise<void> {
    if (!appId || registrationError) return;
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
      // Not KDE, or it holds nothing for the program: nothing to tidy.
    }
  }

  async function closeSession(): Promise<void> {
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

  async function createSession(connection: DBusConnection): Promise<string> {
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

  // What the desktop already holds for the program: Map id -> properties. A
  // portal that cannot tell is an error, never an empty list: "the desktop
  // knows nothing" would forget the confirmed keys and tidy their rows away.
  async function listShortcuts(): Promise<Map<string, Record<string, DBusValue>>> {
    const { response, results } = await request(
      'ListShortcuts',
      'oa{sv}',
      (options) => [sessionPath, options],
      QUIET_REQUEST_MS,
    );
    if (response !== 0) throw new Error(`the portal could not list the keys (${response})`);
    return shortcutsMap(results.shortcuts);
  }

  async function bindNow(
    wanted: DesktopShortcut[],
    ask: boolean,
    mine: number,
  ): Promise<DesktopBindResult> {
    // After every wait: stop when a newer bind / release / close took over
    // (whatever the wait itself ended with).
    const still = async <T>(promise: Promise<T>): Promise<T> => {
      let value: T;
      try {
        value = await promise;
      } catch (err) {
        throw mine !== generation ? SUPERSEDED : err;
      }
      if (mine !== generation) throw SUPERSEDED;
      return value;
    };

    await still(closeSession());
    const states: Record<string, DesktopShortcutState> = {};
    const triggers: Record<string, string> = {};
    for (const s of wanted) {
      states[s.id] = 'unknown';
      triggers[s.id] = '';
    }
    const result = (): DesktopBindResult => ({ available: true, version, states, triggers });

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
        await still(tidy(connection, true));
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
            await still(tidy(connection, true));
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
      if (boundNow) await still(tidy(connection));
      return result();
    }
  }

  // One at a time, the latest wins: a bind that waits (on the system dialog)
  // is given up when a newer request arrives.
  function enqueue<T>(job: (mine: number) => Promise<T>): Promise<T> {
    const mine = ++generation;
    for (const waiter of waiters.values()) waiter.reject(SUPERSEDED);
    const run = queue.then(() => job(mine));
    queue = run.catch(() => {});
    return run;
  }

  function bind(
    shortcuts: DesktopShortcut[],
    { ask = false }: { ask?: boolean } = {},
  ): Promise<DesktopBindResult> {
    return enqueue<DesktopBindResult>(async (mine) => {
      if (mine !== generation) return { superseded: true };
      try {
        return await bindNow(shortcuts, ask, mine);
      } catch (err) {
        if (err === SUPERSEDED) return { superseded: true };
        await closeSession();
        const reason = String((err as Error | null)?.message || err);
        const registered = appId
          ? registrationError
            ? `; registering as "${appId}" failed: ${registrationError}`
            : `; registered as "${appId}"`
          : '; no menu entry found to register as';
        return { available: false, reason: reason + registered };
      }
    });
  }

  function release(): Promise<void> {
    return enqueue(() => closeSession());
  }

  function configure(): boolean {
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

  function close(): void {
    generation++;
    dropBus();
  }

  return { bind, release, configure, close };
}
