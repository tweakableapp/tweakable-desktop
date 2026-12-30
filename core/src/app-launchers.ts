// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-launchers.ts - each installed app's launchers: the Linux menu entry (+
// its MIME package), the Windows Start-menu shortcut, the macOS app bundle.
// Created when an app is placed (placeAndWireApp), kept in step with the app's
// name + icon at every launch, found and removed at uninstall.
//==============================================================================

import { readAppManifestSafe, readCoreOwnedManifest } from './manifest';
import { app, shell, nativeImage } from 'electron';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAppReadPath } from './agent-tools';
import {
  tweakableKitAppDir,
  tweakableKitAppTemplateDir,
  xdgDataHome,
  isValidCloneSlug,
  tweakableKitRoot,
  tweakableKitUserAppsRoot,
  tweakableKitAppsRoot,
} from './app-location';
import { cloneContext, currentAppSegment } from './apps-actions';
import { sendToAssistant } from './assistant-channel';
import { writeFileAtomic, copyFileAtomic } from './atomic-file';
import { ContextServer } from './context-server';
import { errorText } from './error-text';
import {
  linuxMimeTypesFor,
  parseMimeGlobs,
  buildLinuxMimePackage,
  declaredFileExtensions,
  declaredUrlSchemes,
  linuxSchemeMimeType,
} from './file-associations';
import {
  linuxAppLauncherName,
  buildLinuxDesktopEntry,
  buildMacLauncherPlist,
  macLauncherAppName,
  buildMacLauncherScript,
  type PlaceAppResult,
  placeApp,
} from './install-app';
import { type AppMarkerRecord, writeAppMarker } from './installed-licensing';
import { KIT_SLUG, CORE_MAJOR, BUNDLED_APP_SLUG } from './kit-identity';
import { layOutOnMacIconGrid } from './mac-icon-grid';
import {
  assistantAppIdentity,
  assistantWindowTitle,
  singleLineText,
  sniffLauncherIcon,
  windowsShortcutFileName,
  windowsShortcutNameWithSuffix,
  isIdentityShortcutFor,
  pickShortcutBaseName,
  WINDOWS_SHORTCUT_RECORD_FILE,
  parseWindowsShortcutRecord,
  planLinuxLauncherRemoval,
  isIdentityLauncherFor,
  setDesktopEntryMimeTypes,
  rewriteDesktopEntryBranding,
  type LauncherIconKind,
  desktopEntryProgram,
  planLauncherBranding,
  isWindowEntryFor,
  customLauncherIconName,
  syncedDesktopEntry,
  DESKTOP_ORIGINAL_ICON_KEY,
  isCustomLauncherIconFile,
  type WindowsShortcutFolder,
  type WindowsShortcutRecord,
  planWindowsShortcut,
  kitInstallGuid,
  parseRegShortcutName,
  pngSize,
  buildIco,
  parseMacLauncherPlist,
  MAC_INSTALLED_ICON_FILE,
  planMacLauncher,
  macLauncherRecord,
  macLauncherNameWithSuffix,
  pickMacLauncherBaseName,
  appMajorNameSuffix,
  type InstalledAppMajor,
  type MacBundleAt,
  isOwnMacLauncher,
  MAX_LAUNCHER_ICON_BYTES,
} from './launcher-sync';
import { desktopEntryKey, xdgDataDirs } from './desktop-entry';
import {
  licenseAcceptedStorePath,
  isLicenseTextAcceptedByAny,
  writeLicenseAccepted,
} from './license-acceptance';
import {
  type MacAppBundle,
  clearMacWrapperKeepingAppBundle,
  ensureMacAppBundle,
  macAppMenuName,
} from './mac-app-bundle';
import { registerWindowsOpenWithBestEffort, windowsOpenWithDisplay } from './open-with-register';
import { session } from './session-state';
import type { AssistantAppIdentity } from './shell-bridge';
import { logShell } from './shell-log';

/**
 * The app's shared-mime-info package
 * (`<dataHome>/mime/packages/tweakable-app-<appSlug>-<major>.xml`): written
 * when `xml` differs from it, removed when `xml` is null; update-mime-database
 * then rebuilds the user's MIME database. Returns whether anything changed.
 */
export function writeLinuxMimePackage(
  appSlug: string,
  xml: string | null,
  dataHome: string,
): boolean {
  const mimeDir = path.join(dataHome, 'mime');
  const file = path.join(mimeDir, 'packages', `${linuxAppLauncherName(appSlug, CORE_MAJOR)}.xml`);
  let current: string | null = null;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    // none yet
  }
  if (current === xml) return false;
  if (xml === null) {
    fs.rmSync(file, { force: true });
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, xml);
  }
  spawnSync('update-mime-database', [mimeDir], { stdio: 'ignore', timeout: 30_000 });
  console.log(
    `[launcher] MIME types for the app's own file extensions: ${xml ? 'written' : 'removed'}`,
  );
  return true;
}

/**
 * The name, description, icon bytes, declared file extensions + link schemes
 * an app folder declares in its tweakable.json, for the launcher sync. Every
 * path goes through resolveAppReadPath (a manifest `icon` of `../../x` or a
 * planted symlink throws), the icon is size-capped before it is read, and
 * anything unreadable is simply null (= keep the installed branding) / no
 * extensions / schemes (declaredFileExtensions, declaredUrlSchemes,
 * file-associations.ts).
 */
export function readLauncherBrandingSource(dir: string): {
  name: string | null;
  description: string | null;
  icon: Uint8Array | null;
  fileExtensions: string[];
  urlSchemes: string[];
} {
  const m: {
    name?: unknown;
    description?: unknown;
    icon?: unknown;
    fileExtensions?: unknown;
    urlSchemes?: unknown;
  } = readAppManifestSafe(dir);
  let icon: Uint8Array | null = null;
  if (typeof m.icon === 'string' && m.icon) {
    try {
      const file = resolveAppReadPath(dir, m.icon);
      const st = fs.statSync(file);
      if (st.isFile() && st.size <= MAX_LAUNCHER_ICON_BYTES) icon = fs.readFileSync(file);
    } catch {
      icon = null;
    }
  }
  return {
    name: typeof m.name === 'string' ? m.name : null,
    description: typeof m.description === 'string' ? m.description : null,
    icon,
    fileExtensions: declaredFileExtensions(m.fileExtensions),
    urlSchemes: declaredUrlSchemes(m.urlSchemes),
  };
}

/**
 * The Kit starter's own `~/Applications` wrapper (ensureMacStarterLauncher).
 * The Kit `.app` launches the starter but cannot be its "Open with" target:
 * every Core checks in under the Kit's bundle, so a file opened with the Kit
 * `.app` reaches the OLDEST running Core, whichever app it runs. So the starter
 * gets a wrapper like any other app, written at the first installed launch that
 * finds none. A marker remembers it was written: a wrapper the user then
 * deletes by hand is not forced back (removing the starter app drops the
 * marker - removeMacLaunchersForAppSlug - so a reinstalled starter gets its
 * wrapper again). This is the marker's path.
 */
export function macStarterLauncherMarker(): string {
  return path.join(app.getPath('userData'), 'mac-starter-launcher-written');
}

/**
 * Every readable `.desktop` file in the Linux applications dir, with its text
 * ([] when there is no such dir; an unreadable file is skipped - it can neither
 * be matched nor vouch for an icon).
 */
export function readDesktopEntries(appsMenu: string): { file: string; text: string }[] {
  let files: string[];
  try {
    files = fs.readdirSync(appsMenu).filter((f) => f.endsWith('.desktop'));
  } catch {
    return [];
  }
  const entries: { file: string; text: string }[] = [];
  for (const f of files) {
    const file = path.join(appsMenu, f);
    try {
      entries.push({ file, text: fs.readFileSync(file, 'utf8') });
    } catch {
      // unreadable
    }
  }
  return entries;
}

/**
 * Delete these theme icon names (`<name>.png|svg` in every hicolor size dir).
 * Best-effort.
 */
export function removeHicolorIcons(iconsDir: string, names: string[]): void {
  let sizeDirs: fs.Dirent[];
  try {
    sizeDirs = fs.readdirSync(iconsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const icon of names) {
    for (const size of sizeDirs) {
      // Skip non-dir entries like hicolor/icon-theme.cache (a FILE) - joining a
      // path THROUGH it is ENOTDIR.
      if (!size.isDirectory()) continue;
      for (const ext of ['png', 'svg']) {
        try {
          fs.rmSync(path.join(iconsDir, size.name, 'apps', `${icon}.${ext}`), { force: true });
        } catch {
          /*
           * a missing apps/ subdir or something non-file in the way - ignore,
           * best-effort cleanup
           */
        }
      }
    }
  }
}

/**
 * Which Kit majors this app is installed on (a `<major>/template/` under its
 * apps dir - an app uninstall removes the template), each with the app's own
 * version major from that template's manifest.
 */
function installedAppMajors(appSlug: string): InstalledAppMajor[] {
  const appRoot = path.join(
    tweakableKitAppsRoot(KIT_SLUG, process.platform, process.env, os.homedir()),
    appSlug,
  );
  let majors: string[];
  try {
    majors = fs.readdirSync(appRoot).filter((d) => /^[1-9][0-9]*$/.test(d));
  } catch {
    return [];
  }
  const out: InstalledAppMajor[] = [];
  for (const d of majors) {
    const manifest = path.join(appRoot, d, 'template', 'tweakable.json');
    if (!fs.existsSync(manifest)) continue;
    let appMajor: number | null = null;
    try {
      const v = (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version?: unknown }).version;
      const m = typeof v === 'string' ? /^(\d+)\./.exec(v) : null;
      appMajor = m ? Number(m[1]) : null;
    } catch {
      // unreadable manifest -> no app major
    }
    out.push({ kitMajor: Number(d), appMajor });
  }
  return out;
}

