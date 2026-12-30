// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// start-at-login.ts - "start this app at login, in the background", owned by
// the Core for an app that declares it: the pure parts.
//
// An app declares `"startAtLogin": true` in its tweakable.json (an image viewer
// that opens files at once, a sync client). The Core then keeps the app's login
// entry - the one login-items.ts already knows by name and removes with the app
// - so the app writes no per-OS code:
//   - ON by default: the first launch of the installed app turns it on, once
//     (recorded in core.db, StartAtLoginRecord); after that it is the user's
//     choice, from the app's own Settings;
//   - kept current: an entry that runs an older place of the Core (a moved
//     install, a Kit update) is written again;
//   - removed when the app no longer declares it (an Apply that dropped the
//     flag) - only an entry the Core wrote: an app that writes its own (the
//     Alarms app) keeps it.
// The entry runs the app the way its Start-menu launcher does, plus
// `--background` (launch-mode.ts BACKGROUND_LAUNCH_FLAG): no splash, the app's
// first process gets TWEAKABLE_START_HIDDEN=1.
//
// The app asks with a marker line on its stdout:
//
//     [app] start at login {"id":"1","action":"status"}
//
// (`action` "status" = only tell; "on" / "off" = the user switched it), and
// the Core answers on its stdin:
//
//     tweakable:start-at-login {"id":"1","state":"on"}
//
// The OS side (reading / writing the entries) is start-at-login-os.ts.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import { BACKGROUND_LAUNCH_FLAG } from './launch-mode';
import {
  desktopEntryProgram,
  desktopEntryValue,
  isIdentityLauncherFor,
  xmlEscape,
} from './launcher-sync';
import { desktopEntryKey } from './desktop-entry';
import { LANGS, translate } from './i18n';

/**
 * The app -> Core marker (one stdout line).
 */
export const START_AT_LOGIN_MARKER = '[app] start at login';

/**
 * The Core -> app reply (one stdin line).
 */
const START_AT_LOGIN_COMMAND = 'tweakable:start-at-login';

/**
 * Whether the app starts at login: `on` / `off`, or `unavailable` when it
 * cannot be told or changed (see StartAtLoginReason).
 */
export type StartAtLoginState = 'on' | 'off' | 'unavailable';

/**
 * Why a reply is `unavailable`: `not-installed` = a dev launch, or no launcher
 * of the installed app to start (the entry would run a dev copy);
 * `not-declared` = the app's tweakable.json has no `"startAtLogin": true`;
 * `unsupported` = this OS has no login entries; `failed` = writing or reading
 * the entry failed.
 */
export type StartAtLoginReason = 'not-installed' | 'not-declared' | 'unsupported' | 'failed';

/**
 * A request from the app.
 */
export interface StartAtLoginRequest {
  /**
   * The app's own id for the request, echoed in the reply.
   */
  id: string;
  action: 'status' | 'on' | 'off';
}

/**
 * The Core's reply.
 */
export interface StartAtLoginReply {
  id: string;
  state: StartAtLoginState;
  reason?: StartAtLoginReason;
  /**
   * With `on`: the entry is there but the user switched it off in the OS's own
   * list (Windows Task Manager > Startup apps), so it does not run. Turning it
   * on from the app lifts that.
   */
  blocked?: boolean;
}

/**
 * The request in a marker line, or null when it is not one (or malformed): `id`
 * a short `[A-Za-z0-9_-]` token, `action` "status", "on" or "off".
 */
export function parseStartAtLoginRequest(line: string): StartAtLoginRequest | null {
  const text = String(line ?? '').trim();
  if (!text.startsWith(START_AT_LOGIN_MARKER)) return null;
  const rest = text.slice(START_AT_LOGIN_MARKER.length).trim();
  if (!rest.startsWith('{')) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(rest) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const { id, action } = v;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) return null;
  if (action !== 'status' && action !== 'on' && action !== 'off') return null;
  return { id, action };
}

/**
 * The reply line for the app's stdin (one line: JSON.stringify never emits a
 * raw newline).
 */
export function startAtLoginReplyLine(reply: StartAtLoginReply): string {
  return `${START_AT_LOGIN_COMMAND} ${JSON.stringify(reply)}`;
}

/**
 * Whether a manifest declares start at login: `"startAtLogin": true` only.
 */
export function declaresStartAtLogin(manifest: { startAtLogin?: unknown }): boolean {
  return manifest.startAtLogin === true;
}

// ---- the entries, per OS ----------------------------------------------------

/**
 * Windows: the data of the app's Run value - the Core with the app and the
 * background flag.
 */
export function winStartAtLoginCommand(coreExe: string, appSlug: string): string {
  return `"${coreExe}" --app=${appSlug} ${BACKGROUND_LAUNCH_FLAG}`;
}

/**
 * macOS: the app's LaunchAgent plist. `program` = what it runs before the
 * background flag: the app's own launcher (its app bundle's launch script -
 * macOS names a login item after its program, so it shows the app's name), else
 * the Core and `--app=<appSlug>`. `bundleId` = the Core bundle's identifier,
 * so System Settings > Login Items lists it under Tweakable rather than as an
 * unknown item.
 */
