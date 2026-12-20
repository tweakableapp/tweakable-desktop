// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// system-shortcut.ts - who holds ONE global shortcut of the core (the summon
// shortcut, assistant-window.ts): the core's own key grab, or the desktop.
//
//   - Windows, macOS, an X11 session: Electron's globalShortcut, a key grab by
//     the core. It is exclusive there ('grab').
//   - Linux in a Wayland session (the core is an X11 window served by
//     Xwayland): that grab is NOT exclusive - on KDE the key also reaches the
//     program in front, on GNOME it may not come at all. The DESKTOP can hold
//     the key instead (desktop-shortcuts.ts), but it asks the user in a dialog
//     of its own. So that this dialog never comes out of the blue:
//       * taking the key without `ask` (the launch, a change made elsewhere)
//         binds it only when the desktop already confirmed it, silently;
//         otherwise the core keeps its own grab ('shared');
//       * the desktop is asked only when the user does something for it:
//         "Confirm with the system" in Settings > Assistant, or a new key once
//         the system already holds one.
//     The key the desktop confirmed is remembered by the caller (`confirmed`:
//     the key + the id it has at the desktop); each ask uses a new id, because
//     a desktop keeps what it once knew under an id, even a refusal.
//     When the desktop's portal cannot be used, the key stays with the grab
//     (`waylandFallback`): it then may not come while another program is in
//     front, and the settings say so.
//
// The apps follow the same rules for their own shortcuts
// (electron/global-shortcuts.cjs). No Electron here: the grab and the desktop
// are passed in, so it unit-tests under node --test.
//==============================================================================

import crypto from 'node:crypto';
import { accelToTrigger, type DesktopShortcuts } from './desktop-shortcuts';

/**
 * After this many portal sessions lost in a row (a portal that keeps
 * restarting), the key stays with the core's grab until the core restarts.
 */
const MAX_DESKTOP_LOSSES = 3;

/**
 * A key the desktop confirmed: the accelerator it was asked for, and the id the
 * shortcut has at the desktop.
 */
export interface ConfirmedShortcut {
  accelerator: string;
  systemId: string;
}

/**
 * A stored ConfirmedShortcut, or null for anything else (absent, garbage).
 */
export function normalizeConfirmedShortcut(value: unknown): ConfirmedShortcut | null {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<ConfirmedShortcut>;
  if (typeof v.accelerator !== 'string' || !v.accelerator) return null;
  if (typeof v.systemId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v.systemId)) return null;
  return { accelerator: v.accelerator, systemId: v.systemId };
}

/**
 * Who holds the shortcut: 'none' (not taken) | 'grab' (the core's own grab,
 * exclusive) | 'shared' (the core's own grab under Wayland: it works, but the
 * desktop did not confirm it) | 'pending' (waiting for the desktop, maybe for
 * the user in its dialog) | 'system' (the desktop holds it) | 'unset' (the
 * desktop knows it, with no key in its settings) | 'taken' (another program
 * has the combination, or it is not a valid key).
 */
export type ShortcutHolding = 'none' | 'grab' | 'shared' | 'pending' | 'system' | 'unset' | 'taken';

/**
 * What the settings show of a shortcut.
 */
export interface SystemShortcutState {
  holding: ShortcutHolding;
  /**
   * The key as the desktop writes it, when it holds the shortcut and says
   * ('' otherwise): the user may have changed it in the system's settings.
   */
  systemKey: string;
  /**
   * The desktop's portal answered: it can hold the key (so a 'shared' key can
   * be confirmed with it).
   */
  desktop: boolean;
  /**
   * The system's keyboard settings can be opened on the shortcut (configure).
   */
  canConfigure: boolean;
  /**
   * A Wayland session whose desktop cannot hold the key (no usable portal): the
   * core keeps its own grab, which may not get the key while another program
   * is in front (GNOME gives it only while an X11 window is).
   */
  waylandFallback: boolean;
}

/**
 * The key grab of the program itself (Electron's globalShortcut).
 */
export interface KeyGrab {
  /**
   * Take the key; false when it could not be taken. May throw on an invalid
   * accelerator.
   */
  register(accelerator: string, run: () => void): boolean;
  unregister(accelerator: string): void;
}

/**
 * What the desktop's side reports back (desktop-shortcuts.ts).
 */
export interface DesktopHandlers {
  onActivated: (id: string) => void;
  onChanged: (triggers: Record<string, string>) => void;
  onLost: () => void;
}

/**
 * What createSystemShortcut needs.
 */
