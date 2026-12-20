// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// default-handler-os.ts - "make this app my default for <scheme>: links", the
// OS side (the protocol and the pure parts: default-handler.ts).
//
// The running app asks; the core answers for the app it runs, and only for a
// scheme that app declares (`urlSchemes` in the APPLIED copy's tweakable.json)
// and that its launcher already lists (the launcher sync registers it at each
// launch). A dev launch has no launcher the OS knows: `not-installed`.
//   - Linux: the app's visible menu entry (its `.desktop` id) vs the user's
//     `mimeapps.list` default (+ for `mailto:`, KDE's own email client
//     setting, which `xdg-email` reads first); "set" writes it there.
//   - Windows: the app's link ProgID vs the user's choice under
//     `Shell\Associations\UrlAssociations\<scheme>`; "set" opens Windows' own
//     Default apps page for the app (`opened` - the app opens it when it
//     can, see default-handler.ts) - no app may set it itself.
//   - macOS: the app's `~/Applications` wrapper bundle id vs what Launch
//     Services opens the scheme with; "set" asks Launch Services (JXA, so no
//     native helper).
// Never throws: a failure is the `failed` reason, logged.
//==============================================================================

import { app, shell } from 'electron';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findOwnMacLaunchers,
  isThisCoreExe,
  readDesktopEntries,
  readLauncherBrandingSource,
} from './app-launchers';
import { isValidCloneSlug, xdgDataHome } from './app-location';
import { currentAppSegment } from './apps-actions';
import { writeFileAtomic } from './atomic-file';
import {
  type DefaultHandlerReply,
  type DefaultHandlerRequest,
  kdeEmailClient,
  kdeEmailClientIs,
  linuxDefaultFor,
  linuxEmaildefaultsFiles,
  linuxMimeappsFiles,
  mimeappsDefaults,
  parseRegProgIds,
  setKdeEmailClient,
  setMimeappsDefault,
  windowsDefaultAppsUri,
} from './default-handler';
import { linuxSchemeMimeType } from './file-associations';
import { KIT_SLUG, CORE_MAJOR } from './kit-identity';
import {
  desktopEntryProgram,
  isCoreWindowEntry,
  isIdentityLauncherFor,
  isWindowEntryFor,
  parseMacLauncherPlist,
} from './launcher-sync';
import { desktopEntryKey } from './desktop-entry';
import { readWindowsOpenWithState } from './open-with-register';
import { openWithLinkProgId, openWithProgId, recordedOpenWithUrlSchemes } from './open-with-win';
import { session } from './session-state';

/**
 * Answer one request from the running app (see default-handler.ts).
 * `appOpensPage` = the app announced OPEN_SYSTEM_PAGE_SUPPORT: a system page
 * to open goes back to it (the reply's `open`) instead of being opened here.
 */
export function answerDefaultHandler(
  req: DefaultHandlerRequest,
  appOpensPage = false,
): DefaultHandlerReply {
  const base = { id: req.id, scheme: req.scheme };
  const unavailable = (reason: DefaultHandlerReply['reason']): DefaultHandlerReply => ({
    ...base,
    state: 'unavailable',
    reason,
  });
  try {
    const appSlug = currentAppSegment();
    if (!appSlug || !isValidCloneSlug(appSlug) || !session.distDir) {
      return unavailable('not-installed');
    }
    if (!readLauncherBrandingSource(session.distDir).urlSchemes.includes(req.scheme)) {
      return unavailable('not-declared');
    }
    if (process.platform === 'linux') return { ...base, ...linuxDefault(appSlug, req) };
    if (process.platform === 'win32') {
      return { ...base, ...windowsDefault(appSlug, req, appOpensPage) };
    }
    if (process.platform === 'darwin') return { ...base, ...macDefault(appSlug, req) };
    return unavailable('unsupported');
  } catch (err) {
    console.warn(`[default-handler] ${req.action} ${req.scheme}: failed (non-fatal):`, err);
    return unavailable('failed');
  }
}

type Outcome = Omit<DefaultHandlerReply, 'id' | 'scheme'>;

// ---- Linux ------------------------------------------------------------------

