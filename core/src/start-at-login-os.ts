// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// start-at-login-os.ts - the Core-owned "start at login" entry of the running
// app (start-at-login.ts: the rules, the protocol, the entries' text), read
// and written on this OS:
//   - Windows: the `tweakable-app-<appSlug>` Run value (reg.exe), and Task
//     Manager's "disabled" flag beside it (StartupApproved\Run);
//   - macOS: ~/Library/LaunchAgents/com.tweakable.app.<appSlug>.plist (read at
//     the next login; System Settings > General > Login Items lists it);
//   - Linux: tweakable-app-<appSlug>-autostart.desktop in
//     $XDG_CONFIG_HOME/autostart.
// The names are login-items.ts's (the Core removes them with the app).
//
// Only an INSTALLED app gets one: a dev launch (an unpackaged Core, a copy run
// by a dev Core) answers `not-installed`, so a test copy never writes the
// login entry of the user's real app. Best-effort: never throws.
//==============================================================================

import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isThisCoreExe, readDesktopEntries } from './app-launchers';
import { xdgDataHome } from './app-location';
import { currentAppSegment } from './apps-actions';
import { ContextServer } from './context-server';
import { isRemovableLoginItem, loginEntry, loginItemProbe } from './login-items';
import { parseMacLauncherPlist } from './launcher-sync';
import { readAppManifestSafe } from './manifest';
import { session } from './session-state';
import { readStartAtLoginRecord, writeStartAtLoginRecord } from './shell-config';
import {
  declaresStartAtLogin,
  linuxLauncherForLogin,
  linuxStartAtLoginDesktop,
  macStartAtLoginPlist,
  planStartAtLogin,
  type StartAtLoginReply,
  type StartAtLoginRequest,
  winStartAtLoginCommand,
} from './start-at-login';

/**
 * macOS: the Core bundle's identifier (Contents/Info.plist), or null.
 */