/**
 * The name suffix of this app's launcher on THIS Core - Linux menu entry,
 * Windows shortcut, macOS ~/Applications wrapper (appMajorNameSuffix): ''
 * unless the same app is also installed on another Kit major.
 */
export function appMajorNameSuffixHere(appSlug: string): string {
  return appMajorNameSuffix(appSlug, CORE_MAJOR, installedAppMajors(appSlug), BUNDLED_APP_SLUG);
}

/**
 * Best-effort Linux Start-menu cleanup for an app APP SLUG: remove every
 * `.desktop` whose Exec runs THIS Core and launches this app (the
 * identity-bound `--app=<appSlug>` primary launcher + any opt-in per-clone
 * `--app-dir=…/apps/<appSlug>/…` entry) - another Kit major's entry for the
 * same appSlug runs its own Core and stays - then remove the icon files those
 * entries used, but only if no SURVIVING entry still references them, and
 * refresh the desktop DB + icon caches. Naming-independent (it scans Exec
 * lines), so it matches whatever the installer named the files. The decision is
 * planLinuxLauncherRemoval (launcher-sync.ts).
 */
export function removeLinuxLaunchersForAppSlug(appSlug: string): void {
  const dataHome = xdgDataHome(process.env, os.homedir());
  const appsMenu = path.join(dataHome, 'applications');
  const iconsDir = path.join(dataHome, 'icons', 'hicolor');
  if (!fs.existsSync(appsMenu)) return; // no applications dir -> nothing to clean
  const plan = planLinuxLauncherRemoval(readDesktopEntries(appsMenu), appSlug, isThisCoreExe);
  for (const fp of plan.remove) {
    fs.rmSync(fp, { force: true });
    console.log(`[uninstall-app] removed launcher ${fp}`);
  }
  removeHicolorIcons(iconsDir, plan.icons);
  // The MIME types it defined for its own file extensions (none left to suggest
  // it for).
  writeLinuxMimePackage(appSlug, null, dataHome);
  // Refresh the desktop DB + icon caches so the removed entry/icon disappear
  // without a re-login. Best-effort.
  spawnSync('update-desktop-database', [appsMenu], { stdio: 'ignore' });
  spawnSync('gtk-update-icon-cache', ['-f', '-t', iconsDir], { stdio: 'ignore' });
  spawnSync('kbuildsycoca6', [], { stdio: 'ignore' });
}

/**
 * Best-effort Windows Start-menu cleanup for an app APP SLUG (the peer of
 * removeLinuxLaunchersForAppSlug). The receiver placed ONE identity-bound
 * shortcut at `<appData>\Microsoft\Windows\Start Menu\Programs\
 * <DisplayName>.lnk` with args `--app=<appSlug>` (createWindowsAppShortcut).
 * The .lnk is named by the app's DISPLAY name, not its slug, so the filename
 * can't be guessed - we SCAN every Programs\*.lnk and read its arguments
 * through Electron's shell.readShortcutLink (reliable while the shortcut's
 * description stays under 260 chars - a longer one misaligns every later field,
 * see win-installer.nsh), removing only THIS app's entry on THIS Core: target =
 * this Core's exe, args `--app=<appSlug>` (isIdentityShortcutFor, the check the
 * launcher sync uses) - another Kit major's shortcut for the same appSlug
 * targets its own Core and stays. The app's own `app-icon.ico` lives INSIDE the
 * KEPT appMajorDir, so there is no separate shared icon to clean as on Linux.
 * The receiver also calls it before a re-install lays down the shortcut afresh
 * (`logTag` 'install-app').
 */
export function removeWindowsLaunchersForAppSlug(appSlug: string, logTag = 'uninstall-app'): void {
  const programsDir = path.join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
  );
  let files: string[];
  try {
    files = fs.readdirSync(programsDir).filter((f) => f.toLowerCase().endsWith('.lnk'));
  } catch {
    return; // no Programs dir -> nothing to clean
  }
  for (const f of files) {
    const fp = path.join(programsDir, f);
    let link: Electron.ShortcutDetails;
    try {
      link = shell.readShortcutLink(fp);
    } catch {
      continue; // not a readable shortcut - leave it untouched
    }
    if (isIdentityShortcutFor(link, process.execPath, appSlug)) {
      fs.rmSync(fp, { force: true });
      console.log(`[${logTag}] removed shortcut ${fp}`);
    }
  }
}

/**
 * Whether `program` is THIS running Core's exe, compared as real paths. A Linux
 * entry's Exec / a macOS wrapper's launch script names the Core by the path it
 * had at install (`.../cores/<major>/...`, possibly through a symlink), so this
 * is what tells this major's launcher from another major's, which carries the
 * same `--app=<appSlug>`.
 * On Linux the Kit's install.sh puts a launcher beside the Core
 * (`<exe>-launch`, linuxCoreLauncher) that every menu entry runs instead of
 * it - that one counts as this Core too.
 */
export function isThisCoreExe(program: string): boolean {
  const realOrSelf = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const real = realOrSelf(program);
  return (
    real === realOrSelf(process.execPath) ||
    (process.platform === 'linux' && real === realOrSelf(`${process.execPath}-launch`))
  );
}

/**
 * What a Linux menu entry should run to start this Core: the launcher
 * install.sh writes beside it (`<exe>-launch` - on Ubuntu 23.10+ it explains a
 * missing AppArmor profile instead of letting Chromium's sandbox abort the Core
 * before it can say anything), else the Core itself (a dev launch, an older
 * install).
 */
export function linuxCoreLauncher(): string {
  const launcher = `${process.execPath}-launch`;
  try {
    fs.accessSync(launcher, fs.constants.X_OK);
    return launcher;
  } catch {
    return process.execPath;
  }
}

/**
 * What sits at a macOS `.app` path (for isOwnMacLauncher /
 * pickMacLauncherBaseName): nothing, or a bundle and its Contents/MacOS/launch
 * script - null when it has none (a real app) or it cannot be read. Anything
 * but a clean ENOENT counts as present, so an unreadable bundle is never taken
 * for a free name.
 */
export function macBundleAt(bundle: string): MacBundleAt {
  try {
    fs.lstatSync(bundle);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    return { exists: true, script: null };
  }
  try {
    const launch = path.join(bundle, 'Contents', 'MacOS', 'launch');
    // Our script is one short line; a large file there is some other app's
    // binary, not worth reading.
    if (fs.statSync(launch).size > 64 * 1024) return { exists: true, script: null };
    return { exists: true, script: fs.readFileSync(launch, 'utf8') };
  } catch {
    return { exists: true, script: null };
  }
}

/**
 * This app's wrapper launchers on THIS Core in ~/Applications (sorted by name;
 * [] when there is no such dir): every bundle whose launch script runs this
 * Core with `--app=<appSlug>` (isOwnMacLauncher).
 */
export function findOwnMacLaunchers(
  appSlug: string,
  appsDir = path.join(os.homedir(), 'Applications'),
): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(appsDir).filter((f) => f.endsWith('.app'));
  } catch {
    return [];
  }
  return entries
    .sort()
    .map((f) => path.join(appsDir, f))
    .filter((b) => {
      const at = macBundleAt(b);
      return at.exists && isOwnMacLauncher(at.script, appSlug, isThisCoreExe);
    });
}

/**
 * Best-effort macOS cleanup for an app APP SLUG (the peer of
 * removeLinuxLaunchersForAppSlug / removeWindowsLaunchersForAppSlug). The
 * receiver placed a wrapper `.app` at ~/Applications/<DisplayName>.app whose
 * Contents/MacOS/launch script `exec`s the Core with `--app=<appSlug>`
 * (createMacAppLauncher). The bundle is named by the app's DISPLAY name, so we
 * SCAN every ~/Applications/*.app, read its launch script, and remove only
 * those that run THIS Core with `--app=<appSlug>` (isOwnMacLauncher): another
 * Kit major's wrapper for the same appSlug runs its own Core and stays. The
 * wrapper's icon lives INSIDE the removed bundle, so there is no separate
 * shared icon to clean as on Linux.
 */
export function removeMacLaunchersForAppSlug(appSlug: string): void {
  for (const bundle of findOwnMacLaunchers(appSlug)) {
    fs.rmSync(bundle, { recursive: true, force: true });
    console.log(`[uninstall-app] removed launcher ${bundle}`);
  }
  // The starter's wrapper is written once (ensureMacStarterLauncher): a
  // reinstalled starter gets it again.
  if (appSlug === BUNDLED_APP_SLUG) fs.rmSync(macStarterLauncherMarker(), { force: true });
}

