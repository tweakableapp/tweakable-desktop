// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// open-with-register.ts - Windows "Open with <app>" (open-with-win.ts holds the
// pure parts): every installed app of this Core major is an "Open with" choice
// for any file, through its own ProgID running its own copy of the native
// launcher (Windows merges entries that run the same exe). Written at app
// install (the receiver, and `--sync-open-with` from the Kit installer), kept
// in step at every launch by the launcher sync (name + icon mirror the app's
// Start-menu shortcut), removed at app uninstall and by the Kit uninstaller
// (`--unregister-open-with`). Best-effort everywhere: a failure is logged and
// never blocks anything.
//==============================================================================

import { app, shell } from 'electron';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLauncherBrandingSource, appMajorNameSuffixHere } from './app-launchers';
import { tweakableKitAppDir, isValidCloneSlug } from './app-location';
import { writeFileAtomic } from './atomic-file';
import { declaredFileExtensions, declaredUrlSchemes } from './file-associations';
import { INSTALL_DIR, KIT_SLUG, CORE_MAJOR } from './kit-identity';
import { isIdentityShortcutFor, windowsShortcutNameWithSuffix } from './launcher-sync';
import {
  OPEN_WITH_LAUNCHER_ARCH_DIR,
  encodeRegFile,
  openWithName,
  OPEN_WITH_DIR,
  OPEN_WITH_STATE_FILE,
  openWithLauncherPath,
  type OpenWithEntry,
  openWithProgId,
  openWithLinkProgId,
  openWithCommand,
  openWithStateText,
  OPEN_WITH_CLASSES_REG,
  recordedOpenWithExtensions,
  buildOpenWithRegFile,
} from './open-with-win';

/**
 * The shipped launcher for this architecture, or null (another arch / a core
 * built without it).
 */
function openWithLauncherSource(): string | null {
  const dir = OPEN_WITH_LAUNCHER_ARCH_DIR[process.arch];
  if (!dir) return null;
  const p = path.join(
    INSTALL_DIR,
    'native',
    'open-with-launcher',
    'prebuilt',
    dir,
    'open-with-launcher.exe',
  );
  return fs.existsSync(p) ? p : null;
}

function windowsAppMajorDir(appSlug: string): string {
  return tweakableKitAppDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    os.homedir(),
  );
}

/**
 * Apply a generated `.reg` file (open-with-win.ts buildOpenWithRegFile) with
 * one `reg import`. Throws when reg.exe fails.
 */