/**
 * The XDG data dirs holding `applications/` (the user's first).
 */
function linuxDataDirs(): string[] {
  return [
    xdgDataHome(process.env, os.homedir()),
    ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
  ].filter((d) => path.isAbsolute(d));
}

/**
 * Whether a desktop file id exists in an `applications/` dir (`a-b.desktop`
 * may also be `a/b.desktop`).
 */
function linuxDesktopIdExists(id: string): boolean {
  if (!/^[A-Za-z0-9_.+-]+\.desktop$/.test(id)) return false;
  const candidates = [id];
  for (let i = id.indexOf('-'); i > 0; i = id.indexOf('-', i + 1)) {
    candidates.push(`${id.slice(0, i)}/${id.slice(i + 1)}`);
  }
  return linuxDataDirs().some((d) =>
    candidates.some((c) => fs.existsSync(path.join(d, 'applications', c))),
  );
}

/**
 * The app's visible menu entry on THIS Core that lists `mime` (its desktop
 * file id), or null.
 */
function linuxAppEntryId(appSlug: string, mime: string): string | null {
  const appsMenu = path.join(xdgDataHome(process.env, os.homedir()), 'applications');
  for (const e of readDesktopEntries(appsMenu)) {
    if (!isIdentityLauncherFor(e.text, appSlug)) continue;
    if (isWindowEntryFor(e.text, appSlug) || isCoreWindowEntry(e.text, app.getName())) continue;
    const program = desktopEntryProgram(e.text);
    if (!program || !isThisCoreExe(program)) continue;
    const types = (desktopEntryKey(e.text, 'MimeType') ?? '').split(';').map((t) => t.trim());
    if (types.includes(mime)) return path.basename(e.file);
  }
  return null;
}

function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function linuxDefault(appSlug: string, req: DefaultHandlerRequest): Outcome {
  const mime = linuxSchemeMimeType(req.scheme);
  const id = linuxAppEntryId(appSlug, mime);
  if (!id) return { state: 'unavailable', reason: 'not-declared' };
  const files = linuxMimeappsFiles(process.env, os.homedir());
  const current = (): string | null =>
    linuxDefaultFor(files.map(readTextOrNull), mime, linuxDesktopIdExists);
  // `mailto:` links also follow KDE's email client setting (default-handler.ts
  // "emaildefaults").
  const kdeFiles = linuxEmaildefaultsFiles(process.env, os.homedir());
  const kde = (): { profile: string; client: string } | null =>
    req.scheme === 'mailto' ? kdeEmailClient(kdeFiles.map(readTextOrNull)) : null;
  const kdeOk = (): boolean => {
    const k = kde();
    return !k || kdeEmailClientIs(k.client, id);
  };
  if (req.action === 'set' && current() !== id) {
    // The user's own config dir: `mimeapps.list`, plus any desktop-specific
    // file there that names a default for the type (it would win).
    const configHome = path.dirname(files.find((f) => f.endsWith('/mimeapps.list')) ?? '');
    const targets = files.filter(
      (f) =>
        path.dirname(f) === configHome &&
        (f.endsWith('/mimeapps.list') ||
          mimeappsDefaults(readTextOrNull(f) ?? '', mime).length > 0),
    );
    for (const f of targets) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      writeFileAtomic(f, setMimeappsDefault(readTextOrNull(f) ?? '', mime, id));
    }
    // KDE reads the defaults through its service cache.
    spawnSync('kbuildsycoca6', [], { stdio: 'ignore', timeout: 30_000 });
    console.log(`[default-handler] ${id} is now the default for ${req.scheme}: links`);
  }
  const k = kde();
  if (req.action === 'set' && k && !kdeEmailClientIs(k.client, id)) {
    // The user's own file, which wins over the system ones.
    const f = kdeFiles[0];
    fs.mkdirSync(path.dirname(f), { recursive: true });
    writeFileAtomic(f, setKdeEmailClient(readTextOrNull(f) ?? '', k.profile, id));
    console.log(`[default-handler] ${id} is now KDE's email client (was "${k.client}")`);
  }
  return { state: current() === id && kdeOk() ? 'default' : 'not-default' };
}