/**
 * Windows: create a Start-menu shortcut for a freshly installed App,
 * identity-bound to `--app=<appSlug>` (mirrors the Linux .desktop / the Kit
 * installer's NSIS shortcut - the Core resolves the clone at launch). The
 * shortcut points at the Core exe (process.execPath); its icon is the App's own
 * `.ico` when the payload shipped one, else the Core exe's embedded brand icon.
 * We deliberately set NO per-shortcut AppUserModelID (the Core sets no runtime
 * AUMI, and the NSIS WinShell::SetLnkAUMI path is known to corrupt a shortcut's
 * args - see win-installer.nsh).
 */
function createWindowsAppShortcut(appSlug: string, iconsDir: string | null, home: string): void {
  const appMajorDir = tweakableKitAppDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  const templateDir = tweakableKitAppTemplateDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  // Display name = the app manifest's `name` (falls back to the slug); it names
  // the .lnk. Its optional `description` becomes the shortcut's description
  // (else the generic one below).
  let displayName = appSlug;
  let manifestDescription = '';
  const m: { name?: unknown; description?: unknown } = readCoreOwnedManifest(templateDir);
  if (typeof m.name === 'string' && m.name.trim()) displayName = m.name.trim();
  if (typeof m.description === 'string') manifestDescription = singleLineText(m.description);

  // Persist the App's own .ico beside the app so the shortcut can reference a
  // stable path. A marketplace App ships one; an EXPORTED app ships only its
  // manifest PNG and a new app ships none, so build the .ico from the template
  // manifest's PNG. Else the Core exe.
  let iconPath = process.execPath;
  const shippedIco = iconsDir ? path.join(iconsDir, 'icon.ico') : null;
  const dst = path.join(appMajorDir, 'app-icon.ico');
  try {
    let ico: Buffer | null = null;
    if (shippedIco && fs.existsSync(shippedIco)) {
      ico = fs.readFileSync(shippedIco);
    } else {
      const png = readLauncherBrandingSource(templateDir).icon;
      if (png && sniffLauncherIcon(png) === 'png') ico = pngToIco(png);
    }
    if (ico) {
      fs.mkdirSync(appMajorDir, { recursive: true });
      fs.writeFileSync(dst, ico);
      iconPath = dst;
    }
  } catch {
    iconPath = process.execPath;
  }

  const programsDir = path.join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
  );
  // A re-install lays the shortcut down afresh: drop THIS Core's existing
  // shortcut(s) for the app first - one shortcut per app, even after the
  // launcher sync renamed it (the next launch re-applies the copy's branding).
  // Never for the Kit's starter, whose shortcuts belong to the Kit's own NSIS
  // install.
  const isStarter = appSlug === BUNDLED_APP_SLUG;
  if (!isStarter) removeWindowsLaunchersForAppSlug(appSlug, 'install-app');
  // Never replace ANOTHER app's shortcut of the same name (writing a .lnk
  // silently overwrites): take the first free `<name>`, `<name> (2)`, ... -
  // where this app's own shortcut counts as free (a re-import).
  // The same app on another Kit major has its own shortcut: the name carries
  // the app's version major (appMajorNameSuffix: "My app 2").
  const safeName = windowsShortcutFileName(displayName) ?? appSlug;
  const nameSuffix = appMajorNameSuffixHere(appSlug);
  const wantedName = windowsShortcutNameWithSuffix(safeName, nameSuffix);
  const isFree = (base: string): boolean => {
    const fp = path.join(programsDir, `${base}.lnk`);
    if (!fs.existsSync(fp)) return true;
    try {
      return isIdentityShortcutFor(shell.readShortcutLink(fp), process.execPath, appSlug);
    } catch {
      return false; // unreadable - not ours to replace
    }
  };
  const shortcutPath = path.join(
    programsDir,
    `${pickShortcutBaseName(wantedName, isFree) ?? `${wantedName} (${appSlug})`}.lnk`,
  );
  fs.mkdirSync(path.dirname(shortcutPath), { recursive: true });
  // A .lnk carries a single description string (unlike the Linux .desktop's
  // Comment[xx] lines), so the generic one is written in the OS language at
  // write time (the peer of the Linux Comment[xx]).
  const context = ContextServer.createForLocale(app.getLocale());
  const description =
    manifestDescription ||
    context.t(
      'A Tweakable app',
      'Une application Tweakable',
      'Eine Tweakable-App',
      'Una app de Tweakable',
      'Tweakableアプリ',
    );
  shell.writeShortcutLink(shortcutPath, 'create', {
    target: process.execPath,
    args: `--app=${appSlug}`,
    icon: iconPath,
    iconIndex: 0,
    description,
  });
  console.log(`[install-app] Start-menu shortcut -> ${shortcutPath} (--app=${appSlug})`);
  // The app is also an "Open with" choice, shown like this shortcut.
  const declared = readLauncherBrandingSource(templateDir);
  registerWindowsOpenWithBestEffort(
    appSlug,
    { name: path.basename(shortcutPath, '.lnk'), icon: `${iconPath},0` },
    declared.fileExtensions,
    declared.urlSchemes,
  );

  // The launcher sync takes a shortcut with no record as showing the installed
  // values, so a suffixed name would become the "installed" name. Record the
  // installed values WITHOUT the suffix (dropping it later restores the plain
  // name), and forget a record left by an earlier install (it described the
  // shortcut just replaced).
  if (isStarter) return;
  const recordFile = path.join(appMajorDir, WINDOWS_SHORTCUT_RECORD_FILE);
  let recordText: string | null = null;
  try {
    recordText = fs.readFileSync(recordFile, 'utf8');
  } catch {
    // nothing recorded yet
  }
  const record = parseWindowsShortcutRecord(recordText);
  if (nameSuffix) {
    record.startMenu = { name: safeName, description, icon: iconPath, iconIndex: 0 };
  } else {
    delete record.startMenu;
  }
  if (Object.keys(record).length === 0) {
    fs.rmSync(recordFile, { force: true });
  } else {
    fs.mkdirSync(appMajorDir, { recursive: true });
    fs.writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  }
}

/**
 * Linux: the `MimeType=` list that makes the desktop SUGGEST the app for its
 * declared file extensions (file-associations.ts), then the
 * `x-scheme-handler/<scheme>` type of each declared link scheme. Each
 * extension maps to its MIME types in the system's shared-mime-info database
 * (`<dir>/mime/globs2` of XDG_DATA_HOME, then XDG_DATA_DIRS); one the system
 * does not know (the app's own format) gets our own type, defined in the app's
 * package (writeLinuxMimePackage). Best-effort: an unreadable database just
 * makes every extension "unknown".
 */
function linuxDeclaredMimeTypes(
  appSlug: string,
  declared: { fileExtensions: readonly string[]; urlSchemes: readonly string[] },
): string[] {
  const extensions = declared.fileExtensions;
  const dataHome = xdgDataHome(process.env, os.homedir());
  const texts: string[] = [];
  if (extensions.length) {
    for (const d of xdgDataDirs(process.env, os.homedir())) {
      try {
        texts.push(fs.readFileSync(path.join(d, 'mime', 'globs2'), 'utf8'));
      } catch {
        // no database there
      }
    }
  }
  const { mimeTypes, custom } = linuxMimeTypesFor(extensions, parseMimeGlobs(texts));
  try {
    writeLinuxMimePackage(appSlug, buildLinuxMimePackage(custom), dataHome);
  } catch (err) {
    console.warn("[launcher] could not write the app's MIME types (non-fatal):", err);
  }
  return [...mimeTypes, ...declared.urlSchemes.map(linuxSchemeMimeType)];
}

/**
 * Linux: create a Start-menu `.desktop` launcher for a freshly installed App,
 * identity-bound to `--app=<appSlug>` (the peer of createWindowsAppShortcut /
 * the Kit installer's install.sh launcher - the Core resolves the clone at
 * launch, so the entry keeps working as the user adds/removes copies). It
 * places the App's OWN icon into hicolor/ under a unique
 * `tweakable-app-<appSlug>-<major>` name (never colliding with the Kit's own
 * icon, nor with the same app installed on another Kit major -
 * linuxAppLauncherName), writes the entry under ~/.local/share/applications,
 * and refreshes the desktop DB + icon cache. When the same app is also
 * installed on another Kit major, the name carries the app's version major
 * (appMajorNameSuffix: "My app 2").
 * A re-install first drops THIS Core's other entries for the app (e.g. one
 * named before the per-major scheme).
 * The uninstaller (removeLinuxLaunchersForAppSlug) finds this by its Exec
 * `--app=<appSlug>`, naming-independent.
 */
