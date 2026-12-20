// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// login-items.ts - an app's own "start at login" entry, as the Core sees it.
//
// An app's login entry starts it through the Core in the background (`<core>
// --app=<appSlug> --background`, launch-mode.ts BACKGROUND_LAUNCH_FLAG). The
// Core writes it for an app that declares `startAtLogin`
// (start-at-login-os.ts); an app may also write its own (the Alarms app does).
// Only the Core knows when the app is removed, so the entry's NAME is part of
// the app contract and the Core removes it:
//   - Windows: the value `tweakable-app-<appSlug>` under
//     HKCU\Software\Microsoft\Windows\CurrentVersion\Run (+ its Task Manager
//     "disabled" flag, the same name under Explorer\StartupApproved\Run);
//   - macOS: ~/Library/LaunchAgents/com.tweakable.app.<appSlug>.plist;
//   - Linux: tweakable-app-<appSlug>-autostart.desktop in
//     $XDG_CONFIG_HOME/autostart (~/.config by default).
// Without that, a removed app's entry starts the Core at every login, which
// then has no app to run (an error box at every login).
//
// Removed when the app is removed (uninstall.ts uninstallAppBySlug: the in-app
// "Remove", --uninstall-app, --remove-app) and when a launch finds the app no
// longer installed (main.ts). Only an entry that IS one: it carries
// `--background` and this app's `--app=<appSlug>`, and its program is gone or
// is THIS Core - another Kit major's live entry for the same app runs its own
// Core and stays. On macOS the program may be the app's wrapper launch script
// (TWEAKABLE_APP_LAUNCHER), whose `exec` line names the Core.
// The decision is pure (unit-tested); removeAppLoginItem does the reads and
// deletes, best-effort: it never throws.
//==============================================================================

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isValidCloneSlug } from './app-location';
import { BACKGROUND_LAUNCH_FLAG } from './launch-mode';
import { desktopEntryProgram, macLauncherExec } from './launcher-sync';
import { desktopEntryKey } from './desktop-entry';

/**
 * The Windows Run key holding the apps' login entries (reg.exe form).
 */
export const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

/**
 * Where Task Manager > Startup apps records an entry switched off (same value
 * name).
 */
export const WIN_STARTUP_APPROVED_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

/**
 * The Windows Run value name of an app's login entry.
 */
export function winLoginItemName(appSlug: string): string {
  return `tweakable-app-${appSlug}`;
}

/**
 * The macOS LaunchAgent file of an app's login entry.
 */
export function macLoginItemPath(appSlug: string, homedir: string): string {
  return path.posix.join(homedir, 'Library', 'LaunchAgents', `com.tweakable.app.${appSlug}.plist`);
}

/**
 * The Linux XDG autostart file of an app's login entry.
 */
export function linuxLoginItemPath(
  appSlug: string,
  env: Record<string, string | undefined>,
  homedir: string,
): string {
  const configHome = env.XDG_CONFIG_HOME || path.posix.join(homedir, '.config');
  return path.posix.join(configHome, 'autostart', `tweakable-app-${appSlug}-autostart.desktop`);
}

/**
 * Whether a command line passes `--app=<appSlug>` as a whole token.
 */
function hasAppArg(command: string, appSlug: string): boolean {
  return new RegExp(`(^|[\\s"'])--app=${appSlug}(?=$|[\\s"'])`).test(command);
}

/**
 * Whether a command line passes `--background` as a whole token.
 */
