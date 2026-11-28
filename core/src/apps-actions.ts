// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// apps-actions.ts - the installed apps as Settings > Global > Apps shows them:
// import, list, open, export, uninstall; and which copy of an app this core
// runs.
//==============================================================================

import BetterSqlite3 from 'better-sqlite3';
import { ipcMain, dialog, app } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promoteTreeToDir } from './agent-git';
import { resolveAppReadPath } from './agent-tools';
import {
  tweakableKitAppsRoot,
  isValidCloneSlug,
  tweakableKitAppTemplateDir,
  tweakableKitUserAppsRoot,
  tweakableKitRoot,
  deriveAppSlug,
} from './app-location';
import { isShellSender, sendToAssistant } from './assistant-channel';
import { pickAppCopy, listCloneSlugs } from './clones';
import { revokeUninstalledWinCageGrants } from './containment-actions';
import { ContextServer } from './context-server';
import { ozoneArgsForChild } from './display-platform';
import { errorText } from './error-text';
import { EXIT_CODE_FILE_ENV, readExitCode } from './exit-code-file';
import {
  appPayloadDialogFilters,
  classifyAppPayloadFilename,
  kitSlugOfAppPayloadFilename,
  splitAppSignatureTrailer,
  type InstalledAppRow,
  listInstalledAppRows,
  isValidPersonalId,
  exportFileBaseName,
  appPayloadExtension,
  exportDefaultDir,
  buildExportedAppPayload,
} from './install-app';
import {
  createNewApp,
  findOwnBackup,
  askOwnBackupChoice,
  copyDisplayName,
  personalInstallConfirmOptions,
} from './install-flow';
import { planNewAppLineage, licensingMajorOf, LINEAGE_POINTER_FIELD } from './installed-licensing';
import { KIT_SLUG, CORE_MAJOR, BUNDLED_APP_SLUG, ownMacAppBundle } from './kit-identity';
import { licenseStoreDir, storedLineagePointer } from './license-actions';
import { readCoreOwnedManifest } from './manifest';
import { session } from './session-state';
import {
  readCloneMeta,
  readAppliedOid,
  type CloneMeta,
  writeCloneMeta,
  readConfig,
  writeConfig,
} from './shell-config';
import { uninstallAppBySlug, logUninstallRevoke } from './uninstall';

// --- The app's ONE copy (`user-apps/<slug>/`): its template + user-apps roots.
//     Only meaningful for an installed launch (a cloneSlug under `user-apps/`);
//     a dev launch (KIT_APP_DIR, no slug, no template) has none.

/**
 * The current app's template + user-apps roots, or null when this launch is not
 * an installed clone. appDir is `…/apps/<appSlug>/<major>/user-apps/<slug>`:
 * its parent is user-apps, the template a sibling.
 */
export function cloneContext(): { templateDir: string; userAppsRoot: string } | null {
  if (!session.cloneSlug) return null;
  return {
    userAppsRoot: path.dirname(session.appDir),
    templateDir: path.resolve(session.appDir, '..', '..', 'template'),
  };
}

/**
 * The on-disk appSlug (the folder under apps/) of the app THIS window is
 * running, or null in a dev launch.
 */
export function currentAppSegment(): string | null {
  return deriveAppSlug(session.appDir);
}

/**
 * A fresh path-safe personal id (lowercase + digits via nanoid's custom
 * alphabet), so `local-<id>` is a valid app slug (isValidPersonalId). nanoid is
 * ESM-only; the CJS core loads it with a dynamic import().
 */
export async function mintPersonalId(): Promise<string> {
  const { customAlphabet } = await import('nanoid');
  return customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 12)();
}

/**
 * The starting point "New app" copies: the source app AS INSTALLED (its
 * template, as-is) or AS IT IS NOW (its copy's last APPLIED version, plus its
 * data).
 */
export type NewAppFrom = 'installed' | 'current';

/**
 * Write an app copy's APPROVED code (its last applied history.git commit,
 * tracked files only) into `destDir` - what New app "as it is now" and Export
 * take, so an edit still waiting for review never leaves the copy.
 * Returns false when the copy has nothing approved yet (never launched): its
 * code is then its original's, and the caller reads the template instead.
 * Throws when the history cannot be read.
 */
