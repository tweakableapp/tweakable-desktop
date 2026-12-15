// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-identity.ts - who this core is: its install folder, its Kit (slug +
// display name, baked at build by build-core.mjs), its version and major, and
// the slug of the Kit's bundled starter app.
//==============================================================================

import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type AppLocationInputs, packagedUserDataDirName } from './app-location';
import { listInstalledAppDirs } from './clones';
import { dirIdentity } from './install-swap';

/**
 * The immutable CORE resources root - the dir the exec'd native payloads
 * (`native/`: the bundled node runtime, the toolbox, the Landlock
 * sandbox-helper) live under, what the containment scope grants READ-ONLY, and
 * where the app build runs. Installed once per machine, reused by every app.
 *
 * PACKAGED vs DEV path (this bit is load-bearing): electron-builder ships
 * `native/` as an extraResource OUTSIDE the asar, so in a packaged build it
 * sits at `process.resourcesPath/native` while our own code runs from
 * `resources/app.asar/dist` (so `__dirname/..` = the asar, where `native/` does
 * NOT exist). We therefore anchor on `process.resourcesPath` when packaged -
 * which contains BOTH `app.asar` and `native/` as siblings, so the cage
 * read-scope covers the tools too. In dev everything is under the core dir.
 */
export const INSTALL_DIR = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
/**
 * Which folder INSTALL_DIR was when this core started: a Kit install over the
 * running core swaps in a new folder at the same path (install-swap.ts), and
 * the core then asks for a restart.
 */
export const INSTALL_DIR_IDENTITY = dirIdentity(INSTALL_DIR);

/**
 * The packaged Kit's own `.app` bundle on macOS
 * (`<bundle>/Contents/MacOS/<exe>`), or null: a dev core runs Electron's own
 * bundle, and another OS has none. `open -n -a <bundle>` starts a second
 * process of this Kit through Launch Services - the only way its questions come
 * to the front.
 */