function macCoreBundleId(exe: string): string | null {
  try {
    const plist = fs.readFileSync(path.join(path.dirname(exe), '..', 'Info.plist'), 'utf8');
    return parseMacLauncherPlist(plist).CFBundleIdentifier?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The entry the Core writes for `appSlug` now, or null when it cannot: a dev
 * launch, or no launcher of the installed app to copy.
 */
function desiredEntry(appSlug: string, appName: string): string | null {
  if (!app.isPackaged) return null;
  const exe = process.execPath;
  if (process.platform === 'win32') return winStartAtLoginCommand(exe, appSlug);
  if (process.platform === 'darwin') {
    // A Core run from a quarantined download sits at a random, temporary path
    // (App Translocation): an entry there would break at the next login.
    if (exe.includes('/AppTranslocation/')) return null;
    const launcher = session.macAppBundle?.launcher;
    const program = launcher && fs.existsSync(launcher) ? [launcher] : [exe, `--app=${appSlug}`];
    return macStartAtLoginPlist(appSlug, program, macCoreBundleId(exe));
  }
  if (process.platform === 'linux') {
    const appsMenu = path.join(xdgDataHome(process.env, os.homedir()), 'applications');
    const launcher = linuxLauncherForLogin(readDesktopEntries(appsMenu), appSlug, isThisCoreExe);
    return launcher ? linuxStartAtLoginDesktop(launcher.exec, appName, launcher.icon) : null;
  }
  return null;
}

/**
 * The running app as the start at login needs it, or null in a launch with no
 * installed app (a dev layout).
 */
function runningApp(): { appSlug: string; declared: boolean; name: string } | null {
  const appSlug = currentAppSegment();
  if (!appSlug || !session.distDir) return null;
  const manifest = readAppManifestSafe(session.distDir);
  return {
    appSlug,
    declared: declaresStartAtLogin(manifest),
    name: typeof manifest.name === 'string' && manifest.name ? manifest.name : appSlug,
  };
}

/**
 * Whether the Core may write over or remove this entry text (login-items.ts:
 * it runs this Core, or a program that is gone).
 */
function isOurs(text: string, appSlug: string): boolean {
  return isRemovableLoginItem(process.platform, text, appSlug, loginItemProbe(isThisCoreExe));
}

/**
 * At a launch (once the app showed its window) and after an Apply: on by
 * default the first time, kept current, removed when the app dropped the flag
 * (start-at-login.ts planStartAtLogin). Never throws.
 */
export function syncStartAtLogin(context: ContextServer): void {
  try {
    const running = runningApp();
    if (!running) return;
    const { appSlug, declared, name } = running;
    const record = readStartAtLoginRecord(appSlug);
    // Nothing to do for an app that never declared it (the common case): no
    // OS reads.
    if (!declared && !record.owned && !record.defaulted) return;
    const entry = loginEntry(appSlug);
    if (!entry) return;
    const { current } = entry.read();
    const desired = declared ? desiredEntry(appSlug, name) : null;
    const plan = planStartAtLogin({
      declared,
      record,
      current,
      desired,
      currentIsOurs: current !== null && isOurs(current, appSlug),
    });
    if (plan.action === 'write') {
      if (desired) entry.write(desired, false);
      console.log(`[start-at-login] ${appSlug}: ${plan.why} (${entry.where})`);
    } else if (plan.action === 'remove') {
      entry.remove();
      console.log(`[start-at-login] ${appSlug}: removed, ${plan.why} (${entry.where})`);
    }
    if (JSON.stringify(plan.record) !== JSON.stringify(record)) {
      writeStartAtLoginRecord(context, appSlug, plan.record);
    }
  } catch (err) {
    console.warn('[start-at-login] could not check the login entry (non-fatal):', err);
  }
}

/**
 * Answer one request from the running app (see start-at-login.ts), on the next
 * turn (like the default handler's), and log the answer.
 */
export function handleStartAtLoginRequest(
  req: StartAtLoginRequest,
  reply: (r: StartAtLoginReply) => void,
): void {
  setImmediate(() => {
    const r = answerStartAtLogin(ContextServer.createBasic(), req);
    console.log(
      `[core] start at login: ${req.action} -> ${r.state}` +
        (r.reason ? ` (${r.reason})` : '') +
        (r.blocked ? ' (switched off in the OS)' : ''),
    );
    reply(r);
  });
}

/**
 * Answer one request from the running app.
 */
function answerStartAtLogin(context: ContextServer, req: StartAtLoginRequest): StartAtLoginReply {
  const unavailable = (reason: StartAtLoginReply['reason']): StartAtLoginReply => ({
    id: req.id,
    state: 'unavailable',
    reason,
  });
  try {
    const running = runningApp();
    if (!running) return unavailable('not-installed');
    const { appSlug, declared, name } = running;
    if (!declared) return unavailable('not-declared');
    const entry = loginEntry(appSlug);
    if (!entry) return unavailable('unsupported');
    const desired = desiredEntry(appSlug, name);
    if (!desired) return unavailable('not-installed');
    if (req.action === 'on') {
      entry.write(desired, true);
      console.log(`[start-at-login] ${appSlug}: turned on by the user (${entry.where})`);
    } else if (req.action === 'off') {
      const { current } = entry.read();
      if (current !== null) entry.remove();
      console.log(`[start-at-login] ${appSlug}: turned off by the user`);
    }
    if (req.action !== 'status') {
      // The user chose: no default applies any more, and the Core keeps the
      // entry it wrote.
      writeStartAtLoginRecord(context, appSlug, { defaulted: true, owned: true });
    }
    const { current, blocked } = entry.read();
    return current === null
      ? { id: req.id, state: 'off' }
      : { id: req.id, state: 'on', ...(blocked ? { blocked: true } : {}) };
  } catch (err) {
    console.warn(`[start-at-login] ${req.action}: failed (non-fatal):`, err);
    return unavailable('failed');
  }
}