export async function stageApprovedVersion(
  appSlug: string,
  copy: string,
  copyDir: string,
  destDir: string,
): Promise<boolean> {
  const gitdir = path.join(
    app.getPath('userData'),
    'apps',
    appSlug,
    'user-apps',
    copy,
    'history.git',
  );
  const appliedOid = readAppliedOid(`${appSlug}/${copy}`);
  if (!appliedOid || !fs.existsSync(gitdir)) return false;
  try {
    await promoteTreeToDir({ dir: copyDir, gitdir }, null, appliedOid, destDir);
  } catch (err) {
    throw new Error(`The approved version of the app could not be read (${errorText(err)}).`, {
      cause: err,
    });
  }
  return true;
}

/**
 * The stored OsType (linux/win/macos) for this running Core's platform -
 * informational in an export's envelope (the receiver routes by targetKitSlug +
 * coreMajor, not os/arch; the app source is portable).
 */
function osTypeForPlatform(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'win' : platform === 'darwin' ? 'macos' : 'linux';
}

/**
 * Get-or-mint an app's STABLE export id. Minted ONCE the first time the app is
 * exported and stored in its copy's core-owned CloneMeta (`<appSlug>/<copy>`,
 * OUTSIDE the agent-caged tree), then reused on every re-export - so a
 * re-import of a newer minor UPDATES the recipient's app in place instead of
 * duplicating. Path-safe (mintPersonalId), so `local-<id>` is a valid app slug.
 */
async function ensureAppExportId(
  context: ContextServer,
  appSlug: string,
  copy: string,
): Promise<string> {
  const key = `${appSlug}/${copy}`;
  const existing = readCloneMeta(key);
  if (existing?.exportId && isValidPersonalId(existing.exportId)) return existing.exportId;
  const exportId = await mintPersonalId();
  const base: CloneMeta = existing ?? {
    displayName: copy,
    createdAt: 0,
    fromTemplateVersion: null,
  };
  writeCloneMeta(context, key, { ...base, exportId });
  return exportId;
}

/**
 * Take a CONSISTENT snapshot of a copy's `data.db` for a "with my data" export,
 * using SQLite's online-backup API. A raw file copy of a LIVE database can
 * capture a torn page or miss an in-flight rollback journal; the backup API
 * instead copies committed pages under SQLite's own locking (waiting out a
 * concurrent writer via busy_timeout) and yields a single self-contained file -
 * so the export ships that one `data.db` with NO -wal/-shm/-journal sidecar.
 * Returns the temp snapshot path (the caller deletes it), or null when the app
 * has no data.db yet (never run). The app backend uses node:sqlite, but the
 * file is an ordinary SQLite database, so the core's better-sqlite3 opens it
 * read-only just to copy.
 */
export async function snapshotAppDataDb(srcDbPath: string): Promise<string | null> {
  if (!fs.existsSync(srcDbPath)) return null;
  const dest = path.join(os.tmpdir(), `twk-export-db-${process.pid}-${Date.now()}.db`);
  const src = new BetterSqlite3(srcDbPath, { readonly: true, fileMustExist: true });
  try {
    src.pragma('busy_timeout = 5000'); // wait out a concurrent write rather than failing the export
    await src.backup(dest);
    return dest;
  } finally {
    src.close();
  }
}

/**
 * Export an installed app (Settings > Global > Apps > Export...) to a shareable
 * `.tweakable-<kitSlug>` file the user can give to a friend or move to another
 * computer. Packs the copy's APPROVED version (stageApprovedVersion
 * - an edit still waiting for review never travels; the original when nothing
 *   was approved yet) +, when
 * `includeData`, its data (a consistent data.db snapshot + its app-prefs.json)
 * into the same envelope the marketplace uses, tagged `origin: export` and
 * UNSIGNED - so the receiver's "personal" trust tier accepts it after a
 * warning. It never reaches the secrets vault or the per-copy private store
 * (history/conversations): both live OUTSIDE the copy dir, so neither is ever
 * packed. The user picks the destination in a native save dialog (default = the
 * app's name + version + the `.tweakable-<kitSlug>` extension). `fixedOutPath`
 * (the safety copy before a data replace) writes there with no dialog and does
 * not change the remembered export folder.
 */
