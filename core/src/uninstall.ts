// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// uninstall.ts - removing an installed app: its versions, launchers, "Open
// with" entries and cage grants; the user's own copies are kept unless removing
// them is asked for.
//==============================================================================

import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isThisCoreExe,
  removeLinuxLaunchersForAppSlug,
  removeWindowsLaunchersForAppSlug,
  removeMacLaunchersForAppSlug,
} from './app-launchers';
import {
  appStoreDirOf,
  tweakableKitAppDir,
  tweakableKitAppTemplateDir,
  tweakableKitUserAppsRoot,
} from './app-location';
import { listCloneSlugs } from './clones';
import { deleteComposeHistoryForApp } from './compose-history';
import { revokeUninstalledWinCageGrants } from './containment-actions';
import { ContextServer } from './context-server';
import { deleteConversationsForApp } from './conversations';
import { appLicensingPath, appLineagePath } from './installed-licensing';
import { isInstanceRunning, instanceLockPath } from './instance-lock';
import { KIT_SLUG, CORE_MAJOR } from './kit-identity';
import { removeAppLoginItem } from './login-items';
import { licenseStoreDir } from './license-actions';
import { unregisterWindowsOpenWith } from './open-with-register';
import { forgetAppState, writeStartAtLoginRecord } from './shell-config';

export function logUninstallRevoke(
  prefix: string,
  r: { revoked: number; failed: number; running: string[] },
): void {
  console.log(
    `${prefix} shared-folder grants: ${r.revoked} revoked` +
      `${r.failed ? `, ${r.failed} left recorded (retried at that copy's next launch)` : ''}` +
      `${r.running.length ? `, skipped running: ${r.running.join(', ')}` : ''}.`,
  );
}

/**
 * The shared core of the app uninstall: remove the immutable as-downloaded
 * `template/` + the per-app `.tweakable` record (LICENSE) the installer placed,
 * the app's launchers/icons and its own "start at login" entry
 * (login-items.ts) - but NEVER the user's copies, their data,
 * their private store, or core.db state, and never the shared Core. Called by
 * both the `--uninstall-app` CLI and the in-UI "Remove" action (Settings >
 * Global > Apps) so the two share ONE rule. `appSlug` must already be validated
 * by the caller.
 * Throws on a hard error (not installed for this major); a missing template is
 * not an error (copies remain).
 */
export function uninstallAppBySlug(appSlug: string): {
  userAppsRoot: string;
  keptCopies: string[];
} {
  const home = os.homedir();
  const appMajorDir = tweakableKitAppDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  if (!fs.existsSync(appMajorDir)) {
    throw new Error(
      `"${appSlug}" is not installed for core major ${CORE_MAJOR} (no ${appMajorDir})`,
    );
  }
  const templateDir = tweakableKitAppTemplateDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  const userAppsRoot = tweakableKitUserAppsRoot(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  const keptCopies = listCloneSlugs(userAppsRoot); // for the report only - these are KEPT
  // `force` so a missing template (already gone, copies remain) is not an
  // error.
  fs.rmSync(templateDir, { recursive: true, force: true });
  fs.rmSync(path.join(appMajorDir, '.tweakable'), { recursive: true, force: true });
  if (process.platform === 'linux') removeLinuxLaunchersForAppSlug(appSlug);
  else if (process.platform === 'win32') {
    removeWindowsLaunchersForAppSlug(appSlug);
    try {
      unregisterWindowsOpenWith([appSlug]);
    } catch (err) {
      console.warn(`[uninstall-app] could not remove the "Open with" entry (non-fatal):`, err);
    }
  } else if (process.platform === 'darwin') removeMacLaunchersForAppSlug(appSlug);
  // Its own "start at login" entry: an uninstalled app must not start at the
  // next login (login-items.ts).
  removeAppLoginItem(appSlug, isThisCoreExe, 'uninstall-app');
  // And what the Core remembers of it (start-at-login.ts), so a reinstalled app
  // starts at login by default again. Best-effort: the app is removed all the
  // same.
  try {
    writeStartAtLoginRecord(ContextServer.createBasic(), appSlug, {});
  } catch (err) {
    console.warn(`[uninstall-app] could not reset "${appSlug}"'s start at login (non-fatal):`, err);
  }
  // Deliberately do NOT prune appMajorDir / the appSlug dir: the kept copies
  // live under user-apps/ there.
  return { userAppsRoot, keptCopies };
}

/**
 * The work of --remove-app (cli-modes.ts runRemoveAppCli). `appSlug` must
 * already be validated by the caller.
 */
export async function removeAppBySlug(
  context: ContextServer,
  appSlug: string,
): Promise<{ removedCopies: string[] }> {
  const home = os.homedir();
  const userData = app.getPath('userData');
  const appMajorDir = tweakableKitAppDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  if (!fs.existsSync(appMajorDir)) {
    throw new Error(
      `"${appSlug}" is not installed for core major ${CORE_MAJOR} (no ${appMajorDir})`,
    );
  }
  const userAppsRoot = tweakableKitUserAppsRoot(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  const copies = listCloneSlugs(userAppsRoot);
  const storeRoot = appStoreDirOf(userData, appSlug, null);
  for (const copy of copies) {
    if (await isInstanceRunning(instanceLockPath(appStoreDirOf(userData, appSlug, copy)))) {
      throw new Error(
        `"${appSlug}" is running (copy "${copy}") - close it first, then remove it again.`,
      );
    }
  }
  // Windows: revoke the copies' shared-folder grants while the sandbox helper +
  // records are still there.
  if (process.platform === 'win32') {
    logUninstallRevoke('[remove-app]', await revokeUninstalledWinCageGrants(context, appSlug));
  }
  uninstallAppBySlug(appSlug);
  const rm = (p: string): void =>
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  rm(appMajorDir);
  // The app's own dir goes too once no other Kit major's install of it is left
  // inside.
  const appRoot = path.dirname(appMajorDir);
  try {
    if (fs.readdirSync(appRoot).length === 0) fs.rmdirSync(appRoot);
  } catch {
    // already gone / not empty - fine
  }
  rm(storeRoot);
  forgetAppState(context, appSlug, appMajorDir);
  deleteConversationsForApp(context, appSlug);
  deleteComposeHistoryForApp(context, appSlug);
  // The core-owned licensing marker of THIS major; the lineage (per app, all
  // majors) once no major is left.
  const tweakDir = licenseStoreDir();
  rm(path.dirname(appLicensingPath(tweakDir, appSlug, CORE_MAJOR)));
  if (!fs.existsSync(appRoot)) {
    rm(appLineagePath(tweakDir, appSlug));
    try {
      const recordRoot = path.join(tweakDir, 'apps', appSlug);
      if (fs.readdirSync(recordRoot).length === 0) fs.rmdirSync(recordRoot);
    } catch {
      // already gone / not empty - fine
    }
  }
  return { removedCopies: copies };
}
