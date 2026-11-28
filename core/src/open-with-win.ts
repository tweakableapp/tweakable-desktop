// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// open-with-win.ts - Windows: making each installed app an "Open with" choice.
// The DELIVERY of the files is OS-neutral (open-files.ts); this is the
// REGISTRATION (applied by open-with-register.ts).
//
// Windows offers an app in "Open with" (and keeps it with "Always use this
// app") through a ProgID whose `shell\open\command` runs an executable - and
// merges every ProgID whose command runs the same executable PATH into one
// entry. All apps of a Kit run on the one shared core exe, so each app gets its
// own copy of the tiny native launcher (native/open-with-launcher) beside its
// template, and its ProgID runs:
//
//     "<appMajorDir>\open-with\<appSlug>.exe" "<core exe>" --app=<appSlug> "%1"
//
// The launcher starts the core with the rest of the line unchanged. The ProgID
// is listed under `*\OpenWithProgids`, so the app is offered for ANY file (the
// catch-all - the peer of Linux's "Other Application"), and under
// `.<ext>\OpenWithProgids` for each extension the app DECLARES
// (file-associations.ts), so it is suggested for those files. Its name + icon
// mirror the app's Start-menu shortcut. An app that declares LINK schemes
// (`urlSchemes`, e.g. `mailto`) also gets a `Capabilities\URLAssociations` key
// under its ProgID, listed in `RegisteredApplications` (value name = the
// ProgID): Windows then offers it for those links and lists it in Settings >
// Default apps, where the user can make it the default (no app may do that
// itself - default-handler-os.ts opens that page). The links' handler is a
// SECOND, short ProgID (openWithLinkProgId, same command): Windows silently
// leaves out of its link choosers an association whose ProgID is over 38
// characters (measured on Windows 11 26H2, 2026-11-25), and the app's ProgID
// usually is - it stays for files, where it works and where users' "Always use
// this app" choices point to it. Everything is per-user
// (HKCU\Software\Classes, no UAC) and per Kit MAJOR (another major's core is
// another ProgID), written by importing a generated `.reg` file (one reg.exe
// run). Electron-free, so it unit-tests under node --test.
//
// SECURITY: the core imports that file with the user's full rights, and the
// shown name comes from the app's manifest, which the agent can edit. A name
// that could break out of its quoted value could add any registry key (e.g.
// another command) - so it is one clean line (singleLineText) with `\` and `"`
// escaped, and every key name is built from validated slugs only.
//==============================================================================

import { createHash } from 'node:crypto';
import path from 'node:path';
import { isValidCloneSlug } from './app-location';
import { declaredFileExtensions, declaredUrlSchemes } from './file-associations';
import { singleLineText } from './launcher-sync';

/**
 * The folder, inside an app's `<major>` dir (beside `template\`, outside the
 * agent's cage), that holds the app's launcher copy + the record of what was
 * registered.
 */
export const OPEN_WITH_DIR = 'open-with';

/**
 * The record of the registration last written (its exact values), so a launch
 * that finds it unchanged and still present in the registry does not rewrite
 * it.
 */
export const OPEN_WITH_STATE_FILE = 'registered.json';

/**
 * The shipped launcher, per architecture, under the core's install dir
 * (`native/...`).
 */
export const OPEN_WITH_LAUNCHER_ARCH_DIR: Readonly<Record<string, string>> = {
  x64: 'win-x64',
  arm64: 'win-arm64',
};

const CLASSES = 'HKEY_CURRENT_USER\\Software\\Classes';

/**
 * `reg.exe` names the same keys with the short root.
 */
export const OPEN_WITH_CLASSES_REG = 'HKCU\\Software\\Classes';

/**
 * The catch-all list: a ProgID named here is offered in "Open with" for every
 * file.
 */
export const CATCH_ALL_LIST = '*\\OpenWithProgids';

/**
 * The list of apps Settings > Default apps knows (each value = the path of an
 * app's `Capabilities` key, under HKCU).
 */
const REGISTERED_APPLICATIONS = 'HKEY_CURRENT_USER\\Software\\RegisteredApplications';

/**
 * A Kit slug is a marketplace slug: lowercase letters, digits, inner hyphens.
 */
function isValidKitSlug(slug: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug);
}

/**
 * The ProgID of one app on one Kit major:
 * `Tweakable.<kitSlug>.<kitMajor>.<appSlug>`. Never the Kit's own App-file
 * ProgID (`Tweakable.<kitSlug>.app` - no digit segment). Throws on an unsafe
 * slug: it becomes a registry key name.
 */