export async function exportAppAction(
  context: ContextServer,
  appSlug: string,
  includeData: boolean,
  fixedOutPath?: string,
): Promise<{ ok: boolean; cancelled?: boolean; path?: string; bytes?: number }> {
  if (!isValidCloneSlug(appSlug)) throw new Error(`Invalid app: ${appSlug}`);
  const home = os.homedir();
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
  const copy = pickAppCopy(listCloneSlugs(userAppsRoot));
  if (!copy || !fs.existsSync(path.join(templateDir, 'tweakable.json')))
    throw new Error(`No installed app "${appSlug}" to export.`);
  const cloneDir = path.join(userAppsRoot, copy);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-export-src-'));
  try {
    const sourceAppDir = (await stageApprovedVersion(appSlug, copy, cloneDir, staging))
      ? staging
      : templateDir;
    return await exportAppFrom(
      context,
      appSlug,
      copy,
      cloneDir,
      sourceAppDir,
      templateDir,
      includeData,
      fixedOutPath,
    );
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * exportAppAction's body, once the source is staged: `sourceAppDir` = the code
 * to pack, `cloneDir` = the copy (its data files + export id).
 */
export async function exportAppFrom(
  context: ContextServer,
  appSlug: string,
  copy: string,
  cloneDir: string,
  sourceAppDir: string,
  templateDir: string,
  includeData: boolean,
  fixedOutPath?: string,
): Promise<{ ok: boolean; cancelled?: boolean; path?: string; bytes?: number }> {
  const home = os.homedir();
  // The approved version's OWN manifest (the agent may have reshaped its
  // name/version/icon) drives the envelope metadata, falling back to the
  // original's; the on-disk appSlug (fixed by the install path) is the
  // identity, not the editable field.
  const sourceManifest = readCoreOwnedManifest(sourceAppDir);
  const templateManifest = readCoreOwnedManifest(templateDir);
  const targetKitSlug =
    sourceManifest.targetKit?.slug ?? templateManifest.targetKit?.slug ?? KIT_SLUG;
  const version = sourceManifest.version ?? templateManifest.version ?? '0.0.0';
  // The default filename is built from the APP's NAME (the manifest `name`,
  // which the assistant can change), standardized to a slug; never empty.
  const appName = sourceManifest.name?.trim() || templateManifest.name?.trim() || appSlug;

  const licenseSrcPath = path.join(
    tweakableKitRoot(KIT_SLUG, process.platform, process.env, home),
    '.tweakable',
    'LICENSE',
  );
  // The manifest icon stays inside the packed tree (resolveAppReadPath refuses
  // `../` or a planted symlink).
  const iconRel = sourceManifest.icon ?? templateManifest.icon;
  const iconSrcPath = ((): string | null => {
    if (!iconRel) return null;
    try {
      return resolveAppReadPath(sourceAppDir, iconRel);
    } catch {
      return null;
    }
  })();

  // Default filename = <standardized app name>-<version>.tweakable-<kitSlug>,
  // e.g. `tweakable-starter-app-1.21.61.tweakable-desktop` - the app name so it
  // reflects renames, the version so several exports are distinguishable. A
  // copy of an official app still under the official name says it is the
  // user's own ("tweakable-alarms-mine-1.0.4"): its version is the user's
  // number (copy-version.ts), which could otherwise read as one of ours.
  const officialName =
    !appSlug.startsWith('local-') &&
    !!templateManifest.name?.trim() &&
    appName === templateManifest.name.trim();
  const mine = officialName ? `-${context.t('mine', 'perso')}` : '';
  const defaultName = `${exportFileBaseName(appName)}${mine}-${version}${appPayloadExtension(KIT_SLUG)}`;
  // Default to the folder used for the LAST export (like most apps), falling
  // back to ~/Downloads on the first export or if that folder is missing, then
  // to the home folder when Downloads cannot be resolved (install-app.ts
  // exportDefaultDir).
  const defaultDir = exportDefaultDir(
    readConfig().lastExportDir,
    (d) => fs.existsSync(d),
    () => app.getPath('downloads'),
    os.homedir(),
  );
  const opts = {
    title: context.t('Export app', "Exporter l'application"),
    defaultPath: path.join(defaultDir, defaultName),
    filters: [
      {
        name: context.t(`App for ${KIT_SLUG}`, `Application pour ${KIT_SLUG}`),
        extensions: [appPayloadExtension(KIT_SLUG).slice(1)],
      },
      { name: context.t('All files', 'Tous les fichiers'), extensions: ['*'] },
    ],
  };
  const picked = fixedOutPath
    ? { canceled: false, filePath: fixedOutPath }
    : session.assistantWin && !session.assistantWin.isDestroyed()
      ? await dialog.showSaveDialog(session.assistantWin, opts)
      : await dialog.showSaveDialog(opts);
  if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };

  // Remember this folder so the next export defaults here instead of
  // ~/Downloads.
  if (!fixedOutPath) {
    try {
      writeConfig(context, { lastExportDir: path.dirname(picked.filePath) });
    } catch (err) {
      console.warn('[core] export-app: could not remember the last export folder:', err);
    }
  }

  // The STABLE export id (minted once, reused on every export) - stamped in the
  // envelope so the receiver recognizes a re-import of this app and updates in
  // place.
  const personalId = await ensureAppExportId(context, appSlug, copy);

  // A PAID app (or one made from a paid app) exports WITH its licensing
  // lineage - the same one New app gives (installed-licensing.ts
  // planNewAppLineage) - so the imported copy stays gated by the original: on
  // this computer it shares the original's trial clock, elsewhere it trials
  // like the original, and Pro unlocks it like the original. A free app exports
  // none.
  const lineage = planNewAppLineage({
    tweakableDir: licenseStoreDir(),
    kitSlug: KIT_SLUG,
    source: {
      slug: appSlug,
      kind:
        appSlug === BUNDLED_APP_SLUG
          ? 'starter'
          : appSlug.startsWith('local-')
            ? 'personal'
            : 'marketplace',
      major: licensingMajorOf(templateManifest.version ?? null, null, CORE_MAJOR),
      name: templateManifest.name?.trim() || null,
      pointerRaw:
        (templateManifest as Record<string, unknown>)[LINEAGE_POINTER_FIELD] ??
        storedLineagePointer(appSlug),
    },
  });

  // "With my data": snapshot the (possibly live) data.db CONSISTENTLY rather
  // than a raw copy. A snapshot failure must not abort the export - fall back
  // to a raw copy of the copy's data.db, with a warning (the packed source tree
  // holds code only).
  let dataDbSnapshotPath: string | null = null;
  if (includeData) {
    try {
      dataDbSnapshotPath = await snapshotAppDataDb(path.join(cloneDir, 'data.db'));
    } catch (err) {
      console.warn(
        '[core] export-app: consistent data.db snapshot failed; falling back to a raw copy:',
        err,
      );
      dataDbSnapshotPath = null;
    }
  }

  try {
    const res = buildExportedAppPayload({
      sourceAppDir,
      licenseSrcPath,
      iconSrcPath,
      includeData,
      // Never the live file as `dataDbSnapshotPath`: that one is deleted below.
      dataDbSnapshotPath: dataDbSnapshotPath ?? path.join(cloneDir, 'data.db'),
      extraDataFiles: [path.join(cloneDir, 'app-prefs.json')],
      descriptor: {
        slug: appSlug,
        version,
        targetKitSlug,
        coreMajor: CORE_MAJOR,
        os: osTypeForPlatform(process.platform),
        arch: process.arch === 'arm64' ? 'arm64' : 'x64',
        personalId,
        ...(lineage ? { lineage } : {}),
        ...(includeData ? { dataSavedAt: new Date().toISOString() } : {}),
      },
      outPath: picked.filePath,
      log: (m) => console.log(m),
    });
    console.log(`[core] export-app: ${appSlug}/${copy} -> ${res.outPath} (${res.bytes} bytes)`);
    return { ok: true, path: res.outPath, bytes: res.bytes };
  } finally {
    if (dataDbSnapshotPath) {
      try {
        fs.rmSync(dataDbSnapshotPath, { force: true });
      } catch (err) {
        console.warn('[core] export-app: could not remove the temp data.db snapshot:', err);
      }
    }
  }
}

/**
 * --- "Import an app..." (Settings > Global > Apps: the in-UI path + the safety
 *     net when the OS file association is lost). A native open dialog filtered
 *     to THIS Kit's `.tweakable-<kitSlug>` files, then the SAME receiver as a
 *     double-click: this Core re-executes itself DETACHED with `--install-app
 *     <file>`. The child has no TTY, so it takes the GUI path (verify
 *     fail-closed, place, wire the launcher, an error dialog on failure;
 *     `--no-launch` below keeps it from opening the app); the running app is
 *     untouched. Same-Kit other-major routing + the foreign-Kit refusal come
 *     with the receiver. Only the OBVIOUS name mistakes are answered here, in
 *     words, before anything runs.
 */
type ImportAppResult =
  // `restoreOf` = the file is the user's own backup of that app (its name) and
  // they chose to restore its data.
  | { ok: true; file: string; restoreOf?: string }
  | { ok: false; cancelled: true }
  | {
      ok: false;
      cancelled?: false;
      reason: 'other-kit' | 'unknown' | 'spawn';
      kitSlug?: string;
      file: string;
    };

export async function importAppAction(context: ContextServer): Promise<ImportAppResult> {
  const lang = context.getCurrentLang();
  const labels = {
    app: context.t(`App for ${KIT_SLUG}`, `Application pour ${KIT_SLUG}`),
    all: context.t('All files', 'Tous les fichiers'),
  };
  const opts = {
    title: context.t('Import an app', 'Importer une application'),
    properties: ['openFile' as const],
    filters: appPayloadDialogFilters(KIT_SLUG, labels),
  };
  const picked =
    session.assistantWin && !session.assistantWin.isDestroyed()
      ? await dialog.showOpenDialog(session.assistantWin, opts)
      : await dialog.showOpenDialog(opts);
  const file = picked.filePaths[0];
  if (picked.canceled || !file) return { ok: false, cancelled: true };
  const kind = classifyAppPayloadFilename(path.basename(file), KIT_SLUG);
  if (kind !== 'own')
    return {
      ok: false,
      reason: kind,
      kitSlug: kitSlugOfAppPayloadFilename(path.basename(file)) ?? undefined,
      file,
    };
  // An UNSIGNED file (a person's export) needs the personal-tier OK: asked
  // HERE, in front of this window - the receiver is a separate process whose
  // box would open behind Settings. A signed file keeps the receiver's own
  // verification (a tampered one is refused there).
  let signed = true;
  let bytes: Buffer | null = null;
  try {
    bytes = fs.readFileSync(file);
    signed =
      splitAppSignatureTrailer(bytes) !== null || fs.existsSync(`${file}.tweakable-sig.json`);
  } catch {
    // unreadable here: the receiver reports it
  }
  // The receiver's answers, asked HERE: a restore of the user's own backup, or
  // a personal install.
  const answered: string[] = [];
  let restoreOf: string | undefined;
  if (!signed) {
    // The user's own backup of an app here: restore its data in place, or
    // install it as a separate app (then the personal-tier OK below, like any
    // person's file).
    const own = bytes ? findOwnBackup(bytes) : null;
    const choice = own
      ? await askOwnBackupChoice(ContextServer.createWithLang(lang), {
          target: own,
          tty: false,
          parent: session.assistantWin,
        })
      : 'separate';
    if (choice === 'cancel') return { ok: false, cancelled: true };
    if (own && choice === 'restore') {
      answered.push('--restore-data');
      restoreOf = copyDisplayName(own.copyDir);
    } else {
      const opts = personalInstallConfirmOptions(ContextServer.createWithLang(lang));
      const answer =
        session.assistantWin && !session.assistantWin.isDestroyed()
          ? await dialog.showMessageBox(session.assistantWin, opts)
          : await dialog.showMessageBox(opts);
      if (answer.response !== 1) return { ok: false, cancelled: true };
      answered.push('--personal-confirmed', ...(own ? ['--separate-app'] : []));
    }
  }
  const env = { ...process.env };
  // The child must start as a real Electron app (the receiver shows dialogs +
  // relaunches the Core).
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    // `--no-launch`: place the app but do NOT open it (a surprise window while
    // the user is in another app is jarring). The success signal is the app
    // appearing in the Settings > Global > Apps list, where the user clicks
    // Open when they want it; a verify/place FAILURE still surfaces the
    // receiver's error dialog (the child has no TTY, so the dialog is not
    // suppressed).
    // A restore swaps the data in now when that app is open, else at its next
    // launch (it is not opened either).
    // A dev Electron (not packaged) also needs the core folder as its first
    // argument.
    const coreArgs = app.isPackaged ? [] : [app.getAppPath()];
    const args = [...coreArgs, '--install-app', file, '--no-launch', ...answered];
    // macOS: through Launch Services (`open -n`), or the receiver's questions
    // open BEHIND this window (macOS only brings to the front a process it
    // launched itself); `-W` waits for the receiver to end. `open` always exits
    // 0, so the receiver writes its exit code to a file (exit-code-file.ts).
    const bundle = ownMacAppBundle();
    const codeFile = bundle
      ? path.join(os.tmpdir(), `tweakable-import-${process.pid}-${Date.now()}.code`)
      : '';
    const child = bundle
      ? spawn('/usr/bin/open', ['-n', '-W', '-a', bundle, '--args', ...args], {
          detached: true,
          stdio: 'ignore',
          env: { ...env, [EXIT_CODE_FILE_ENV]: codeFile },
        })
      : spawn(process.execPath, [...args, ...ozoneArgsForChild(process.argv)], {
          detached: true,
          stdio: 'ignore',
          env,
        });
    // When the receiver is done (placed, failed with its error window, or
    // declined a downgrade), the open Settings reloads the Apps list - however
    // long its own questions took.
    child.on('exit', (code) => {
      sendToAssistant('shell:apps-import-done', { code: codeFile ? readExitCode(codeFile) : code });
    });
    child.unref();
    console.log(
      `[core] import-app: handed ${file} to the receiver, --no-launch (pid ${child.pid ?? '?'})`,
    );
  } catch (err) {
    console.error('[core] import-app: could not start the receiver:', err);
    return { ok: false, reason: 'spawn', file };
  }
  return { ok: true, file, ...(restoreOf ? { restoreOf } : {}) };
}