export interface SystemShortcutOptions {
  /**
   * The start of the ids the shortcut gets at the desktop ('assistant').
   */
  idPrefix: string;
  /**
   * The words the system shows for the shortcut, in the user's language.
   */
  description: () => string;
  /**
   * The shortcut's key was pressed.
   */
  run: () => void;
  keys: KeyGrab;
  /**
   * The desktop's side of the shortcut, or null when the program holds its key
   * itself (not Linux, not Xwayland).
   */
  desktop: (handlers: DesktopHandlers) => DesktopShortcuts | null;
  /**
   * The key the desktop confirmed, as stored.
   */
  readConfirmed: () => ConfirmedShortcut | null;
  /**
   * Store the key the desktop confirmed (null = forget it).
   */
  writeConfirmed: (confirmed: ConfirmedShortcut | null) => void;
  /**
   * The state changed after take() returned (the desktop answered, the user
   * changed the key in the system's settings, the portal went away).
   */
  onChange: () => void;
  /**
   * A new id suffix (tests pass their own).
   */
  newId?: () => string;
  /**
   * How long after the portal went away the key is taken again.
   */
  retryMs?: number;
  log?: (text: string) => void;
  warn?: (text: string) => void;
}

/**
 * One global shortcut, held by the core's grab or by the desktop.
 */
export interface SystemShortcut {
  /**
   * Take `accelerator`. `ask`: also have the desktop confirm a key it does not
   * hold yet (its dialog opens) - only ever after a user's action. Returns who
   * holds it now; a 'pending' ends later (onChange).
   */
  take(accelerator: string, options?: { ask?: boolean }): ShortcutHolding;
  /**
   * Give the key back (turned off, a new one is being recorded, another core
   * has it).
   */
  drop(): void;
  state(): SystemShortcutState;
  /**
   * Open the system's keyboard settings on the shortcut; false when it cannot.
   */
  configure(): boolean;
  /**
   * At quit: free the key right away. Never blocks the quit.
   */
  close(): void;
}

/**
 * One global shortcut, held by the core's grab or by the desktop.
 */