export function openWithProgId(kitSlug: string, kitMajor: number, appSlug: string): string {
  if (!isValidKitSlug(kitSlug) || !Number.isInteger(kitMajor) || kitMajor < 1) {
    throw new Error(`open-with: invalid Kit ${JSON.stringify(kitSlug)} major ${kitMajor}`);
  }
  if (!isValidCloneSlug(appSlug))
    throw new Error(`open-with: invalid app slug ${JSON.stringify(appSlug)}`);
  return `Tweakable.${kitSlug}.${kitMajor}.${appSlug}`;
}

/**
 * The longest ProgID Windows accepts as a LINK handler: a `URLAssociations`
 * value naming a longer one is silently left out of its "Select a default app
 * for links" chooser and of the apps it offers for those links (38 measured as
 * the edge on Windows 11 26H2: 38 listed, 39 not).
 */
export const LINK_PROGID_MAX_LENGTH = 38;

/**
 * The short ProgID that handles an app's LINKS (`Tweakable.url.<10 hex>`, 24
 * characters): derived from its `openWithProgId`, so one per Kit + major + app,
 * stable across launches and never an app's file ProgID (three segments, not
 * four) nor a Kit's App-file one (its last segment is 10 hex, never `app`).
 */
export function openWithLinkProgId(progId: string): string {
  const hash = createHash('sha256').update(progId).digest('hex').slice(0, 10);
  return `Tweakable.url.${hash}`;
}

/**
 * Where an app's launcher copy lives: its own path, so Windows lists it as its
 * own entry.
 */
export function openWithLauncherPath(appMajorDir: string, appSlug: string): string {
  return path.win32.join(appMajorDir, OPEN_WITH_DIR, `${appSlug}.exe`);
}

/**
 * The ProgID's open command. Both paths are absolute Windows paths, which can't
 * contain `"`.
 */
export function openWithCommand(launcher: string, coreExe: string, appSlug: string): string {
  return `"${launcher}" "${coreExe}" --app=${appSlug} "%1"`;
}

/**
 * One app's registration: what Windows shows (`name`, `icon` =
 * `<file>,<index>`), runs, the extensions the app declares
 * (declaredFileExtensions output - each becomes a registry key name) and its
 * link schemes (declaredUrlSchemes output - each becomes a value name).
 */
export interface OpenWithEntry {
  progId: string;
  name: string;
  icon: string;
  command: string;
  extensions: readonly string[];
  /**
   * Absent = none (a state file written before link schemes).
   */
  urlSchemes?: readonly string[];
}

/**
 * A ProgID to take OUT of some extensions' `OpenWithProgids` lists (an
 * extension the app stopped declaring, or the app removed).
 */
export interface OpenWithExtensionRemoval {
  progId: string;
  extensions: readonly string[];
}

/**
 * The extensions a state file (openWithStateText) recorded, cleaned the same
 * way; [] when unreadable / none.
 */
export function recordedOpenWithExtensions(stateText: string | null): string[] {
  try {
    const v = JSON.parse(stateText ?? '') as { extensions?: unknown } | null;
    return declaredFileExtensions(v?.extensions);
  } catch {
    return [];
  }
}

/**
 * The link schemes a state file (openWithStateText) recorded, cleaned the same
 * way; [] when unreadable / none.
 */
export function recordedOpenWithUrlSchemes(stateText: string | null): string[] {
  try {
    const v = JSON.parse(stateText ?? '') as { urlSchemes?: unknown } | null;
    return declaredUrlSchemes(v?.urlSchemes);
  } catch {
    return [];
  }
}

/**
 * The name Windows shows for the app: one clean line (it comes from the app's
 * manifest - untrusted), never empty (falls back to `fallback`).
 */
export function openWithName(name: string | null | undefined, fallback: string): string {
  return singleLineText(name ?? '') || fallback;
}

/**
 * A `.reg` string value: `"` + the text with `\` and `"` escaped + `"`. Line
 * breaks can't be represented (and never occur: names are single-line, paths
 * have none) - they are dropped.
 */
function regString(value: string): string {
  return `"${value
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')}"`;
}

/**
 * The `.reg` file text (Windows Registry Editor 5.00; write it UTF-16LE with a
 * BOM, CRLF line ends) that replaces the `register` entries - each ProgID key
 * is deleted first, so nothing stale survives - lists them in the catch-all and
 * in their extensions' lists (+ their link schemes' capabilities, listed in
 * RegisteredApplications, handled by the short link ProgID), removes the
 * `unregister` ProgIDs + their link ProgIDs + their catch-all and
 * RegisteredApplications values, and takes each `removeExtensions` ProgID
 * out of those extensions' lists. Deleting a key or value that is not there is
 * not an error for `reg import`.
 */