/**
 * --- Settings > Global > Apps: the Kit-wide list of installed apps. This lists
 *     every app INSTALLED on this Kit + major (one row per app, by its on-disk
 *     appSlug), and lets the user OPEN another one or REMOVE one. `current` is
 *     the app this window is running, which can be neither opened again nor
 *     removed. The scan + manifest read is the pure `listInstalledAppRows`
 *     (install-app.ts, unit-tested); here we only add the `current` flag. ---
 *     `starter` marks the Kit's own starter app ("New app" offers it first).
 *     `newApp` marks one made with "New app" (its copy's CloneMeta) - Remove
 *     words its note differently.
 */
type InstalledAppEntry = InstalledAppRow & { current: boolean; starter: boolean; newApp: boolean };

export function listInstalledAppsForUi(): {
  supported: boolean;
  apps: InstalledAppEntry[];
  kitSlug: string;
} {
  // `kitSlug` lets the UI show the real `.tweakable-<kitSlug>` extension (not a
  // literal "<kit>" placeholder).
  // Only an installed launch has the template/copy layout to list (a dev launch
  // hides the Global section).
  if (!session.cloneSlug) return { supported: false, apps: [], kitSlug: KIT_SLUG };
  const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, process.env, os.homedir());
  const currentSeg = currentAppSegment();
  const apps = listInstalledAppRows(
    appsRoot,
    CORE_MAJOR,
    path.join(app.getPath('userData'), 'apps'),
  ).map((row) => ({
    ...row,
    current: row.slug === currentSeg,
    starter: row.slug === BUNDLED_APP_SLUG,
    newApp: readCloneMeta(`${row.slug}/main`)?.newApp === true,
  }));
  return { supported: true, apps, kitSlug: KIT_SLUG };
}