function importOpenWithRegFile(text: string): void {
  const file = path.join(os.tmpdir(), `tweakable-open-with-${process.pid}-${Date.now()}.reg`);
  fs.writeFileSync(file, encodeRegFile(text));
  try {
    const r = spawnSync('reg', ['import', file], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) {
      throw new Error(`reg import exited ${r.status}: ${`${r.stdout}${r.stderr}`.trim()}`);
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function regKeyExists(key: string): boolean {
  return spawnSync('reg', ['query', key], { stdio: 'ignore', windowsHide: true }).status === 0;
}

/**
 * What an app's "Open with" entry shows: its Start-menu shortcut's name + icon
 * on THIS Core when it has one (what the user knows it by - the Kit starter's
 * shortcut shows the Kit name), else the manifest's name in `manifestDir` (with
 * the per-major suffix) and the app's installed `.ico` (else the Core's own
 * icon).
 */
export function windowsOpenWithDisplay(
  appSlug: string,
  manifestDir: string,
): { name: string; icon: string } {
  const programsDir = path.join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
  );
  let names: string[] = [];
  try {
    names = fs.readdirSync(programsDir).filter((f) => f.toLowerCase().endsWith('.lnk'));
  } catch {
    // no Programs dir
  }
  for (const f of names) {
    let link: Electron.ShortcutDetails;
    try {
      link = shell.readShortcutLink(path.join(programsDir, f));
    } catch {
      continue;
    }
    if (!isIdentityShortcutFor(link, process.execPath, appSlug)) continue;
    return {
      name: path.basename(f, path.extname(f)),
      icon: link.icon ? `${link.icon},${link.iconIndex ?? 0}` : `${process.execPath},0`,
    };
  }
  const name = readLauncherBrandingSource(manifestDir).name;
  const ico = path.join(windowsAppMajorDir(appSlug), 'app-icon.ico');
  return {
    name: windowsShortcutNameWithSuffix(
      openWithName(name, appSlug),
      appMajorNameSuffixHere(appSlug),
    ),
    icon: `${fs.existsSync(ico) ? ico : process.execPath},0`,
  };
}

/**
 * The state file of an app's last registration (openWithStateText), or null
 * when it was never registered.
 */
export function readWindowsOpenWithState(appSlug: string): string | null {
  try {
    return fs.readFileSync(
      path.join(windowsAppMajorDir(appSlug), OPEN_WITH_DIR, OPEN_WITH_STATE_FILE),
      'utf8',
    );
  } catch {
    return null;
  }
}

/**
 * Make app `appSlug` (of this Core major) an "Open with" choice showing
 * `display`, suggested for its declared `extensions` and offered for its link
 * `urlSchemes` (file-associations.ts):
 * place / refresh its launcher copy, then write its ProgID - skipped when the
 * last registration is unchanged and still there. An extension of the last
 * registration that is not in `extensions` is taken out of that extension's
 * list. Throws on a failure (callers log it).
 */
export function registerWindowsOpenWith(
  appSlug: string,
  display: { name: string; icon: string },
  extensions: readonly string[],
  urlSchemes: readonly string[] = [],
): void {
  const src = openWithLauncherSource();
  if (!src) {
    console.warn(
      `[open-with] no launcher shipped for ${process.arch} - "${appSlug}" is not offered in "Open with"`,
    );
    return;
  }
  const appMajorDir = windowsAppMajorDir(appSlug);
  const dir = path.join(appMajorDir, OPEN_WITH_DIR);
  const launcher = openWithLauncherPath(appMajorDir, appSlug);
  fs.mkdirSync(dir, { recursive: true });
  // A Core update may ship a new launcher: keep the copy byte-identical to the
  // shipped one.
  const want = fs.readFileSync(src);
  let have: Buffer | null = null;
  try {
    have = fs.readFileSync(launcher);
  } catch {
    // not placed yet
  }
  if (!have || !have.equals(want)) {
    writeFileAtomic(launcher, want);
  }
  const entry: OpenWithEntry = {
    progId: openWithProgId(KIT_SLUG, CORE_MAJOR, appSlug),
    name: openWithName(display.name, appSlug),
    icon: display.icon,
    command: openWithCommand(launcher, process.execPath, appSlug),
    extensions: declaredFileExtensions(extensions),
    urlSchemes: declaredUrlSchemes(urlSchemes),
  };
  const stateFile = path.join(dir, OPEN_WITH_STATE_FILE);
  const state = openWithStateText(entry);
  const recorded = readWindowsOpenWithState(appSlug);
  const commandKeys = [entry.progId];
  if (entry.urlSchemes?.length) commandKeys.push(openWithLinkProgId(entry.progId));
  if (
    recorded === state &&
    commandKeys.every((id) => regKeyExists(`${OPEN_WITH_CLASSES_REG}\\${id}\\shell\\open\\command`))
  ) {
    return;
  }
  const dropped = recordedOpenWithExtensions(recorded).filter((e) => !entry.extensions.includes(e));
  importOpenWithRegFile(
    buildOpenWithRegFile({
      register: [entry],
      unregister: [],
      removeExtensions: dropped.length ? [{ progId: entry.progId, extensions: dropped }] : [],
    }),
  );
  fs.writeFileSync(stateFile, state);
  console.log(`[open-with] "${entry.name}" is an "Open with" choice (${entry.progId})`);
}

/**
 * registerWindowsOpenWith, logged instead of thrown.
 */
export function registerWindowsOpenWithBestEffort(
  appSlug: string,
  display: { name: string; icon: string },
  extensions: readonly string[],
  urlSchemes: readonly string[] = [],
): void {
  try {
    registerWindowsOpenWith(appSlug, display, extensions, urlSchemes);
  } catch (err) {
    console.warn(`[open-with] could not register "${appSlug}" (non-fatal):`, err);
  }
}

/**
 * Remove apps' "Open with" entries on this Core major: their ProgIDs +
 * catch-all values, their values in the lists of the extensions they declared
 * (from their state files), and their launcher copies. Throws when reg.exe
 * fails (callers log it).
 */
export function unregisterWindowsOpenWith(appSlugs: readonly string[]): void {
  const slugs = appSlugs.filter((s) => isValidCloneSlug(s));
  if (slugs.length === 0) return;
  importOpenWithRegFile(
    buildOpenWithRegFile({
      register: [],
      unregister: slugs.map((s) => openWithProgId(KIT_SLUG, CORE_MAJOR, s)),
      removeExtensions: slugs.map((s) => ({
        progId: openWithProgId(KIT_SLUG, CORE_MAJOR, s),
        extensions: recordedOpenWithExtensions(readWindowsOpenWithState(s)),
      })),
    }),
  );
  for (const s of slugs) {
    fs.rmSync(path.join(windowsAppMajorDir(s), OPEN_WITH_DIR), { recursive: true, force: true });
  }
  console.log(`[open-with] removed the "Open with" entries of: ${slugs.join(', ')}`);
}