export function buildOpenWithRegFile(inp: {
  register: readonly OpenWithEntry[];
  unregister: readonly string[];
  removeExtensions?: readonly OpenWithExtensionRemoval[];
}): string {
  const lines: string[] = ['Windows Registry Editor Version 5.00', ''];
  for (const progId of inp.unregister) {
    lines.push(`[-${CLASSES}\\${progId}]`, '', `[-${CLASSES}\\${openWithLinkProgId(progId)}]`, '');
  }
  // Only the ProgID's value goes - the extension's key and the other apps
  // listed there stay.
  for (const r of inp.removeExtensions ?? []) {
    for (const ext of declaredFileExtensions(r.extensions)) {
      lines.push(`[${CLASSES}\\.${ext}\\OpenWithProgids]`, `${regString(r.progId)}=-`, '');
    }
  }
  for (const e of inp.register) {
    const key = `${CLASSES}\\${e.progId}`;
    lines.push(`[-${key}]`, '');
    lines.push(`[${key}]`, `@=${regString(e.name)}`, '');
    // The "Open with" chooser shows `Application\ApplicationIcon` (else the
    // icon of the exe the command runs - our icon-less launcher); `DefaultIcon`
    // is the icon of a FILE whose default app this is. Both get the app's icon.
    lines.push(`[${key}\\DefaultIcon]`, `@=${regString(e.icon)}`, '');
    lines.push(
      `[${key}\\Application]`,
      `"ApplicationName"=${regString(e.name)}`,
      `"ApplicationIcon"=${regString(e.icon)}`,
      '',
    );
    lines.push(`[${key}\\shell\\open]`, `"FriendlyAppName"=${regString(e.name)}`, '');
    lines.push(`[${key}\\shell\\open\\command]`, `@=${regString(e.command)}`, '');
    // The declared extensions (re-validated here: each one becomes a key name).
    for (const ext of declaredFileExtensions(e.extensions)) {
      lines.push(`[${CLASSES}\\.${ext}\\OpenWithProgids]`, `${regString(e.progId)}=hex(0):`, '');
    }
    // The link schemes: a capability under the ProgID (deleted with it above),
    // the app in RegisteredApplications and the short link ProgID that handles
    // them (same command - replaced like the ProgID) - or all out when none.
    const schemes = declaredUrlSchemes(e.urlSchemes ?? []);
    const linkKey = `${CLASSES}\\${openWithLinkProgId(e.progId)}`;
    lines.push(`[-${linkKey}]`, '');
    if (schemes.length) {
      lines.push(
        `[${linkKey}]`,
        `@=${regString(e.name)}`,
        '',
        `[${linkKey}\\DefaultIcon]`,
        `@=${regString(e.icon)}`,
        '',
        `[${linkKey}\\Application]`,
        `"ApplicationName"=${regString(e.name)}`,
        `"ApplicationIcon"=${regString(e.icon)}`,
        '',
        `[${linkKey}\\shell\\open]`,
        `"FriendlyAppName"=${regString(e.name)}`,
        '',
        `[${linkKey}\\shell\\open\\command]`,
        `@=${regString(e.command)}`,
        '',
        `[${key}\\Capabilities]`,
        `"ApplicationName"=${regString(e.name)}`,
        `"ApplicationDescription"=${regString(e.name)}`,
        `"ApplicationIcon"=${regString(e.icon)}`,
        '',
        `[${key}\\Capabilities\\URLAssociations]`,
        ...schemes.map((sc) => `${regString(sc)}=${regString(openWithLinkProgId(e.progId))}`),
        '',
        `[${REGISTERED_APPLICATIONS}]`,
        `${regString(e.progId)}=${regString(`Software\\Classes\\${e.progId}\\Capabilities`)}`,
        '',
      );
    } else {
      lines.push(`[${REGISTERED_APPLICATIONS}]`, `${regString(e.progId)}=-`, '');
    }
  }
  if (inp.unregister.length) {
    lines.push(`[${REGISTERED_APPLICATIONS}]`);
    for (const progId of inp.unregister) lines.push(`${regString(progId)}=-`);
    lines.push('');
  }
  if (inp.register.length || inp.unregister.length) {
    lines.push(`[${CLASSES}\\${CATCH_ALL_LIST}]`);
    for (const progId of inp.unregister) lines.push(`${regString(progId)}=-`);
    for (const e of inp.register) lines.push(`${regString(e.progId)}=hex(0):`);
    lines.push('');
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * The `.reg` text as `reg import` reads it: UTF-16LE with a byte-order mark.
 */
export function encodeRegFile(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

/**
 * The layout of what buildOpenWithRegFile writes. Bump it when that layout
 * changes, so every app registered by an older core is rewritten at its next
 * sync.
 */
export const OPEN_WITH_REG_FORMAT = 5;

/**
 * The state file's text for an entry (compared verbatim at the next sync).
 */
export function openWithStateText(entry: OpenWithEntry): string {
  return `${JSON.stringify({ format: OPEN_WITH_REG_FORMAT, ...entry }, null, 2)}\n`;
}