/**
 * Open another installed app in ITS OWN window (the current app keeps
 * running) - the same gesture as its menu launcher: re-exec this Core detached
 * with `--app=<slug>`. Shell-gated by the IPC handler.
 */
export function openInstalledAppAction(appSlug: string): { ok: true } {
  if (!isValidCloneSlug(appSlug)) throw new Error(`Invalid app name: ${appSlug}`);
  if (appSlug === currentAppSegment()) throw new Error('That app is already open.');
  const templateDir = tweakableKitAppTemplateDir(
    KIT_SLUG,
    appSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    os.homedir(),
  );
  if (!fs.existsSync(path.join(templateDir, 'tweakable.json'))) {
    throw new Error(`No such app: ${appSlug}`);
  }
  const env = { ...process.env };
  // The child must start as a real Electron app (it opens a window), not as
  // plain node.
  delete env.ELECTRON_RUN_AS_NODE;
  // A dev Electron (not packaged) also needs the core folder as its first
  // argument.
  const coreArgs = app.isPackaged ? [] : [app.getAppPath()];
  const child = spawn(
    process.execPath,
    [...coreArgs, '--app', appSlug, ...ozoneArgsForChild(process.argv)],
    {
      detached: true,
      stdio: 'ignore',
      env,
    },
  );
  child.unref();
  console.log(`[core] open-app: launched ${appSlug} (pid ${child.pid ?? '?'})`);
  return { ok: true };
}

