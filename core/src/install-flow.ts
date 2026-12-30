// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// install-flow.ts - getting an app onto this machine: receiving an app file
// (verify, ask, place, wire, launch), replacing an installed app (its data
// kept, or replaced after a safety export), restoring your own backup, a new
// app of your own from the starter, and the bundled starter installed + the app
// chosen at launch.
//==============================================================================

import { kitTooOldFor } from './kit-min-version';
import { readCoreOwnedManifest } from './manifest';
import { app, dialog, BrowserWindow } from 'electron';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manifestAppName, singleLineText } from './launcher-sync';
import { placeAndWireApp } from './app-launchers';
import {
  appStoreDirOf,
  isValidCloneSlug,
  tweakableKitAppTemplateDir,
  tweakableKitAppsRoot,
  tweakableKitUserAppsRoot,
  tweakableKitCoreDir,
  tweakableKitRoot,
  type AppDirSource,
  classifyAppLaunch,
  ambiguousLaunchMessage,
} from './app-location';
import { writeUpdatePending, readUpdatePending, hasChangesSinceInstall } from './app-update';
import { officialVersionOf } from './official-update';
import { showChoiceDialog } from './choice-dialog';
import {
  NewAppFrom,
  mintPersonalId,
  stageApprovedVersion,
  snapshotAppDataDb,
  exportAppAction,
} from './apps-actions';
import { type VerifyResult, verifyKitArtifactBytes } from './artifact-verifier';
import { cliArgValueEitherForm } from './cli-modes';
import {
  readTemplateVersion,
  pickAppCopy,
  listCloneSlugs,
  buildInitialCloneMeta,
  createCloneFromTemplate,
} from './clones';
import { ContextServer } from './context-server';
import { fatalExit, exitCore, relaunchCore } from './core-exit';
import { resolveAppDataDir } from './app-data-dir';
import { dataFilesIn, clearPendingData, fileDataProblem, stagePendingData } from './data-replace';
import { openCoreDb } from './first-config';
import { errorText } from './error-text';
import { freeFilePath } from './free-file-path';
import {
  isOwnAppPayloadFilename,
  type AppSignatureSidecar,
  normalizeNewAppName,
  personalAppSlugFromId,
  localAppSlug,
  appPayloadExtension,
  splitAppSignatureTrailer,
  extractAppFile,
  type PayloadAppJson,
  readAppFileJson,
  isValidPersonalId,
  canKeepChangesOnUpdate,
  exportDefaultDir,
  exportFileBaseName,
  peekPayload,
  findExportSourceCopy,
  placeApp,
  signatureRefusalText,
} from './install-app';
import { planNewAppLineage, LINEAGE_POINTER_FIELD, writeAppLineage } from './installed-licensing';
import {
  readInstanceLock,
  instanceLockPath,
  probeInstanceReply,
  INSTANCE_UPDATE_COMMAND,
} from './instance-lock';
import {
  KIT_SLUG,
  KIT_NAME,
  CORE_MAJOR,
  BUNDLED_APP_SLUG,
  ASSISTANT_ICON,
  INSTALL_DIR,
  processLaunchInputs,
  readCoreVersion,
} from './kit-identity';
import { licenseStoreDir, rememberLineage } from './license-actions';
import { localDataInfo } from './linked-data';
import { session } from './session-state';
import { writeCloneMeta, readConfig, readAppliedOid } from './shell-config';
import type { SignedManifest, KitSignature } from './signing-manifest';
import { compareVersions } from './version-compare';
import { dateLocale, isNoAnswer, isYesAnswer } from './i18n';

/**
 * The App-alone INSTALL target: the per-Kit `.tweakable-<kitSlug>` payload the
 * Core is asked to receive + place.
 * Reached two ways:
 *   - a `.tweakable-<kitSlug>` file association / "Open with" / in-app import:
 *     the Kit installer registers the command as `"<coreExe>" --install-app
 *     "%1"`, so argv carries `--install-app <file>` (any extension);
 *   - a bare positional (a drag of the file onto the Core exe): accepted only
 *     for OUR Kit's own `.tweakable-<kitSlug>`.
 */
export function installAppTarget(argv: string[]): string | null {
  const flagged = cliArgValueEitherForm('--install-app');
  if (flagged) return flagged;
  const bare = argv
    .slice(1)
    .find((a) => !a.startsWith('-') && isOwnAppPayloadFilename(a, KIT_SLUG));
  return bare ?? null;
}

/**
 * Verify a downloaded App payload against the embedded ring (fail-closed). The
 * signature travels one of two ways; both end at verifyKitArtifactBytes over
 * the PURE payload head:
 *   1. an appended MAGIC-framed TRAILER inside the file itself (the marketplace
 *      download / a friend's export - one self-contained file the user
 *      double-clicks); `head` is the payload minus the trailer.
 *   2. a sibling `<file>.tweakable-sig.json` (the `--verify-artifact`
 *      convention / a manually-signed file); the whole file is the payload.
 * Returns the verify result AND the pure payload `head` to extract from
 * (node-tar rejects the trailer). `preRead` is the file's bytes (already read
 * once) + any split trailer, so we neither re-read nor re-split.
 */
function verifyDownloadedPayload(
  file: string,
  fileBytes: Buffer,
  trailer: { head: Buffer; sidecar: AppSignatureSidecar } | null,
): { result: VerifyResult; head: Buffer } {
  if (trailer) {
    const result = verifyKitArtifactBytes(
      trailer.head,
      trailer.sidecar.manifest as SignedManifest,
      trailer.sidecar.signature as KitSignature,
    );
    return { result, head: trailer.head };
  }
  const sidePath = `${file}.tweakable-sig.json`;
  let sidecar: { manifest: SignedManifest; signature: KitSignature };
  try {
    sidecar = JSON.parse(fs.readFileSync(sidePath, 'utf8'));
  } catch (err) {
    return {
      result: {
        ok: false,
        reason: 'read-error',
        detail: `no signature: the file carries no signature trailer and no sibling sidecar ${sidePath} was found (${errorText(err)})`,
      },
      head: fileBytes,
    };
  }
  return {
    result: verifyKitArtifactBytes(fileBytes, sidecar.manifest, sidecar.signature),
    head: fileBytes,
  };
}

/**
 * The files that carry a copy's DATA rather than its code (agent-git
 * NEVER_TRACK minus the window geometry): the database and the app's own
 * settings. "As it is now" brings them; the code comes from history.
 */
const NEW_APP_DATA_FILES = ['data.db', 'app-prefs.json'] as const;

/**
 * "New app": start a NEW personal app `local-<personalId>` from an installed
 * app - its own template, first copy, Start-menu and "Open with" entries and
 * uninstall - instead of another version of the source. `from` = the source as
 * installed (its template) or as it is now (its copy's applied version, never
 * unapproved edits - a new app adopts its tree as its first baseline, so
 * pending edits would bypass the approval gate - plus a consistent snapshot of
 * its data, into the new app's copy only). The source is never touched; the
 * chosen name goes into the new template's manifest, so the launchers show it
 * with no launcher-sync customization. A snapshot: a later update of the source
 * never refreshes this app. Returns the new app slug. Throws on a bad name, a
 * missing source, or a placement failure.
 */