function hasBackgroundArg(command: string): boolean {
  return /(^|[\s"'])--background(?=$|[\s"'])/.test(command);
}

/**
 * The program of a Windows command line (a Run value's data): the text inside
 * the leading quotes, else the first word. Backslashes are path separators
 * here, never escapes. Null when empty or the quote is not closed.
 */
export function winCommandProgram(command: string): string | null {
  const c = command.trim();
  if (!c) return null;
  if (!c.startsWith('"')) return c.split(/\s/)[0];
  const end = c.indexOf('"', 1);
  return end > 1 ? c.slice(1, end) : null;
}

/**
 * The data of value `name` in a `reg query <key> /v <name>` output, or null.
 */
export function regQueryValue(out: string, name: string): string | null {
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{4}(REG_\w+)\s{4}(.*)$/.exec(line);
    if (m && m[1].toLowerCase() === name.toLowerCase()) return m[3].trim();
  }
  return null;
}

/**
 * The strings of a LaunchAgent plist's ProgramArguments array, XML-unescaped
 * (null when it has none).
 */
export function plistProgramArguments(text: string): string[] | null {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (!m) return null;
  const out: string[] = [];
  for (const s of m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)) {
    out.push(
      s[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&'),
    );
  }
  return out;
}

/**
 * What the removal decision needs from the machine (injected, so it
 * unit-tests).
 */
export interface LoginItemProbe {
  /**
   * Whether `program` is THIS Core (app-launchers.ts isThisCoreExe).
   */
  isThisCore: (program: string) => boolean;
  /**
   * Whether `program` still exists.
   */
  exists: (program: string) => boolean;
  /**
   * macOS: the text of a wrapper launch script, or null when unreadable.
   */
  readScript?: (program: string) => string | null;
}

/**
 * Whether a command's program makes its entry removable: gone, or this Core.
 */
function programRemovable(program: string, probe: LoginItemProbe): boolean {
  return !probe.exists(program) || probe.isThisCore(program);
}

/**
 * Whether the Core removes this login entry of `appSlug` - its text as stored
 * (a Run value's data, a LaunchAgent plist, an autostart `.desktop` file). True
 * only for a background entry of this app whose program is gone or is this Core
 * (see the header).
 */
export function isRemovableLoginItem(
  platform: NodeJS.Platform,
  text: string,
  appSlug: string,
  probe: LoginItemProbe,
): boolean {
  if (!isValidCloneSlug(appSlug)) return false;
  if (platform === 'win32') {
    const program = winCommandProgram(text);
    if (!program || !hasBackgroundArg(text) || !hasAppArg(text, appSlug)) return false;
    return programRemovable(program, probe);
  }
  if (platform === 'darwin') {
    const args = plistProgramArguments(text);
    if (!args || args.length === 0 || !args.includes(BACKGROUND_LAUNCH_FLAG)) return false;
    const program = args[0];
    // The Core itself: `<core> --app=<appSlug> --background`.
    if (args.includes(`--app=${appSlug}`)) return programRemovable(program, probe);
    // The app's wrapper launch script, whose `exec` line runs the Core with
    // `--app=<appSlug>`. Gone: the entry is stale (its file name already
    // names the app).
    if (!probe.exists(program)) return true;
    const script = probe.readScript?.(program) ?? null;
    const exec = script === null ? null : macLauncherExec(script);
    if (!exec || !hasAppArg(exec.args, appSlug)) return false;
    return programRemovable(exec.program, probe);
  }
  const exec = desktopEntryKey(text, 'Exec');
  const program = desktopEntryProgram(text);
  if (exec === undefined || !program) return false;
  if (!hasBackgroundArg(exec) || !hasAppArg(exec, appSlug)) return false;
  return programRemovable(program, probe);
}

/**
 * The full path of reg.exe (never a PATH lookup).
 */
function regExe(): string {
  const root = process.env.SystemRoot || process.env.windir;
  return root ? path.join(root, 'System32', 'reg.exe') : 'reg.exe';
}

/**
 * Run reg.exe; its stdout, or null when it failed (e.g. no such value).
 */
function reg(args: string[]): string | null {
  const r = spawnSync(regExe(), args, { windowsHide: true, timeout: 15000, encoding: 'utf8' });
  return r.status === 0 ? String(r.stdout ?? '') : null;
}

/**
 * The text of a small file, or null when it is missing / unreadable / too big
 * to be one of these entries.
 */
function readSmallFile(file: string): string | null {
  try {
    if (fs.statSync(file).size > 64 * 1024) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Windows: whether Task Manager > Startup apps switched the entry off. It
 * writes a 12-byte REG_BINARY flag under StartupApproved\Run (the hex text
 * `reg query` prints): an odd first byte (03, 07) = disabled; absent =
 * enabled.
 */
export function winStartupApprovedBlocked(data: string | null): boolean {
  if (!data) return false;
  const first = parseInt(data.trim().slice(0, 2), 16);
  return Number.isFinite(first) && (first & 1) === 1;
}

/**
 * One OS's login entry of the app: read it, write it, remove it.
 */
export interface LoginEntry {
  /**
   * Where it lives, for the log.
   */
  where: string;
  /**
   * Its text (null when there is none), and whether the OS's own list
   * switched it off.
   */
  read: () => { current: string | null; blocked: boolean };
  /**
   * Write it; `unblock` = the user turned it on: lift the OS's "disabled" too.
   */
  write: (text: string, unblock: boolean) => void;
  /**
   * Remove it (throws when the OS refused).
   */
  remove: () => void;
}

/**
 * A login entry that is a plain file (macOS, Linux).
 */
function fileEntry(file: string): LoginEntry {
  return {
    where: file,
    read: () => ({ current: readSmallFile(file), blocked: false }),
    write: (text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
    remove: () => fs.rmSync(file, { force: true }),
  };
}

/**
 * The Windows Run value of the app.
 */
function windowsEntry(appSlug: string): LoginEntry {
  const name = winLoginItemName(appSlug);
  const query = (key: string): string | null => {
    const out = reg(['query', key, '/v', name]);
    return out === null ? null : regQueryValue(out, name);
  };
  return {
    where: `${WIN_RUN_KEY}\\${name}`,
    read: () => {
      const current = query(WIN_RUN_KEY);
      return {
        current,
        blocked: current !== null && winStartupApprovedBlocked(query(WIN_STARTUP_APPROVED_KEY)),
      };
    },
    write: (text, unblock) => {
      if (reg(['add', WIN_RUN_KEY, '/v', name, '/t', 'REG_SZ', '/d', text, '/f']) === null) {
        throw new Error('reg add failed');
      }
      if (unblock) reg(['delete', WIN_STARTUP_APPROVED_KEY, '/v', name, '/f']);
    },
    remove: () => {
      if (reg(['delete', WIN_RUN_KEY, '/v', name, '/f']) === null) {
        throw new Error('reg delete failed');
      }
      // Its Task Manager flag, when there is one (absent is fine).
      reg(['delete', WIN_STARTUP_APPROVED_KEY, '/v', name, '/f']);
    },
  };
}

/**
 * This OS's login entry of `appSlug`, or null on an OS without one.
 */
export function loginEntry(appSlug: string): LoginEntry | null {
  if (process.platform === 'win32') return windowsEntry(appSlug);
  if (process.platform === 'darwin') return fileEntry(macLoginItemPath(appSlug, os.homedir()));
  if (process.platform === 'linux') {
    return fileEntry(linuxLoginItemPath(appSlug, process.env, os.homedir()));
  }
  return null;
}

/**
 * The machine as isRemovableLoginItem needs it. `isThisCore` =
 * app-launchers.ts isThisCoreExe (injected: that module needs Electron).
 */
export function loginItemProbe(isThisCore: (program: string) => boolean): LoginItemProbe {
  return { isThisCore, exists: (p) => fs.existsSync(p), readScript: readSmallFile };
}

/**
 * Remove `appSlug`'s login entry when the Core owns it (isRemovableLoginItem).
 * Best-effort: never throws; returns where it removed one, else null.
 * `isThisCore` = app-launchers.ts isThisCoreExe.
 */
export function removeAppLoginItem(
  appSlug: string,
  isThisCore: (program: string) => boolean,
  logTag = 'login-item',
): string | null {
  try {
    if (!isValidCloneSlug(appSlug)) return null;
    const entry = loginEntry(appSlug);
    const current = entry?.read().current ?? null;
    if (!entry || current === null) return null;
    if (!isRemovableLoginItem(process.platform, current, appSlug, loginItemProbe(isThisCore))) {
      return null;
    }
    entry.remove();
    console.log(`[${logTag}] removed the login entry ${entry.where}`);
    return entry.where;
  } catch (err) {
    console.warn(`[${logTag}] could not remove the login entry of "${appSlug}" (non-fatal):`, err);
    return null;
  }
}