/**
 * Remove an installed app: drop its template + launcher, KEEP every copy +
 * data.
 * The running app can never remove itself. Shell-gated by the IPC handler.
 * Windows: then revokes the kept copies' shared-folder grants, skipping a copy
 * that is running.
 */
export async function uninstallAppFromUiAction(
  context: ContextServer,
  appSlug: string,
): Promise<{ ok: true; keptCopies: number }> {
  if (!isValidCloneSlug(appSlug)) throw new Error(`Invalid app name: ${appSlug}`);
  if (appSlug === currentAppSegment()) {
    throw new Error('You cannot remove the app that is currently running.');
  }
  const { keptCopies } = uninstallAppBySlug(appSlug);
  console.log(
    `[core] app removed from Settings > Global > Apps: "${appSlug}" (${keptCopies.length} copies kept)`,
  );
  if (process.platform === 'win32') {
    try {
      logUninstallRevoke(
        '[core] app removed:',
        await revokeUninstalledWinCageGrants(context, appSlug),
      );
    } catch (err) {
      // The app IS removed; a kept copy's next launch still revokes what is
      // left.
      console.error(
        "[core] app removed: could not revoke the kept copies' shared-folder grants:",
        err,
      );
    }
  }
  return { ok: true, keptCopies: keptCopies.length };
}