export function ownMacAppBundle(): string | null {
  if (process.platform !== 'darwin' || !app.isPackaged) return null;
  const bundle = path.resolve(process.execPath, '..', '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}
/**
 * The core's own code dir (inside the asar when packaged) - for reading files
 * WE bundle (e.g. our package.json for the version), which live in the asar,
 * not beside `native/`.
 */
const CORE_CODE_DIR = path.join(__dirname, '..');
/**
 * This Kit's marketplace SLUG - the unique path segment its core + apps are
 * namespaced under (<dataRoot>/<KIT_SLUG>/cores/<major> and
 * <dataRoot>/<KIT_SLUG>/apps/<appSlug>/<major>). It is the Kit's admin-assigned
 * marketplace identity (NOT derived from the platform/tech), so a different
 * Kit - even one on the same technology (a creator's `acme-desktop-electron`) -
 * never collides with ours. It is NOT a literal here: build-core.mjs injects it
 * from the root tweakable.json beside the core (`__KIT_SLUG__`, an esbuild
 * define), so the Core, its installers and the website all bind the SAME
 * string. `tweakable-desktop` is our own first Kit.
 */
declare const __KIT_SLUG__: string;
export const KIT_SLUG: string = __KIT_SLUG__;
/**
 * This Kit's human display NAME (from the same tweakable.json `name` beside the
 * core), baked at build like the slug. Used for user-facing copy (e.g. the
 * trial-ended dialog) where the slug reads as jargon; the slug stays the
 * identity used for matching, paths and logs. Falls back to the slug at build
 * if `name` is unset.
 */
declare const __KIT_NAME__: string;
export const KIT_NAME: string = __KIT_NAME__;
/**
 * The reserved on-disk apps folder name (the appSlug) for the bundled STARTER
 * app (matches build-*-kit.mjs APP_SLUG + the website's RESERVED_APP_SLUGS):
 * the `apps/<appSlug>/<major>/` dir the starter installs under. It is also the
 * starter's IDENTITY (the manifest `slug` of starter-app) - the appSlug keys
 * the core's private per-app store too.
 */
export const BUNDLED_APP_SLUG = 'starter-app';
/**
 * This core's MAJOR version. Apps are pinned to a Kit MAJOR (an app built for
 * major 1 may be incompatible with major 2), so a core discovers only its own
 * major's apps and keeps its own private store (packagedUserDataDirName below).
 * Read from OUR package.json (fail-soft to 0).
 */
export const CORE_MAJOR = Number(readCoreVersion().split('.')[0]) || 0;

/**
 * PACKAGED vs DEV private store. userData holds core.db (the per-app
 * applied-baseline oid, containment, auth, conversations) + each app's
 * core-owned dist/history/scratch. Electron derives it from the package `name`,
 * so a DEV (unpackaged) core and an INSTALLED (packaged) core would share ONE
 * core.db - letting stale dev state (an applied oid whose history a fresh
 * install lacks) poison the install and fail it closed at launch. Give the
 * packaged install its OWN namespace so the two never collide; DEV keeps
 * Electron's default, preserving an existing dev profile. Must run BEFORE
 * whenReady / any getPath('userData'). appData is the per-OS config base
 * (~/.config, Application Support, %APPDATA%), available before ready. Safe to
 * call twice (the fast hand-over - boot.ts - then main.ts).
 */
export function useCoreUserDataNamespace(): void {
  const packagedStoreName = packagedUserDataDirName(KIT_SLUG, CORE_MAJOR, app.isPackaged);
  if (packagedStoreName) {
    app.setPath('userData', path.join(app.getPath('appData'), packagedStoreName));
  }
}

/**
 * The launch classification's inputs from this process (app-location.ts
 * classifyAppLaunch), one set for the launch (install-flow.ts resolveAppDir)
 * and the fast hand-over (boot.ts). `defaultAppSlug` = the app a bare launch
 * means (only the macOS Kit bundle embeds one); a bare launch that finds
 * several apps opens the starter (no picker).
 */
export function processLaunchInputs(defaultAppSlug: string | null): AppLocationInputs {
  return {
    env: process.env,
    argv: process.argv,
    isPackaged: app.isPackaged,
    platform: process.platform,
    homedir: os.homedir(),
    kitSlug: KIT_SLUG,
    major: CORE_MAJOR,
    listInstalledApps: listInstalledAppDirs,
    devFallback: () => path.resolve(__dirname, '..', '..', 'starter-app'),
    defaultAppSlug,
    starterAppSlug: BUNDLED_APP_SLUG,
    realpath: (p: string) => fs.realpathSync(p),
  };
}

/**
 * The core's own version (core/package.json), passed to the app so its titlebar
 * can show it next to the app version so a running build is identifiable - bump
 * core/package.json on a core change, app/tweakable.json on an app change.
 */
export function readCoreVersion(): string {
  try {
    // OUR package.json is bundled in the asar (CORE_CODE_DIR), not beside
    // native/ (INSTALL_DIR).
    const pkg = JSON.parse(fs.readFileSync(path.join(CORE_CODE_DIR, 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version || '';
  } catch {
    return '';
  }
}

export const SHELL_DIR = path.join(__dirname, '..', 'shell');
const ASSETS_DIR = path.join(__dirname, '..', 'assets');
/**
 * The app's own window/taskbar/tray icon is the APP's concern - its own
 * Electron main process (electron/main.cjs) reads the manifest icon and applies
 * it. The core renders the app's icon nowhere, so it keeps only the assistant
 * window's own icon below.
 * The assistant window's OS icon: the Tweakable icon (tweakable-icon.svg, the
 * rust badge) as a 512 raster (an OS window icon can't be an SVG), so it reads
 * as the assistant, distinct from the app window's icon. The badge fills 87 %
 * of the canvas with a transparent margin, like the apps' taskbar icons (a
 * full-bleed square looks bigger than its taskbar neighbours); the installers
 * keep the full-bleed tweakable-icon.png.
 */
export const ASSISTANT_ICON = path.join(ASSETS_DIR, 'tweakable-icon-window.png');
/**
 * The `</>` icon of the assistant's OWN DevTools host window
 * (toggleAssistantDevTools).
 */
export const DEVTOOLS_ICON = path.join(ASSETS_DIR, 'devtools-icon.png');