// ---- Windows ----------------------------------------------------------------

function windowsUserChoice(scheme: string): string | null {
  const key = `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${scheme}`;
  // Windows 11 keeps the newer choice under UserChoiceLatest.
  for (const args of [
    ['query', `${key}\\UserChoiceLatest`, '/s'],
    ['query', `${key}\\UserChoice`, '/v', 'ProgId'],
  ]) {
    const r = spawnSync('reg', args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    if (r.status !== 0) continue;
    const ids = parseRegProgIds(r.stdout);
    if (ids.length) return ids[0];
  }
  return null;
}

function windowsDefault(
  appSlug: string,
  req: DefaultHandlerRequest,
  appOpensPage: boolean,
): Outcome {
  if (!recordedOpenWithUrlSchemes(readWindowsOpenWithState(appSlug)).includes(req.scheme)) {
    return { state: 'unavailable', reason: 'not-declared' };
  }
  const progId = openWithProgId(KIT_SLUG, CORE_MAJOR, appSlug);
  // The user's choice names the short ProgID that handles the app's links
  // (open-with-win.ts openWithLinkProgId).
  const state =
    windowsUserChoice(req.scheme) === openWithLinkProgId(progId) ? 'default' : 'not-default';
  if (req.action !== 'set' || state === 'default') return { state };
  // The app's own page of Settings > Default apps (its RegisteredApplications
  // name is its ProgID - open-with-win.ts). The app the user just clicked in
  // opens it when it can: Windows brings it to the front then. Opened by this
  // long-running background process, it stays BEHIND the app (measured - a
  // fresh `rundll32` / `explorer.exe` launch does not help either).
  const uri = windowsDefaultAppsUri(progId);
  if (appOpensPage) return { state, opened: true, open: uri };
  void shell.openExternal(uri);
  return { state, opened: true };
}

// ---- macOS ------------------------------------------------------------------

/**
 * Run a JXA script with `args` (never interpolated into the script); its
 * trimmed output, or null when it failed.
 */
function jxa(script: string, args: string[]): string | null {
  const r = spawnSync('osascript', ['-l', 'JavaScript', '-e', script, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  return r.status === 0 ? r.stdout.trim() : null;
}

const MAC_DEFAULT_BUNDLE_ID_JXA = `function run(argv) {
  ObjC.import('AppKit');
  var url = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(
    $.NSURL.URLWithString(argv[0] + ':'));
  if (url.isNil()) return '';
  var bundle = $.NSBundle.bundleWithURL(url);
  if (bundle.isNil() || bundle.bundleIdentifier.isNil()) return '';
  return bundle.bundleIdentifier.js;
}`;

const MAC_SET_DEFAULT_JXA = `function run(argv) {
  ObjC.import('CoreServices');
  return String($.LSSetDefaultHandlerForURLScheme($(argv[0]), $(argv[1])));
}`;

function macDefault(appSlug: string, req: DefaultHandlerRequest): Outcome {
  const wrapper = findOwnMacLaunchers(appSlug)[0];
  if (!wrapper) return { state: 'unavailable', reason: 'not-installed' };
  const keys = parseMacLauncherPlist(
    fs.readFileSync(path.join(wrapper, 'Contents', 'Info.plist'), 'utf8'),
  );
  const bundleId = keys.CFBundleIdentifier;
  if (!bundleId) return { state: 'unavailable', reason: 'not-installed' };
  const current = (): string | null => jxa(MAC_DEFAULT_BUNDLE_ID_JXA, [req.scheme]);
  let now = current();
  if (now === null) return { state: 'unavailable', reason: 'failed' };
  if (req.action === 'set' && now.toLowerCase() !== bundleId.toLowerCase()) {
    const status = jxa(MAC_SET_DEFAULT_JXA, [req.scheme, bundleId]);
    console.log(`[default-handler] Launch Services set ${req.scheme}: -> ${bundleId}: ${status}`);
    now = current();
    if (now === null) return { state: 'unavailable', reason: 'failed' };
  }
  return { state: now.toLowerCase() === bundleId.toLowerCase() ? 'default' : 'not-default' };
}
