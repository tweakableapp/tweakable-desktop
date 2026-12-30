// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// cli-modes.ts - the core's command-line modes: one-shot jobs the installers
// and the uninstallers run (`--verify-artifact`, `--extract-kit-json`,
// `--place-kit-license`, `--reset-app`, `--sync-open-with`,
// `--unregister-open-with`, `--uninstall-app`, `--revoke-cage-grants`,
// `--remove-app`); each prints its result and returns an exit code.
//==============================================================================

import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLauncherBrandingSource } from './app-launchers';
import {
  tweakableKitRoot,
  isValidCloneSlug,
  tweakableKitAppsRoot,
  tweakableKitAppTemplateDir,
} from './app-location';
import { verifyKitArtifactFile } from './artifact-verifier';
import { writeFileAtomic } from './atomic-file';
import { revokeUninstalledWinCageGrants } from './containment-actions';
import { ContextServer } from './context-server';
import { openCoreDb } from './first-config';
import { errorText } from './error-text';
import { readKitEnvelopeJson, listInstalledAppRows } from './install-app';
import { kitMarkerPath, type MarkerStatus, verifyLicensingBlock } from './installed-licensing';
import { CORE_MAJOR, KIT_SLUG, BUNDLED_APP_SLUG } from './kit-identity';
import { placeInstallerAcceptedLicense } from './license-acceptance';
import { licenseStoreDir } from './license-actions';
import {
  unregisterWindowsOpenWith,
  readWindowsOpenWithState,
  registerWindowsOpenWith,
  windowsOpenWithDisplay,
} from './open-with-register';
import { recordedOpenWithExtensions, recordedOpenWithUrlSchemes } from './open-with-win';
import { clearBaselineStateForAllClones } from './shell-config';
import type { SignedManifest, KitSignature } from './signing-manifest';
import { uninstallAppBySlug, logUninstallRevoke, removeAppBySlug } from './uninstall';

/**
 * Read a `--flag <value>` from argv (space form); null if absent.
 */
function cliArgValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

/**
 * CLI verify mode: an already-installed, TRUSTED core verifies a DOWNLOADED
 * artifact (a .tar.gz Kit bundle, a core update, or a listed App's installer -
 * the sidecar's manifest `kind` says which) against its EMBEDDED ring,
 * fail-closed, BEFORE anything extracts/installs it. This is the on-device
 * consumer of the verifier. Headless: prints OK/FAIL and returns a process exit
 * code (0 ok, 1 refused, 2 usage) - it never opens a window.
 *   tweakable --verify-artifact <file> [--sig <sidecar.json>]
 *     (sidecar defaults to <file>.tweakable-sig.json)
 */
export async function runArtifactVerifyCli(): Promise<number> {
  const file = cliArgValue('--verify-artifact');
  if (!file) {
    console.error('usage: tweakable --verify-artifact <file> [--sig <sidecar.json>]');
    return 2;
  }
  const sidePath = cliArgValue('--sig') || `${file}.tweakable-sig.json`;
  let sidecar: { manifest: SignedManifest; signature: KitSignature };
  try {
    sidecar = JSON.parse(fs.readFileSync(sidePath, 'utf8'));
  } catch (err) {
    const msg = errorText(err);
    console.error(`[verify] FAIL: cannot read signature sidecar ${sidePath}: ${msg}`);
    return 1;
  }
  const result = await verifyKitArtifactFile(file, sidecar.manifest, sidecar.signature);
  if (result.ok) {
    console.log(`[verify] OK: ${file} verified against the embedded ring (keyid ${result.keyid}).`);
    return 0;
  }
  console.error(
    `[verify] FAIL (fail-closed): ${file} - ${result.reason}` +
      (result.detail ? ` (${result.detail})` : ''),
  );
  return 1;
}

/**
 * CLI Kit-marker placement (the licensing marker injected at publish time -
 * Windows). The NSIS installer (win-installer.nsh customInstall) runs
 * `tweakable.exe --extract-kit-json "$EXEPATH"` on EVERY install: it reads the
 * kit.json the website's sign step injected (with its SIGNED licensing marker)
 * out of the running installer's OWN envelope trailer, and writes it core-owned
 * to `<kitRoot>/.tweakable/kit/<major>/ kit.json`. The CORE resolves that path
 * (kitMarkerPath), so the installer and the gate's reader can never disagree on
 * it. Nothing is trusted here - the gate re-verifies the marker every launch -
 * but a trailer for ANOTHER Kit or major is refused. Headless: 0 placed, 1
 * refused/failed, 2 usage. `--dest` is for tests.
 *   tweakable --extract-kit-json <installerExe> [--dest <file>]
 */
