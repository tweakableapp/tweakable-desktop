// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// default-handler.ts - "make this app my default for <scheme>: links" (an email
// app for `mailto:`), the pure parts.
//
// An app that declares link schemes (file-associations.ts declaredUrlSchemes)
// is registered as a CHOICE for them on every OS; being the DEFAULT is the
// user's own decision. The app asks for it with a marker line on its stdout:
//
//     [app] default handler {"id":"1","scheme":"mailto","action":"status"}
//
// (`action` "status" = only tell; "set" = make it the default), and the core
// answers on its stdin:
//
//     tweakable:default-handler {"id":"1","scheme":"mailto","state":"default"}
//
// The app cannot do it itself: only the core knows the launcher the OS knows
// the app by (its `.desktop` file, its Windows ProgID, its macOS wrapper).
// What "set" does per OS (default-handler-os.ts):
//   - Linux: writes the default into the user's `mimeapps.list` (the
//     freedesktop rule every desktop reads - functions below);
//   - macOS: asks Launch Services (it may ask the user to confirm);
//   - Windows: no app may set a default itself - Windows' own Default apps page
//     for the app is opened, where the user picks it (`opened`). By the APP
//     when it announced `open-system-page` (the reply's `open`): the app the
//     user just clicked in may bring that page to the front, the long-running
//     core may not (it would open behind the app). Else by the core.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import { isDeclarableUrlScheme } from './file-associations';

/**
 * The app -> core marker (one stdout line).
 */
export const DEFAULT_HANDLER_MARKER = '[app] default handler';

/**
 * The core -> app reply (one stdin line).
 */
export const DEFAULT_HANDLER_COMMAND = 'tweakable:default-handler';

/**
 * The `[app] supports:` token of an app whose main process opens the system
 * page a reply names (`open`) itself.
 */
export const OPEN_SYSTEM_PAGE_SUPPORT = 'open-system-page';

/**
 * Windows' Default apps page for one app, by the name it has in
 * `RegisteredApplications` (its ProgID - open-with-win.ts).
 */
export function windowsDefaultAppsUri(registeredAppName: string): string {
  return `ms-settings:defaultapps?registeredAppUser=${encodeURIComponent(registeredAppName)}`;
}

/**
 * Whether the app is the default for the scheme: `default` / `not-default`, or
 * `unavailable` when it cannot be told or changed (see DefaultHandlerReason).
 */
export type DefaultHandlerState = 'default' | 'not-default' | 'unavailable';

/**
 * Why a reply is `unavailable`: `not-installed` = a dev launch, the app has no
 * launcher the OS knows; `not-declared` = the scheme is not in the app's
 * `urlSchemes` (or is not registered yet - it is at the next launch);
 * `unsupported` = this OS has no way; `failed` = the OS refused or a tool
 * failed.
 */
export type DefaultHandlerReason = 'not-installed' | 'not-declared' | 'unsupported' | 'failed';

/**
 * A request from the app.
 */
export interface DefaultHandlerRequest {
  /**
   * The app's own id for the request, echoed in the reply.
   */
  id: string;
  scheme: string;
  action: 'status' | 'set';
}

/**
 * The core's reply.
 */
export interface DefaultHandlerReply {
  id: string;
  scheme: string;
  state: DefaultHandlerState;
  reason?: DefaultHandlerReason;
  /**
   * Windows "set": the system's Default apps page was opened for the user to
   * pick the app there (the state is the one BEFORE they did).
   */
  opened?: boolean;
  /**
   * With `opened`, for an app that announced OPEN_SYSTEM_PAGE_SUPPORT: the
   * page (an `ms-settings:` URI) the APP opens - the core did not.
   */
  open?: string;
}

/**
 * The request in a marker line, or null when it is not one (or malformed): `id`
 * a short `[A-Za-z0-9_-]` token, `scheme` a declarable one (lowercased),
 * `action` "status" or "set".
 */
export function parseDefaultHandlerRequest(line: string): DefaultHandlerRequest | null {
  const text = String(line ?? '').trim();
  if (!text.startsWith(DEFAULT_HANDLER_MARKER)) return null;
  const rest = text.slice(DEFAULT_HANDLER_MARKER.length).trim();
  if (!rest.startsWith('{')) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(rest) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const { id, scheme, action } = v;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) return null;
  if (typeof scheme !== 'string') return null;
  const s = scheme.trim().replace(/:$/, '').toLowerCase();
  if (!isDeclarableUrlScheme(s)) return null;
  if (action !== 'status' && action !== 'set') return null;
  return { id, scheme: s, action };
}

/**
 * The reply line for the app's stdin (one line: JSON.stringify never emits a
 * raw newline).
 */