function createLinuxAppLauncher(appSlug: string, iconsDir: string | null, home: string): void {
  const dataHome = xdgDataHome(process.env, home);
  const appsMenu = path.join(dataHome, 'applications');
  const hicolorDir = path.join(dataHome, 'icons', 'hicolor');
  const iconName = linuxAppLauncherName(appSlug, CORE_MAJOR);

  // Display name = the app manifest's `name` (falls back to the slug) and its
  // optional `description` (the entry's Comment; the generic one, in every
  // language, when absent), read from the placed template.
  const templateDir = tweakableKitAppTemplateDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  let displayName = appSlug;
  let description: string | undefined;
  const m: { name?: unknown; description?: unknown } = readCoreOwnedManifest(templateDir);
  if (typeof m.name === 'string' && m.name.trim()) displayName = m.name.trim();
  if (typeof m.description === 'string') description = m.description;

  // Clear any icon this name had from a previous install FIRST (a lingering
  // scalable SVG is preferred by desktops over a raster, so a re-install/update
  // would otherwise keep showing the old icon).
  try {
    for (const size of fs.readdirSync(hicolorDir, { withFileTypes: true })) {
      if (!size.isDirectory()) continue; // skip hicolor/icon-theme.cache (a FILE)
      for (const ext of ['png', 'svg'])
        fs.rmSync(path.join(hicolorDir, size.name, 'apps', `${iconName}.${ext}`), { force: true });
    }
  } catch {
    // no icons dir yet - nothing to clear
  }
  // Place the App's own icon (guarded - a payload may ship a .png and/or a
  // .svg; one with neither, like a new app, uses the template manifest's icon).
  // Sizes are unknown at this layer, so a raster goes in the 512 bucket like
  // the Kit's brand mark; a scalable SVG goes in scalable/.
  const shipped = (ext: 'svg' | 'png'): Uint8Array | null => {
    const fp = iconsDir ? path.join(iconsDir, `icon.${ext}`) : null;
    return fp && fs.existsSync(fp) ? fs.readFileSync(fp) : null;
  };
  let svgIcon = shipped('svg');
  let pngIcon = shipped('png');
  if (!svgIcon && !pngIcon) {
    const fallback = templateManifestIcon(templateDir);
    if (fallback?.kind === 'svg') svgIcon = fallback.bytes;
    else if (fallback?.kind === 'png') pngIcon = fallback.bytes;
  }
  if (svgIcon) {
    const d = path.join(hicolorDir, 'scalable', 'apps');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${iconName}.svg`), svgIcon);
  }
  if (pngIcon) {
    const d = path.join(hicolorDir, '512x512', 'apps');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${iconName}.png`), pngIcon);
  }

  // The launcher runs the CORE (this running exe = the installed core),
  // identity-bound to the app. %U lets the app be asked to open files later;
  // StartupWMClass ties the app window to this icon.
  const desktopFile = path.join(appsMenu, `${iconName}.desktop`);
  fs.mkdirSync(appsMenu, { recursive: true });
  // This Core's OTHER identity entries for the app (any name - an older naming
  // scheme): replaced by this one.
  const stale = planLinuxLauncherRemoval(
    readDesktopEntries(appsMenu).filter((e) => e.file !== desktopFile),
    appSlug,
    isThisCoreExe,
    (text) => isIdentityLauncherFor(text, appSlug),
  );
  for (const fp of stale.remove) {
    fs.rmSync(fp, { force: true });
    console.log(`[install-app] replaced the older launcher ${fp}`);
  }
  removeHicolorIcons(
    hicolorDir,
    stale.icons.filter((i) => i !== iconName),
  );
  const entry = setDesktopEntryMimeTypes(
    rewriteDesktopEntryBranding(
      buildLinuxDesktopEntry({
        coreExe: linuxCoreLauncher(),
        appSlug,
        displayName,
        description,
        iconName,
      }),
      { name: null, iconName: null, comment: null, nameSuffix: appMajorNameSuffixHere(appSlug) },
    ),
    // The file types it declares: the desktop suggests it for them.
    linuxDeclaredMimeTypes(appSlug, readLauncherBrandingSource(templateDir)),
  );
  fs.writeFileSync(desktopFile, entry, { mode: 0o755 });

  // Refresh the desktop DB + icon caches so the entry/icon appear without a
  // re-login. All best-effort.
  spawnSync('update-desktop-database', [appsMenu], { stdio: 'ignore' });
  spawnSync('gtk-update-icon-cache', ['-f', '-t', hicolorDir], { stdio: 'ignore' });
  spawnSync('kbuildsycoca6', [], { stdio: 'ignore' });
  console.log(`[install-app] Linux launcher -> ${desktopFile} (--app=${appSlug})`);
}

/**
 * The icon a placed template's manifest declares, with its sniffed kind, for a
 * launcher whose payload shipped none (a new app); null when it declares none
 * or it is neither a PNG nor an SVG.
 */
function templateManifestIcon(
  templateDir: string,
): { kind: LauncherIconKind; bytes: Uint8Array } | null {
  const bytes = readLauncherBrandingSource(templateDir).icon;
  const kind = bytes ? sniffLauncherIcon(bytes) : null;
  return bytes && kind ? { kind, bytes } : null;
}

/**
 * The app this assistant belongs to, for its titlebar chip + window title
 * (assistantAppIdentity): the APPLIED copy's manifest (dist = what runs), or
 * the app folder's before the first baseline reaches dist.
 */
export function readAssistantAppIdentity(): AssistantAppIdentity {
  let dir = session.distDir;
  let src = dir ? readLauncherBrandingSource(dir) : null;
  if (!dir || !src || (src.name === null && src.icon === null)) {
    dir = session.appDir;
    src = readLauncherBrandingSource(dir);
  }
  return assistantAppIdentity(src.name, src.icon, readAppTitlebarGlyph(dir));
}

/**
 * Where an app keeps its titlebar glyph, relative to the app folder - a fixed
 * path, read by the app's own titlebar too (its electron/main.cjs).
 */
export const APP_TITLEBAR_GLYPH = 'assets/titlebar-glyph.png';

/**
 * The app's titlebar glyph (the icon's inner shape alone, white on transparent,
 * drawn for an 18 px box), at a fixed path in the app folder. null when the
 * app has none, it is not a plain file, or it is over MAX_LAUNCHER_ICON_BYTES.
 * Read through resolveAppReadPath, so a planted symlink can't lead outside the
 * app folder.
 */
export function readAppTitlebarGlyph(dir: string): Uint8Array | null {
  try {
    const file = resolveAppReadPath(dir, APP_TITLEBAR_GLYPH);
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_LAUNCHER_ICON_BYTES ? fs.readFileSync(file) : null;
  } catch {
    return null;
  }
}

/**
 * Push the app's (possibly renamed / re-iconed) identity to the assistant
 * panel + its window title. Called beside syncAppLauncher: once dist holds the
 * approved version at launch, and after every successful apply.
 */
export function notifyAssistantAppIdentity(): void {
  try {
    const identity = readAssistantAppIdentity();
    if (session.assistantWin && !session.assistantWin.isDestroyed())
      session.assistantWin.setTitle(
        assistantWindowTitle(identity.name, ContextServer.createBasic()),
      );
    sendToAssistant('shell:app-identity', identity);
  } catch (err) {
    console.warn('[assistant] could not refresh the app identity (non-fatal):', err);
  }
}

/**
 * Keep this app's Start-menu entry showing the running copy's name, icon +
 * description (launcher-sync.ts; one entry per app, the last copy that applied
 * or opened wins). Called at launch - once the approved version is in dist -
 * and after every successful apply. Reads the APPLIED copy (dist, never the
 * pending work tree) against the app's original (template): a field the copy
 * changed follows it, an unchanged one keeps / gets back the installed
 * branding. Linux (`.desktop`), Windows (`.lnk`) and the macOS `~/Applications`
 * wrapper `.app`.
 * Best-effort: a failure is logged and never blocks a launch or an apply.
 */
export function syncAppLauncher(): void {
  try {
    if (process.platform === 'linux') syncLinuxAppLauncher();
    else if (process.platform === 'win32') syncWindowsAppLauncher();
    else if (process.platform === 'darwin') syncMacAppLauncher();
  } catch (err) {
    console.warn('[launcher] could not sync the Start-menu entry (non-fatal):', err);
  }
}

