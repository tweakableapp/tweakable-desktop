// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// login-items.ts - an app's own "start at login" entry, as the Core sees it.
//
// An app may register a login entry that starts it through the Core in the
// background (`<core> --app=<appSlug> --background`, core-exit.ts
// BACKGROUND_LAUNCH_FLAG). The APP writes it (the Alarms app does), so the Core
// never adds one; but only the Core knows when the app is removed, so the
// entry's NAME is part of the app contract and the Core removes it:
//   - Windows: the value `tweakable-app-<appSlug>` under
//     HKCU\Software\Microsoft\Windows\CurrentVersion\Run (+ its Task Manager
//     "disabled" flag, the same name under Explorer\StartupApproved\Run);
//   - macOS: ~/Library/LaunchAgents/com.tweakable.app.<appSlug>.plist;
//   - Linux: tweakable-app-<appSlug>-autostart.desktop in
//     $XDG_CONFIG_HOME/autostart (~/.config by default).
// Without that, a removed app's entry starts the Core at every login, which
// then has no app to run (an error box at every login, 2026-11-28).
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
import { desktopEntryKey, desktopEntryProgram, macLauncherExec } from './launcher-sync';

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
 * The flag every app login entry passes to the Core (core-exit.ts
 * BACKGROUND_LAUNCH_FLAG; repeated here so this module stays Electron-free).
 */
const BACKGROUND_FLAG = '--background';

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
    if (!args || args.length === 0 || !args.includes(BACKGROUND_FLAG)) return false;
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
 * Remove `appSlug`'s login entry when the Core owns it (isRemovableLoginItem).
 * Best-effort: never throws; returns where it removed one, else null.
 * `isThisCore` = app-launchers.ts isThisCoreExe (injected: that module needs
 * Electron).
 */
export function removeAppLoginItem(
  appSlug: string,
  isThisCore: (program: string) => boolean,
  logTag = 'login-item',
): string | null {
  try {
    if (!isValidCloneSlug(appSlug)) return null;
    const probe: LoginItemProbe = {
      isThisCore,
      exists: (p) => fs.existsSync(p),
      readScript: readSmallFile,
    };
    if (process.platform === 'win32') {
      const name = winLoginItemName(appSlug);
      const out = reg(['query', WIN_RUN_KEY, '/v', name]);
      const data = out === null ? null : regQueryValue(out, name);
      if (data === null || !isRemovableLoginItem('win32', data, appSlug, probe)) return null;
      if (reg(['delete', WIN_RUN_KEY, '/v', name, '/f']) === null) {
        console.warn(`[${logTag}] could not remove the login entry ${WIN_RUN_KEY}\\${name}`);
        return null;
      }
      // Its Task Manager flag, when there is one (absent is fine).
      reg(['delete', WIN_STARTUP_APPROVED_KEY, '/v', name, '/f']);
      console.log(`[${logTag}] removed the login entry ${WIN_RUN_KEY}\\${name}`);
      return `${WIN_RUN_KEY}\\${name}`;
    }
    const file =
      process.platform === 'darwin'
        ? macLoginItemPath(appSlug, os.homedir())
        : linuxLoginItemPath(appSlug, process.env, os.homedir());
    const text = readSmallFile(file);
    if (text === null || !isRemovableLoginItem(process.platform, text, appSlug, probe)) {
      return null;
    }
    fs.rmSync(file, { force: true });
    console.log(`[${logTag}] removed the login entry ${file}`);
    return file;
  } catch (err) {
    console.warn(`[${logTag}] could not check the login entry of "${appSlug}" (non-fatal):`, err);
    return null;
  }
}