export async function createNewApp(
  context: ContextServer,
  sourceSlug: string,
  rawName: string,
  from: NewAppFrom,
): Promise<string> {
  const name = normalizeNewAppName(rawName);
  if (!name)
    throw new Error(
      context.t(
        'The new app needs a name (one line, at most 80 characters).',
        "La nouvelle application a besoin d'un nom (une ligne, 80 caractères au plus).",
        'Die neue App braucht einen Namen (eine Zeile, höchstens 80 Zeichen).',
        'La nueva app necesita un nombre (una línea, 80 caracteres como máximo).',
        '新しいアプリには名前が必要です（1行、80文字以内）。',
      ),
    );
  if (!isValidCloneSlug(sourceSlug)) throw new Error(`Invalid app: ${sourceSlug}`);
  const home = os.homedir();
  const sourceTemplate = tweakableKitAppTemplateDir(
    KIT_SLUG,
    sourceSlug,
    CORE_MAJOR,
    process.platform,
    process.env,
    home,
  );
  const sourceVersion = readTemplateVersion(sourceTemplate);
  if (!sourceVersion)
    throw new Error(
      context.t(
        `No installed app "${sourceSlug}" to start from.`,
        `Aucune application installée « ${sourceSlug} » à partir de laquelle commencer.`,
        `Keine installierte App „${sourceSlug}“ als Ausgangspunkt.`,
        `No hay ninguna app instalada “${sourceSlug}” desde la que empezar.`,
        `開始元となるインストール済みアプリ「${sourceSlug}」がありません。`,
      ),
    );
  // A fresh id never names an app already here (12 random chars - a clash is a
  // re-roll, not an error).
  const appsRoot = tweakableKitAppsRoot(KIT_SLUG, process.platform, process.env, home);
  let personalId = await mintPersonalId();
  while (fs.existsSync(path.join(appsRoot, personalAppSlugFromId(personalId))))
    personalId = await mintPersonalId();
  const appSlug = personalAppSlugFromId(personalId);
  // The licensing identity is the source's INSTALLED one (its template
  // version + manifest), whatever `from` is: the copy's manifest is
  // agent-editable and has no say in the gate.
  const sourceMajor = Number(sourceVersion.split('.')[0]) || CORE_MAJOR;
  const sourceManifest = readCoreOwnedManifest(sourceTemplate) as Record<string, unknown>;

  // "As it is now": the source copy's applied version, staged in a temp dir
  // that becomes the new template.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-new-app-'));
  const snapshots: string[] = [];
  try {
    let sourceAppDir = sourceTemplate;
    let sourceCopyDir: string | null = null;
    // Where the source copy's data is: its store once it was launched under
    // this Kit, else still its own folder (app-data-dir.ts).
    let sourceDataDir: string | null = null;
    if (from === 'current') {
      const userAppsRoot = tweakableKitUserAppsRoot(
        KIT_SLUG,
        sourceSlug,
        CORE_MAJOR,
        process.platform,
        process.env,
        home,
      );
      const copy = pickAppCopy(listCloneSlugs(userAppsRoot));
      if (copy) {
        sourceCopyDir = path.join(userAppsRoot, copy);
        sourceDataDir = resolveAppDataDir(
          sourceCopyDir,
          appStoreDirOf(app.getPath('userData'), sourceSlug, copy),
        );
        if (await stageApprovedVersion(context, sourceSlug, copy, sourceCopyDir, staging)) {
          sourceAppDir = staging;
        } else {
          // Never launched: nothing was ever approved, so its code is the
          // original's.
          console.log(
            `[new-app] "${sourceSlug}" has no approved version yet - starting from its original`,
          );
        }
      }
    }

    // A new app from a PAID app keeps that app's gate (installed-licensing.ts
    // planNewAppLineage): the record is written BEFORE the app exists, so the
    // app is never placed without it.
    const tweakDir = licenseStoreDir();
    const lineage = planNewAppLineage({
      tweakableDir: tweakDir,
      kitSlug: KIT_SLUG,
      source: {
        slug: sourceSlug,
        kind:
          sourceSlug === BUNDLED_APP_SLUG
            ? 'starter'
            : sourceSlug.startsWith('local-')
              ? 'personal'
              : 'marketplace',
        major: sourceMajor,
        name: typeof sourceManifest.name === 'string' ? sourceManifest.name : null,
        pointerRaw: sourceManifest[LINEAGE_POINTER_FIELD],
      },
    });
    if (lineage?.record != null) writeAppLineage(tweakDir, appSlug, lineage.record);
    if (lineage) rememberLineage(appSlug, lineage.pointer);
    console.log(
      `[new-app] "${name}" from "${sourceSlug}" ${from === 'current' ? 'as it is now' : 'as installed'}` +
        ` -> ${appSlug}` +
        (lineage ? ` (gated as ${lineage.pointer.slug} v${lineage.pointer.major})` : ''),
    );
    try {
      const res = placeAndWireApp({
        appSlug,
        sourceAppDir,
        licenseSrcPath: null,
        iconsDir: null,
        marker: { major: sourceMajor, record: null },
        // The pointer is the lineage's second signal; with no lineage, an
        // undefined value drops any pointer the source carried (a free source's
        // manifest has no say in this app's gate).
        templateManifestPatch: { name, personalId, [LINEAGE_POINTER_FIELD]: lineage?.pointer },
        personal: true,
      });
      // Its copy's core-owned record: made with New app (the Remove note), and
      // its export id = its own id, so a file exported from it re-imports into
      // this same `local-<personalId>` (back onto its kept copy after a
      // Remove) - not into a second app.
      if (res.initialCloneDir) {
        const copy = path.basename(res.initialCloneDir);
        const template = path.resolve(res.initialCloneDir, '..', '..', 'template');
        writeCloneMeta(context, `${appSlug}/${copy}`, {
          ...buildInitialCloneMeta(copy, template, Date.now()),
          exportId: personalId,
          newApp: true,
        });
      }
      // "As it is now" brings the data, into the new app's copy only (its
      // original stays code, so a later "as installed" from it never carries
      // this data). The database through SQLite's backup API: the source may be
      // running. Placed in the new copy's folder, like an installed file's
      // data: that copy's first launch takes it into its store.
      if (sourceDataDir && res.initialCloneDir) {
        for (const file of NEW_APP_DATA_FILES) {
          const src = path.join(sourceDataDir, file);
          const dst = path.join(res.initialCloneDir, file);
          if (file === 'data.db') {
            const snap = await snapshotAppDataDb(src);
            if (snap) {
              snapshots.push(snap);
              fs.copyFileSync(snap, dst);
            } else {
              fs.rmSync(dst, { force: true }); // none at the source: none here either
            }
          } else if (fs.existsSync(src)) {
            fs.copyFileSync(src, dst);
          }
        }
      }
    } catch (err) {
      writeAppLineage(tweakDir, appSlug, null);
      throw err;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    for (const snap of snapshots) fs.rmSync(snap, { force: true });
  }
  return appSlug;
}

/**
 * Derive the collision-proof `local-*` on-disk slug for a PERSONAL (unsigned)
 * app install: base it on the FILE the user named (minus the
 * `.tweakable-<kitSlug>` extension), then delegate to the pure `localAppSlug`
 * (slugify + `local-` prefix + uniquify against what is already installed under
 * apps/). Fail- soft on an unreadable apps root.
 */
function deriveLocalAppSlug(payloadFile: string, fallbackSlug: string, appsRoot: string): string {
  const rawBase = path.basename(payloadFile).replace(/\.tweakable-[^.]*$/i, '') || fallbackSlug;
  const existing: string[] = ((): string[] => {
    try {
      return fs
        .readdirSync(appsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return [];
    }
  })();
  return localAppSlug(rawBase, existing);
}

/**
 * The PERSONAL-tier warning (an UNSIGNED app file - a person's export): two
 * buttons, Cancel the default. Shown by the receiver on a double-click, and by
 * "Import an app..." in front of its own window BEFORE the receiver starts (a
 * separate process's box would open behind Settings).
 */
export function personalInstallConfirmOptions(context: ContextServer): Electron.MessageBoxOptions {
  return {
    type: 'warning',
    icon: ASSISTANT_ICON,
    buttons: [
      context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル'),
      context.t(
        'Install anyway',
        'Installer quand même',
        'Trotzdem installieren',
        'Instalar de todos modos',
        'それでもインストール',
      ),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: context.t(
      'Install an app from a person?',
      "Installer une application reçue d'une personne ?",
      'Eine App von einer Person installieren?',
      '¿Instalar una app de una persona?',
      '個人から受け取ったアプリをインストールしますか？',
    ),
    message: context.t(
      'This app was not reviewed by Tweakable.',
      "Cette application n'a pas été vérifiée par Tweakable.",
      'Diese App wurde nicht von Tweakable geprüft.',
      'Tweakable no ha revisado esta app.',
      'このアプリはTweakableによる審査を受けていません。',
    ),
    detail: context.t(
      'It came from a person, not from Tweakable. Installing it lets it run programs on your ' +
        'computer. Install it only if you trust who gave it to you.',
      "Elle provient d'une personne, pas de Tweakable. L'installer lui permet " +
        "d'exécuter des programmes sur votre ordinateur. Ne l'installez que si vous faites confiance " +
        "à la personne qui vous l'a donnée.",
      'Sie stammt von einer Person, nicht von Tweakable. Wenn du sie installierst, kann sie Programme auf deinem Computer ausführen. Installiere sie nur, wenn du der Person vertraust, die sie dir gegeben hat.',
      'Viene de una persona, no de Tweakable. Instalarla le permite ejecutar programas en tu equipo. Instálala solo si confías en quien te la dio.',
      'これはTweakableではなく、個人から提供されたものです。インストールすると、コンピューター上でプログラムを実行できるようになります。提供者を信頼できる場合にのみインストールしてください。',
    ),
  };
}

/**
 * Receive + place a downloaded per-Kit `.tweakable-<kitSlug>` App payload.
 * Verify-before-place FAIL-CLOSED against the embedded ring, route to the right
 * Core (same Kit, other major -> re-exec that Core; foreign Kit -> fail
 * closed), then place the template + initial clone + the LICENSE (the SHARED
 * placeApp rule), wire the OS launcher (Windows shortcut / Linux .desktop), and
 * launch the app - the Core the user already installed does the work (no
 * per-App installer). GUI on the double-click path (an error dialog on failure;
 * the launched app is the success signal); `--headless` keeps it console +
 * exit-code only (CLI / e2e). `--force` installs despite a failed check;
 * `--skip-verify` skips it; `--no-launch` stops after place;
 * `--personal-confirmed` = the personal-tier warning was already answered
 * (Import an app...) - it skips only that question, never a check.
 * An app that is already installed asks Replace / Cancel first
 * (askReplaceInstalled); `--replace` answers it on a headless run, which
 * otherwise only refreshes the template. A file that is the user's own backup
 * of an app here asks to restore its data in place (askOwnBackupChoice);
 * `--restore-data` / `--separate-app` answer it.
 *   tweakable --install-app <file.tweakable-<kitSlug>> [--force]
 *     [--skip-verify] [--headless] [--no-launch] [--personal-confirmed]
 *     [--replace]
 *     [--replace-data] [--restore-data] [--separate-app]
 * `explicitFile` overrides the argv-derived target: macOS delivers a
 * double-clicked file via the `open-file` event, NOT argv (installAppTarget
 * can't see it), so the darwin cold-launch path passes the captured path here.
 */
export async function runInstallAppFlow(explicitFile?: string): Promise<void> {
  // This process has no window and no timer of its own, so after a native
  // question box (GTK) closes nothing wakes the main loop to deliver the answer
  // (the click can come back many seconds late). A no-op tick keeps the loop
  // awake until the process exits (it always ends through exitCore / fatalExit
  // / relaunchCore).
  setInterval(() => {}, 100);
  const headless = process.argv.includes('--headless');
  const noLaunch = headless || process.argv.includes('--no-launch');
  // On an interactive terminal (the `--install-app` CLI / the "With the Kit"
  // bundle) failures print to stderr, which the user can see - a MODAL error
  // dialog there is redundant AND blocks with no one to dismiss it (e.g. a
  // headless / server install). Show the dialog only on the GUI double-click
  // path (no TTY, not headless), where stderr is invisible and the window is
  // the only channel.
  const suppressDialog = headless || !!process.stdin.isTTY;
  // The user-facing failure text (dialog on the GUI path, stderr on a TTY)
  // follows the OS language; diagnostic detail (paths, reasons, `[install-app]
  // ...` log lines) stays as-is. Same locale rule as askLaunchNowOnTty.
  const context = ContextServer.createForLocale(app.getLocale());
  const exitFail = (msg: string, code = 1): Promise<void> => {
    console.error(`[install-app] ${msg}`);
    const title = context.t(
      'Tweakable - could not install the app',
      "Tweakable - impossible d'installer l'application",
      'Tweakable - App konnte nicht installiert werden',
      'Tweakable - no se pudo instalar la app',
      'Tweakable：アプリをインストールできませんでした',
    );
    return fatalExit(context, title, msg, code, suppressDialog);
  };

  const target = explicitFile ?? installAppTarget(process.argv);
  if (!target)
    return exitFail(
      context.t(
        `usage: tweakable --install-app <file${appPayloadExtension(KIT_SLUG)}>`,
        `usage : tweakable --install-app <fichier${appPayloadExtension(KIT_SLUG)}>`,
        `Verwendung: tweakable --install-app <Datei${appPayloadExtension(KIT_SLUG)}>`,
        `uso: tweakable --install-app <file${appPayloadExtension(KIT_SLUG)}>`,
        `使い方：tweakable --install-app <file${appPayloadExtension(KIT_SLUG)}>`,
      ),
      2,
    );
  const payloadFile = path.resolve(target);
  if (!fs.existsSync(payloadFile))
    return exitFail(
      context.t(
        `payload not found: ${payloadFile}`,
        `fichier introuvable : ${payloadFile}`,
        `Datei nicht gefunden: ${payloadFile}`,
        `no se encontró el contenido: ${payloadFile}`,
        `ペイロードが見つかりません：${payloadFile}`,
      ),
    );

  const force = process.argv.includes('--force');
  const skipVerify = process.argv.includes('--skip-verify');
  const personalConfirmed = process.argv.includes('--personal-confirmed');

  // Read the file once, then split off any appended signature TRAILER:
  // `payloadBytes` is the PURE gzip'd-tar head we verify + extract (node-tar
  // rejects the trailer's trailing bytes). No trailer -> the whole file.
  // A file that is there but cannot be read (macOS: a folder this Kit was not
  // allowed into) is said, never left to end this receiver without a word.
  let fileBytes: Buffer;
  try {
    fileBytes = fs.readFileSync(payloadFile);
  } catch (err) {
    return exitFail(
      context.t(
        `the file could not be read: ${payloadFile} (${errorText(err)})`,
        `le fichier n'a pas pu être lu : ${payloadFile} (${errorText(err)})`,
        `die Datei konnte nicht gelesen werden: ${payloadFile} (${errorText(err)})`,
        `no se pudo leer el archivo: ${payloadFile} (${errorText(err)})`,
        `ファイルを読み取れませんでした：${payloadFile}（${errorText(err)}）`,
      ),
    );
  }
  const trailer = splitAppSignatureTrailer(fileBytes);
  const payloadBytes = trailer ? trailer.head : fileBytes;

  // Is a signature PRESENT at all (a trailer inside the file, or a sibling
  // sidecar)? This - NOT the payload's own `origin` field - decides the trust
  // tier: present + valid = REVIEWED (marketplace); present + invalid =
  // TAMPERED (refused); ABSENT = PERSONAL (a friend's export / a moved copy -
  // installs after an explicit warning, never silently).
  const signaturePresent = trailer !== null || fs.existsSync(`${payloadFile}.tweakable-sig.json`);
  // Set true when we install an UNSIGNED personal app, so placement routes it
  // into the `local-*` namespace (below) where it can never collide with a
  // marketplace / reserved slug.
  let personalInstall = false;

  // The PERSONAL-tier warning confirm (GUI double-click path only). Two
  // buttons; Cancel is the default.
  const confirmPersonalInstall = async (): Promise<boolean> => {
    const opts = personalInstallConfirmOptions(context);
    const picked =
      session.assistantWin && !session.assistantWin.isDestroyed()
        ? await dialog.showMessageBox(session.assistantWin, opts)
        : await dialog.showMessageBox(opts);
    return picked.response === 1;
  };

  // The DOWNGRADE confirm (GUI path only): a re-imported personal export is
  // OLDER than the copy already installed under the same stable id. placeApp
  // re-seeds the template whenever versions merely DIFFER, so an older file
  // would silently replace a newer one - guard it. Cancel is the default. A
  // newer / same-version re-import needs no confirm (it is the expected
  // update-in-place).
  const confirmPersonalDowngrade = async (
    installedVer: string,
    fileVer: string,
  ): Promise<boolean> => {
    const opts = {
      type: 'warning' as const,
      icon: ASSISTANT_ICON,
      buttons: [
        context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル'),
        context.t(
          'Install older version',
          "Installer l'ancienne version",
          'Ältere Version installieren',
          'Instalar versión anterior',
          '古いバージョンをインストール',
        ),
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: context.t(
        'Install an older version?',
        'Installer une version plus ancienne ?',
        'Eine ältere Version installieren?',
        '¿Instalar una versión anterior?',
        '古いバージョンをインストールしますか？',
      ),
      message: context.t(
        `You already have a newer version of this app (${installedVer}).`,
        `Vous avez déjà une version plus récente de cette application (${installedVer}).`,
        `Du hast bereits eine neuere Version dieser App (${installedVer}).`,
        `Ya tienes una versión más reciente de esta app (${installedVer}).`,
        `このアプリの新しいバージョン（${installedVer}）がすでにあります。`,
      ),
      detail: context.t(
        `This file is version ${fileVer}, which is older. Installing it will replace this app's original with the older version (your changes and data are kept).`,
        `Ce fichier est la version ${fileVer}, plus ancienne. L'installer remplacera l'original de cette application par l'ancienne version (vos modifications et vos données sont conservées).`,
        `Diese Datei ist Version ${fileVer}, also älter. Bei der Installation wird das Original dieser App durch die ältere Version ersetzt (deine Änderungen und Daten bleiben erhalten).`,
        `Este archivo es la versión ${fileVer}, que es más antigua. Al instalarlo, el original de esta app se reemplazará por la versión más antigua (se conservan tus cambios y tus datos).`,
        `このファイルはバージョン${fileVer}で、より古いバージョンです。インストールすると、このアプリの元のバージョンが古いバージョンに置き換えられます（変更とデータは保持されます）。`,
      ),
    };
    const picked =
      session.assistantWin && !session.assistantWin.isDestroyed()
        ? await dialog.showMessageBox(session.assistantWin, opts)
        : await dialog.showMessageBox(opts);
    return picked.response === 1;
  };

  // The user's OWN backup of an app here: restore its data in place, or install
  // it as a separate app (the default with no one to ask - headless), or
  // cancel. `--restore-data` / `--separate-app` = already answered (Import an
  // app... asks in front of its window).
  const ownBackup = signaturePresent ? null : findOwnBackup(payloadBytes);
  if (ownBackup) {
    const choice = process.argv.includes('--restore-data')
      ? 'restore'
      : process.argv.includes('--separate-app') || headless
        ? 'separate'
        : await askOwnBackupChoice(context, { target: ownBackup, tty: !!process.stdin.isTTY });
    console.log(`[install-app] backup of "${ownBackup.appSlug}": ${choice}.`);
    if (choice === 'cancel') {
      exitCore(0);
      return;
    }
    if (choice === 'restore')
      return runOwnBackupRestore(context, {
        target: ownBackup,
        payloadBytes,
        suppressDialog,
        noLaunch,
      });
  }

  // 1. Establish trust (fail-closed) unless explicitly skipped.
  if (skipVerify) {
    console.warn('[install-app] signature check SKIPPED (--skip-verify).');
  } else if (!signaturePresent) {
    // PERSONAL tier: no signature at all. Installing runs an unconfined
    // backend, so require an explicit OK.
    if (force) {
      personalInstall = true;
      console.warn('[install-app] no signature (personal export) - installing due to --force.');
    } else if (personalConfirmed) {
      personalInstall = true;
      console.warn(
        '[install-app] no signature (personal export) - installing, confirmed in Import an app...',
      );
    } else if (suppressDialog) {
      // Headless / CLI / TTY: no place to show the warning confirm. Fail closed
      // with guidance. (Keeps the "signature check failed" phrase the e2e +
      // scripts key on; the detail explains it is unsigned.)
      return exitFail(
        context.t(
          `signature check failed (no signature: this app is not signed by Tweakable - it looks like a ` +
            `personal export). Install it from the Kit's assistant (Settings > Global > Apps > Import an ` +
            `app...), where you can confirm the warning, or pass --force if you trust the sender.`,
          `échec de la vérification de la signature (aucune signature : cette application n'est pas signée ` +
            `par Tweakable - elle semble être un export personnel). Installez-la depuis l'assistant du Kit ` +
            `(Paramètres > Global > Applications > Importer une application...), où vous pourrez confirmer ` +
            `l'avertissement, ou passez --force si vous faites confiance à l'expéditeur.`,
          'Signaturprüfung fehlgeschlagen (keine Signatur: Diese App ist nicht von Tweakable signiert - sie sieht nach einem persönlichen Export aus). Installiere sie über den Assistenten des Kits (Einstellungen > Global > Apps > App importieren...), wo du die Warnung bestätigen kannst, oder übergib --force, wenn du dem Absender vertraust.',
          'falló la comprobación de la firma (sin firma: esta app no está firmada por Tweakable - parece una exportación personal). Instálala desde el asistente del Kit (Ajustes > Global > Apps > Importar una app...), donde puedes confirmar el aviso, o usa --force si confías en quien la envía.',
          '署名の確認に失敗しました（署名がありません：このアプリはTweakableによって署名されておらず、個人的なエクスポートのようです）。Kitのアシスタント（設定 > グローバル > アプリ > アプリをインポート...）からインストールすれば警告を確認できます。送信者を信頼する場合は--forceを指定してください。',
        ),
      );
    } else {
      // GUI double-click: show the personal-tier warning; a decline quits
      // cleanly (no error dialog).
      if (!(await confirmPersonalInstall())) {
        console.log('[install-app] personal install declined by the user.');
        exitCore(0);
        return;
      }
      personalInstall = true;
      console.warn(
        '[install-app] no signature (personal export) - installing after explicit user OK.',
      );
    }
  } else {
    // A signature is present: it must be valid, else the file is TAMPERED
    // (refused, no GUI override).
    const { result: v } = verifyDownloadedPayload(payloadFile, fileBytes, trailer);
    if (v.ok) {
      console.log(`[install-app] signature OK (keyid ${v.keyid}).`);
    } else if (force) {
      console.warn(
        `[install-app] signature check FAILED (${v.reason}) - continuing due to --force.`,
      );
    } else {
      return exitFail(signatureRefusalText(v, suppressDialog, context));
    }
  }

  // 2. Extract, validate, place (all under a temp dir cleaned up either way).
  const home = os.homedir();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-install-'));
  // Assigned in the try's final statement; the catch always returns, so it is
  // definitely set if we fall through.
  let launchAppSlug: string | null;
  // Its name, for the "Launch ... now?" question ('' = none declared); set
  // with launchAppSlug.
  let launchAppName: string;
  // The copy's private store dir when the user chose to REPLACE the installed
  // version, else null.
  let replaceStoreDir: string | null = null;
  // The user also chose to replace the copy's data with the file's, and it is
  // staged (data-replace.ts).
  let replaceData = false;
  // The user chose to update and KEEP their changes (app-update.ts
  // updateCopyKeepingChanges) rather than replace them.
  let keepChanges = false;
  try {
    extractAppFile(payloadBytes, tmp, context);
    const envelopeDir = path.join(tmp, '.tweakable');
    const sourceAppDir = path.join(tmp, 'app');
    const appJson: PayloadAppJson = readAppFileJson(envelopeDir, context);
    if (!fs.existsSync(path.join(sourceAppDir, 'tweakable.json')))
      throw new Error(
        context.t(
          `payload is missing its app/ source (no ${sourceAppDir}/tweakable.json)`,
          `la charge utile n'a pas de source app/ (${sourceAppDir}/tweakable.json absent)`,
          `der Paketdatei fehlt ihre app/-Quelle (keine ${sourceAppDir}/tweakable.json)`,
          `falta la fuente app/ en el contenido (no hay ${sourceAppDir}/tweakable.json)`,
          `ペイロードにapp/のソースがありません（${sourceAppDir}/tweakable.jsonがありません）`,
        ),
      );

    // Route to the RIGHT Core. The per-Kit `.tweakable-<kitSlug>` extension
    // means the OS delivers this file to OUR Kit's Core, so a FOREIGN Kit slug
    // only happens on a manual / mis-targeted invocation - fail closed (a
    // Java/Smalltalk Kit's Core is not ours to drive; the OS routes its files
    // by its own extension).
    if (appJson.targetKitSlug !== KIT_SLUG)
      throw new Error(
        context.t(
          `this app targets Kit "${appJson.targetKitSlug}", but this Core is "${KIT_SLUG}". Open the "${appJson.targetKitSlug}" Kit's app and install it there.`,
          `cette application cible le Kit « ${appJson.targetKitSlug} », mais ce Core est « ${KIT_SLUG} ». Ouvrez l'application du Kit « ${appJson.targetKitSlug} » et installez-la depuis là.`,
          `diese App ist für das Kit „${appJson.targetKitSlug}“ bestimmt, aber dieser Kern ist „${KIT_SLUG}“. Öffne die App des Kits „${appJson.targetKitSlug}“ und installiere sie dort.`,
          `esta app está hecha para el Kit “${appJson.targetKitSlug}”, pero este núcleo es “${KIT_SLUG}”. Abre la app del Kit “${appJson.targetKitSlug}” e instálala ahí.`,
          `このアプリは「${appJson.targetKitSlug}」Kit向けですが、このコアは「${KIT_SLUG}」です。「${appJson.targetKitSlug}」Kitのアプリを開いて、そこでインストールしてください。`,
        ),
      );
    // Same Kit, DIFFERENT major (one lineage, one technology): hand off to that
    // major's Core. Re-exec it with --install-app so IT verifies + places under
    // its own major; fail closed if that major is absent.
    if (appJson.coreMajor !== CORE_MAJOR) {
      const otherExe = path.join(
        tweakableKitCoreDir(KIT_SLUG, appJson.coreMajor, process.platform, process.env, home),
        path.basename(process.execPath),
      );
      if (!fs.existsSync(otherExe))
        throw new Error(
          context.t(
            `this app needs the "${KIT_SLUG}" Kit major ${appJson.coreMajor}, which is not installed. Install that major of the Kit first, then install the app.`,
            `cette application nécessite le Kit « ${KIT_SLUG} » version majeure ${appJson.coreMajor}, qui n'est pas installé. Installez d'abord cette version majeure du Kit, puis installez l'application.`,
            `diese App braucht das Kit „${KIT_SLUG}“ in der Hauptversion ${appJson.coreMajor}, die nicht installiert ist. Installiere zuerst diese Hauptversion des Kits, dann die App.`,
            `esta app necesita la versión mayor ${appJson.coreMajor} del Kit “${KIT_SLUG}”, que no está instalada. Instala primero esa versión mayor del Kit y luego instala la app.`,
            `このアプリには「${KIT_SLUG}」Kitのメジャーバージョン${appJson.coreMajor}が必要ですが、インストールされていません。先にそのメジャーバージョンのKitをインストールしてから、アプリをインストールしてください。`,
          ),
        );
      const passthrough = process.argv
        .slice(1)
        .filter(
          (a) =>
            a === '--headless' ||
            a === '--no-launch' ||
            a === '--force' ||
            a === '--skip-verify' ||
            a === '--personal-confirmed' ||
            a === '--replace',
        );
      console.log(
        `[install-app] "${appJson.slug}" targets ${KIT_SLUG} major ${appJson.coreMajor}; re-executing that Core: ${otherExe}`,
      );
      fs.rmSync(tmp, { recursive: true, force: true });
      const r = spawnSync(otherExe, ['--install-app', payloadFile, ...passthrough], {
        stdio: 'inherit',
      });
      exitCore(r.status ?? 1);
      return;
    }

    // The right major, but maybe too old a minor: the app declares the oldest
    // Kit it needs (`targetKit.minVersion`, kit-min-version.ts). Refused - the
    // app would install and silently lack the core feature it relies on.
    const coreVersion = readCoreVersion();
    const tooOld = kitTooOldFor(readCoreOwnedManifest(sourceAppDir), coreVersion);
    if (tooOld === 'malformed')
      throw new Error(
        context.t(
          `this app's tweakable.json has a "targetKit.minVersion" this Core cannot read (it must be "MAJOR.MINOR" of major ${CORE_MAJOR}, e.g. "${CORE_MAJOR}.5").`,
          `le tweakable.json de cette application a un « targetKit.minVersion » illisible pour ce Core (il doit être « MAJEURE.MINEURE » de la majeure ${CORE_MAJOR}, par exemple « ${CORE_MAJOR}.5 »).`,
          `die tweakable.json dieser App hat ein „targetKit.minVersion“, das dieser Kern nicht lesen kann (es muss „MAJOR.MINOR“ der Hauptversion ${CORE_MAJOR} sein, z. B. „${CORE_MAJOR}.5“).`,
          `el tweakable.json de esta app tiene un “targetKit.minVersion” que este núcleo no puede leer (debe ser “MAJOR.MINOR” de la versión mayor ${CORE_MAJOR}, p. ej. “${CORE_MAJOR}.5”).`,
          `このアプリのtweakable.jsonにある「targetKit.minVersion」をこのコアは読み取れません（メジャー${CORE_MAJOR}の「MAJOR.MINOR」形式である必要があります。例：「${CORE_MAJOR}.5」）。`,
        ),
      );
    if (tooOld)
      throw new Error(
        context.t(
          `this app needs ${KIT_NAME} ${tooOld.needs} or newer, and this one is ${coreVersion}. Download ${KIT_NAME} again from tweakable.app and install it over this one - your apps and their data are kept - then open this app file again.`,
          `cette application nécessite ${KIT_NAME} ${tooOld.needs} ou plus récent, et celui-ci est ${coreVersion}. Téléchargez de nouveau ${KIT_NAME} sur tweakable.app et installez-le par-dessus celui-ci - vos applications et leurs données sont conservées - puis ouvrez de nouveau ce fichier d'application.`,
          `diese App braucht ${KIT_NAME} ${tooOld.needs} oder neuer, installiert ist ${coreVersion}. Lade ${KIT_NAME} erneut von tweakable.app herunter und installiere es über das vorhandene - deine Apps und ihre Daten bleiben erhalten - und öffne dann diese App-Datei erneut.`,
          `esta app necesita ${KIT_NAME} ${tooOld.needs} o posterior, y el instalado es el ${coreVersion}. Descarga ${KIT_NAME} de nuevo desde tweakable.app e instálalo encima de este - tus apps y sus datos se conservan - y luego vuelve a abrir este archivo de app.`,
          `このアプリには${KIT_NAME} ${tooOld.needs}以降が必要ですが、インストール済みのものは${coreVersion}です。tweakable.appから${KIT_NAME}を再度ダウンロードして上書きインストールしてください（アプリとそのデータは保持されます）。その後、このアプリファイルをもう一度開いてください。`,
        ),
      );

    // A user's EXPORT (origin:"export" - always unsigned, so it also went
    // through the personal-tier warning) installs under a `local-*` slug so it
    // can NEVER collide with a marketplace or reserved slug (which never start
    // with "local-") - a friend's exported starter must not overwrite the
    // recipient's own `starter-app` template. The base comes from the FILE the
    // user named (`mine.tweakable-...` -> `local-mine`), uniquified against
    // what is already installed. A marketplace payload (no `origin`) keeps its
    // admin-owned slug - including an unsigned+`--force` one, which is a
    // corrupted download, not an export.
    const isExport = personalInstall && appJson.origin === 'export';
    // An export that carries a STABLE per-copy `personalId` gets a
    // DETERMINISTIC `local-<personalId>` slug, so a re-import of the SAME copy
    // (e.g. a newer minor) lands in the SAME folder and updates in place, and
    // two DIFFERENT exports coexist. An export without a personalId keeps the
    // filename-derived + uniquified slug (a re-import there still duplicates).
    const appSlug = !isExport
      ? appJson.slug
      : isValidPersonalId(appJson.personalId)
        ? personalAppSlugFromId(appJson.personalId)
        : deriveLocalAppSlug(
            payloadFile,
            appJson.slug,
            tweakableKitAppsRoot(KIT_SLUG, process.platform, process.env, home),
          );
    if (isExport)
      console.log(
        `[install-app] personal export -> installing under local slug "${appSlug}"` +
          `${isValidPersonalId(appJson.personalId) ? ` (personalId ${appJson.personalId})` : ''}.`,
      );
    // Belt-and-braces for the personal namespace: the `local-` prefix is
    // reserved for a user's own exports, and the website bars it as an app
    // slug. So a NON-export payload claiming a `local-*` slug is
    // malformed/mis-signed - refuse it rather than let a marketplace-tier
    // install land in (or shadow) the personal namespace.
    if (!isExport && appSlug.toLowerCase().startsWith('local-'))
      throw new Error(
        context.t(
          `this app's slug "${appSlug}" uses the reserved "local-" namespace, which only a user's own exported app may use - refusing to install it as a marketplace app.`,
          `l'identifiant « ${appSlug} » de cette application utilise l'espace réservé « local- », que seule une application exportée par un utilisateur peut employer - installation refusée.`,
          `der Slug „${appSlug}“ dieser App nutzt den reservierten Namensraum „local-“, den nur eine selbst exportierte App eines Benutzers nutzen darf - Installation als Marktplatz-App abgelehnt.`,
          `el slug “${appSlug}” de esta app usa el espacio de nombres reservado “local-”, que solo puede usar una app exportada por el propio usuario - no se instala como app del marketplace.`,
          `このアプリのスラッグ「${appSlug}」は予約済みの「local-」名前空間を使っています。これはユーザー自身がエクスポートしたアプリだけが使えるため、マーケットプレイスのアプリとしてのインストールを拒否します。`,
        ),
      );
    const templateDir = tweakableKitAppTemplateDir(
      KIT_SLUG,
      appSlug,
      CORE_MAJOR,
      process.platform,
      process.env,
      home,
    );
    // The copy the user runs, when this app is already installed (null = a
    // fresh install, or a template whose copy was removed - the launch
    // re-creates it from the new template).
    const userAppsRoot = tweakableKitUserAppsRoot(
      KIT_SLUG,
      appSlug,
      CORE_MAJOR,
      process.platform,
      process.env,
      home,
    );
    const copySlug = pickAppCopy(listCloneSlugs(userAppsRoot));

    // Re-import of a personal export with a stable id: the deterministic
    // `local-<personalId>` slug means a prior install of THIS copy already sits
    // at templateDir, so placeApp will UPDATE it in place rather than
    // duplicate. A newer / same re-import proceeds silently (the expected
    // update); only a DOWNGRADE is guarded, because placeApp re-seeds whenever
    // versions merely differ, so an OLDER file would otherwise silently replace
    // a newer template.
    if (isExport && isValidPersonalId(appJson.personalId)) {
      const installedVer = readTemplateVersion(templateDir); // null when not installed yet
      if (installedVer) {
        const cmp = compareVersions(appJson.version, installedVer);
        if (cmp < 0) {
          if (force) {
            console.warn(
              `[install-app] personal downgrade ${installedVer} -> ${appJson.version} (--force).`,
            );
          } else if (suppressDialog) {
            return exitFail(
              context.t(
                `this file is an OLDER version (${appJson.version}) of an app you already have (${installedVer}) - refusing to downgrade. Import it from the Kit's assistant (Settings > Global > Apps > Import an app...) to confirm, or pass --force.`,
                `ce fichier est une version plus ANCIENNE (${appJson.version}) d'une application que vous avez déjà (${installedVer}) - rétrogradation refusée. Importez-la depuis l'assistant du Kit (Paramètres > Global > Applications > Importer une application...) pour confirmer, ou passez --force.`,
                `diese Datei ist eine ÄLTERE Version (${appJson.version}) einer App, die du schon hast (${installedVer}) - Downgrade abgelehnt. Importiere sie über den Assistenten des Kits (Einstellungen > Global > Apps > App importieren...), um zu bestätigen, oder übergib --force.`,
                `este archivo es una versión ANTERIOR (${appJson.version}) de una app que ya tienes (${installedVer}) - no se instala una versión anterior. Impórtalo desde el asistente del Kit (Ajustes > Global > Apps > Importar una app...) para confirmarlo, o usa --force.`,
                `このファイルは、すでにあるアプリ（${installedVer}）の古いバージョン（${appJson.version}）です：ダウングレードを拒否します。確認するにはKitのアシスタント（設定 > グローバル > アプリ > アプリをインポート...）からインポートするか、--forceを指定してください。`,
              ),
            );
          } else if (copySlug) {
            // The Replace / Cancel question below names the older version and
            // asks (Cancel changes nothing).
          } else if (!(await confirmPersonalDowngrade(installedVer, appJson.version))) {
            console.log('[install-app] personal downgrade declined by the user.');
            exitCore(0);
            return;
          } else {
            console.warn(
              `[install-app] personal downgrade ${installedVer} -> ${appJson.version} (user OK).`,
            );
          }
        } else {
          console.log(
            `[install-app] re-import of "${appSlug}": ${installedVer} -> ${appJson.version} ` +
              `(${cmp === 0 ? 'same version' : 'update'}) - updating in place.`,
          );
        }
      }
    }

    // REPLACE OR CANCEL: the app already has a copy, so this file would take
    // the place of the version the user runs. Ask; Cancel changes nothing (not
    // even the template). On Replace the template is refreshed (even at the
    // same version) and the copy's own core swaps the copy's code for it
    // (app-update.ts) - the user's data and settings stay, and the previous
    // version stays in the History. Headless (no one to ask): the template is
    // refreshed and the copy left as it is, unless --replace.
    if (copySlug) {
      const copyDir = path.join(userAppsRoot, copySlug);
      const copyStoreDir = path.join(
        app.getPath('userData'),
        'apps',
        appSlug,
        'user-apps',
        copySlug,
      );
      // An Export "with my data" carries the exporter's data.db /
      // app-prefs.json: Replace offers them too.
      // The current data is saved first, as an Export file where the user's
      // exports go.
      const fileData =
        isExport && dataFilesIn(sourceAppDir).length > 0
          ? { savedAt: appJson.dataSavedAt ?? null, safetyDir: safetyExportDir() }
          : null;
      const { answer, replaceData: wantsData } = await askReplaceInstalled(context, {
        copyDir,
        copyStoreDir,
        storeKey: `${appSlug}/${copySlug}`,
        fileVersion: appJson.version,
        fileData,
        launches: !noLaunch,
        headless,
        // Keeping the user's changes merges from the version they came from:
        // an official file, or the newer version of an app received from its
        // maker (an export with a stable id).
        canKeepChanges: canKeepChangesOnUpdate(isExport, appJson.personalId),
      });
      if (answer === 'cancel') {
        console.log(
          `[install-app] "${appSlug}" is already installed - replace cancelled, nothing changed.`,
        );
        fs.rmSync(tmp, { recursive: true, force: true });
        exitCore(0);
        return;
      }
      if (answer === 'replace' || answer === 'merge') {
        replaceStoreDir = copyStoreDir;
        keepChanges = answer === 'merge';
        // a data replace staged earlier and never applied is dropped
        clearPendingData(copyStoreDir);
        if (wantsData && fileData)
          replaceData = await prepareDataReplace(context, {
            appSlug,
            copyDir,
            copyStoreDir,
            sourceAppDir,
            savedAt: fileData.savedAt,
            safetyDir: fileData.safetyDir,
            suppressDialog,
          });
      } else
        console.log(
          `[install-app] "${appSlug}": template refreshed, its copy left as it is (no --replace).`,
        );
    }

    // The app's licensing major = its VERSION major (the gate + serials are
    // app-version-major-scoped, so this must match resolveGateItems' read key -
    // NOT the on-disk CORE_MAJOR install segment). The record keeps the
    // identity the marker signs (slug / targetKitSlug / version) so the gate
    // re-verifies it every launch; a FREE marketplace app writes one too (a
    // marketplace build treats a missing record as paid). A PERSONAL export is
    // always free/local (never paid, never gated), so it clears any record.
    const appVersionMajor = Number(String(appJson.version).split('.')[0]) || CORE_MAJOR;
    // An export of a PAID app carries its lineage (exportAppFrom): install it
    // BEFORE the app is placed, like New app, so the copy is never placed free.
    // A lineage record that does not verify reads as invalid = paid
    // (installed-licensing.ts readAppLineage), never as free.
    const importLineage = isExport ? (appJson.lineage ?? null) : null;
    if (importLineage) {
      const tweakDir = licenseStoreDir();
      writeAppLineage(tweakDir, appSlug, importLineage.record ?? null);
      rememberLineage(appSlug, importLineage.pointer);
      console.log(
        `[install-app] "${appSlug}" is gated as ${importLineage.pointer.slug} v${importLineage.pointer.major}`,
      );
    }
    const res = placeAndWireApp({
      appSlug,
      sourceAppDir,
      // A PERSONAL export must NOT replace the recipient's kit-level LICENSE
      // with the text embedded in an unreviewed file (the same "don't trust the
      // sender's embedded files as authoritative" principle as the
      // personal-tier warning). So skip the license copy for an export; a
      // marketplace payload still places its license.
      licenseSrcPath: isExport ? null : path.join(envelopeDir, 'LICENSE'),
      iconsDir: path.join(envelopeDir, 'install', 'icons'),
      marker: {
        major: appVersionMajor,
        record:
          isExport || !appJson.licensing
            ? null
            : {
                slug: appJson.slug,
                kitSlug: appJson.targetKitSlug,
                version: appJson.version,
                licensing: appJson.licensing,
              },
      },
      // Stamp the stable `personalId` into the placed template manifest so an
      // installed personal app SELF- DESCRIBES its export lineage (Global >
      // Apps can label it; robustness beyond the folder-name encoding).
      templateManifestPatch:
        isExport && isValidPersonalId(appJson.personalId)
          ? { personalId: appJson.personalId }
          : undefined,
      personal: isExport,
      refreshTemplate: replaceStoreDir !== null,
    });
    // The user chose Replace: leave the update for the copy's own core (it owns
    // the copy's history) - and the data swap with it, when chosen (the copy's
    // core stops the app first).
    if (replaceStoreDir)
      writeUpdatePending(replaceStoreDir, appJson.version, replaceData, true, keepChanges);

    const verb =
      res.templateAction === 'installed'
        ? 'installed'
        : res.templateAction === 'updated'
          ? 'updated'
          : 'already up to date';
    console.log(
      `[install-app] "${appSlug}" ${verb} (version ${appJson.version}); ${res.cloneCount} copy/copies present.`,
    );
    launchAppSlug = appSlug;
    launchAppName = manifestAppName(sourceAppDir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    // no marker was written for it
    if (replaceData && replaceStoreDir) clearPendingData(replaceStoreDir);
    // The message is already localized for the intentional throws above
    // (foreign Kit / other major / missing source); an unexpected placeApp
    // error carries a technical (English) detail after the localized prefix.
    const detail = errorText(err);
    return exitFail(
      context.t(
        `Install failed: ${detail}`,
        `L'installation a échoué : ${detail}`,
        `Installation fehlgeschlagen: ${detail}`,
        `La instalación falló: ${detail}`,
        `インストールに失敗しました：${detail}`,
      ),
    );
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  // 3. Done. Headless / --no-launch -> exit clean. Otherwise LAUNCH the app
  //    (its window is the success signal) by relaunching the Core
  //    identity-bound to the app. On an INTERACTIVE TERMINAL (the
  //    `--install-app` CLI / the "With the Kit" bundle's install.sh) first
  //    OFFER to launch; the GUI double-click / "Open with" path has no TTY and
  //    launches straight away (there is nowhere to ask, and the window IS the
  //    success signal).
  // A Replace while the copy RUNS: its core applies the update live (rebuild +
  // restart, like a History restore) and comes to the front. A copy that is
  // closed (or closing) applies it at its next launch.
  if (replaceStoreDir) {
    const rec = readInstanceLock(instanceLockPath(replaceStoreDir));
    if (rec && (await probeInstanceReply(rec, INSTANCE_UPDATE_COMMAND)) === 'ok') {
      console.log('[install-app] the app is running - its core applies the new version now.');
      exitCore(0);
      return;
    }
  }
  if (noLaunch || !launchAppSlug) {
    exitCore(0);
    return;
  }
  if (process.stdin.isTTY && !askLaunchNowOnTty(launchAppName || launchAppSlug)) {
    console.log(
      context.t(
        '[install-app] not launching now - open it from your app menu any time.',
        "[install-app] on ne lance pas maintenant - ouvrez-la depuis votre menu d'applications quand vous voulez.",
        '[install-app] Die App wird jetzt nicht gestartet - öffne sie jederzeit über dein App-Menü.',
        '[install-app] no se abre ahora - ábrela desde el menú de apps cuando quieras.',
        '[install-app] 今は起動しません：アプリメニューからいつでも開けます。',
      ),
    );
    exitCore(0);
    return;
  }
  await relaunchCore([`--app=${launchAppSlug}`]);
}

/**
 * Where a safety copy goes before a data replace: the folder of the user's last
 * export, else Downloads, else home (the same default the Export dialog opens
 * on).
 */
export function safetyExportDir(): string {
  let remembered: string | undefined;
  try {
    openCoreDb(app.getPath('userData'));
    remembered = readConfig().lastExportDir;
  } catch {
    remembered = undefined;
  }
  return exportDefaultDir(
    remembered,
    (d) => fs.existsSync(d),
    () => app.getPath('downloads'),
    os.homedir(),
  );
}

/**
 * "<app>-data-before-restore-<yyyy-mm-dd-hhmm>.tweakable-<kitSlug>" in `dir`,
 * never over an existing file.
 */
export function safetyExportPath(context: ContextServer, dir: string, appName: string): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const base = `${exportFileBaseName(appName)}-${context.t('data-before-restore', 'donnees-avant-restauration', 'daten-vor-wiederherstellung', 'datos-antes-de-restaurar', '復元前のデータ')}-${stamp}`;
  return freeFilePath(dir, `${base}${appPayloadExtension(KIT_SLUG)}`);
}

/**
 * The user chose to replace an installed copy's data with the file's
 * (askReplaceInstalled): save the CURRENT data first as an ordinary
 * Export-with-data file (its approved code + data - importing it back is the
 * same Replace), then stage the file's data in the copy's core-owned store for
 * the copy's own core to swap in with the update (data-replace.ts). Any failure
 * keeps the current data - the code is still replaced, as asked - and says so.
 * Returns whether the data is staged.
 */
async function prepareDataReplace(
  context: ContextServer,
  inp: {
    appSlug: string;
    copyDir: string;
    copyStoreDir: string;
    sourceAppDir: string;
    savedAt: string | null;
    safetyDir: string;
    suppressDialog: boolean;
    /**
     * A data-only restore of the user's own backup (no code installed): the
     * failure text says nothing changed.
     */
    restore?: boolean;
  },
): Promise<boolean> {
  try {
    const problem = fileDataProblem(inp.sourceAppDir, context);
    if (problem) throw new Error(problem);
    openCoreDb(app.getPath('userData'));
    fs.mkdirSync(inp.safetyDir, { recursive: true });
    const safetyPath = safetyExportPath(context, inp.safetyDir, copyDisplayName(inp.copyDir));
    const res = await exportAppAction(context, inp.appSlug, true, safetyPath);
    if (!res.ok || !res.path) throw new Error('the export did not complete');
    console.log(`[install-app] current data saved first -> ${res.path}`);
    stagePendingData(inp.copyStoreDir, inp.sourceAppDir, {
      savedAt: inp.savedAt,
      safetyExport: res.path,
    });
    console.log(`[install-app] the file's data is staged for the copy's core.`);
    return true;
  } catch (err) {
    clearPendingData(inp.copyStoreDir);
    const detail = errorText(err);
    console.error(`[install-app] the data was NOT replaced: ${detail}`);
    if (!inp.suppressDialog) {
      const opts: Electron.MessageBoxOptions = {
        type: 'warning',
        icon: ASSISTANT_ICON,
        buttons: [context.t('OK', 'OK', 'OK', 'Aceptar', 'OK')],
        noLink: true,
        title: context.t(
          'Data not replaced',
          'Données non remplacées',
          'Daten nicht ersetzt',
          'Datos no reemplazados',
          'データは置き換えられていません',
        ),
        message: context.t(
          "This app's data was not replaced: your current data could not be saved first.",
          "Les données de cette application n'ont pas été remplacées : vos données actuelles n'ont pas pu être enregistrées d'abord.",
          'Die Daten dieser App wurden nicht ersetzt: Deine aktuellen Daten konnten nicht vorher gesichert werden.',
          'No se reemplazaron los datos de esta app: no se pudieron guardar antes tus datos actuales.',
          'このアプリのデータは置き換えられませんでした：先に現在のデータを保存できませんでした。',
        ),
        detail: inp.restore
          ? context.t(
              `Nothing was changed: your data is as it was.

${detail}`,
              `Rien n'a été modifié : vos données sont telles qu'elles étaient.

${detail}`,
              `Es wurde nichts geändert: Deine Daten sind unverändert.

${detail}`,
              `No se cambió nada: tus datos están como estaban.

${detail}`,
              `何も変更されていません：データは元のままです。

${detail}`,
            )
          : context.t(
              `The new version is installed as you asked; your data is unchanged.

${detail}`,
              `La nouvelle version est installée comme demandé ; vos données sont inchangées.

${detail}`,
              `Die neue Version ist wie gewünscht installiert; deine Daten sind unverändert.

${detail}`,
              `La nueva versión se instaló como pediste; tus datos no cambian.

${detail}`,
              `新しいバージョンは指定どおりにインストールされました。データは変更されていません。

${detail}`,
            ),
      };
      if (session.assistantWin && !session.assistantWin.isDestroyed())
        await dialog.showMessageBox(session.assistantWin, opts);
      else await dialog.showMessageBox(opts);
    }
    return false;
  }
}

/**
 * The user's OWN backup of an app on this computer: an unsigned Export carrying
 * data whose stable id is the export id of an installed copy here - so opening
 * it restores that app's data in place instead of installing a second, separate
 * `local-*` app. Same Kit + major only (the copy lives under this major). null
 * = not one (a friend's file, a new computer, a file without data) or
 * unreadable.
 */
interface OwnBackup {
  appSlug: string;
  copy: string;
  copyDir: string;
  copyStoreDir: string;
  appJson: PayloadAppJson;
}

export function findOwnBackup(payloadBytes: Buffer): OwnBackup | null {
  try {
    const peek = peekPayload(payloadBytes);
    if (!peek?.hasData) return null;
    const j = peek.appJson;
    if (j.origin !== 'export' || j.targetKitSlug !== KIT_SLUG || j.coreMajor !== CORE_MAJOR)
      return null;
    openCoreDb(app.getPath('userData'));
    const home = os.homedir();
    const rootOf = (slug: string): string =>
      tweakableKitUserAppsRoot(KIT_SLUG, slug, CORE_MAJOR, process.platform, process.env, home);
    const hit = findExportSourceCopy(
      readConfig().cloneMeta,
      j.personalId,
      (slug, copy) =>
        pickAppCopy(listCloneSlugs(rootOf(slug))) === copy &&
        fs.existsSync(path.join(rootOf(slug), copy, 'tweakable.json')),
    );
    if (!hit) return null;
    return {
      ...hit,
      copyDir: path.join(rootOf(hit.appSlug), hit.copy),
      copyStoreDir: appStoreDirOf(app.getPath('userData'), hit.appSlug, hit.copy),
      appJson: j,
    };
  } catch (err) {
    console.warn('[install-app] could not tell whether this file is a backup of an app here:', err);
    return null;
  }
}

/**
 * The question when the opened file is the user's own backup of an app here
 * (findOwnBackup): put its data in place of the app's (the app's code is kept -
 * a backup never replaces a reviewed, possibly paid, app's code), install it as
 * a separate app (the ordinary receive of an Export), or cancel. Cancel is the
 * default. GUI: a native modal (in front of `parent` when given); `tty`: a
 * prompt on the terminal.
 */
export async function askOwnBackupChoice(
  context: ContextServer,
  inp: {
    target: OwnBackup;
    tty: boolean;
    parent?: BrowserWindow | null;
  },
): Promise<'restore' | 'separate' | 'cancel'> {
  const name = copyDisplayName(inp.target.copyDir);
  const installed = readTemplateVersion(inp.target.copyDir);
  const fileVersion = inp.target.appJson.version;
  const savedAt = formatSavedAt(context, inp.target.appJson.dataSavedAt ?? null);
  const safetyDir = safetyExportDir();
  const message = context.t(
    `This file is a backup of "${name}" from this computer.`,
    `Ce fichier est une sauvegarde de l'application « ${name} » de cet ordinateur.`,
    `Diese Datei ist eine Sicherung von „${name}“ von diesem Computer.`,
    `Este archivo es una copia de seguridad de “${name}” de este equipo.`,
    `このファイルは、このコンピューターの「${name}」のバックアップです。`,
  );
  const detail = [
    // The date in parentheses: "7:31 p.m." already ends with a period.
    savedAt
      ? context.t(
          `It holds the app's data (saved ${savedAt}). "Replace my data" puts it in place of the app's current data; the app itself is not changed.`,
          `Il contient les données de l'application (enregistrées le ${savedAt}). « Remplacer mes données » les met à la place des données actuelles ; l'application elle-même n'est pas modifiée.`,
          `Sie enthält die Daten der App (gespeichert am ${savedAt}). „Meine Daten ersetzen“ setzt sie anstelle der aktuellen Daten der App ein; die App selbst wird nicht geändert.`,
          `Contiene los datos de la app (guardados ${savedAt}). “Reemplazar mis datos” los pone en lugar de los datos actuales de la app; la app en sí no cambia.`,
          `アプリのデータが含まれています（保存：${savedAt}）。「データを置き換える」を選ぶと、アプリの現在のデータの代わりにこれが使われます。アプリ自体は変更されません。`,
        )
      : context.t(
          'It holds the app\'s data. "Replace my data" puts it in place of the app\'s current data; the app itself is not changed.',
          "Il contient les données de l'application. « Remplacer mes données » les met à la place des données actuelles ; l'application elle-même n'est pas modifiée.",
          'Sie enthält die Daten der App. „Meine Daten ersetzen“ setzt sie anstelle der aktuellen Daten der App ein; die App selbst wird nicht geändert.',
          'Contiene los datos de la app. “Reemplazar mis datos” los pone en lugar de los datos actuales de la app; la app en sí no cambia.',
          'アプリのデータが含まれています。「データを置き換える」を選ぶと、アプリの現在のデータの代わりにこれが使われます。アプリ自体は変更されません。',
        ),
    installed && installed !== fileVersion
      ? context.t(
          `The backup was made with version ${fileVersion}; the app is now version ${installed}.`,
          `La sauvegarde a été faite avec la version ${fileVersion} ; l'application est maintenant en version ${installed}.`,
          `Die Sicherung wurde mit Version ${fileVersion} erstellt; die App hat jetzt Version ${installed}.`,
          `La copia de seguridad se hizo con la versión ${fileVersion}; la app está ahora en la versión ${installed}.`,
          `このバックアップはバージョン${fileVersion}で作成されました。アプリは現在バージョン${installed}です。`,
        )
      : '',
    context.t(
      `Your current data is first saved as an export file in ${safetyDir} - open that file to get it back.`,
      `Vos données actuelles sont d'abord enregistrées dans un fichier d'export, dans ${safetyDir} - ouvrez ce fichier pour les récupérer.`,
      `Deine aktuellen Daten werden zuerst als Exportdatei in ${safetyDir} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
      `Tus datos actuales se guardan primero como archivo de exportación en ${safetyDir} - abre ese archivo para recuperarlos.`,
      `現在のデータは先に${safetyDir}にエクスポートファイルとして保存されます：元に戻すにはそのファイルを開いてください。`,
    ),
    context.t(
      '"Install as a separate app" installs the file as a second app instead, beside this one.',
      '« Installer comme application distincte » installe plutôt le fichier comme une deuxième application, à côté de celle-ci.',
      '„Als separate App installieren“ installiert die Datei stattdessen als zweite App, neben dieser.',
      '“Instalar como app independiente” instala el archivo como una segunda app, junto a esta.',
      '「別のアプリとしてインストール」を選ぶと、このアプリとは別に、2つ目のアプリとしてファイルをインストールします。',
    ),
  ]
    .filter(Boolean)
    .join('\n\n');
  console.log(
    `[install-app] this file is a backup of "${inp.target.appSlug}" on this computer ` +
      `(export id ${inp.target.appJson.personalId}, file ${fileVersion}, app ${installed ?? '?'}) - asking.`,
  );
  if (inp.tty) {
    try {
      process.stdout.write(
        `\n${message}\n${detail}\n` +
          context.t(
            '[r] Replace my data / [s] Install as a separate app / [C] Cancel: ',
            '[r] Remplacer mes données / [s] Installer comme application distincte / [A] Annuler : ',
            '[r] Meine Daten ersetzen / [s] Als separate App installieren / [A] Abbrechen: ',
            '[r] Reemplazar mis datos / [s] Instalar como app independiente / [C] Cancelar: ',
            '[r] データを置き換える / [s] 別のアプリとしてインストール / [C] キャンセル： ',
          ),
      );
      const buf = Buffer.alloc(256);
      const n = fs.readSync(0, buf, 0, buf.length, null);
      const ans = buf.toString('utf8', 0, n).trim().toLowerCase();
      return ans === 'r' ? 'restore' : ans === 's' ? 'separate' : 'cancel';
    } catch {
      return 'cancel';
    }
  }
  const opts: Electron.MessageBoxOptions = {
    type: 'question',
    icon: ASSISTANT_ICON,
    buttons: [
      context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル'),
      context.t(
        'Install as a separate app',
        'Installer comme application distincte',
        'Als separate App installieren',
        'Instalar como app independiente',
        '別のアプリとしてインストール',
      ),
      context.t(
        'Replace my data',
        'Remplacer mes données',
        'Meine Daten ersetzen',
        'Reemplazar mis datos',
        'データを置き換え',
      ),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: context.t(
      "Restore this app's data?",
      'Restaurer les données de cette application ?',
      'Die Daten dieser App wiederherstellen?',
      '¿Restaurar los datos de esta app?',
      'このアプリのデータを復元しますか？',
    ),
    message,
    detail,
  };
  const picked =
    inp.parent && !inp.parent.isDestroyed()
      ? await dialog.showMessageBox(inp.parent, opts)
      : await dialog.showMessageBox(opts);
  return picked.response === 2 ? 'restore' : picked.response === 1 ? 'separate' : 'cancel';
}

/**
 * Restore the user's own backup's DATA into the app it was exported from
 * (askOwnBackupChoice answered "Replace my data"): no code is installed, so no
 * personal-tier warning (the data is checked before anything changes). The
 * current data is saved first as an Export file, the file's data staged in the
 * copy's core-owned store with a data-only update marker; the copy's own core
 * swaps it in while the app is stopped - live when it runs (stop, swap,
 * relaunch), else at its next launch (this receiver then opens it, unless
 * --no-launch).
 * Refused when the file's data has a migration this app does not have (update
 * the app first).
 */
async function runOwnBackupRestore(
  context: ContextServer,
  inp: {
    target: OwnBackup;
    payloadBytes: Buffer;
    suppressDialog: boolean;
    noLaunch: boolean;
  },
): Promise<void> {
  const { appSlug, copyDir, copyStoreDir } = inp.target;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-restore-'));
  try {
    extractAppFile(inp.payloadBytes, tmp, context);
    const sourceAppDir = path.join(tmp, 'app');
    const problem = fileDataProblem(sourceAppDir, context);
    if (problem) throw new Error(problem);
    const fileData = localDataInfo(sourceAppDir);
    const current = localDataInfo(resolveAppDataDir(copyDir, copyStoreDir));
    if (
      fileData.lastMigrationId !== null &&
      current.lastMigrationId !== null &&
      fileData.lastMigrationId > current.lastMigrationId
    )
      throw new Error(
        context.t(
          "this backup's data comes from a newer version of the app than the one installed here. " +
            'Install the newer version first, then open the backup again.',
          "les données de cette sauvegarde viennent d'une version plus récente de l'application que celle " +
            "installée ici. Installez d'abord la version plus récente, puis ouvrez de nouveau la sauvegarde.",
          'die Daten dieser Sicherung stammen aus einer neueren Version der App als der hier installierten. Installiere zuerst die neuere Version und öffne die Sicherung dann erneut.',
          'los datos de esta copia de seguridad vienen de una versión de la app más reciente que la instalada aquí. Instala primero la versión más reciente y luego vuelve a abrir la copia de seguridad.',
          'このバックアップのデータは、ここにインストールされているものより新しいバージョンのアプリのものです。先に新しいバージョンをインストールしてから、バックアップをもう一度開いてください。',
        ),
      );
    clearPendingData(copyStoreDir); // a data replace staged earlier and never applied is dropped
    const staged = await prepareDataReplace(context, {
      appSlug,
      copyDir,
      copyStoreDir,
      sourceAppDir,
      savedAt: inp.target.appJson.dataSavedAt ?? null,
      safetyDir: safetyExportDir(),
      suppressDialog: inp.suppressDialog,
      restore: true,
    });
    if (!staged) {
      fs.rmSync(tmp, { recursive: true, force: true });
      exitCore(1);
      return;
    }
    // A code update chosen earlier and not applied yet stays (its data is now
    // this file's).
    const prev = readUpdatePending(copyStoreDir);
    writeUpdatePending(
      copyStoreDir,
      prev?.version ?? null,
      true,
      prev?.code ?? false,
      prev?.keepChanges ?? false,
    );
    console.log(`[install-app] the backup's data is staged for "${appSlug}" (its code is kept).`);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const detail = errorText(err);
    console.error(`[install-app] ${detail}`);
    return fatalExit(
      context,
      context.t(
        'Tweakable - could not restore the data',
        'Tweakable - impossible de restaurer les données',
        'Tweakable - Daten konnten nicht wiederhergestellt werden',
        'Tweakable - no se pudieron restaurar los datos',
        'Tweakable：データを復元できませんでした',
      ),
      context.t(
        `The data was not restored (nothing was changed): ${detail}`,
        `Les données n'ont pas été restaurées (rien n'a été modifié) : ${detail}`,
        `Die Daten wurden nicht wiederhergestellt (nichts wurde geändert): ${detail}`,
        `Los datos no se restauraron (no se cambió nada): ${detail}`,
        `データは復元されませんでした（何も変更されていません）：${detail}`,
      ),
      1,
      inp.suppressDialog,
    );
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  const rec = readInstanceLock(instanceLockPath(copyStoreDir));
  if (rec && (await probeInstanceReply(rec, INSTANCE_UPDATE_COMMAND)) === 'ok') {
    console.log('[install-app] the app is running - its core restores the data now.');
    exitCore(0);
    return;
  }
  if (inp.noLaunch) {
    exitCore(0);
    return;
  }
  if (process.stdin.isTTY && !askLaunchNowOnTty(copyDisplayName(copyDir))) {
    exitCore(0);
    return;
  }
  await relaunchCore([`--app=${appSlug}`]);
}

/**
 * A blocking "Launch <app name> now? [Y/n]" prompt for the interactive-terminal
 * install path (the caller gates on process.stdin.isTTY, so this never runs on
 * the GUI double-click path). Defaults to YES on Enter or on any read error (so
 * a non-answer still launches). In the OS language. Uses a synchronous fd-0
 * read so it works whether or not an Electron stdin stream is wired (on Windows
 * the main process's process.stdin may never deliver a pipe's events); harmless
 * on other platforms.
 */
function askLaunchNowOnTty(appName: string): boolean {
  const context = ContextServer.createForLocale(app.getLocale());
  // The app's maker wrote the name: one line, no control character (no
  // terminal escape sequence reaches the terminal).
  const name = singleLineText(appName);
  const question = context.t(
    `
Launch "${name}" now? [Y/n] `,
    `
Lancer « ${name} » maintenant ? [O/n] `,
    `
„${name}“ jetzt starten? [J/n] `,
    `
¿Iniciar “${name}” ahora? [S/n] `,
    `
「${name}」を今すぐ起動しますか？[Y/n] `,
  );
  try {
    process.stdout.write(question);
    const buf = Buffer.alloc(256);
    const n = fs.readSync(0, buf, 0, buf.length, null);
    const ans = buf.toString('utf8', 0, n).trim().toLowerCase();
    return ans === '' || isYesAnswer(ans);
  } catch {
    return true;
  }
}

/**
 * The installed copy's display name (its manifest `name`), else its app
 * folder's name.
 */
export function copyDisplayName(copyDir: string): string {
  return manifestAppName(copyDir) || path.basename(path.dirname(path.dirname(copyDir)));
}

/**
 * "31 Oct 2026, 14:05" / "31 oct. 2026, 14 h 05" - when a file's data was
 * saved, for the questions.
 */
function formatSavedAt(context: ContextServer, iso: string | null): string | null {
  if (!iso || !Number.isFinite(Date.parse(iso))) return null;
  return new Date(iso).toLocaleString(dateLocale(context.getCurrentLang()), {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/**
 * The Replace / Cancel question of an install over an app that is already
 * installed (runInstallAppFlow; app-update.ts). GUI: a native modal naming both
 * versions, warning when the copy has changes made with the Assistant (they are
 * replaced too, but stay in the History); Cancel is the default only then.
 * Interactive terminal: a [y/N] prompt. Headless: 'keep' (refresh the template,
 * leave the copy) unless --replace.
 * A NEWER version (an official file, or an export with a stable id: install-
 * app.ts canKeepChangesOnUpdate) over a copy with changes of its own offers a
 * third answer, the default: 'merge' = update and KEEP those
 * changes (app-update.ts updateCopyKeepingChanges) - the colored, default
 * button of the core's own dialog (choice-dialog.ts), "Keep your changes?
 * [Y/n]" on a terminal, `--replace --keep-changes`
 * headless. Replacing such a copy then takes a second, explicit confirmation
 * (it drops the user's changes), defaulting to Back.
 * When the file carries data (`fileData`, an Export "with my data"), Replace
 * also offers to replace the copy's data with the file's - default NO (an
 * unticked checkbox; a second [y/N] on a terminal; `--replace-data` headless) -
 * after saving the current data as an Export file in `safetyDir`.
 */
async function askReplaceInstalled(
  context: ContextServer,
  inp: {
    copyDir: string;
    copyStoreDir: string;
    storeKey: string;
    fileVersion: string;
    fileData: { savedAt: string | null; safetyDir: string } | null;
    launches: boolean;
    headless: boolean;
    canKeepChanges: boolean;
  },
): Promise<{ answer: 'replace' | 'merge' | 'cancel' | 'keep'; replaceData: boolean }> {
  if (inp.headless) {
    const answer = !process.argv.includes('--replace')
      ? 'keep'
      : process.argv.includes('--keep-changes') && inp.canKeepChanges
        ? 'merge'
        : 'replace';
    return {
      answer,
      replaceData:
        answer === 'replace' && !!inp.fileData && process.argv.includes('--replace-data'),
    };
  }
  const name = copyDisplayName(inp.copyDir);
  // The version the copy was installed as: the official version in its
  // history, else its installed template's (the copy's own sibling) - never
  // its own manifest, which holds the user's own number (copy-version.ts), so
  // a new official version must read as newer whatever that number is. The
  // copy's manifest only for a copy whose template is gone.
  let installed =
    readTemplateVersion(path.resolve(inp.copyDir, '..', '..', 'template')) ??
    readTemplateVersion(inp.copyDir);
  // Changes made with the Assistant since the copy's code last came from an
  // installed version. null = the history could not be read: the text then says
  // it for the safe side ("if").
  let changed: boolean | null = false;
  const gitdir = path.join(inp.copyStoreDir, 'history.git');
  if (fs.existsSync(gitdir)) {
    try {
      openCoreDb(app.getPath('userData'));
      const applied = readAppliedOid(inp.storeKey);
      if (applied)
        installed = (await officialVersionOf({ dir: inp.copyDir, gitdir }, applied)) ?? installed;
      changed = await hasChangesSinceInstall({ dir: inp.copyDir, gitdir }, applied);
    } catch (err) {
      console.warn('[install-app] could not read the copy history:', err);
      changed = null;
    }
  }
  const cmp = installed ? compareVersions(inp.fileVersion, installed) : 1;
  // Offered for a NEWER version over a copy with changes of its own.
  const keepOffered = inp.canKeepChanges && changed === true && cmp > 0;
  const versionLine =
    cmp < 0
      ? context.t(
          `This file is version ${inp.fileVersion}, which is OLDER.`,
          `Ce fichier est la version ${inp.fileVersion}, qui est plus ANCIENNE.`,
          `Diese Datei ist Version ${inp.fileVersion}, also ÄLTER.`,
          `Este archivo es la versión ${inp.fileVersion}, que es MÁS ANTIGUA.`,
          `このファイルはバージョン${inp.fileVersion}で、より古いバージョンです。`,
        )
      : cmp === 0
        ? context.t(
            `This file is the same version (${inp.fileVersion}).`,
            `Ce fichier est la même version (${inp.fileVersion}).`,
            `Diese Datei ist dieselbe Version (${inp.fileVersion}).`,
            `Este archivo es la misma versión (${inp.fileVersion}).`,
            `このファイルは同じバージョン（${inp.fileVersion}）です。`,
          )
        : context.t(
            `This file is version ${inp.fileVersion}.`,
            `Ce fichier est la version ${inp.fileVersion}.`,
            `Diese Datei ist Version ${inp.fileVersion}.`,
            `Este archivo es la versión ${inp.fileVersion}.`,
            `このファイルはバージョン${inp.fileVersion}です。`,
          );
  const replaceLine = inp.fileData
    ? inp.launches
      ? context.t(
          "Replace puts this version in place of the current one and opens the app. Your data and settings are kept unless you tick the box below, and the current version stays in the Assistant's Changes history, where you can restore it.",
          "Remplacer met cette version à la place de l'actuelle et ouvre l'application. Vos données et vos réglages sont conservés, sauf si vous cochez la case ci-dessous, et la version actuelle reste dans l'Historique des modifications de l'Assistant, d'où vous pouvez la restaurer.",
          '„Ersetzen“ setzt diese Version an die Stelle der aktuellen und öffnet die App. Deine Daten und Einstellungen bleiben erhalten, außer du setzt unten den Haken, und die aktuelle Version bleibt im Änderungsverlauf des Assistenten, wo du sie wiederherstellen kannst.',
          'Reemplazar pone esta versión en lugar de la actual y abre la app. Tus datos y ajustes se conservan a menos que marques la casilla de abajo, y la versión actual queda en el Historial de cambios del asistente, donde puedes restaurarla.',
          '「置き換え」を選ぶと、このバージョンが現在のバージョンと入れ替わり、アプリが開きます。下のボックスにチェックを入れない限りデータと設定は保持され、現在のバージョンはアシスタントの変更履歴に残るので、そこから復元できます。',
        )
      : context.t(
          "Replace puts this version in place of the current one. Your data and settings are kept unless you tick the box below, and the current version stays in the Assistant's Changes history, where you can restore it.",
          "Remplacer met cette version à la place de l'actuelle. Vos données et vos réglages sont conservés, sauf si vous cochez la case ci-dessous, et la version actuelle reste dans l'Historique des modifications de l'Assistant, d'où vous pouvez la restaurer.",
          '„Ersetzen“ setzt diese Version an die Stelle der aktuellen. Deine Daten und Einstellungen bleiben erhalten, außer du setzt unten den Haken, und die aktuelle Version bleibt im Änderungsverlauf des Assistenten, wo du sie wiederherstellen kannst.',
          'Reemplazar pone esta versión en lugar de la actual. Tus datos y ajustes se conservan a menos que marques la casilla de abajo, y la versión actual queda en el Historial de cambios del asistente, donde puedes restaurarla.',
          '「置き換え」を選ぶと、このバージョンが現在のバージョンと入れ替わります。下のボックスにチェックを入れない限りデータと設定は保持され、現在のバージョンはアシスタントの変更履歴に残るので、そこから復元できます。',
        )
    : inp.launches
      ? context.t(
          "Replace puts this version in place of the current one and opens the app. Your data and settings are kept, and the current version stays in the Assistant's Changes history, where you can restore it.",
          "Remplacer met cette version à la place de l'actuelle et ouvre l'application. Vos données et vos réglages sont conservés, et la version actuelle reste dans l'Historique des modifications de l'Assistant, d'où vous pouvez la restaurer.",
          '„Ersetzen“ setzt diese Version an die Stelle der aktuellen und öffnet die App. Deine Daten und Einstellungen bleiben erhalten, und die aktuelle Version bleibt im Änderungsverlauf des Assistenten, wo du sie wiederherstellen kannst.',
          'Reemplazar pone esta versión en lugar de la actual y abre la app. Tus datos y ajustes se conservan, y la versión actual queda en el Historial de cambios del asistente, donde puedes restaurarla.',
          '「置き換え」を選ぶと、このバージョンが現在のバージョンと入れ替わり、アプリが開きます。データと設定は保持され、現在のバージョンはアシスタントの変更履歴に残るので、そこから復元できます。',
        )
      : context.t(
          "Replace puts this version in place of the current one. Your data and settings are kept, and the current version stays in the Assistant's Changes history, where you can restore it.",
          "Remplacer met cette version à la place de l'actuelle. Vos données et vos réglages sont conservés, et la version actuelle reste dans l'Historique des modifications de l'Assistant, d'où vous pouvez la restaurer.",
          '„Ersetzen“ setzt diese Version an die Stelle der aktuellen. Deine Daten und Einstellungen bleiben erhalten, und die aktuelle Version bleibt im Änderungsverlauf des Assistenten, wo du sie wiederherstellen kannst.',
          'Reemplazar pone esta versión en lugar de la actual. Tus datos y ajustes se conservan, y la versión actual queda en el Historial de cambios del asistente, donde puedes restaurarla.',
          '「置き換え」を選ぶと、このバージョンが現在のバージョンと入れ替わります。データと設定は保持され、現在のバージョンはアシスタントの変更履歴に残るので、そこから復元できます。',
        );
  const savedAt = inp.fileData ? formatSavedAt(context, inp.fileData.savedAt) : null;
  const dataLine = inp.fileData
    ? savedAt
      ? context.t(
          `This file also holds data (saved ${savedAt}). If you replace this app's data with it, your current data is first saved as an export file in ${inp.fileData.safetyDir} - open that file to get it back.`,
          `Ce fichier contient aussi des données (enregistrées le ${savedAt}). Si vous remplacez les données de cette application par celles-ci, vos données actuelles sont d'abord enregistrées dans un fichier d'export, dans ${inp.fileData.safetyDir} - ouvrez ce fichier pour les récupérer.`,
          `Diese Datei enthält auch Daten (gespeichert am ${savedAt}). Wenn du die Daten dieser App damit ersetzt, werden deine aktuellen Daten zuerst als Exportdatei in ${inp.fileData.safetyDir} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
          `Este archivo también contiene datos (guardados: ${savedAt}). Si reemplazas los datos de esta app por ellos, tus datos actuales se guardan primero como archivo de exportación en ${inp.fileData.safetyDir} - abre ese archivo para recuperarlos.`,
          `このファイルにはデータも含まれています（${savedAt}に保存）。このアプリのデータをこれで置き換えると、現在のデータはまず${inp.fileData.safetyDir}にエクスポートファイルとして保存されます：元に戻すにはそのファイルを開いてください。`,
        )
      : context.t(
          `This file also holds data. If you replace this app's data with it, your current data is first saved as an export file in ${inp.fileData.safetyDir} - open that file to get it back.`,
          `Ce fichier contient aussi des données. Si vous remplacez les données de cette application par celles-ci, vos données actuelles sont d'abord enregistrées dans un fichier d'export, dans ${inp.fileData.safetyDir} - ouvrez ce fichier pour les récupérer.`,
          `Diese Datei enthält auch Daten. Wenn du die Daten dieser App damit ersetzt, werden deine aktuellen Daten zuerst als Exportdatei in ${inp.fileData.safetyDir} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
          `Este archivo también contiene datos. Si reemplazas los datos de esta app por ellos, tus datos actuales se guardan primero como archivo de exportación en ${inp.fileData.safetyDir} - abre ese archivo para recuperarlos.`,
          `このファイルにはデータも含まれています。このアプリのデータをこれで置き換えると、現在のデータはまず${inp.fileData.safetyDir}にエクスポートファイルとして保存されます：元に戻すにはそのファイルを開いてください。`,
        )
    : '';
  const dataQuestion = savedAt
    ? context.t(
        `Also replace this app's data with the file's (${savedAt})`,
        `Remplacer aussi les données de cette application par celles du fichier (${savedAt})`,
        `Auch die Daten dieser App durch die der Datei ersetzen (${savedAt})`,
        `Reemplazar también los datos de esta app por los del archivo (${savedAt})`,
        `このアプリのデータもファイルのデータで置き換える（${savedAt}）`,
      )
    : context.t(
        "Also replace this app's data with the file's",
        'Remplacer aussi les données de cette application par celles du fichier',
        'Auch die Daten dieser App durch die der Datei ersetzen',
        'Reemplazar también los datos de esta app por los del archivo',
        'このアプリのデータもファイルのデータで置き換える',
      );
  const changesLine = keepOffered
    ? context.t(
        'This app has changes made with the Assistant. "Update and keep my changes" combines them with ' +
          'the new version: you see the result before it is applied. "Replace" drops them (they stay ' +
          'in the Changes history) and asks you to confirm.',
        "Cette application a des modifications faites avec l'Assistant. « Mettre à jour et garder mes " +
          'modifications » les combine avec la nouvelle version : vous voyez le résultat avant ' +
          "qu'il soit appliqué. « Remplacer » les abandonne (elles restent dans l'Historique des modifications) et vous demande de confirmer.",
        'Diese App hat Änderungen, die mit dem Assistenten gemacht wurden. „Aktualisieren und meine Änderungen behalten“ führt sie mit der neuen Version zusammen: Du siehst das Ergebnis, bevor es übernommen wird. „Ersetzen“ verwirft sie (sie bleiben im Änderungsverlauf) und bittet dich um Bestätigung.',
        'Esta app tiene cambios hechos con el asistente. “Actualizar y conservar mis cambios” los combina con la nueva versión: ves el resultado antes de que se aplique. “Reemplazar” los descarta (se quedan en el Historial de cambios) y te pide confirmación.',
        'このアプリにはアシスタントで行った変更があります。「更新して変更を残す」は、それらを新しいバージョンと組み合わせます：適用前に結果を確認できます。「置き換え」はそれらを取り除き（変更履歴には残ります）、確認を求めます。',
      )
    : changed === true
      ? context.t(
          'This app has changes made with the Assistant: they are replaced too.',
          "Cette application a des modifications faites avec l'Assistant : elles sont remplacées aussi.",
          'Diese App hat Änderungen, die mit dem Assistenten gemacht wurden: Sie werden ebenfalls ersetzt.',
          'Esta app tiene cambios hechos con el asistente: también se reemplazan.',
          'このアプリにはアシスタントで行った変更があります：それらも置き換えられます。',
        )
      : changed === null
        ? context.t(
            'Changes made to this app with the Assistant, if any, are replaced too.',
            "Les modifications faites à cette application avec l'Assistant, s'il y en a, sont remplacées aussi.",
            'Mit dem Assistenten an dieser App vorgenommene Änderungen werden, falls vorhanden, ebenfalls ersetzt.',
            'Los cambios hechos en esta app con el asistente, si los hay, también se reemplazan.',
            'アシスタントでこのアプリに加えた変更がある場合は、それも置き換えられます。',
          )
        : '';
  const message = context.t(
    `"${name}" is already installed (version ${installed ?? context.t('unknown', 'inconnue', 'unbekannt', 'desconocido', '不明')}).`,
    `L'application « ${name} » est déjà installée (version ${installed ?? context.t('unknown', 'inconnue', 'unbekannt', 'desconocido', '不明')}).`,
    `„${name}“ ist bereits installiert (Version ${installed ?? context.t('unknown', 'inconnue', 'unbekannt', 'desconocido', '不明')}).`,
    `“${name}” ya está instalada (versión ${installed ?? context.t('unknown', 'inconnue', 'unbekannt', 'desconocido', '不明')}).`,
    `「${name}」はすでにインストールされています（バージョン${installed ?? context.t('unknown', 'inconnue', 'unbekannt', 'desconocido', '不明')}）。`,
  );
  const detail = [versionLine, replaceLine, changesLine, dataLine].filter(Boolean).join('\n\n');
  console.log(
    `[install-app] already installed: copy ${installed ?? '?'} vs file ${inp.fileVersion}` +
      ` (changes since install: ${changed === null ? 'unknown' : changed}; file data: ` +
      `${inp.fileData ? (inp.fileData.savedAt ?? 'yes') : 'none'}) - asking ` +
      `${keepOffered ? 'Keep my changes / ' : ''}Replace / Cancel.`,
  );
  if (process.stdin.isTTY) {
    const answerOf = (question: string): string => {
      process.stdout.write(question);
      const buf = Buffer.alloc(256);
      const n = fs.readSync(0, buf, 0, buf.length, null);
      return buf.toString('utf8', 0, n).trim().toLowerCase();
    };
    const askYes = (question: string): boolean => isYesAnswer(answerOf(question));
    try {
      if (keepOffered) {
        if (
          !askYes(
            `\n${message}\n${detail}\n${context.t('Update it? [y/N] ', 'La mettre à jour ? [o/N] ', 'Aktualisieren? [j/N] ', '¿Actualizar? [s/N] ', '更新しますか？[y/N] ')}`,
          )
        )
          return { answer: 'cancel', replaceData: false };
        for (;;) {
          const keep = !isNoAnswer(
            answerOf(
              context.t(
                'Keep your changes? [Y/n] ',
                'Garder vos modifications ? [O/n] ',
                'Deine Änderungen behalten? [J/n] ',
                '¿Conservar tus cambios? [S/n] ',
                '変更を残しますか？[Y/n] ',
              ),
            ),
          );
          if (keep) return { answer: 'merge', replaceData: false };
          // Dropping them takes a second, explicit yes; no = back to the
          // question.
          if (
            askYes(
              context.t(
                'Your changes are dropped (they stay in the Changes history). Replace anyway? [y/N] ',
                "Vos modifications sont abandonnées (elles restent dans l'Historique des modifications). Remplacer quand même ? [o/N] ",
                'Deine Änderungen werden verworfen (sie bleiben im Änderungsverlauf). Trotzdem ersetzen? [j/N] ',
                'Tus cambios se descartan (quedan en el Historial de cambios). ¿Reemplazar de todos modos? [s/N] ',
                '変更は破棄されます（変更履歴には残ります）。それでも置き換えますか？[y/N] ',
              ),
            )
          )
            return { answer: 'replace', replaceData: false };
        }
      }
      if (
        !askYes(
          `\n${message}\n${detail}\n${context.t('Replace it? [y/N] ', 'La remplacer ? [o/N] ', 'Ersetzen? [j/N] ', '¿Reemplazarla? [s/N] ', '置き換えますか？[y/N] ')}`,
        )
      )
        return { answer: 'cancel', replaceData: false };
      const replaceData =
        !!inp.fileData &&
        askYes(
          context.t(
            `${dataQuestion}? [y/N] `,
            `${dataQuestion} ? [o/N] `,
            `${dataQuestion}? [j/N] `,
            `¿${dataQuestion}? [s/N] `,
            `${dataQuestion}？[y/N] `,
          ),
        );
      return { answer: 'replace', replaceData };
    } catch {
      return { answer: 'cancel', replaceData: false };
    }
  }
  const show = (o: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> =>
    session.assistantWin && !session.assistantWin.isDestroyed()
      ? dialog.showMessageBox(session.assistantWin, o)
      : dialog.showMessageBox(o);
  if (keepOffered) {
    // The core's own dialog window (choice-dialog.ts), not a native box: it
    // shows "Update and keep my changes" as THE answer (a colored button, the
    // default), Replace as the destructive one, and carries the Tweakable icon
    // in the title bar and the taskbar (this process has no window of its
    // own). Replace drops the user's changes: it asks again, defaulting to
    // Back.
    const parent =
      session.assistantWin && !session.assistantWin.isDestroyed() ? session.assistantWin : null;
    const lang = context.getCurrentLang();
    for (;;) {
      const picked = await showChoiceDialog(
        {
          title: context.t(
            'Update this app?',
            'Mettre à jour cette application ?',
            'Diese App aktualisieren?',
            '¿Actualizar esta app?',
            'このアプリを更新しますか？',
          ),
          message,
          detail,
          icon: 'question',
          lang,
          buttons: [
            { label: context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル') },
            {
              label: context.t(
                'Replace and drop my changes...',
                'Remplacer et abandonner mes modifications...',
                'Ersetzen und meine Änderungen verwerfen...',
                'Reemplazar y descartar mis cambios...',
                '置き換えて変更を破棄...',
              ),
            },
            {
              label: context.t(
                'Update and keep my changes',
                'Mettre à jour et garder mes modifications',
                'Aktualisieren und meine Änderungen behalten',
                'Actualizar y conservar mis cambios',
                '更新して変更を残す',
              ),
              style: 'primary',
            },
          ],
          defaultId: 2,
          cancelId: 0,
        },
        parent,
      );
      if (picked === 2) return { answer: 'merge', replaceData: false };
      if (picked !== 1) return { answer: 'cancel', replaceData: false };
      const sure = await showChoiceDialog(
        {
          title: context.t(
            'Drop your changes?',
            'Abandonner vos modifications ?',
            'Deine Änderungen verwerfen?',
            '¿Descartar tus cambios?',
            '変更を破棄しますか？',
          ),
          message: context.t(
            `Replace drops the changes you made to "${name}" with the Assistant.`,
            `Remplacer abandonne les modifications que vous avez faites à « ${name} » avec l'Assistant.`,
            `„Ersetzen“ verwirft die Änderungen, die du mit dem Assistenten an „${name}“ vorgenommen hast.`,
            `Reemplazar descarta los cambios que hiciste en “${name}” con el asistente.`,
            `置き換えると、アシスタントで「${name}」に加えた変更が破棄されます。`,
          ),
          detail: context.t(
            'They stay in the Changes history, where you can restore them - but only without the new version. To get the new version AND keep them, go back and choose "Update and keep my changes".',
            "Elles restent dans l'Historique des modifications, d'où vous pouvez les restaurer - mais seulement sans la nouvelle version. Pour avoir la nouvelle version ET les garder, revenez en arrière et choisissez « Mettre à jour et garder mes modifications ».",
            'Sie bleiben im Änderungsverlauf, wo du sie wiederherstellen kannst - aber nur ohne die neue Version. Um die neue Version zu bekommen UND sie zu behalten, geh zurück und wähle „Aktualisieren und meine Änderungen behalten“.',
            'Se quedan en el Historial de cambios, donde puedes restaurarlos - pero solo sin la nueva versión. Para obtener la nueva versión Y conservarlos, vuelve atrás y elige “Actualizar y conservar mis cambios”.',
            'これらは変更履歴に残り、そこから復元できます。ただし、復元できるのは新しいバージョンを含まない状態だけです。新しいバージョンを取得し、かつこれらを残すには、戻って「更新して変更を残す」を選んでください。',
          ),
          icon: 'warning',
          lang,
          buttons: [
            { label: context.t('Back', 'Retour', 'Zurück', 'Atrás', '戻る') },
            {
              label: context.t(
                'Replace and drop my changes',
                'Remplacer et abandonner mes modifications',
                'Ersetzen und meine Änderungen verwerfen',
                'Reemplazar y descartar mis cambios',
                '置き換えて変更を破棄',
              ),
              style: 'danger',
            },
          ],
          defaultId: 0,
          cancelId: 0,
        },
        parent,
      );
      if (sure === 1) return { answer: 'replace', replaceData: false };
    }
  }
  const picked = await show({
    type: changed === true ? 'warning' : 'question',
    icon: ASSISTANT_ICON,
    buttons: [
      context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル'),
      context.t('Replace', 'Remplacer', 'Ersetzen', 'Reemplazar', '置き換え'),
    ],
    defaultId: changed === true ? 0 : 1,
    cancelId: 0,
    noLink: true,
    title: context.t(
      'Replace this app?',
      'Remplacer cette application ?',
      'Diese App ersetzen?',
      '¿Reemplazar esta app?',
      'このアプリを置き換えますか？',
    ),
    message,
    detail,
    ...(inp.fileData ? { checkboxLabel: dataQuestion, checkboxChecked: false } : {}),
  });
  return picked.response === 1
    ? { answer: 'replace', replaceData: !!inp.fileData && picked.checkboxChecked }
    : { answer: 'cancel', replaceData: false };
}

/**
 * Whether this packaged Core embeds the bundled starter payload - only the
 * macOS Kit `.app` does (see ensureBundledStarterInstalled), which makes that
 * bundle the starter's own launcher.
 */
function hasEmbeddedStarter(): boolean {
  return app.isPackaged && fs.existsSync(path.join(INSTALL_DIR, 'starter-app', 'tweakable.json'));
}

/**
 * macOS Core-driven first-launch self-install. On Linux/Windows an installer
 * (install.sh / NSIS) lays down the app template + initial clone + the license
 * BEFORE the Core runs; a macOS `.dmg` drag does not, so - only there - the
 * Core bootstraps them itself from the payload EMBEDDED in its own bundle
 * (Contents/Resources/{starter-app,.tweakable}, placed by build-mac-kit.mjs).
 * Mirrors install.sh: place the LICENSE core-owned for the first-launch gate,
 * (re)seed the immutable `template/` when it is missing or the embedded version
 * differs (run on EVERY launch - resolveAppDir), and materialize the initial
 * `main` clone ONCE on a fresh install. The mac core runs in place from
 * /Applications, so there is NO core self-copy. It is a NO-OP unless packaged
 * AND the embedded payload is present, so it never fires on Linux/Windows
 * (whose installer already placed the app) nor on a dev launch. Best-effort:
 * any failure is logged and left for the normal discovery / 'no app' path to
 * report.
 */
function ensureBundledStarterInstalled(): void {
  if (!app.isPackaged) return;
  const embeddedApp = path.join(INSTALL_DIR, 'starter-app');
  const embeddedTweak = path.join(INSTALL_DIR, '.tweakable');
  // no embedded payload (only mac ships one)
  if (!fs.existsSync(path.join(embeddedApp, 'tweakable.json'))) return;
  try {
    const home = os.homedir();
    const templateDir = tweakableKitAppTemplateDir(
      KIT_SLUG,
      BUNDLED_APP_SLUG,
      CORE_MAJOR,
      process.platform,
      process.env,
      home,
    );
    const userAppsRoot = tweakableKitUserAppsRoot(
      KIT_SLUG,
      BUNDLED_APP_SLUG,
      CORE_MAJOR,
      process.platform,
      process.env,
      home,
    );

    // The LICENSE + immutable-template stage/swap + initial-clone placement is
    // the SHARED rule (install-app.ts placeApp), the SAME one the Windows/mac
    // `--install-app` receiver applies - so every path that lays an app down on
    // disk agrees.
    placeApp({
      sourceAppDir: embeddedApp,
      licenseSrcPath: path.join(embeddedTweak, 'LICENSE'),
      templateDir,
      userAppsRoot,
      licenseDestPath: path.join(
        tweakableKitRoot(KIT_SLUG, process.platform, process.env, home),
        '.tweakable',
        'LICENSE',
      ),
      initialCloneName: 'main',
      stagingSuffix: process.pid,
      log: (m) => console.log(m),
    });
  } catch (err) {
    console.error('[core] bundled starter self-install failed (continuing to normal launch):', err);
  }
}

/**
 * A `--app=<appSlug>` launch of an app that is not installed: neither a copy
 * nor its template is there (resolveAppDir).
 */
export class AppNotInstalledError extends Error {
  /**
   * The app the launch asked for.
   */
  readonly appSlug: string;

  constructor(appSlug: string, templateDir: string) {
    super(`"${appSlug}" is not installed: no copy of it and no template at ${templateDir}`);
    this.name = 'AppNotInstalledError';
    this.appSlug = appSlug;
  }
}

/**
 * The app payload (SOURCE work tree) the core builds + spawns. Resolution
 * precedence (app-location.ts):
 * KIT_APP_DIR (dev, set by the developer's launch) -> --app-dir=<path>
 * (installed launcher) -> a single installed app discovered under the shared
 * apps folder (packaged) -> the repo-sibling starter-app/ (dev fallback,
 * NON-packaged only - inside a packaged build __dirname is in the asar and that
 * path does not exist). It resolves which app copy to launch, with no UI: an
 * app runs ONE copy (pickAppCopy - `main` wins; there is no picker). An
 * identity-bound `--app=<appSlug>` launch that finds NONE silently re-creates
 * the initial `main` copy from the template, exactly as the installer lays it
 * down (zero-copy self-heal) - or, with no template either, throws
 * AppNotInstalledError; a bare packaged launch opens the one installed
 * app, else the starter, else stays a hard error.
 */
export async function resolveAppDir(
  context: ContextServer,
): Promise<{ dir: string; source: AppDirSource }> {
  const classifyInputs = {
    // The macOS Kit `.app` IS the starter's launcher (it embeds the starter; a
    // Finder / Dock double-click passes no --app), so a bare launch means the
    // starter. Linux / Windows embed nothing: their starter launchers pass
    // --app themselves.
    ...processLaunchInputs(hasEmbeddedStarter() ? BUNDLED_APP_SLUG : null),
    onIgnored: (reason: string) => console.warn(`[core] launch: ${reason}`),
  };
  // macOS Core-driven: EVERY launch of a Kit `.app` that embeds the starter
  // runs the bundled self-install BEFORE classifying - not only when the
  // starter is missing. A fresh install lays down the template + the initial
  // clone + the license; a newer `.app` of the same major dragged over an older
  // one refreshes the template (+ license) - the mac peer of the installer's
  // update step on Linux/Windows (run only when the template is missing, an
  // updated Kit would keep the OLD starter template).
  // Cheap when nothing changed (placeApp compares two versions); clones are
  // never touched. No-op on Linux/Windows + dev (no embedded payload); see
  // ensureBundledStarterInstalled.
  if (hasEmbeddedStarter()) ensureBundledStarterInstalled();
  const decision = classifyAppLaunch(classifyInputs);
  if (decision.kind === 'dir') return { dir: decision.dir, source: decision.source };
  if (decision.kind === 'none') {
    const root = decision.appsRoot;
    throw new Error(
      context.t(
        `No installed Tweakable app found under ${root} for core major ${CORE_MAJOR}. Install an app there, or pass --app-dir=<path> to select one.`,
        `Aucune application Tweakable installée n'a été trouvée dans ${root} pour la version majeure du Core ${CORE_MAJOR}. Installez-y une application, ou passez --app-dir=<path> pour en choisir une.`,
        `Keine installierte Tweakable-App unter ${root} für die Kern-Hauptversion ${CORE_MAJOR} gefunden. Installiere dort eine App oder gib --app-dir=<path> an, um eine auszuwählen.`,
        `No se encontró ninguna app de Tweakable instalada en ${root} para la versión principal del núcleo ${CORE_MAJOR}. Instala una app ahí, o pasa --app-dir=<path> para elegir una.`,
        `${root}に、コアのメジャーバージョン${CORE_MAJOR}用のインストール済みTweakableアプリが見つかりません。そこにアプリをインストールするか、--app-dir=<path>を指定してアプリを選んでください。`,
      ),
    );
  }
  if (decision.kind === 'ambiguous')
    throw new Error(ambiguousLaunchMessage(context, decision.apps));
  // No copy AND no template: the app is not installed (any more) - a stale
  // shortcut or "start at login" entry started this launch. Nothing to
  // re-create from; the caller says so (and cleans the login entry).
  if (!fs.existsSync(path.join(decision.create.templateDir, 'tweakable.json'))) {
    throw new AppNotInstalledError(decision.create.appSlug, decision.create.templateDir);
  }
  // No copy (the user removed it by hand): re-create the initial `main` copy
  // from the original - the same copy the installer materializes - and open it.
  // Its core.db registration + history init happen lazily on this very launch.
  // A missing/broken template throws into the launch error box.
  const created = createCloneFromTemplate({
    templateDir: decision.create.templateDir,
    userAppsRoot: decision.create.userAppsRoot,
    displayName: 'main',
    context,
  });
  console.log(
    `[core] launch: no copy of "${decision.create.appSlug}" - re-created the initial copy at ${created.cloneDir}`,
  );
  return { dir: created.cloneDir, source: 'installed' };
}