export function runExtractKitJsonCli(): number {
  const exe = cliArgValue('--extract-kit-json');
  if (!exe) {
    console.error('usage: tweakable --extract-kit-json <installerExe> [--dest <file>]');
    return 2;
  }
  const dest = cliArgValue('--dest') || kitMarkerPath(licenseStoreDir(), CORE_MAJOR);
  let kitJson: Record<string, unknown> | null;
  try {
    // The trailer sits at the END of a ~100+ MB installer: read only the tail
    // (1 MiB comfortably holds the few-KB frame plus a future Authenticode cert
    // table after it).
    const fd = fs.openSync(exe, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 1024 * 1024);
      const tail = Buffer.alloc(len);
      fs.readSync(fd, tail, 0, len, size - len);
      kitJson = readKitEnvelopeJson(tail);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    console.error(`[kit-marker] FAIL: cannot read ${exe}: ${errorText(err)}`);
    return 1;
  }
  if (!kitJson) {
    console.error(`[kit-marker] FAIL: ${exe} carries no kit.json envelope trailer.`);
    return 1;
  }
  const major = Number(String(kitJson.version ?? '').split('.')[0]);
  if (kitJson.slug !== KIT_SLUG || major !== CORE_MAJOR) {
    console.error(
      `[kit-marker] FAIL: the installer's kit.json is for ${String(kitJson.slug)} ` +
        `${String(kitJson.version)}, not this core (${KIT_SLUG} major ${CORE_MAJOR}) - refused.`,
    );
    return 1;
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    writeFileAtomic(dest, JSON.stringify(kitJson, null, 2) + '\n');
  } catch (err) {
    console.error(`[kit-marker] FAIL: cannot write ${dest}: ${errorText(err)}`);
    return 1;
  }
  const status: MarkerStatus =
    kitJson.licensing === undefined
      ? { state: 'missing' }
      : verifyLicensingBlock(
          'kit',
          { slug: kitJson.slug, kitSlug: '', version: kitJson.version },
          kitJson.licensing,
          { slug: KIT_SLUG, kitSlug: '', major: CORE_MAJOR },
        );
  const summary =
    status.state === 'valid'
      ? `signed by ${status.keyid}, ${status.paid ? 'PAID' : 'free'}`
      : status.state === 'invalid'
        ? `INVALID (${status.reason}) - the Kit will run as a trial`
        : 'NONE (an unsigned local build)';
  console.log(`[kit-marker] placed ${dest} - licensing marker: ${summary}.`);
  return 0;
}

/**
 * CLI Kit-license placement (Windows). The NSIS installer shows the license on
 * its OWN page, so - unlike install.sh (Linux) and the macOS bundled
 * self-install - it does not place `<kitRoot>/.tweakable/LICENSE` itself;
 * without this, the first App install arming the gate would make the starter
 * ask again (license-acceptance.ts placeInstallerAcceptedLicense).
 * win-installer.nsh customInstall runs `tweakable.exe --place-kit-license` on
 * EVERY install: the license set build-windows-kit.mjs shipped in
 * `resources/kit-license/` is placed core-owned and recorded as accepted for
 * the bundled starter. Headless: 0 placed, 1 failed. `--src` is for tests.
 *   tweakable --place-kit-license [--src <LICENSE>]
 */
export function runPlaceKitLicenseCli(): number {
  const src = cliArgValue('--src') || path.join(process.resourcesPath, 'kit-license', 'LICENSE');
  const kitTweakDir = path.join(
    tweakableKitRoot(KIT_SLUG, process.platform, process.env, os.homedir()),
    '.tweakable',
  );
  try {
    const hash = placeInstallerAcceptedLicense(src, kitTweakDir, BUNDLED_APP_SLUG);
    if (!hash) {
      console.error(`[kit-license] FAIL: no license at ${src} - nothing placed.`);
      return 1;
    }
    console.log(
      `[kit-license] placed ${path.join(kitTweakDir, 'LICENSE')} and recorded it accepted for ` +
        `${BUNDLED_APP_SLUG} (sha256 ${hash.slice(0, 12)}...).`,
    );
    return 0;
  } catch (err) {
    console.error(`[kit-license] FAIL: ${errorText(err)}`);
    return 1;
  }
}