export function defaultHandlerReplyLine(reply: DefaultHandlerReply): string {
  return `${DEFAULT_HANDLER_COMMAND} ${JSON.stringify(reply)}`;
}

// ---- Linux: mimeapps.list ---------------------------------------------------
// The freedesktop "Association between MIME types and applications" spec: the
// `[Default Applications]` group of the first `mimeapps.list` that names an
// existing desktop file for a type decides. Files, most important first:
// $XDG_CONFIG_HOME/<desktop>-mimeapps.list (one per XDG_CURRENT_DESKTOP entry),
// $XDG_CONFIG_HOME/mimeapps.list, the same in each XDG_CONFIG_DIRS dir, then
// $XDG_DATA_HOME/applications/[<desktop>-]mimeapps.list (deprecated) and the
// XDG_DATA_DIRS ones.

const DEFAULTS_GROUP = '[Default Applications]';

/**
 * The `mimeapps.list` files to read, most important first (see above).
 */
export function linuxMimeappsFiles(
  env: Record<string, string | undefined>,
  home: string,
): string[] {
  const abs = (dirs: string | undefined, fallback: string): string[] =>
    (dirs || fallback).split(':').filter((d) => d.startsWith('/'));
  const configHome = env.XDG_CONFIG_HOME?.startsWith('/') ? env.XDG_CONFIG_HOME : `${home}/.config`;
  const dataHome = env.XDG_DATA_HOME?.startsWith('/') ? env.XDG_DATA_HOME : `${home}/.local/share`;
  const desktops = (env.XDG_CURRENT_DESKTOP ?? '')
    .split(':')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => /^[a-z0-9_-]+$/.test(d));
  const inDir = (dir: string): string[] => [
    ...desktops.map((d) => `${dir}/${d}-mimeapps.list`),
    `${dir}/mimeapps.list`,
  ];
  return [
    ...inDir(configHome),
    ...abs(env.XDG_CONFIG_DIRS, '/etc/xdg').flatMap(inDir),
    ...inDir(`${dataHome}/applications`),
    ...abs(env.XDG_DATA_DIRS, '/usr/local/share:/usr/share').flatMap((d) =>
      inDir(`${d}/applications`),
    ),
  ];
}

/**
 * The desktop files a `mimeapps.list` text names as `mime`'s default, in order
 * ([] when none).
 */
export function mimeappsDefaults(text: string, mime: string): string[] {
  let inGroup = false;
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (line.startsWith('[')) {
      inGroup = line === DEFAULTS_GROUP;
      continue;
    }
    if (!inGroup) continue;
    const eq = line.indexOf('=');
    if (eq < 0 || line.slice(0, eq).trim() !== mime) continue;
    return line
      .slice(eq + 1)
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * The desktop file that is `mime`'s default given the `mimeapps.list` texts
 * (most important first, null for a missing file) and whether a desktop file
 * id exists: the first existing one named, else null (none - the desktop then
 * picks one of its own).
 */
export function linuxDefaultFor(
  texts: readonly (string | null)[],
  mime: string,
  exists: (desktopId: string) => boolean,
): string | null {
  for (const text of texts) {
    if (text === null) continue;
    for (const id of mimeappsDefaults(text, mime)) if (exists(id)) return id;
  }
  return null;
}

/**
 * `text` (a `mimeapps.list`, '' for none) with `mime`'s default set to
 * `desktopId` alone: the line in `[Default Applications]` replaced (a duplicate
 * dropped), or added at the end of that group (the group added when missing).
 * The rest is kept as it is. `mime` and `desktopId` must be clean tokens.
 */
export function setMimeappsDefault(text: string, mime: string, desktopId: string): string {
  return setGroupLine(text, DEFAULTS_GROUP, (key) => key === mime, `${mime}=${desktopId};`);
}

/**
 * `text` (an ini-style file, '' for none) with the key `isKey` accepts set to
 * `entry` (a whole `key=value` line) in the `header` group: its first line
 * replaced (any other one dropped), or `entry` added at the end of the group
 * (the group added at the end of the file when missing). The rest is kept as
 * it is.
 */
function setGroupLine(
  text: string,
  header: string,
  isKey: (key: string) => boolean,
  entry: string,
): string {
  const lines = String(text ?? '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out: string[] = [];
  let inGroup = false;
  let sawGroup = false;
  let written = false;
  let groupEnd = -1;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '').trim();
    if (line.startsWith('[')) {
      inGroup = line === header;
      if (inGroup) sawGroup = true;
      out.push(raw);
      if (inGroup) groupEnd = out.length;
      continue;
    }
    if (inGroup) {
      const eq = line.indexOf('=');
      if (eq >= 0 && isKey(line.slice(0, eq).trim())) {
        if (!written) out.push(entry);
        written = true;
        groupEnd = out.length;
        continue;
      }
      out.push(raw);
      if (line) groupEnd = out.length;
      continue;
    }
    out.push(raw);
  }
  if (!written) {
    if (sawGroup) out.splice(groupEnd, 0, entry);
    else {
      if (out.length && out[out.length - 1].trim() !== '') out.push('');
      out.push(header, entry);
    }
  }
  return `${out.join('\n')}\n`;
}