export function macStartAtLoginPlist(
  appSlug: string,
  program: string[],
  bundleId: string | null,
): string {
  const label = `com.tweakable.app.${appSlug}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...program.map((a) => `    <string>${xmlEscape(a)}</string>`),
    `    <string>${BACKGROUND_LAUNCH_FLAG}</string>`,
    '  </array>',
    ...(bundleId
      ? [
          '  <key>AssociatedBundleIdentifiers</key>',
          `  <array><string>${xmlEscape(bundleId)}</string></array>`,
        ]
      : []),
    '  <key>RunAtLoad</key><true/>',
    '  <key>LimitLoadToSessionType</key><string>Aqua</string>',
    '  <key>ProcessType</key><string>Interactive</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Linux: the app's XDG autostart entry, from the Exec of its Start-menu
 * launcher (THIS Core's, app-launchers.ts): the same command without its field
 * codes (`%U`, `%F`: no files to open at login), plus the background flag.
 */
export function linuxStartAtLoginDesktop(
  launcherExec: string,
  appName: string,
  icon: string | undefined,
): string {
  const exec = launcherExec.replace(/\s+%[a-zA-Z]/g, '').trim();
  const name = desktopEntryValue(appName);
  // The Comment in every language at once (Comment[de]=...): the desktop picks
  // the one of its locale, so no runtime language is needed.
  const comments = LANGS.map((l) => {
    const text = translate(
      l.code,
      `Start ${name} in the background at login`,
      `Démarre ${name} en arrière-plan à l'ouverture de session`,
      `Startet ${name} bei der Anmeldung im Hintergrund`,
      `Inicia ${name} en segundo plano al iniciar sesión`,
      `ログイン時に${name}をバックグラウンドで起動します`,
    );
    return l.code === 'en' ? `Comment=${text}` : `Comment[${l.code}]=${text}`;
  });
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${name}`,
    ...comments,
    `Exec=${exec} ${BACKGROUND_LAUNCH_FLAG}`,
    // Copied as is from the launcher's own Icon line.
    ...(icon ? [`Icon=${icon}`] : []),
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    // KDE: start after the panel, so the app's tray icon has somewhere to go.
    'X-KDE-autostart-after=panel',
    '',
  ].join('\n');
}

/**
 * Linux: the Start-menu launcher a login entry copies - THIS Core's
 * identity-bound entry of the app (`--app=<appSlug>`; another Kit major's
 * runs its own Core), the visible one first (the Kit's starter app also has a
 * hidden window entry). Its Exec and Icon, or null when there is none (a dev
 * launch).
 */
export function linuxLauncherForLogin(
  entries: { text: string }[],
  appSlug: string,
  isThisCore: (program: string) => boolean,
): { exec: string; icon: string | undefined } | null {
  const ours = entries.filter((e) => {
    const program = desktopEntryProgram(e.text);
    return isIdentityLauncherFor(e.text, appSlug) && program !== null && isThisCore(program);
  });
  const hidden = (text: string): boolean =>
    /^true$/i.test(desktopEntryKey(text, 'NoDisplay') ?? '');
  const pick = ours.find((e) => !hidden(e.text)) ?? ours[0];
  const exec = pick ? desktopEntryKey(pick.text, 'Exec') : undefined;
  if (!pick || !exec) return null;
  return { exec, icon: desktopEntryKey(pick.text, 'Icon') };
}

// ---- the decision -----------------------------------------------------------

/**
 * What the Core remembers per app (core.db, keyed by the app's slug).
 */
export interface StartAtLoginRecord {
  /**
   * The default (on) was applied once: from then on, the entry is the user's
   * choice.
   */
  defaulted?: boolean;
  /**
   * The Core wrote the entry, so it removes it when the app stops declaring
   * the flag (an entry the app wrote itself is never touched).
   */
  owned?: boolean;
}

/**
 * What the decision needs to know.
 */
export interface StartAtLoginFacts {
  /**
   * The applied version of the app declares `"startAtLogin": true`.
   */
  declared: boolean;
  /**
   * What the Core remembers (an empty record the first time).
   */
  record: StartAtLoginRecord;
  /**
   * The entry as it is now (its text), or null when there is none.
   */
  current: string | null;
  /**
   * The entry the Core would write now, or null when it cannot (a dev launch,
   * no launcher of the installed app).
   */
  desired: string | null;
  /**
   * The current entry may be written over: it runs this Core, or a program
   * that is gone (login-items.ts isRemovableLoginItem) - never another Kit
   * major's live entry.
   */
  currentIsOurs: boolean;
}

/**
 * What the Core does at a launch or after an Apply, and what it then
 * remembers.
 */
export interface StartAtLoginPlan {
  action: 'write' | 'remove' | 'none';
  record: StartAtLoginRecord;
  /**
   * Why, for the log.
   */
  why: string;
}

/**
 * The launch / Apply decision (see the header): on by default once, kept
 * current, removed when the flag is gone and the Core wrote the entry.
 */
export function planStartAtLogin(f: StartAtLoginFacts): StartAtLoginPlan {
  if (!f.declared) {
    if (f.record.owned && f.current !== null && f.currentIsOurs) {
      return { action: 'remove', record: {}, why: 'the app no longer declares it' };
    }
    if (f.record.owned || f.record.defaulted) {
      return { action: 'none', record: {}, why: 'the app no longer declares it' };
    }
    return { action: 'none', record: f.record, why: 'not declared' };
  }
  // Nothing the Core can write here (a dev launch): change nothing, remember
  // nothing, so the installed app still gets its default.
  if (f.desired === null) return { action: 'none', record: f.record, why: 'not installed' };
  if (!f.record.defaulted) {
    if (f.current === null) {
      return {
        action: 'write',
        record: { defaulted: true, owned: true },
        why: 'on by default (first launch)',
      };
    }
    // Already there (the app wrote one, or a reinstall): the Core takes it
    // over and keeps it current.
    return {
      action: f.currentIsOurs && f.current !== f.desired ? 'write' : 'none',
      record: { defaulted: true, owned: true },
      why: 'already on',
    };
  }
  if (f.current !== null && f.current !== f.desired && f.currentIsOurs) {
    return { action: 'write', record: { ...f.record, owned: true }, why: 'kept current' };
  }
  return { action: 'none', record: f.record, why: f.current === null ? 'off' : 'on' };
}