/**
 * CLI per-app reset mode: headlessly DISCARD one app's core-held approval
 * state - the persisted applied-baseline oid + last-known-good oid (core.db)
 * and its history.git / dist / build+run scratch - so the NEXT launch finds no
 * persisted baseline and adopts the app's current on-disk folder as a fresh
 * first baseline (launch-baseline.ts step 3). Same effect as the human-gated
 * "Reset this app & start fresh" recovery, but driven from the CLI so a
 * developer's packaged rebuild can behave like a first install (the
 * manual-approval airgap otherwise re-runs the last APPROVED baseline, not the
 * freshly built source). Sibling apps, core auth, and conversations are
 * untouched, and so is the app's own data (its store's `data/` folder,
 * app-data-dir.ts).
 * Pure core.db + fs, no GUI. Returns 0 ok, 1 error, 2 usage.
 * The app is named by its APP SLUG (= its slug = its identity: `starter-app`
 * for the bundled app, the marketplace slug for a downloaded one) - the same
 * token as the launcher's `--app=<appSlug>`.
 *   tweakable --reset-app <appSlug>
 */
export function runResetAppCli(): number {
  const id = cliArgValue('--reset-app');
  if (!id) {
    console.error('usage: tweakable --reset-app <appSlug>');
    return 2;
  }
  if (!isValidCloneSlug(id)) {
    console.error(`[reset] invalid app appSlug "${id}" (expected [a-z0-9-], e.g. starter-app)`);
    return 2;
  }
  try {
    const userDataDir = app.getPath('userData');
    // core.db backs the baseline clear (readConfig/writeConfig).
    openCoreDb(userDataDir);
    // The template + clone model keys each clone's baseline by
    // `<appSlug>/<slug>`, and the whole app tree (all clones' private stores)
    // lives under `apps/<appSlug>`. Removing that tree wipes every clone, so
    // clear the bare `<appSlug>` key AND every `<appSlug>/<slug>` clone key
    // too.
    clearBaselineStateForAllClones(ContextServer.createBasic(), id);
    const appStateDir = path.join(userDataDir, 'apps', id);
    // A running core/app of this app keeps writing under here (scratch, dist):
    // retry briefly so a process that is just exiting does not fail the reset,
    // and name the likely cause if it does.
    try {
      fs.rmSync(appStateDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOTEMPTY' || code === 'EBUSY' || code === 'EPERM') {
        console.error(
          `[reset] could not remove ${appStateDir}: something is still writing into it - a core or app ` +
            `process of "${id}" is probably still running. Close every window of that app (or kill its ` +
            `processes) and run the reset again.`,
        );
      }
      throw err;
    }
    console.log(
      `[reset] app "${id}" reset: cleared approved baseline of all clones (core.db) + removed ${appStateDir}`,
    );
    return 0;
  } catch (err) {
    console.error(`[reset] FAILED to reset app "${id}":`, err);
    return 1;
  }
}

/**
 * Read a `--flag=<value>` OR `--flag <value>` from argv; null if absent
 * (cliArgValue is space-only).
 */
export function cliArgValueEitherForm(flag: string): string | null {
  const eq = `${flag}=`;
  for (let i = 0; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a.startsWith(eq)) return a.slice(eq.length);
    if (a === flag && i + 1 < process.argv.length) return process.argv[i + 1];
  }
  return null;
}

/**
 * CLI (the Kit's NSIS installer): `--sync-open-with` registers every app
 * installed on this Core major (run on every install, after the shortcuts are
 * written); `--unregister-open-with` removes every app's entry on this major (a
 * real uninstall, while this Core's files are still there). A no-op off
 * Windows. 0 ok, 1 error.
 */
export const SYNC_OPEN_WITH_FLAG = '--sync-open-with';
export const UNREGISTER_OPEN_WITH_FLAG = '--unregister-open-with';