// ---- Linux (KDE): emaildefaults ---------------------------------------------
// KDE keeps its own email client setting (System Settings > Default
// Applications) in `emaildefaults`, and `xdg-email` - what Electron and
// Chromium apps open a `mailto:` link with - reads it on KDE BEFORE the
// `mimeapps.list` default: when it names Thunderbird, Thunderbird opens
// whatever `mimeapps.list` says. So for `mailto:` the app is the default only
// when that setting names it too (or is empty), and "set" writes it there.
// Read like `kreadconfig6 --file emaildefaults`: the user's config dir first,
// then each XDG_CONFIG_DIRS one.

/**
 * The `emaildefaults` files to read, most important first.
 */
export function linuxEmaildefaultsFiles(
  env: Record<string, string | undefined>,
  home: string,
): string[] {
  const configHome = env.XDG_CONFIG_HOME?.startsWith('/') ? env.XDG_CONFIG_HOME : `${home}/.config`;
  const dirs = (env.XDG_CONFIG_DIRS || '/etc/xdg').split(':').filter((d) => d.startsWith('/'));
  return [configHome, ...dirs].map((d) => `${d}/emaildefaults`);
}

/**
 * A KDE config key without its flags (`EmailClient[$e]` -> `EmailClient`).
 */
function kdeConfigKey(key: string): string {
  return key.replace(/\[[^\]]*\]$/, '').trim();
}

/**
 * The value of `key` in the `[group]` of a KDE config file, or null when the
 * file does not set it.
 */
function kdeConfigValue(text: string, group: string, key: string): string | null {
  let inGroup = false;
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (line.startsWith('[')) {
      inGroup = line === `[${group}]`;
      continue;
    }
    const eq = line.indexOf('=');
    if (inGroup && eq > 0 && kdeConfigKey(line.slice(0, eq)) === key) {
      return line.slice(eq + 1).trim();
    }
  }
  return null;
}

/**
 * KDE's email client setting given the `emaildefaults` texts (most important
 * first, null for a missing file): its profile and its client ('' for none),
 * or null when no file names a profile (`xdg-email` then reads no client).
 */
export function kdeEmailClient(
  texts: readonly (string | null)[],
): { profile: string; client: string } | null {
  const first = (group: string, key: string): string | null => {
    for (const text of texts) {
      const v = text === null ? null : kdeConfigValue(text, group, key);
      if (v !== null) return v;
    }
    return null;
  };
  const profile = first('Defaults', 'Profile');
  if (!profile) return null;
  return { profile, client: first(`PROFILE_${profile}`, 'EmailClient') ?? '' };
}

/**
 * Whether KDE's email client setting leaves `mailto:` links to the app's
 * `desktopId`: no client, or the app's own (as a desktop file id or the first
 * word of a command, like `xdg-email` reads it).
 */
export function kdeEmailClientIs(client: string, desktopId: string): boolean {
  const word = client.trim().split(/\s+/)[0] ?? '';
  return word === '' || word === desktopId;
}

/**
 * `text` (the user's `emaildefaults`, '' for none) with the profile's email
 * client set to `desktopId`, the way KDE's own setting writes it. The rest is
 * kept as it is.
 */
export function setKdeEmailClient(text: string, profile: string, desktopId: string): string {
  const withProfile =
    kdeConfigValue(text, 'Defaults', 'Profile') === null
      ? setGroupLine(text, '[Defaults]', (k) => kdeConfigKey(k) === 'Profile', `Profile=${profile}`)
      : text;
  return setGroupLine(
    withProfile,
    `[PROFILE_${profile}]`,
    (k) => kdeConfigKey(k) === 'EmailClient',
    `EmailClient[$e]=${desktopId}`,
  );
}

// ---- Windows: the user's choice ---------------------------------------------

/**
 * The ProgID values in a `reg query` output (`    ProgId    REG_SZ    <id>`
 * lines), in order.
 */
export function parseRegProgIds(output: string): string[] {
  const out: string[] = [];
  for (const raw of String(output ?? '').split('\n')) {
    const m = /^\s+ProgId\s+REG_SZ\s+(.+?)\s*$/i.exec(raw.replace(/\r$/, ''));
    if (m) out.push(m[1]);
  }
  return out;
}