function syncLinuxAppLauncher(): void {
  const ctx = cloneContext();
  const appSlug = currentAppSegment();
  // A dev launch (no template / clone layout) has no installed launcher to keep
  // in step.
  if (!ctx || !appSlug || !isValidCloneSlug(appSlug) || !session.distDir) return;
  const dataHome = xdgDataHome(process.env, os.homedir());
  const appsMenu = path.join(dataHome, 'applications');
  const iconsDir = path.join(dataHome, 'icons', 'hicolor');
  // Only THIS Core's entries: another Kit major's entry carries the same
  // --app=<appSlug> but its own Core.
  // Compared as real paths (install.sh writes the unresolved data-root path;
  // execPath is resolved).
  let entries: string[];
  try {
    entries = fs
      .readdirSync(appsMenu)
      .filter((f) => f.endsWith('.desktop'))
      .map((f) => path.join(appsMenu, f))
      .filter((fp) => {
        try {
          const text = fs.readFileSync(fp, 'utf8');
          const program = desktopEntryProgram(text);
          return isIdentityLauncherFor(text, appSlug) && program !== null && isThisCoreExe(program);
        } catch {
          return false;
        }
      });
  } catch {
    return; // no applications dir -> no launcher
  }
  if (entries.length === 0) return;

  const copy = readLauncherBrandingSource(session.distDir);
  const original = readLauncherBrandingSource(ctx.templateDir);
  const plan = planLauncherBranding({
    copyName: copy.name,
    originalName: original.name,
    copyDescription: copy.description,
    originalDescription: original.description,
    copyIcon: copy.icon,
    originalIcon: original.icon,
  });
  // The same app on another Kit major has its own entry: tell them apart by the
  // app's version major.
  const nameSuffix = appMajorNameSuffixHere(appSlug);
  // The file types + link schemes the copy declares: its visible entry lists
  // their MIME types.
  const mimeTypes = linuxDeclaredMimeTypes(appSlug, copy);
  // The Kit's starter app has a hidden window entry (install.sh) beside its
  // brand-iconed menu entry.
  const hasWindowEntry = entries.some((fp) => {
    try {
      return isWindowEntryFor(fs.readFileSync(fp, 'utf8'), appSlug);
    } catch {
      return false;
    }
  });
  let changed = false;
  let iconName: string | null = null;
  if (plan.icon) {
    iconName = customLauncherIconName(appSlug, plan.icon.bytes);
    const dst =
      plan.icon.kind === 'svg'
        ? path.join(iconsDir, 'scalable', 'apps', `${iconName}.svg`)
        : path.join(iconsDir, '512x512', 'apps', `${iconName}.png`);
    if (!fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, plan.icon.bytes);
      changed = true;
    }
  }
  for (const fp of entries) {
    const before = fs.readFileSync(fp, 'utf8');
    // The branding, + the window class the app process will use (its manifest
    // name) on the entry that claims the app's window, so GNOME's Dock shows
    // the right icon for it.
    const after = syncedDesktopEntry(before, {
      appSlug,
      plan,
      iconName,
      nameSuffix,
      appName: copy.name,
      hasWindowEntry,
      // The core's own windows carry the core's app name as their class (only
      // the APP process calls setName).
      coreWmClass: app.getName(),
      mimeTypes,
    });
    if (after === before) continue;
    // Write beside + rename, so the desktop never reads a half-written entry;
    // keep the file's mode.
    writeFileAtomic(fp, after, fs.statSync(fp).mode & 0o777);
    changed = true;
    console.log(
      `[launcher] ${path.basename(fp)}: name ${plan.name ? 'from this copy' : 'as installed'}, ` +
        `description ${plan.comment ? 'from this copy' : 'as installed'}, ` +
        `icon ${iconName ?? 'as installed'}, ${copy.fileExtensions.length} declared file extension(s), ` +
        `${copy.urlSchemes.length} link scheme(s)`,
    );
  }
  // Drop this app's customized icons that no entry shows any more (an earlier
  // icon, or all of them once the copy is back to the original icon) - never
  // one another entry still uses: the same app on another Kit major has its own
  // entry, whose custom icon carries the same `tweakable-custom-<appSlug>-`
  // prefix.
  const inUse = new Set(
    readDesktopEntries(appsMenu).flatMap((e) =>
      [desktopEntryKey(e.text, 'Icon'), desktopEntryKey(e.text, DESKTOP_ORIGINAL_ICON_KEY)].filter(
        (v): v is string => !!v,
      ),
    ),
  );
  try {
    for (const size of fs.readdirSync(iconsDir, { withFileTypes: true })) {
      if (!size.isDirectory()) continue;
      const dir = path.join(iconsDir, size.name, 'apps');
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of names) {
        const name = f.replace(/\.(png|svg)$/, '');
        if (isCustomLauncherIconFile(f, appSlug) && name !== iconName && !inUse.has(name)) {
          fs.rmSync(path.join(dir, f), { force: true });
          changed = true;
        }
      }
    }
  } catch {
    // no icons dir yet
  }
  if (changed) refreshLinuxDesktopCaches(appsMenu, iconsDir);
}

/**
 * Windows: the peer of syncLinuxAppLauncher for the `.lnk` shortcuts
 * (launcher-sync.ts "Windows"). The identity-bound shortcuts of this app ON
 * THIS CORE - the Start-menu one and, for the Kit's starter, the Desktop one -
 * follow the running copy's name (the file name), description and icon (an
 * `.ico` built from the copy's PNG). The installed values are recorded in
 * `launcher-original.json` beside the template (outside the agent's cage) the
 * first time they change, and the file is dropped once everything is back to
 * them.
 * Every write goes through Electron's IShellLink wrapper, re-passing the
 * target, args + working dir as read.
 */
function syncWindowsAppLauncher(): void {
  const ctx = cloneContext();
  const appSlug = currentAppSegment();
  // A dev launch (no template / clone layout) has no installed shortcut to keep
  // in step.
  if (!ctx || !appSlug || !isValidCloneSlug(appSlug) || !session.distDir) return;
  const folders: Record<WindowsShortcutFolder, string> = {
    startMenu: path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    desktop: app.getPath('desktop'),
  };
  const found: { folder: WindowsShortcutFolder; file: string; link: Electron.ShortcutDetails }[] =
    [];
  for (const folder of Object.keys(folders) as WindowsShortcutFolder[]) {
    let names: string[];
    try {
      names = fs.readdirSync(folders[folder]).filter((f) => f.toLowerCase().endsWith('.lnk'));
    } catch {
      continue; // no such folder
    }
    for (const f of names) {
      const file = path.join(folders[folder], f);
      let link: Electron.ShortcutDetails;
      try {
        link = shell.readShortcutLink(file);
      } catch {
        continue; // not a readable shortcut
      }
      if (!isIdentityShortcutFor(link, process.execPath, appSlug)) continue;
      // One shortcut per app per folder is what the installers make; a second
      // one is left alone.
      if (found.some((x) => x.folder === folder)) continue;
      found.push({ folder, file, link });
    }
  }
  if (found.length === 0) {
    // No shortcut to mirror: the "Open with" entry shows the running copy's
    // name.
    const declared = readLauncherBrandingSource(session.distDir);
    registerWindowsOpenWithBestEffort(
      appSlug,
      windowsOpenWithDisplay(appSlug, session.distDir),
      declared.fileExtensions,
      declared.urlSchemes,
    );
    return;
  }

  const copy = readLauncherBrandingSource(session.distDir);
  const original = readLauncherBrandingSource(ctx.templateDir);
  const plan = planLauncherBranding({
    copyName: copy.name,
    originalName: original.name,
    copyDescription: copy.description,
    originalDescription: original.description,
    copyIcon: copy.icon,
    originalIcon: original.icon,
  });
  const appMajorDir = path.dirname(ctx.templateDir);
  let customIcon: string | null = null;
  if (plan.icon?.kind === 'png') {
    customIcon = path.join(appMajorDir, `${customLauncherIconName(appSlug, plan.icon.bytes)}.ico`);
    if (!fs.existsSync(customIcon)) {
      const ico = pngToIco(plan.icon.bytes);
      if (ico) {
        writeFileAtomic(customIcon, ico);
      } else {
        customIcon = null;
      }
    }
  } else if (plan.icon) {
    console.log(
      '[launcher] an SVG app icon cannot become a Windows .ico - the shortcut keeps its icon',
    );
  }

  const recordFile = path.join(appMajorDir, WINDOWS_SHORTCUT_RECORD_FILE);
  let recordText: string | null = null;
  try {
    recordText = fs.readFileSync(recordFile, 'utf8');
  } catch {
    // nothing recorded yet
  }
  const record = parseWindowsShortcutRecord(recordText);
  const nextRecord: WindowsShortcutRecord = { ...record };
  const finalNames: Partial<Record<WindowsShortcutFolder, string>> = {};
  const finalIcons: Partial<Record<WindowsShortcutFolder, string>> = {};
  // The same app on another Kit major has its own shortcut: tell them apart by
  // the app's version major. Only THIS Core's shortcut is suffixed here - the
  // other major's catches up at its own next launch.
  const nameSuffix = appMajorNameSuffixHere(appSlug);
  for (const { folder, file, link } of found) {
    const current = {
      name: path.basename(file, path.extname(file)),
      description: link.description ?? '',
      icon: link.icon ?? '',
      iconIndex: link.iconIndex ?? 0,
    };
    const r = planWindowsShortcut({
      current,
      recorded: record[folder] ?? null,
      plan,
      customIcon,
      nameSuffix,
    });
    let lnk = file;
    if (r.next.name !== current.name) {
      // Never overwrite another shortcut: take `<name> (2)`, ... when the name
      // is taken (this very file - incl. a case-only rename - counts as free,
      // so an already-suffixed name stays stable).
      const dir = path.dirname(file);
      const base = pickShortcutBaseName(r.next.name, (b) => {
        const fp = path.join(dir, `${b}.lnk`);
        return !fs.existsSync(fp) || fp.toLowerCase() === file.toLowerCase();
      });
      const dst = base === null ? file : path.join(dir, `${base}.lnk`);
      if (dst !== file) {
        fs.renameSync(file, dst);
        lnk = dst;
      }
    }
    if (
      r.next.description !== current.description ||
      r.next.icon !== current.icon ||
      r.next.iconIndex !== current.iconIndex
    ) {
      shell.writeShortcutLink(lnk, 'update', {
        ...link, // target, args, working dir, AppUserModelID: exactly as read
        description: r.next.description,
        icon: r.next.icon,
        iconIndex: r.next.iconIndex,
      });
    }
    finalNames[folder] = path.basename(lnk, path.extname(lnk));
    // A shortcut with no icon of its own shows its target's - the Core exe.
    finalIcons[folder] = `${r.next.icon || process.execPath},${r.next.icon ? r.next.iconIndex : 0}`;
    if (r.record) nextRecord[folder] = r.record;
    else delete nextRecord[folder];
    if (lnk !== file || JSON.stringify(r.next) !== JSON.stringify(current)) {
      console.log(
        `[launcher] ${path.basename(lnk)}: name ${plan.name ? 'from this copy' : 'as installed'}` +
          `${nameSuffix ? ` + "${nameSuffix}"` : ''}, ` +
          `description ${plan.comment ? 'from this copy' : 'as installed'}, ` +
          `icon ${customIcon && r.next.icon === customIcon ? 'from this copy' : 'as installed'}`,
      );
    }
  }
  if (Object.keys(nextRecord).length === 0) {
    fs.rmSync(recordFile, { force: true });
  } else if (JSON.stringify(nextRecord) !== JSON.stringify(record)) {
    fs.writeFileSync(recordFile, `${JSON.stringify(nextRecord, null, 2)}\n`);
  }
  // The Kit starter's shortcuts belong to the Kit's NSIS install, whose
  // uninstaller + upgrade find them by the registry ShortcutName: keep it
  // naming the shortcut as it is now, or a renamed one is orphaned on
  // uninstall.
  const shortcutName = finalNames.startMenu ?? finalNames.desktop;
  if (appSlug === BUNDLED_APP_SLUG && app.isPackaged && shortcutName) {
    syncKitShortcutName(shortcutName);
  }
  // The "Open with" entry shows what the Start menu shows.
  if (shortcutName) {
    registerWindowsOpenWithBestEffort(
      appSlug,
      { name: shortcutName, icon: (finalIcons.startMenu ?? finalIcons.desktop) as string },
      copy.fileExtensions,
      copy.urlSchemes,
    );
  }
  // Drop this app's customized .ico files that no shortcut shows any more.
  try {
    for (const f of fs.readdirSync(appMajorDir)) {
      const fp = path.join(appMajorDir, f);
      if (f.endsWith('.ico') && isCustomLauncherIconFile(f, appSlug) && fp !== customIcon) {
        fs.rmSync(fp, { force: true });
      }
    }
  } catch {
    // best-effort cleanup
  }
}