export function runOpenWithCli(): number {
  if (process.platform !== 'win32') {
    console.log('[open-with] nothing to do: only Windows registers apps this way.');
    return 0;
  }
  const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, process.env, os.homedir());
  try {
    if (process.argv.includes(UNREGISTER_OPEN_WITH_FLAG)) {
      // Every app dir of this major, also one with only kept copies (its
      // template already removed).
      let slugs: string[] = [];
      try {
        slugs = fs
          .readdirSync(appsRoot, { withFileTypes: true })
          .filter(
            (e) =>
              e.isDirectory() && fs.existsSync(path.join(appsRoot, e.name, String(CORE_MAJOR))),
          )
          .map((e) => e.name);
      } catch {
        // no apps root
      }
      unregisterWindowsOpenWith(slugs);
      return 0;
    }
    let failed = 0;
    for (const row of listInstalledAppRows(appsRoot, CORE_MAJOR)) {
      const templateDir = tweakableKitAppTemplateDir(
        KIT_SLUG,
        row.slug,
        CORE_MAJOR,
        process.platform,
        process.env,
        os.homedir(),
      );
      // The extensions + link schemes last registered (the running copy's,
      // from its last sync), else the template's.
      const state = readWindowsOpenWithState(row.slug);
      const template = state === null ? readLauncherBrandingSource(templateDir) : null;
      const extensions = template ? template.fileExtensions : recordedOpenWithExtensions(state);
      const urlSchemes = template ? template.urlSchemes : recordedOpenWithUrlSchemes(state);
      try {
        registerWindowsOpenWith(
          row.slug,
          windowsOpenWithDisplay(row.slug, templateDir),
          extensions,
          urlSchemes,
        );
      } catch (err) {
        failed++;
        console.error(`[open-with] could not register "${row.slug}":`, err);
      }
    }
    return failed ? 1 : 0;
  } catch (err) {
    console.error('[open-with] FAILED:', err);
    return 1;
  }
}

/**
 * CLI app-uninstall mode ("uninstall without keeping the download"): the
 * installed Core uninstalls ONE downloaded app the same way the app's own
 * `install.sh --uninstall` does - it removes the immutable as-downloaded
 * `template/` + the app's Start-menu launcher(s) + icons (Linux), and NOTHING
 * ELSE. It ALWAYS KEEPS every copy the user made
 * (`apps/<appSlug>/<major>/user-apps/`), all their data (data.db, change
 * history), their per-clone private store (`<userData>/apps/<appSlug>`) and
 * core.db state, and NEVER touches the shared Core (which the Kit owns).
 * Deleting the template is reversible (reinstall the app); deleting a user's
 * reshaped copy is not. So an app's download is removable with no running app
 * and no retained download, while the user's work is preserved.
 *   tweakable --uninstall-app=<appSlug>   (or: --uninstall-app <appSlug>)
 * On Windows it also revokes the kept copies' shared-folder grants
 * (revokeUninstalledWinCageGrants - the only core.db write). Returns 0 ok, 1
 * error, 2 usage. Pure fs + best-effort desktop cleanup; no GUI.
 */
export async function runUninstallAppCli(): Promise<number> {
  const appSlug = cliArgValueEitherForm('--uninstall-app');
  if (!appSlug) {
    console.error('usage: tweakable --uninstall-app=<appSlug>');
    return 2;
  }
  if (!isValidCloneSlug(appSlug)) {
    console.error(`[uninstall-app] invalid app appSlug "${appSlug}"`);
    return 2;
  }
  // core.db first: the uninstall also forgets the app's start at login there
  // (uninstall.ts). Not fatal: the app is removed all the same.
  try {
    openCoreDb(app.getPath('userData'));
  } catch (err) {
    console.warn('[uninstall-app] could not open core.db (non-fatal):', err);
  }
  try {
    const { userAppsRoot, keptCopies } = uninstallAppBySlug(appSlug);
    console.log(
      `[uninstall-app] "${appSlug}" uninstalled: removed the downloaded template + its launchers. ` +
        `${keptCopies.length} copy/copies were KEPT under ${userAppsRoot} ` +
        `(and their data + private store); delete them manually to remove. The shared Core was left intact.`,
    );
  } catch (err) {
    console.error(`[uninstall-app] FAILED to uninstall "${appSlug}":`, err);
    return 1;
  }
  if (process.platform === 'win32') {
    try {
      logUninstallRevoke(
        '[uninstall-app]',
        await revokeUninstalledWinCageGrants(ContextServer.createBasic(), appSlug),
      );
    } catch (err) {
      // The app IS uninstalled; a kept copy's next launch still revokes what is
      // left.
      console.error("[uninstall-app] could not revoke the kept copies' shared-folder grants:", err);
    }
  }
  return 0;
}