export function createSystemShortcut(options: SystemShortcutOptions): SystemShortcut {
  const {
    idPrefix,
    description,
    run,
    keys,
    readConfirmed,
    writeConfirmed,
    onChange,
    newId = () => crypto.randomBytes(4).toString('hex'),
    retryMs = 2000,
    log = (text) => console.log(text),
    warn = (text) => console.warn(text),
  } = options;

  let holding: ShortcutHolding = 'none';
  // The accelerator taken ('' = none), and the one the core grabbed itself.
  let accelerator = '';
  let grabbed = '';
  // The shortcut's id at the desktop while it holds it (or is asked to).
  let systemId = '';
  let systemKey = '';
  // The portal's version once it answered (0 = not known to be usable).
  let desktopVersion = 0;
  // The desktop's portal turned out unusable: the core's grab for this run.
  let desktopUnusable = false;
  let desktopLosses = 0;
  // A session may be open at the desktop (to close when the grab takes over).
  let desktopBound = false;
  // A bind waits for its answer; with `asking`, maybe for the user.
  let binding = false;
  let asking = false;
  // Counts the takes: an answer of the desktop to an older one is dropped.
  let registration = 0;
  let lostTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const desktop = options.desktop({
    onActivated: (id) => {
      if (id === systemId && holding === 'system') run();
    },
    // The key changed in the system's settings.
    onChanged: (triggers) => {
      if (!systemId || !(systemId in triggers)) return;
      if (holding !== 'system' && holding !== 'unset') return;
      systemKey = triggers[systemId];
      holding = systemKey ? 'system' : 'unset';
      onChange();
    },
    // The portal restarted: bind again, unless it keeps doing so.
    onLost: () => {
      if (closed || !accelerator) return;
      if (++desktopLosses > MAX_DESKTOP_LOSSES) desktopUnusable = true;
      warn('[core] global shortcut: the desktop portal went away, taking the key again');
      const again = accelerator;
      holding = 'pending';
      binding = false;
      asking = false;
      desktopBound = false;
      clearLostTimer();
      lostTimer = setTimeout(() => {
        lostTimer = null;
        if (closed || accelerator !== again) return;
        take(again);
        onChange();
      }, retryMs);
      onChange();
    },
  });
  const desktopHolds = () => !!desktop && !desktopUnusable;

  function clearLostTimer(): void {
    if (lostTimer) clearTimeout(lostTimer);
    lostTimer = null;
  }

  function releaseGrab(): void {
    if (!grabbed) return;
    try {
      keys.unregister(grabbed);
    } catch {
      // not a valid key: it was never registered
    }
    grabbed = '';
  }

  // The core's own grab of the key; `held` is what it counts as when it
  // worked.
  function grab(held: 'grab' | 'shared'): ShortcutHolding {
    let ok = false;
    try {
      ok = keys.register(accelerator, run);
    } catch (err) {
      warn(`[core] global shortcut ${accelerator} is not a valid key: ${String(err)}`);
    }
    if (ok) grabbed = accelerator;
    holding = ok ? held : 'taken';
    return holding;
  }

  // The desktop's session, if one may be open, is closed (and a dialog it
  // shows with it).
  function releaseDesktop(): void {
    if (!desktop || !desktopBound) return;
    desktopBound = false;
    void desktop.release().catch(() => {});
  }

  function take(accel: string, { ask = false }: { ask?: boolean } = {}): ShortcutHolding {
    if (closed) return 'none';
    // Nothing new to do for a key the desktop already holds or is being asked
    // about: taking it again would end its session, and close the dialog the
    // user may be answering.
    if (accel === accelerator && desktopHolds()) {
      if (holding === 'system' || holding === 'unset') return holding;
      if (binding && (asking || !ask)) return holding;
    }
    const mine = ++registration;
    clearLostTimer();
    releaseGrab();
    accelerator = accel;
    systemId = '';
    systemKey = '';
    binding = false;
    asking = false;
    if (!desktop || !desktopHolds()) {
      releaseDesktop();
      return grab('grab');
    }

    const known = readConfirmed();
    const before = known && known.accelerator === accel ? known.systemId : '';
    if (!before && !ask) {
      // Not confirmed, and nobody asked: the core's own grab. The desktop is
      // contacted once all the same (an empty bind shows nothing): its answer
      // tells whether it can hold keys at all, before the settings offer to
      // confirm this one with it.
      const held = grab('shared');
      if (desktopVersion > 0) {
        releaseDesktop();
        if (known) writeConfirmed(null);
        return held;
      }
      desktopBound = true;
      void desktop.bind([]).then((result) => {
        if (closed) return;
        // Learnt even when the key was taken again meanwhile.
        if (result.available) desktopVersion = result.version;
        if (result.superseded || mine !== registration) return;
        if (!result.available) return void unusable(result.reason);
        desktopLosses = 0;
        desktopBound = false;
        // A key confirmed for another combination is forgotten with it.
        if (known) writeConfirmed(null);
        onChange();
      });
      return held;
    }

    const id = before || `${idPrefix}-${newId()}`;
    systemId = id;
    holding = 'pending';
    binding = true;
    asking = ask && !before;
    desktopBound = true;
    void desktop
      .bind([{ id, description: description(), trigger: accelToTrigger(accel) }], { ask })
      .then((result) => {
        if (result.superseded || mine !== registration || closed) return;
        binding = false;
        asking = false;
        if (!result.available) return void unusable(result.reason);
        desktopLosses = 0;
        desktopVersion = result.version;
        const held = result.states[id];
        // Held by the desktop: remembered. Known to it without a key: the
        // user's own doing when it was confirmed before ('unset'), a refusal
        // when it was just asked.
        if (held === 'ok' || (held === 'unset' && before)) {
          if (!before) writeConfirmed({ accelerator: accel, systemId: id });
          holding = held === 'ok' ? 'system' : 'unset';
          systemKey = result.triggers[id] || '';
          log(`[core] global shortcut ${accel}: held by the desktop (portal v${result.version})`);
        } else {
          // Refused, or the desktop no longer knows it: back to the grab.
          systemId = '';
          desktopBound = false;
          if (known) writeConfirmed(null);
          grab('shared');
          log(`[core] global shortcut ${accel}: not confirmed by the desktop, the core's own grab`);
        }
        onChange();
      });
    return holding;
  }

  // The portal cannot be used: the core's grab from now on.
  function unusable(reason: string): void {
    warn(
      `[core] global shortcut: the desktop portal cannot be used (${reason}), ` +
        'the core grabs the key itself',
    );
    desktopUnusable = true;
    desktopBound = false;
    const again = accelerator;
    accelerator = '';
    take(again);
    onChange();
  }

  function drop(): void {
    registration++;
    clearLostTimer();
    releaseGrab();
    releaseDesktop();
    holding = 'none';
    accelerator = '';
    systemId = '';
    systemKey = '';
    binding = false;
    asking = false;
  }

  function state(): SystemShortcutState {
    const known = desktopHolds() && desktopVersion > 0;
    return {
      holding,
      systemKey,
      desktop: known,
      canConfigure: known && desktopVersion >= 2 && (holding === 'system' || holding === 'unset'),
      waylandFallback: !!desktop && desktopUnusable,
    };
  }

  function configure(): boolean {
    return !!desktop && state().canConfigure && desktop.configure();
  }

  function close(): void {
    closed = true;
    registration++;
    clearLostTimer();
    try {
      releaseGrab();
      // Dropping the connection ends the desktop's session with it.
      desktop?.close();
    } catch {
      // the core is quitting anyway
    }
    holding = 'none';
  }

  return { take, drop, state, configure, close };
}
