// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// manifest.ts - the app manifest (`tweakable.json`) as the core reads it.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { resolveAppReadPath } from './agent-tools';

/**
 * The app manifest (the app's tweakable.json). Only the fields the core reads
 * are typed; unknown extras are allowed.
 */
export interface Manifest {
  /**
   * The app's SLUG = its identity = its on-disk apps folder name (appSlug)
   * (`apps/<slug>/<major>/`) = its marketplace slug for a listed app; the Kit's
   * bundled starter carries the reserved `starter-app`. Read for a DEV launch
   * only - an installed launch takes the identity from the install path
   * (app-identity.ts).
   */
  slug?: string;
  /**
   * The Kit whose Core this app targets: its `slug` (the `<kitSlug>` install
   * namespace) + the Core `majorVersion` (a string like "1") the app is
   * guaranteed compatible with - a major is the compatibility promise: every
   * 1.x Core runs an app made for "1". OPTIONAL `minVersion` ("MAJOR.MINOR",
   * e.g. "1.5"): the oldest Kit of that major the app needs, when it uses a
   * feature a later minor added - the receiver refuses an older Core
   * (kit-min-version.ts). Metadata for the core (the installer and the
   * marketplace enforce it).
   */
  targetKit?: { slug?: string; majorVersion?: string; minVersion?: string };
  name?: string;
  /**
   * OPTIONAL shorter name for the macOS menu bar (falls back to `name`).
   */
  shortName?: string;
  /**
   * OPTIONAL short description of the app (malleable, like `name`): the
   * Start-menu entry's Comment (the Linux `.desktop` tooltip / subtitle), kept
   * in step by the launcher sync (launcher-sync.ts). Absent = the generic "A
   * Tweakable app" text.
   */
  description?: string;
  version?: string;
  /**
   * The app's own window/taskbar/tray icon: a path relative to the app folder
   * (e.g. "assets/icon.png"). This is what makes the icon malleable - it lives
   * in the app payload the agent may edit, so a user can reshape it like the
   * app's name. The app's own main process (electron/main.cjs) reads it and
   * applies it (with its own fallback); the core renders the app's icon
   * nowhere.
   */
  icon?: string;
  /**
   * OPTIONAL paywall marker. Whether the app is PAID (and the day its major
   * first shipped, `proSince`) is normally the SIGNED marker our build puts in
   * the installer envelope, but a dev launch may carry it here too. The gate
   * treats a paid app as needing Pro (or its trial).
   */
  licensing?: { paid?: boolean; proSince?: string };
  /**
   * The OPTIONAL dev-server command (the core's build + run contract). Its
   * PRESENCE is what tells the core the app supports EDIT-MODE (the dev/HMR
   * runtime). An app that declares none runs stable-mode only, and the core
   * refuses to switch it to edit-mode - otherwise it would skip builds waiting
   * for an HMR that never comes and applies would silently never land.
   */
  dev?: { command?: string };
  build?: { command?: string };
  server?: { entry?: string };
  /**
   * OPTIONAL file extensions the app opens (its "Open with" entries and Linux
   * MIME types).
   */
  fileExtensions?: string[];
  /**
   * OPTIONAL link schemes the app opens (`["mailto"]`): it can become the
   * user's default app for those links (file-associations.ts
   * declaredUrlSchemes).
   */
  urlSchemes?: string[];
  /**
   * OPTIONAL: `true` = the installed app starts at login, in the background
   * (no window), so it is ready at once (an image viewer, a sync client). The
   * Core owns the login entry: on by default, the user's choice in the app's
   * Settings after that (start-at-login.ts).
   */
  startAtLogin?: boolean;
  /**
   * OPTIONAL: what "Commit the data too" leaves out of the data dump
   * (tweakable-data/, data-dump.ts). `skipTables` = tables the app gets back by
   * itself (a mail client's messages, downloaded again from the server): their
   * structure is kept, their rows are not, and a restore brings them back
   * empty. Never `_migrations` / `sqlite_sequence`, and a kept table may not
   * refer to a skipped one (the dump refuses).
   * Export "with my data" is not affected: it stays a full backup.
   */
  dataDump?: { skipTables?: string[] };
  // NOTE: there is no `titlebar` theming block: the app is its own Electron
  // app, owns its whole window and draws its OWN titlebar
  // (starter-app/src/lib/client/Titlebar.svelte) - its look is plain app CSS,
  // not a core-brokered manifest block.
}

export function readManifest(appDir: string): Manifest {
  // Gate the path: tweakable.json is an agent-editable app file, so the
  // confined `run` tool can replace it with a symlink pointing outside the app
  // folder. resolveAppReadPath canonicalizes it and THROWS if it escapes, so
  // the core never follows it out of the cage (fails closed exactly like a
  // missing manifest). See agent-tools.ts.
  const manifestPath = resolveAppReadPath(appDir, 'tweakable.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`no manifest at ${manifestPath}`);
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Manifest;
}

/**
 * The manifest in a CORE-OWNED folder (an installed template, an install's
 * staging folder): `{}` when it is missing or unreadable. Its fields are still
 * untrusted input - check their types.
 */
export function readCoreOwnedManifest(dir: string): Manifest {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'tweakable.json'), 'utf8')) as Manifest;
  } catch {
    return {};
  }
}

/**
 * The manifest in an AGENT-EDITABLE folder (the app copy, the dist tree), read
 * through resolveAppReadPath like readManifest: `{}` when it is missing,
 * unreadable, or a link out of the folder.
 */
export function readAppManifestSafe(dir: string): Manifest {
  try {
    return readManifest(dir);
  } catch {
    return {};
  }
}

/**
 * The manifest's `dataDump.skipTables`: the table names (non-empty strings,
 * each once), [] when absent or malformed. Untrusted (an agent-editable file):
 * only ever shrinks what the data dump holds.
 */
export function manifestSkipTables(m: Manifest): string[] {
  const list = m.dataDump?.skipTables;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of list) {
    if (typeof n !== 'string' || !n || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase());
    out.push(n);
  }
  return out;
}