/**
 * CLI grant-revoke mode, run by the Kit's NSIS uninstaller (customUnInstall, a
 * real uninstall only) BEFORE this Core's files go - the sandbox helper must
 * still be there: revoke the recorded shared-folder grants of every copy of
 * this Core major (the copies themselves are kept), or with `=<appSlug>` of one
 * app's copies. A no-op off Windows.
 *   tweakable --revoke-cage-grants[=<appSlug>]
 * Returns 0 ok (a revoke that fails stays recorded - not an error), 1 error, 2
 * usage.
 */
export const REVOKE_CAGE_GRANTS_FLAG = '--revoke-cage-grants';

export async function runRevokeCageGrantsCli(): Promise<number> {
  const arg = process.argv.find(
    (a) => a === REVOKE_CAGE_GRANTS_FLAG || a.startsWith(`${REVOKE_CAGE_GRANTS_FLAG}=`),
  );
  const appSlug = arg?.includes('=') ? arg.slice(REVOKE_CAGE_GRANTS_FLAG.length + 1) : null;
  if (appSlug !== null && !isValidCloneSlug(appSlug)) {
    console.error(`usage: tweakable ${REVOKE_CAGE_GRANTS_FLAG}[=<appSlug>]`);
    return 2;
  }
  if (process.platform !== 'win32') {
    console.log('[revoke-cage-grants] nothing to do: only the Windows cage records grants.');
    return 0;
  }
  try {
    openCoreDb(app.getPath('userData'));
    logUninstallRevoke(
      '[revoke-cage-grants]',
      await revokeUninstalledWinCageGrants(ContextServer.createBasic(), appSlug),
    );
    return 0;
  } catch (err) {
    console.error('[revoke-cage-grants] FAILED:', err);
    return 1;
  }
}

/**
 * CLI app-REMOVE mode (a developer's "wipe the local install", per app): DELETE
 * one app from THIS Core major FOR GOOD - unlike --uninstall-app, which keeps
 * the user's copies. Removes everything --uninstall-app removes (template,
 * .tweakable record, launchers / icons / "Open with") PLUS every copy (its
 * source), the app's private store (<userData>/apps/<appSlug>: its data, change
 * history, dist, conversation uploads), its core.db state (per-app settings,
 * baselines, copy metadata, linked-folder records, conversations, compose
 * history) and its core-owned licensing marker + lineage. KEEPS the trial /
 * serial license store (deleting an app must never reset a trial) and the
 * shared Core. Refuses while a copy of the app is running (its core would keep
 * writing into what we delete). Irreversible: the caller confirms first.
 *   tweakable --remove-app=<appSlug>   (or: --remove-app <appSlug>)
 * Returns 0 ok, 1 error (incl. running), 2 usage.
 */
export async function runRemoveAppCli(): Promise<number> {
  const appSlug = cliArgValueEitherForm('--remove-app');
  if (!appSlug) {
    console.error('usage: tweakable --remove-app=<appSlug>');
    return 2;
  }
  if (!isValidCloneSlug(appSlug)) {
    console.error(`[remove-app] invalid app appSlug "${appSlug}"`);
    return 2;
  }
  try {
    openCoreDb(app.getPath('userData'));
    const { removedCopies } = await removeAppBySlug(ContextServer.createBasic(), appSlug);
    console.log(
      `[remove-app] "${appSlug}" removed for good: its download, ${removedCopies.length} copy/copies ` +
        `(with their data), its change history and its settings. The shared Core was left intact.`,
    );
    return 0;
  } catch (err) {
    console.error(`[remove-app] FAILED to remove "${appSlug}":`, err);
    return 1;
  }
}