/**
 * Settings > Global > Apps: import, list, open, new, export, uninstall.
 */
export function registerAppsIpc(): void {
  // Import an app (Settings > Global > Apps): shell-gated - the agent-editable
  // app must never install apps.
  ipcMain.handle('apps:import', (e) => {
    if (!isShellSender(e)) throw new Error('an app can only be imported from the shell');
    return importAppAction(ContextServer.createBasic());
  });
  // The Kit-wide installed-apps list (read-only); open + remove are shell-gated
  // so the agent-editable app can never launch a sibling app or remove one.
  ipcMain.handle('apps:list', () => listInstalledAppsForUi());
  ipcMain.handle('apps:open', (e, slug: unknown) => {
    if (!isShellSender(e)) throw new Error('an app can only be opened from the shell');
    return openInstalledAppAction(String(slug ?? ''));
  });
  // "New app": a new personal app started from an installed app (as installed,
  // or as it is now), then opened in its own window (the user just asked for
  // it). Shell-gated like import.
  ipcMain.handle('apps:new', async (e, sourceSlug: unknown, name: unknown, from: unknown) => {
    if (!isShellSender(e)) throw new Error('an app can only be created from the shell');
    const slug = await createNewApp(
      ContextServer.createBasic(),
      String(sourceSlug ?? ''),
      String(name ?? ''),
      from === 'current' ? 'current' : 'installed',
    );
    openInstalledAppAction(slug);
    return { ok: true, slug };
  });
  // Export an installed app to a shareable file. Shell-gated: the
  // agent-editable app must never export (exfiltrate) itself or another app.
  // `includeData` carries its data.db (for moving to your own computer);
  // omitted/false = a fresh-start export for a friend.
  ipcMain.handle('apps:export', async (e, slug: unknown, includeData: unknown) => {
    if (!isShellSender(e)) throw new Error('an app can only be exported from the shell');
    return exportAppAction(ContextServer.createBasic(), String(slug ?? ''), includeData === true);
  });
  ipcMain.handle('apps:uninstall', (e, slug: unknown) => {
    if (!isShellSender(e)) throw new Error('an app can only be removed from the shell');
    return uninstallAppFromUiAction(ContextServer.createBasic(), String(slug ?? ''));
  });
}
