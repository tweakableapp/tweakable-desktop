// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// shortcut-holder.ts - which core holds the global assistant shortcut.
//
// Every open app of a Kit major runs its OWN core, and they share one shortcut
// setting. Only one of them may register it: Windows refuses a second
// registration on its own, but macOS accepts a duplicate from another process
// and then fires EVERY registrant - one key press would summon every open app's
// assistant. So the cores agree through a claim file in their shared userData:
// `assistant-shortcut.holder` holds the holder's pid. A core registers only
// when it can claim it: no claim, its own, or a claim left by a dead process (a
// crash). The holder drops it when it quits or the shortcut is turned off, then
// signals the others (assistant-window.ts signalAssistantShortcutChanged), and
// the next to re-apply takes over. Under Wayland the holder may have the
// DESKTOP hold the key (system-shortcut.ts): it publishes that state for the
// other cores' settings, and they pass it the user's requests through the
// signal (the end of this file). Electron-free, so it unit-tests under node
// --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file';

export const SHORTCUT_HOLDER_FILE = 'assistant-shortcut.holder';

/**
 * Whether a process with this pid is alive (signal 0 = existence check; EPERM =
 * alive, not ours).
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The pid named in the claim file, or null when there is none (or it is
 * unreadable / garbage).
 */
export function readShortcutHolder(dir: string): number | null {
  try {
    const pid = Number.parseInt(fs.readFileSync(path.join(dir, SHORTCUT_HOLDER_FILE), 'utf8'), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Claim the shortcut for `pid`. True when it is now ours: newly created
 * (atomically - two cores starting at once cannot both win), already ours, or
 * taken over from a dead holder. False while another LIVE core holds it.
 */
export function claimShortcutHolder(
  dir: string,
  pid: number,
  alive: (pid: number) => boolean = isPidAlive,
): boolean {
  const file = path.join(dir, SHORTCUT_HOLDER_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${pid}\n`, { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    const holder = readShortcutHolder(dir);
    if (holder === pid) return true;
    if (holder !== null && alive(holder)) return false;
    // A dead holder's (or unreadable) claim: remove it and try the exclusive
    // create once more, so two cores taking over at the same moment still end
    // with a single winner.
    try {
      fs.unlinkSync(file);
    } catch {
      // another core removed it first - the retry decides
    }
  }
  return false;
}

/**
 * Drop the claim if it is `pid`'s (quit, or the shortcut turned off). Returns
 * whether it was.
 */
export function releaseShortcutHolder(dir: string, pid: number): boolean {
  if (readShortcutHolder(dir) !== pid) return false;
  try {
    fs.unlinkSync(path.join(dir, SHORTCUT_HOLDER_FILE));
    return true;
  } catch {
    return false;
  }
}

/**
 * While a core's panel records a new combination, the HOLDER (possibly another
 * core) must release the shortcut too, or pressing the current combination
 * summons that core's assistant instead of being recorded. The recording core
 * writes `assistant-shortcut.recording` (`<pid>:<until ms>`) and signals; every
 * core re-applies and stands aside while another LIVE core's recording has not
 * expired (it ends on its own after a minute).
 */
export const SHORTCUT_RECORDING_FILE = 'assistant-shortcut.recording';

export function markShortcutRecording(dir: string, pid: number, until: number): void {
  fs.writeFileSync(path.join(dir, SHORTCUT_RECORDING_FILE), `${pid}:${until}\n`);
}

/**
 * Drop the recording marker if it is `pid`'s.
 */
export function clearShortcutRecording(dir: string, pid: number): void {
  const file = path.join(dir, SHORTCUT_RECORDING_FILE);
  try {
    if (Number.parseInt(fs.readFileSync(file, 'utf8'), 10) === pid) fs.unlinkSync(file);
  } catch {
    // none, or not readable - nothing to drop
  }
}

/**
 * Whether ANOTHER live core is recording right now (its marker not expired).
 */
export function shortcutRecordingByOther(
  dir: string,
  pid: number,
  now: number = Date.now(),
  alive: (pid: number) => boolean = isPidAlive,
): boolean {
  try {
    const [p, u] = fs
      .readFileSync(path.join(dir, SHORTCUT_RECORDING_FILE), 'utf8')
      .trim()
      .split(':')
      .map((x) => Number.parseInt(x, 10));
    return Number.isInteger(p) && p > 0 && p !== pid && u > now && alive(p);
  } catch {
    return false;
  }
}

/**
 * What the holder says of the shortcut, for the settings of the OTHER cores
 * (each open app has its own assistant, and only the holder knows whether the
 * desktop confirmed the key, or cannot hold it): `assistant-shortcut.status`,
 * one JSON line with the holder's pid. Worth something only while that pid is
 * the live holder.
 */
export const SHORTCUT_STATUS_FILE = 'assistant-shortcut.status';

/**
 * The desktop's part in the shortcut (system-shortcut.ts): 'shared' (the
 * holder's own grab, not confirmed by the desktop) | 'pending' (the desktop is
 * answering, maybe asking the user) | 'ok' (the desktop holds it) | 'unset'
 * (the desktop knows it, with no key).
 */
export type ShortcutSystemStatus = (typeof SHORTCUT_SYSTEM_STATUSES)[number];

const SHORTCUT_SYSTEM_STATUSES = ['shared', 'pending', 'ok', 'unset'] as const;

export interface ShortcutSystemState {
  status: ShortcutSystemStatus;
  /**
   * The key as the desktop writes it ('' when it does not say).
   */
  key: string;
  /**
   * The system's keyboard settings can be opened on the shortcut.
   */
  canConfigure: boolean;
}

/**
 * What the holder publishes: `system` null = the desktop has no part in it;
 * `waylandFallback` = a Wayland session whose desktop cannot hold the key
 * (system-shortcut.ts).
 */
export interface ShortcutPublished {
  system: ShortcutSystemState | null;
  waylandFallback: boolean;
}

const NOTHING_PUBLISHED: ShortcutPublished = { system: null, waylandFallback: false };

/**
 * Publish the holder's state. Returns whether the file changed (the other cores
 * are told of real changes only).
 */
export function writeShortcutStatus(
  dir: string,
  pid: number,
  system: ShortcutSystemState | null,
  waylandFallback = false,
): boolean {
  const text = `${JSON.stringify({ pid, system, waylandFallback })}\n`;
  const file = path.join(dir, SHORTCUT_STATUS_FILE);
  try {
    if (fs.readFileSync(file, 'utf8') === text) return false;
  } catch {
    // none yet
  }
  try {
    // Atomic: another core reading meanwhile never sees half a line.
    writeFileAtomic(file, text);
    return true;
  } catch {
    // best-effort: the other cores then show nothing about the desktop
    return false;
  }
}

/**
 * What `holder` published (nothing for none, another core's, garbage).
 */
export function readShortcutPublished(dir: string, holder: number): ShortcutPublished {
  let data: {
    pid?: unknown;
    system?: Partial<ShortcutSystemState> | null;
    waylandFallback?: unknown;
  };
  try {
    data = JSON.parse(fs.readFileSync(path.join(dir, SHORTCUT_STATUS_FILE), 'utf8')) as typeof data;
  } catch {
    return NOTHING_PUBLISHED;
  }
  if (!data || typeof data !== 'object' || data.pid !== holder) return NOTHING_PUBLISHED;
  const system = data.system;
  const status = system && typeof system === 'object' ? system.status : undefined;
  const known = SHORTCUT_SYSTEM_STATUSES.find((s) => s === status);
  return {
    system:
      system && known
        ? {
            status: known,
            key: typeof system.key === 'string' ? system.key.slice(0, 100) : '',
            canConfigure: system.canConfigure === true,
          }
        : null,
    waylandFallback: data.waylandFallback === true,
  };
}

/**
 * Drop the published state if it is `pid`'s (the holder quits or gives the
 * shortcut up).
 */
export function clearShortcutStatus(dir: string, pid: number): void {
  const file = path.join(dir, SHORTCUT_STATUS_FILE);
  try {
    if ((JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown }).pid === pid) {
      fs.unlinkSync(file);
    }
  } catch {
    // none, or not readable - nothing to drop
  }
}

/**
 * Every app of this Kit major runs its own core, and they share the setting:
 * the one that changes it touches this file in their shared userData, and every
 * other running core re-applies it (an old combo is released everywhere; the
 * new one goes to whoever registers it first).
 */
export const SHORTCUT_SIGNAL_FILE = 'assistant-shortcut.signal';

/**
 * What a core asks of the HOLDER through the signal file, on a user's action in
 * its own settings: 'ask' (have the desktop confirm the key - its dialog may
 * open) | 'configure' (open the system's keyboard settings). '' = the setting
 * changed, nothing more.
 */
export type ShortcutSignalRequest = '' | 'ask' | 'configure';

/**
 * The signal file's line: `<pid>:<time ms>[:<request>]`.
 */
export function formatShortcutSignal(
  pid: number,
  now: number,
  request: ShortcutSignalRequest = '',
): string {
  return `${pid}:${now}${request ? `:${request}` : ''}\n`;
}

/**
 * Who signalled and what it asks, or null for a line that is not one.
 */
export function parseShortcutSignal(
  text: string,
): { from: number; request: ShortcutSignalRequest } | null {
  const [pid, , request = ''] = text.trim().split(':');
  const from = Number.parseInt(pid, 10);
  if (!Number.isInteger(from) || from <= 0) return null;
  return { from, request: request === 'ask' || request === 'configure' ? request : '' };
}