/**
 * Point this Kit major's NSIS install record (HKCU\Software\<guid>,
 * kitInstallGuid) at the shortcut's current name. Only an EXISTING value is
 * updated (a Core not installed by the NSIS Kit installer has none, and nothing
 * is created for it). reg.exe gets its arguments as an array - no shell - and
 * the name is already a safe file name (windowsShortcutFileName). Best-effort:
 * a failure is logged by the caller's catch.
 */
function syncKitShortcutName(name: string): void {
  const key = `HKCU\\Software\\${kitInstallGuid(KIT_SLUG, CORE_MAJOR)}`;
  const q = spawnSync('reg', ['query', key, '/v', 'ShortcutName'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const current = q.status === 0 ? parseRegShortcutName(q.stdout) : null;
  if (current === null || current === name) return;
  const w = spawnSync('reg', ['add', key, '/v', 'ShortcutName', '/t', 'REG_SZ', '/d', name, '/f'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (w.status === 0) console.log(`[launcher] Kit install record: ShortcutName -> ${name}`);
  else
    console.warn(
      `[launcher] could not update the Kit install record's ShortcutName (exit ${w.status})`,
    );
}

/**
 * A multi-size `.ico` from an app's PNG icon (Electron's image decoder does the
 * resizing): 16 to 256 px, never upscaled past the source beyond the small
 * sizes the shell always needs. Null when the PNG does not decode.
 */
function pngToIco(png: Uint8Array): Buffer | null {
  const img = nativeImage.createFromBuffer(Buffer.from(png));
  if (img.isEmpty()) return null;
  const src = pngSize(png);
  const largest = Math.max(48, Math.min(src?.width ?? 256, src?.height ?? 256));
  const sizes = [16, 24, 32, 48, 64, 128, 256].filter((s) => s <= largest);
  return buildIco(sizes.map((s) => img.resize({ width: s, height: s, quality: 'best' }).toPNG()));
}

/**
 * Tell the desktop the menu / icons changed, without blocking the launch or the
 * apply: each tool is optional and detached, and a missing one is ignored (KDE
 * rebuilds its menu from kbuildsycoca6, GTK desktops from the desktop
 * database + icon cache).
 */
function refreshLinuxDesktopCaches(appsMenu: string, iconsDir: string): void {
  const tools: [string, string[]][] = [
    ['update-desktop-database', [appsMenu]],
    ['gtk-update-icon-cache', ['-f', '-t', iconsDir]],
    ['kbuildsycoca6', []],
  ];
  for (const [cmd, args] of tools) {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    } catch {
      // tool not installed - fine
    }
  }
}

/**
 * The stable Launch-Services bundle id for an installed App's wrapper launcher
 * (per app+major, so different apps and different core majors never collide in
 * Launch Services). Slug + kit slug are lowercase path-safe segments; hyphens
 * are valid in a bundle id.
 */
function macLauncherBundleId(appSlug: string): string {
  return `com.tweakable.app.${KIT_SLUG}.${appSlug}.m${CORE_MAJOR}`;
}

export async function prepareMacAppBundle(): Promise<MacAppBundle | null> {
  try {
    const appSlug = currentAppSegment();
    if (!appSlug || !isValidCloneSlug(appSlug) || !session.distDir) return null;
    const wrapper = findOwnMacLaunchers(appSlug)[0] ?? ensureMacStarterLauncher(appSlug);
    if (!wrapper) return null;
    const keys = parseMacLauncherPlist(
      fs.readFileSync(path.join(wrapper, 'Contents', 'Info.plist'), 'utf8'),
    );
    if (!keys.CFBundleIdentifier) return null;
    // No manifest: the wrapper's name.
    const manifest: { name?: unknown; shortName?: unknown } = readAppManifestSafe(session.distDir);
    const fallback = keys.CFBundleName || path.basename(wrapper, '.app');
    const name =
      typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : fallback;
    const icon = keys.CFBundleIconFile || MAC_INSTALLED_ICON_FILE;
    const iconFile = path.join(
      wrapper,
      'Contents',
      'Resources',
      icon.endsWith('.icns') ? icon : `${icon}.icns`,
    );
    return await ensureMacAppBundle({
      wrapper,
      kitExe: process.execPath,
      appSlug,
      name,
      menuName: macAppMenuName(manifest, name),
      bundleId: `${keys.CFBundleIdentifier}.run`,
      iconFile: fs.existsSync(iconFile) ? iconFile : null,
      log: (m) => logShell('info', 'app', m),
    });
  } catch (err) {
    logShell(
      'warn',
      'app',
      `[app-bundle] could not prepare the app bundle (non-fatal): ${errorText(err)}`,
    );
    return null;
  }
}

/**
 * Write the Kit starter's `~/Applications` wrapper once (see
 * macStarterLauncherMarker). Returns the new wrapper, or undefined (not the
 * packaged starter, already written once, or no free name).
 */
function ensureMacStarterLauncher(appSlug: string): string | undefined {
  if (appSlug !== BUNDLED_APP_SLUG || !app.isPackaged) return undefined;
  const marker = macStarterLauncherMarker();
  if (fs.existsSync(marker)) return undefined;
  createMacAppLauncher(appSlug, null, os.homedir());
  fs.writeFileSync(marker, `${new Date().toISOString()}\n`);
  return findOwnMacLaunchers(appSlug)[0];
}

/**
 * macOS: the launcher sync for the `~/Applications/<App name>.app` wrapper the
 * --install-app receiver writes (createMacAppLauncher) - the peer of
 * syncWindowsAppLauncher. Only such wrappers are touched, never the Kit `.app`
 * in /Applications (the starter's own launcher): rewriting a signed bundle's
 * Info.plist / icon breaks its code signature.
 * The wrapper is ours and unsigned, so the sync rewrites its Info.plist (name +
 * CFBundleIconFile, the installed values recorded there as extra keys), adds a
 * content-hashed custom `.icns` BESIDE the installed `icon.icns`, renames the
 * bundle folder to follow the name (never over another bundle - the
 * pickShortcutBaseName rule), and asks Launch Services to re-read it. The
 * launch script is never touched.
 */
function syncMacAppLauncher(): void {
  const ctx = cloneContext();
  const appSlug = currentAppSegment();
  // A dev launch (no template / clone layout) has no installed wrapper to keep
  // in step.
  if (!ctx || !appSlug || !isValidCloneSlug(appSlug) || !session.distDir) return;
  // One wrapper per app is what the receiver keeps; a second one (hand-made) is
  // left alone.
  const bundle = findOwnMacLaunchers(appSlug)[0] ?? ensureMacStarterLauncher(appSlug);
  if (!bundle) return;
  const appsDir = path.dirname(bundle);
  const plistFile = path.join(bundle, 'Contents', 'Info.plist');
  const plistText = fs.readFileSync(plistFile, 'utf8');
  const keys = parseMacLauncherPlist(plistText);
  if (!keys.CFBundleIdentifier) return; // not the plist the receiver writes - leave it alone
  const current = {
    name: keys.CFBundleName || path.basename(bundle, '.app'),
    iconFile: keys.CFBundleIconFile || MAC_INSTALLED_ICON_FILE,
  };

  const copy = readLauncherBrandingSource(session.distDir);
  const original = readLauncherBrandingSource(ctx.templateDir);
  const plan = planLauncherBranding({
    copyName: copy.name,
    originalName: original.name,
    copyIcon: copy.icon,
    originalIcon: original.icon,
  });
  const resourcesDir = path.join(bundle, 'Contents', 'Resources');
  const iconsRefreshed = refreshMacLauncherIcons(resourcesDir, appSlug, ctx.templateDir);
  let customIconFile: string | null = null;
  if (plan.icon?.kind === 'png') {
    const base = customLauncherIconName(appSlug, plan.icon.bytes);
    const icns = path.join(resourcesDir, `${base}.icns`);
    fs.mkdirSync(resourcesDir, { recursive: true });
    if (fs.existsSync(icns) || buildMacIcns(plan.icon.bytes, icns)) customIconFile = base;
    else
      console.warn('[launcher] could not build the custom mac icon - the wrapper keeps its icon');
  } else if (plan.icon) {
    console.log('[launcher] an SVG app icon cannot become an .icns - the wrapper keeps its icon');
  }
  const r = planMacLauncher({
    current,
    recorded: macLauncherRecord(keys),
    plan,
    customIconFile,
    nameSuffix: appMajorNameSuffixHere(appSlug),
  });

  const nextPlist = buildMacLauncherPlist({
    appSlug,
    displayName: r.next.name,
    bundleId: keys.CFBundleIdentifier,
    iconFile: r.next.iconFile,
    original: r.record,
    // The file types + link schemes the copy declares: Launch Services
    // suggests the wrapper for them.
    fileExtensions: copy.fileExtensions,
    urlSchemes: copy.urlSchemes,
  });
  let changed = iconsRefreshed;
  if (nextPlist !== plistText) {
    writeFileAtomic(plistFile, nextPlist);
    changed = true;
  }
  // Drop this app's custom .icns files the wrapper does not show.
  try {
    for (const f of fs.readdirSync(resourcesDir)) {
      if (
        f.endsWith('.icns') &&
        isCustomLauncherIconFile(f, appSlug) &&
        f !== `${r.next.iconFile}.icns`
      ) {
        fs.rmSync(path.join(resourcesDir, f), { force: true });
        changed = true;
      }
    }
  } catch {
    // best-effort cleanup
  }

  // The bundle folder follows the name. Never over another bundle: take `<name>
  // (2)`, ... when the name is taken (this very bundle - incl. a case-only
  // rename on a case-insensitive volume - counts as free, so an
  // already-suffixed name stays stable); nothing free keeps the current folder.
  let finalBundle = bundle;
  const wanted = macLauncherAppName(r.next.name, appSlug);
  if (wanted !== path.basename(bundle, '.app')) {
    const base = pickShortcutBaseName(wanted, (b) => {
      const fp = path.join(appsDir, `${b}.app`);
      return fp.toLowerCase() === bundle.toLowerCase() || !macBundleAt(fp).exists;
    });
    const dst = base === null ? bundle : path.join(appsDir, `${base}.app`);
    if (dst !== bundle) {
      fs.renameSync(bundle, dst);
      finalBundle = dst;
    }
  }
  if (!changed && finalBundle === bundle) return;

  // Finder + Launch Services cache a bundle's name + icon: bump its mtime and
  // re-register it (and forget the old path after a rename), so Spotlight /
  // Launchpad / Finder show the new ones without a re-login.
  const now = new Date();
  fs.utimesSync(finalBundle, now, now);
  const lsregister =
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  if (finalBundle !== bundle)
    spawnSync(lsregister, ['-u', bundle], { stdio: 'ignore', timeout: 10_000 });
  spawnSync(lsregister, ['-f', finalBundle], { stdio: 'ignore', timeout: 10_000 });
  console.log(
    `[launcher] ${path.basename(finalBundle)}: name ${plan.name ? 'from this copy' : 'as installed'}, ` +
      `icon ${customIconFile && r.next.iconFile === customIconFile ? 'from this copy' : 'as installed'}, ` +
      `${copy.fileExtensions.length} declared file extension(s), ${copy.urlSchemes.length} link scheme(s)`,
  );
}

/**
 * Build an `.icns` at `outFile` from PNG bytes with the macOS-native sips +
 * iconutil (the same tooling build-core.mjs uses for the Kit icon), in a
 * private temp dir; the result lands via a same-dir rename, so a failure never
 * leaves a half-written icon. sips reads a COPY of the bytes (never an app
 * path), first laid out on Apple's icon grid (macIconGridPng), so the icon
 * sits at the size of its Dock / Finder neighbours. Returns false on any
 * failure (missing tool, unreadable image) - callers treat the icon as
 * best-effort.
 */
function buildMacIcns(png: Uint8Array, outFile: string): boolean {
  let work: string | null = null;
  try {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-icon-'));
    const src = path.join(work, 'source.png');
    fs.writeFileSync(src, macIconGridPng(png));
    const iconset = path.join(work, 'icon.iconset');
    fs.mkdirSync(iconset);
    // The sizes an .icns wants; sips downscales the source PNG into each. @2x
    // share the pixel size of the next bucket up (macOS icon convention).
    const specs: Array<{ px: number; name: string }> = [
      { px: 16, name: 'icon_16x16.png' },
      { px: 32, name: 'icon_16x16@2x.png' },
      { px: 32, name: 'icon_32x32.png' },
      { px: 64, name: 'icon_32x32@2x.png' },
      { px: 128, name: 'icon_128x128.png' },
      { px: 256, name: 'icon_128x128@2x.png' },
      { px: 256, name: 'icon_256x256.png' },
      { px: 512, name: 'icon_256x256@2x.png' },
      { px: 512, name: 'icon_512x512.png' },
      { px: 1024, name: 'icon_512x512@2x.png' },
    ];
    for (const sz of specs) {
      const r = spawnSync(
        'sips',
        ['-z', String(sz.px), String(sz.px), src, '--out', path.join(iconset, sz.name)],
        { stdio: 'ignore', timeout: 30_000 },
      );
      if (r.status !== 0) return false;
    }
    const icns = path.join(work, 'icon.icns');
    const r = spawnSync('iconutil', ['-c', 'icns', iconset, '-o', icns], {
      stdio: 'ignore',
      timeout: 30_000,
    });
    if (r.status !== 0 || !fs.existsSync(icns)) return false;
    copyFileAtomic(icns, outFile);
    return true;
  } catch {
    return false;
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * PNG bytes laid out on Apple's icon grid (mac-icon-grid.ts); the bytes as
 * they are when they cannot be (not an image nativeImage reads, nothing
 * visible).
 */
function macIconGridPng(png: Uint8Array): Uint8Array {
  const img = nativeImage.createFromBuffer(Buffer.from(png));
  if (img.isEmpty()) return png;
  const { width, height } = img.getSize();
  const grid = layOutOnMacIconGrid(img.toBitmap(), width, height);
  if (!grid) return png;
  return nativeImage.createFromBitmap(grid.bitmap, { width: grid.size, height: grid.size }).toPNG();
}

/**
 * The file in a wrapper's Contents/Resources saying its `.icns` files are laid
 * out on Apple's icon grid (macIconGridPng). A wrapper without it (written by
 * a core before 1.0.455, its icons at the source's own margin) gets its icons
 * rebuilt once by the launcher sync (refreshMacLauncherIcons).
 */
const MAC_ICON_GRID_STAMP = '.tweakable-icon-grid';

/**
 * Rebuild, once, the `.icns` files of a wrapper written before
 * MAC_ICON_GRID_STAMP: the installed icon from the template's PNG (the
 * receiver's fallback source - createMacAppLauncher), and this app's custom
 * icons are dropped, so the sync builds them again from the copy's PNG.
 * Returns whether anything changed (the caller then re-registers the bundle).
 * Best-effort: a failure leaves the stamp unwritten, so the next launch tries
 * again.
 */
function refreshMacLauncherIcons(
  resourcesDir: string,
  appSlug: string,
  templateDir: string,
): boolean {
  const stamp = path.join(resourcesDir, MAC_ICON_GRID_STAMP);
  if (fs.existsSync(stamp)) return false;
  try {
    const installed = path.join(resourcesDir, `${MAC_INSTALLED_ICON_FILE}.icns`);
    const png = templateManifestIcon(templateDir);
    if (fs.existsSync(installed) && png?.kind === 'png' && !buildMacIcns(png.bytes, installed)) {
      return false;
    }
    for (const f of fs.readdirSync(resourcesDir)) {
      if (f.endsWith('.icns') && isCustomLauncherIconFile(f, appSlug)) {
        fs.rmSync(path.join(resourcesDir, f), { force: true });
      }
    }
    fs.writeFileSync(stamp, '');
    return true;
  } catch {
    return false;
  }
}

/**
 * macOS: create a wrapper `.app` launcher in ~/Applications for a freshly
 * installed App, identity-bound to `--app=<appSlug>` (the peer of
 * createWindowsAppShortcut / createLinuxAppLauncher). macOS has no `.desktop` /
 * `.lnk` convention; the native equivalent is a small `.app` whose
 * Contents/MacOS/launch script `exec`s the CORE (this running exe) with
 * `--app=<appSlug>`, giving the app a Spotlight/Launchpad/Dock presence and its
 * own icon. Written locally (no quarantine attribute), so Gatekeeper raises no
 * prompt. The uninstaller (removeMacLaunchersForAppSlug) finds it by scanning
 * the launch script for the `--app=<appSlug>` token, naming-independent.
 * Best-effort throughout: a missing tool (sips/iconutil) or icon just drops the
 * icon.
 */
function createMacAppLauncher(appSlug: string, iconsDir: string | null, home: string): void {
  const templateDir = tweakableKitAppTemplateDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  // Display name = the app manifest's `name` (falls back to the slug), read
  // from the placed template.
  let displayName = appSlug;
  const m: { name?: unknown } = readCoreOwnedManifest(templateDir);
  if (typeof m.name === 'string' && m.name.trim()) displayName = m.name.trim();

  const appsDir = path.join(home, 'Applications');
  // The same app on another Kit major has its own wrapper: the name carries the
  // app's version major (appMajorNameSuffix: "My app 2").
  const nameSuffix = appMajorNameSuffixHere(appSlug);
  const shownName = macLauncherNameWithSuffix(displayName, nameSuffix);
  // Never replace ANOTHER bundle of the same name - another app's wrapper, or a
  // real app the user keeps in ~/Applications (the rmSync below would delete
  // it): take the first free `<name>`, `<name> (2)`, ... where THIS app's own
  // wrapper on this Core counts as free (a re-import rewrites it in place). The
  // Windows receiver's rule (pickShortcutBaseName).
  const baseName = pickMacLauncherBaseName(
    macLauncherAppName(shownName, appSlug),
    appSlug,
    (base) => macBundleAt(path.join(appsDir, `${base}.app`)),
    isThisCoreExe,
  );
  if (baseName === null) {
    console.warn(
      `[install-app] no free ~/Applications name for "${displayName}" - no macOS launcher`,
    );
    return;
  }
  const appBundle = path.join(appsDir, `${baseName}.app`);
  // One wrapper per app: drop this app's other ones (provably its own - they
  // run this Core with `--app=<appSlug>`), since the launcher sync may have
  // renamed one to a copy's name, where a re-import naming it after the
  // template would otherwise leave it beside the new one. The sync re-applies
  // the running copy's branding at its next launch.
  for (const own of findOwnMacLaunchers(appSlug, appsDir)) {
    if (own !== appBundle) fs.rmSync(own, { recursive: true, force: true });
  }
  // Only ever nothing or THIS app's own previous wrapper here: empty it, so a
  // stale launch script or icon cannot linger (the identity-bound launch script
  // makes the re-created wrapper equivalent anyway) - all but the app bundle a
  // running copy executes from.
  clearMacWrapperKeepingAppBundle(appBundle);
  const macosDir = path.join(appBundle, 'Contents', 'MacOS');
  const resourcesDir = path.join(appBundle, 'Contents', 'Resources');
  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  // The launcher sync takes a wrapper with no record as showing the installed
  // values, so a suffixed name would become the "installed" name: record the
  // installed values WITHOUT the suffix (dropping it later restores the plain
  // name).
  fs.writeFileSync(
    path.join(appBundle, 'Contents', 'Info.plist'),
    buildMacLauncherPlist({
      appSlug,
      displayName: shownName,
      bundleId: macLauncherBundleId(appSlug),
      original: nameSuffix ? { name: displayName, iconFile: MAC_INSTALLED_ICON_FILE } : null,
      fileExtensions: readLauncherBrandingSource(templateDir).fileExtensions,
      urlSchemes: readLauncherBrandingSource(templateDir).urlSchemes,
    }),
  );
  const launchScript = path.join(macosDir, 'launch');
  fs.writeFileSync(launchScript, buildMacLauncherScript({ coreExe: process.execPath, appSlug }), {
    mode: 0o755,
  });

  // Generate Contents/Resources/icon.icns from the payload's PNG, else (a new
  // app) the template manifest's PNG. A missing PNG or a tool failure just
  // leaves no icns (the wrapper then shows the generic app icon) - never fatal.
  const pngSrc = iconsDir ? path.join(iconsDir, 'icon.png') : null;
  const fallback = templateManifestIcon(templateDir);
  const png =
    pngSrc && fs.existsSync(pngSrc)
      ? fs.readFileSync(pngSrc)
      : fallback?.kind === 'png'
        ? fallback.bytes
        : null;
  if (png) {
    if (!buildMacIcns(png, path.join(resourcesDir, `${MAC_INSTALLED_ICON_FILE}.icns`))) {
      console.warn('[install-app] could not build the mac launcher icon (non-fatal)');
    }
  }
  // Its icons are laid out on Apple's icon grid: nothing for the launcher sync
  // to refresh (refreshMacLauncherIcons).
  fs.writeFileSync(path.join(resourcesDir, MAC_ICON_GRID_STAMP), '');

  // Nudge Launch Services to notice the new bundle (so it appears in
  // Spotlight/Launchpad without a re-login).
  spawnSync(
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    ['-f', appBundle],
    { stdio: 'ignore' },
  );
  console.log(`[install-app] macOS launcher -> ${appBundle} (--app=${appSlug})`);
}

/**
 * The receiver's place-and-wire step, SHARED by an import (runInstallAppFlow,
 * fed from a verified payload) and "New app" (createNewApp, fed from an
 * installed app's template), so the two can never drift: place the template
 * + the first copy (placeApp), record the app's licensing marker core-owned,
 *   let a personal app inherit the
 * Kit-license acceptance, and write the OS launchers (Start-menu shortcut /
 * `.desktop` / `~/Applications` wrapper, each also the "Open with" entry).
 * Throws on a placement failure; a launcher failure is logged and never fails
 * the placement.
 */
interface PlaceAndWireInputs {
  appSlug: string;
  /**
   * The app source tree that becomes the template: a payload's `app/`, or an
   * installed app's `template/`.
   */
  sourceAppDir: string;
  /**
   * The LICENSE to place core-owned, or null (a personal app never replaces the
   * Kit's license).
   */
  licenseSrcPath: string | null;
  /**
   * A payload's `.tweakable/install/icons/`, or null: the launchers then use
   * the template manifest's icon.
   */
  iconsDir: string | null;
  /**
   * The app's licensing major + its signed marker record (null clears any
   * record).
   */
  marker: { major: number; record: AppMarkerRecord | null };
  /**
   * Fields written into the placed template's tweakable.json
   * (PlaceAppInputs.templateManifestPatch).
   */
  templateManifestPatch?: Record<string, unknown>;
  /**
   * A personal `local-*` app: it inherits the Kit-license acceptance instead of
   * prompting again.
   */
  personal: boolean;
  /**
   * Re-seed the template even at the same version
   * (PlaceAppInputs.refreshTemplate: a Replace).
   */
  refreshTemplate?: boolean;
}

export function placeAndWireApp(inp: PlaceAndWireInputs): PlaceAppResult {
  const home = os.homedir();
  const { appSlug } = inp;
  const kitTweakDir = path.join(
    tweakableKitRoot(KIT_SLUG, process.platform, process.env, home),
    '.tweakable',
  );
  const kitLicensePath = path.join(kitTweakDir, 'LICENSE');
  const res = placeApp({
    sourceAppDir: inp.sourceAppDir,
    licenseSrcPath: inp.licenseSrcPath,
    templateDir: tweakableKitAppTemplateDir(
      KIT_SLUG,
      appSlug,
      CORE_MAJOR,
      process.platform,
      process.env,
      home,
    ),
    userAppsRoot: tweakableKitUserAppsRoot(
      KIT_SLUG,
      appSlug,
      CORE_MAJOR,
      process.platform,
      process.env,
      home,
    ),
    licenseDestPath: kitLicensePath,
    initialCloneName: 'main',
    stagingSuffix: process.pid,
    templateManifestPatch: inp.templateManifestPatch,
    refreshTemplate: inp.refreshTemplate,
    log: (m) => console.log(m),
  });

  // The app's SIGNED licensing marker, CORE-OWNED: the `.tweakable/` dir is
  // outside the agent's cage, and the gate re-verifies the record every launch.
  writeAppMarker(kitTweakDir, appSlug, inp.marker.major, inp.marker.record);

  // A personal app INHERITS the user's existing Kit-license acceptance instead
  // of re-prompting: the license is kit-level and already accepted when the Kit
  // was installed, so a new app under the same, unchanged text should be
  // silent. Seed the personal appId's acceptance with the current kit-license
  // hash - but ONLY if that exact text was already accepted by some app
  // (otherwise the gate still prompts, showing the user's OWN kit license).
  if (inp.personal) {
    try {
      const kitLicenseText = fs.readFileSync(kitLicensePath, 'utf8');
      const storePath = licenseAcceptedStorePath(kitTweakDir);
      if (isLicenseTextAcceptedByAny(storePath, kitLicenseText)) {
        writeLicenseAccepted(storePath, appSlug, kitLicenseText);
        console.log(
          `[install-app] personal app "${appSlug}" inherits the existing Kit-license acceptance (no re-prompt).`,
        );
      }
    } catch (err) {
      console.warn('[install-app] could not seed the personal app license acceptance:', err);
    }
  }

  if (process.platform === 'win32') {
    try {
      createWindowsAppShortcut(appSlug, inp.iconsDir, home);
    } catch (err) {
      console.warn('[install-app] could not create the Start-menu shortcut (non-fatal):', err);
    }
  } else if (process.platform === 'linux') {
    try {
      createLinuxAppLauncher(appSlug, inp.iconsDir, home);
    } catch (err) {
      console.warn('[install-app] could not create the Linux launcher (non-fatal):', err);
    }
  } else if (process.platform === 'darwin') {
    try {
      createMacAppLauncher(appSlug, inp.iconsDir, home);
    } catch (err) {
      console.warn('[install-app] could not create the macOS launcher (non-fatal):', err);
    }
  }
  return res;
}
