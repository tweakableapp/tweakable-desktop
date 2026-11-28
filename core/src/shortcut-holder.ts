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
// the next to re-apply takes over. Electron-free, so it unit-tests under node
// --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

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
