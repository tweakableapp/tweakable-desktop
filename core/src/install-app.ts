// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// install-app.ts - receive an App payload file and place it on disk.
//
// An App download is one per-Kit `.tweakable-<kitSlug>` file (the file type IS
// the Kit). The installed Core receives it - through the file association /
// "Open with", "Import an app...", or the `--install-app <file>` mode
// (install-flow.ts) - and places it itself: there is no per-App installer. Pure
// fs + node-tar (no Electron), so it unit-tests directly:
//
//   - appPayloadExtension() / isOwnAppPayloadFilename() - the per-Kit file
//     naming rule.
//   - extractPayload() - unpack the payload archive (a gzip'd tar) to a temp
//     dir.
//   - readPayloadAppJson() - read + validate the `.tweakable/app.json`
//     descriptor it carries.
//   - placeApp() - the ONE placement rule every install path applies (LICENSE,
//     immutable template stage/swap, the initial copy; an existing copy is
//     never clobbered).
//   - buildLinuxDesktopEntry() - the `.desktop` launcher body the Linux
//     receiver writes.
//
// Verifying the payload's signature and the GUI / shortcut / launch glue live
// in install-flow.ts.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import {
  createCloneFromTemplate,
  listCloneSlugs,
  pickAppCopy,
  readTemplateVersion,
  slugifyDisplayName,
  uniquifySlug,
} from './clones';
import { isValidCloneSlug } from './app-location';
import {
  desktopEntryValue,
  MAC_INSTALLED_ICON_FILE,
  MAC_ORIGINAL_ICON_KEY,
  MAC_ORIGINAL_NAME_KEY,
  MAX_MAC_LAUNCHER_NAME_BYTES,
  singleLineText,
  type MacLauncherBranding,
  xmlEscape,
} from './launcher-sync';
import { declaredFileExtensions, declaredUrlSchemes } from './file-associations';
import { MAC_LAUNCH_ARCH_PRIORITY } from './mac-app-bundle';
import {
  coerceLicensingBlock,
  coerceLineagePointer,
  LINEAGE_POINTER_FIELD,
  type LicensingBlock,
} from './installed-licensing';
import { copyLicenseSet } from './license-files';
import { errorText } from './error-text';
import { isSkippedAppEntry } from './app-source-skip';
import { LANGS, type Translate, translate } from './i18n';

/**
 * The brand-prefixed extension body (no leading dot). It always begins with
 * `tweakable`: a Kit slug that already starts with `tweakable-` is used as-is,
 * otherwise `tweakable-` is prefixed (never doubled).
 * Ours: `tweakable-desktop`. Shared by appPayloadExtension and the OS
 * registrations.
 */
export function brandedKitExtension(kitSlug: string): string {
  return kitSlug.startsWith('tweakable-') ? kitSlug : `tweakable-${kitSlug}`;
}

/**
 * The per-Kit App-payload file extension, `.<brandedKitExtension>` (the file
 * type IS the Kit, so the OS routes an App to the right Kit's Core). The
 * authoritative target Kit is the payload envelope's `targetKitSlug`, never the
 * file name.
 */
export function appPayloadExtension(kitSlug: string): string {
  return `.${brandedKitExtension(kitSlug)}`;
}

/**
 * Does `name` look like an App payload for THIS Kit (its `.tweakable-<...>`
 * extension)? Guards a bare file path passed to the executable; the explicit
 * `--install-app <file>` path accepts any extension.
 */
export function isOwnAppPayloadFilename(name: string, kitSlug: string): boolean {
  return name.toLowerCase().endsWith(appPayloadExtension(kitSlug).toLowerCase());
}

/**
 * What a user-picked file name says about where it belongs, so "Import an
 * app..." answers the obvious mistakes before handing the file to the receiver:
 * `own` = this Kit's `.tweakable-<...>`; `other-kit` = another Tweakable Kit's
 * `.tweakable-<otherSlug>` (the OS routes those by extension; a Core never
 * drives another Kit); `unknown` = not an App file at all.
 */
export type AppPayloadFilenameKind = 'own' | 'other-kit' | 'unknown';

export function classifyAppPayloadFilename(name: string, kitSlug: string): AppPayloadFilenameKind {
  if (isOwnAppPayloadFilename(name, kitSlug)) return 'own';
  return /\.tweakable-[a-z0-9][a-z0-9-]*$/i.test(name) ? 'other-kit' : 'unknown';
}

/**
 * A best-effort readable Kit identifier from an App file name
 * (`.tweakable-<rest>` -> `<rest>`), for the "this is for another Kit" import
 * hint only - null when it is not an App file. The authoritative slug for any
 * real decision is the payload envelope's `targetKitSlug`.
 */
export function kitSlugOfAppPayloadFilename(name: string): string | null {
  const branded = /\.tweakable-([a-z0-9][a-z0-9-]*)$/i.exec(name);
  return branded ? branded[1].toLowerCase() : null;
}

/**
 * One installed app for the Kit-wide Apps list (Settings > Global > Apps).
 */
export type InstalledAppRow = {
  slug: string;
  name: string;
  version: string | null;
  copies: number;
};

/**
 * List the apps INSTALLED under an `appsRoot` (`<dataRoot>/<kitSlug>/apps`) for
 * a given major - one row per app that has a placed `template/tweakable.json`
 * (the immutable original the installer laid down). `name` is the template's
 * (core-owned: the name in the app menu; falls back to the slug). `version` is
 * what the user RUNS - the app copy's last approved build when `storeAppsRoot`
 * (the core's `<userData>/apps`) is given and it was built
 * (`<storeAppsRoot>/<slug>/user-apps/<copy>/dist`), else the copy's own
 * manifest, else the template's - so neither a Kit update's newer template nor
 * an Assistant edit not approved yet shows. `copies` counts the app's malleable
 * copies under `user-apps/` (via listCloneSlugs). Pure fs, so it is
 * unit-testable without Electron; apps-actions.ts adds the `current` flag
 * around it. Fail-soft: an unreadable `appsRoot` yields []; a dir with no
 * template manifest (only kept copies, or a half-written install) is skipped.
 * Sorted by display name then slug, with `firstSlug` (the running app) always
 * on top.
 */
export function listInstalledAppRows(
  appsRoot: string,
  major: number,
  storeAppsRoot?: string,
  firstSlug?: string | null,
): InstalledAppRow[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(appsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const readManifest = (dir: string): { name?: unknown; version?: unknown } | null => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'tweakable.json'), 'utf8'));
    } catch {
      return null;
    }
  };
  const rows: InstalledAppRow[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const majorDir = path.join(appsRoot, e.name, String(major));
    const template = readManifest(path.join(majorDir, 'template'));
    if (!template) continue; // no template manifest => not an installed original
    const copySlugs = listCloneSlugs(path.join(majorDir, 'user-apps'));
    const copy = pickAppCopy(copySlugs);
    const sources = [
      copy && storeAppsRoot
        ? readManifest(path.join(storeAppsRoot, e.name, 'user-apps', copy, 'dist'))
        : null,
      copy ? readManifest(path.join(majorDir, 'user-apps', copy)) : null,
      template,
    ];
    const version = sources
      .map((m) => m?.version)
      .find((v): v is string => typeof v === 'string' && v.trim() !== '');
    rows.push({
      slug: e.name,
      name:
        typeof template.name === 'string' && template.name.trim() ? template.name.trim() : e.name,
      version: version?.trim() ?? null,
      copies: copySlugs.length,
    });
  }
  rows.sort(
    (a, b) =>
      Number(b.slug === firstSlug) - Number(a.slug === firstSlug) ||
      a.name.localeCompare(b.name) ||
      a.slug.localeCompare(b.slug),
  );
  return rows;
}

/**
 * The native open-dialog filters for "Import an app...": this Kit's App files
 * first (the extension WITHOUT the leading dot, as Electron's FileFilter wants
 * it), then everything (a plain `.tweakable` or a renamed download can still be
 * picked - the receiver verifies the bytes, never the name).
 */
export function appPayloadDialogFilters(
  kitSlug: string,
  labels: { app: string; all: string },
): { name: string; extensions: string[] }[] {
  return [
    { name: labels.app, extensions: [appPayloadExtension(kitSlug).slice(1)] },
    { name: labels.all, extensions: ['*'] },
  ];
}

/**
 * Linux: the `.desktop` file + hicolor icon name of an app installed on a Kit
 * major - `tweakable-app-<appSlug>-<major>`, one per major, so installing the
 * same app on another major never overwrites this one's entry or icon (the
 * Kit's own entries are `<kitSlug>-<major>` the same way).
 */
export function linuxAppLauncherName(appSlug: string, kitMajor: number): string {
  return `tweakable-app-${appSlug}-${kitMajor}`;
}

/**
 * The `.desktop` launcher body the Linux receiver writes for an installed App -
 * a pure string builder so it is unit-testable. Identity-bound to
 * `--app=<appSlug>` (the Core resolves the clone at launch), so the entry keeps
 * working as copies are added/removed; the uninstaller finds it by that Exec
 * token. `%U` lets the app be asked to open files later; StartupWMClass (= the
 * app name, which Electron makes the window's class) ties the window to the
 * launcher icon. The name comes from the app file (for a personal export, an
 * UNREVIEWED one), so it goes through desktopEntryValue: a newline in it could
 * otherwise add its own `Exec=` line to a file the desktop runs.
 */
export function buildLinuxDesktopEntry(inp: {
  coreExe: string;
  appSlug: string;
  displayName: string;
  /**
   * The app manifest's own `description` (sanitized like the name); absent /
   * blank = the generic one, in every language.
   */
  description?: string;
  iconName: string;
}): string {
  const description = desktopEntryValue(inp.description ?? '');
  return (
    [
      '[Desktop Entry]',
      'Type=Application',
      `Name=${desktopEntryValue(inp.displayName) || inp.appSlug}`,
      // The app's own description when it has one (a single language, so no
      // Comment[xx] to override it).
      // Else the generic one + a localized Comment[xx] per translated language,
      // which the desktop picks under that locale (the standard .desktop
      // localization mechanism - no runtime locale needed).
      ...(description ? [`Comment=${description}`] : genericDesktopComments()),
      `Exec="${inp.coreExe}" --app=${inp.appSlug} %U`,
      `Icon=${inp.iconName}`,
      'Terminal=false',
      'Categories=Development;Utility;',
      // The window class Electron gives the app's window = its app name
      // (launcher-sync setDesktopEntryWmClass).
      `StartupWMClass=${desktopEntryValue(inp.displayName) || inp.appSlug}`,
    ].join('\n') + '\n'
  );
}

/**
 * The generic `.desktop` Comment lines: English, then each language that has a
 * translation of it (`Comment[fr]=Une application Tweakable`).
 */
function genericDesktopComments(): string[] {
  const en = 'A Tweakable app';
  const lines = [`Comment=${en}`];
  for (const l of LANGS) {
    const text = translate(
      l.code,
      'A Tweakable app',
      'Une application Tweakable',
      'Eine Tweakable-App',
      'Una app de Tweakable',
      'Tweakableアプリ',
    );
    if (l.code !== 'en' && text !== en) lines.push(`Comment[${l.code}]=${desktopEntryValue(text)}`);
  }
  return lines;
}

/**
 * The `.app` FOLDER base name (without the `.app` suffix) for the macOS wrapper
 * launcher the receiver writes for an installed App, and the launcher sync
 * renames to - a pure builder so it is unit-testable.
 * The name comes from a manifest the agent can edit (or an unreviewed export),
 * so: one line, no `/` or `:` (illegal in a macOS filename; `:` is the classic
 * HFS path separator Finder rewrites to `/`), no leading `.` (a hidden bundle),
 * and at most MAX_MAC_LAUNCHER_NAME_BYTES of UTF-8 (a file name is capped at
 * 255 bytes, and a ` (99).app` suffix must still fit). Falls back to the slug
 * when nothing usable remains.
 */
export function macLauncherAppName(displayName: string, appSlug: string): string {
  const cleaned = singleLineText(displayName)
    .replace(/[/:]/g, '')
    .replace(/^[.\s]+/, '')
    .trim();
  let out = '';
  for (const ch of cleaned) {
    if (Buffer.byteLength(out + ch) > MAX_MAC_LAUNCHER_NAME_BYTES) break;
    out += ch;
  }
  return out.trim() || appSlug;
}

// The UTF-8 byte budget of a wrapper folder base name lives beside the
// per-major suffix that must fit in it.
export { MAX_MAC_LAUNCHER_NAME_BYTES };

/**
 * The `Contents/MacOS/launch` script body of the macOS wrapper launcher. It
 * `exec`s the CORE (this running exe = the installed core) identity-bound to
 * `--app=<appSlug>` - the peer of the Linux `.desktop` Exec / the Windows
 * `.lnk` args, so the Core resolves the clone at launch and the wrapper keeps
 * working as copies are added/removed. `exec` replaces the shell so the
 * wrapper's process BECOMES the core (no lingering sh).
 * The path is double-quoted with sh's own escapes (`\` before `\ " $ \``), so
 * it runs as written and macLauncherScriptProgram (launcher-sync.ts) reads it
 * back: the receiver, the uninstaller and the sync only touch a wrapper whose
 * script runs THIS Core with `--app=<appSlug>` (isOwnMacLauncher).
 */
export function buildMacLauncherScript(inp: { coreExe: string; appSlug: string }): string {
  const quoted = inp.coreExe.replace(/[\\"$`]/g, '\\$&');
  return ['#!/bin/sh', `exec "${quoted}" --app=${inp.appSlug}`, ''].join('\n');
}

/**
 * The wrapper's "Open with" claim: any file (`public.data` - `public.item`
 * showed in Finder's Open With menu but not in Get Info > Open with), as a
 * Viewer at rank Alternate, so the app is offered for every file without ever
 * taking a type's default on its own. Launch Services hands the files to the
 * wrapper's process (its `exec`ed Core) as `open-file` events. One line, so
 * parseMacLauncherPlist's flat read is unaffected.
 */
export const MAC_OPEN_WITH_DOCUMENT_TYPES = macOpenWithDocumentTypes([]);

/**
 * The wrapper's `CFBundleDocumentTypes` line: the app's DECLARED extensions
 * first (file-associations.ts, so it is suggested for those files - a type dict
 * with `CFBundleTypeExtensions` and no `LSItemContentTypes`, which would make
 * macOS ignore the extensions), then the any-file claim. Also Viewer at rank
 * Alternate: suggested, never a type's default on its own (the user picks it,
 * like on Linux / Windows). `exts` must be declaredFileExtensions output (plain
 * tokens, nothing to escape). One line, like MAC_OPEN_WITH_DOCUMENT_TYPES.
 */
export function macOpenWithDocumentTypes(exts: readonly string[]): string {
  const declared = declaredFileExtensions(exts);
  const declaredDict = declared.length
    ? '<dict>' +
      '<key>CFBundleTypeName</key><string>Declared files</string>' +
      '<key>CFBundleTypeRole</key><string>Viewer</string>' +
      '<key>LSHandlerRank</key><string>Alternate</string>' +
      `<key>CFBundleTypeExtensions</key><array>${declared.map((e) => `<string>${e}</string>`).join('')}</array>` +
      '</dict>'
    : '';
  return (
    `  <key>CFBundleDocumentTypes</key><array>${declaredDict}<dict>` +
    '<key>CFBundleTypeName</key><string>Any file</string>' +
    '<key>CFBundleTypeRole</key><string>Viewer</string>' +
    '<key>LSHandlerRank</key><string>Alternate</string>' +
    '<key>LSItemContentTypes</key><array><string>public.data</string></array>' +
    '</dict></array>'
  );
}

/**
 * The wrapper's `CFBundleURLTypes` line: the link schemes the app declares
 * (file-associations.ts declaredUrlSchemes - plain tokens, nothing to escape),
 * so Launch Services offers it for those links (the user makes it the default
 * - default-handler-os.ts); '' for none. Viewer at rank Alternate, like the
 * file claim. One line, like MAC_OPEN_WITH_DOCUMENT_TYPES.
 */
export function macUrlTypes(schemes: readonly string[]): string {
  const declared = declaredUrlSchemes(schemes);
  if (!declared.length) return '';
  return (
    '  <key>CFBundleURLTypes</key><array><dict>' +
    '<key>CFBundleURLName</key><string>Declared links</string>' +
    '<key>CFBundleTypeRole</key><string>Viewer</string>' +
    '<key>LSHandlerRank</key><string>Alternate</string>' +
    `<key>CFBundleURLSchemes</key><array>${declared.map((sc) => `<string>${sc}</string>`).join('')}</array>` +
    '</dict></array>'
  );
}

/**
 * The `Contents/Info.plist` of the macOS wrapper launcher - a minimal valid
 * application plist (no external DTD reference: CoreFoundation parses a
 * DOCTYPE-less plist fine and the kit rule forbids external links). `bundleId`
 * must be distinct per app+major so Launch Services keeps different apps / core
 * majors apart. `CFBundleIconFile` names `Contents/Resources/<iconFile>.icns` -
 * by default the receiver's `icon.icns` (generated from the payload icon; a
 * missing icns just falls back to the generic app icon), or the launcher sync's
 * content-hashed custom one. `original` = the installed values the sync records
 * while the wrapper shows a copy's name / icon (parseMacLauncherPlist +
 * macLauncherRecord read them back). One key per line: parseMacLauncherPlist
 * relies on this flat shape. `CFBundleDocumentTypes` makes the wrapper an "Open
 * with" choice for any file, and a suggested one for the app's declared
 * extensions (macOpenWithDocumentTypes); `CFBundleURLTypes` claims its link
 * schemes (macUrlTypes).
 */
export function buildMacLauncherPlist(inp: {
  appSlug: string;
  displayName: string;
  bundleId: string;
  iconFile?: string;
  original?: MacLauncherBranding | null;
  /**
   * The app's declared file extensions (macOpenWithDocumentTypes); absent =
   * none.
   */
  fileExtensions?: readonly string[];
  /**
   * The app's declared link schemes (macUrlTypes); absent = none.
   */
  urlSchemes?: readonly string[];
}): string {
  const name = xmlEscape(singleLineText(inp.displayName));
  const original = inp.original
    ? [
        `  <key>${MAC_ORIGINAL_NAME_KEY}</key><string>${xmlEscape(singleLineText(inp.original.name))}</string>`,
        `  <key>${MAC_ORIGINAL_ICON_KEY}</key><string>${xmlEscape(inp.original.iconFile)}</string>`,
      ]
    : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    `  <key>CFBundleName</key><string>${name}</string>`,
    `  <key>CFBundleDisplayName</key><string>${name}</string>`,
    `  <key>CFBundleIdentifier</key><string>${xmlEscape(inp.bundleId)}</string>`,
    '  <key>CFBundleExecutable</key><string>launch</string>',
    `  <key>CFBundleIconFile</key><string>${xmlEscape(inp.iconFile ?? MAC_INSTALLED_ICON_FILE)}</string>`,
    '  <key>CFBundlePackageType</key><string>APPL</string>',
    '  <key>CFBundleVersion</key><string>1</string>',
    '  <key>CFBundleShortVersionString</key><string>1.0</string>',
    // The wrapper's own floor = the Core's: Electron 44+ needs macOS 13.
    '  <key>LSMinimumSystemVersion</key><string>13.0</string>',
    // Its executable is a script: without this, Apple silicon runs it (and the
    // Core it execs) under Rosetta - MAC_LAUNCH_ARCH_PRIORITY. One line, and no
    // `<string>` right after a `<key>`, so parseMacLauncherPlist skips it.
    `  <key>LSArchitecturePriority</key><array>${MAC_LAUNCH_ARCH_PRIORITY.map(
      (a) => `<string>${a}</string>`,
    ).join('')}</array>`,
    macOpenWithDocumentTypes(inp.fileExtensions ?? []),
    ...[macUrlTypes(inp.urlSchemes ?? [])].filter(Boolean),
    ...original,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * The `.tweakable/app.json` an App payload carries (the peer of a Kit's
 * `kit.json`). `os`/`arch` are the platform the payload was built for;
 * `installerEntry` is absent on the Windows/mac payloads (the Core places, so
 * there is no in-payload entry script - unlike the Linux app.json's
 * `installerEntry`).
 */
export interface PayloadAppJson {
  kind: 'app';
  slug: string;
  version: string;
  targetKitSlug: string;
  coreMajor: number;
  os?: string;
  arch?: string;
  /**
   * How the payload was produced: `"export"` for a user's "Export this copy..."
   * file, otherwise absent (a marketplace build). Used to route an EXPORT into
   * the personal `local-*` namespace on receive.
   * NOT the trust signal - that is the signature.
   */
  origin?: string;
  /**
   * A STABLE per-copy id an EXPORT carries (`origin:"export"` only), minted
   * once per source copy and reused on every re-export of it. It keys the
   * receiver's on-disk `local-<personalId>` folder, so two different exports
   * coexist AND a re-import of the SAME copy (e.g. a newer minor) UPDATES in
   * place instead of duplicating. Path-safe (`[a-z0-9-]`); absent on a
   * marketplace payload and on an export without one (the receiver then falls
   * back to a filename-derived local slug).
   */
  personalId?: string;
  /**
   * The SIGNED licensing marker the website injects into the installer at
   * publish, free or paid. The receiver writes it to a CORE-OWNED per-app
   * record (installed-licensing.ts) that the gate re-verifies every launch.
   * Absent on an export (personal copies are always free/local) / a local
   * build.
   */
  licensing?: LicensingBlock;
  /**
   * An EXPORT of a PAID app (or of an app made from one) carries its licensing
   * LINEAGE: `pointer` = the paid app that gates it, `record` = the signed
   * lineage record (its marker), as installed-licensing.ts planNewAppLineage
   * makes it for New app. The receiver installs it, so the copy stays gated by
   * the original.
   * Absent for a free app.
   */
  lineage?: { pointer: { slug: string; major: number }; record: unknown };
  /**
   * An export "with my data": when its data was saved (ISO time), so Replace
   * can say "your data from <date>".
   * Absent on an export without data, a marketplace payload and an export that
   * does not record it.
   */
  dataSavedAt?: string;
}

/**
 * Is `id` a well-formed personal-export id: a non-empty path-safe token
 * (`[a-z0-9-]`, capped) that yields a valid `local-<id>` clone slug? Guards the
 * receiver against a malformed/tampered `personalId` (it becomes a directory
 * name) - a bad one falls back to the filename derivation. Pure.
 */
export function isValidPersonalId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,54}$/.test(id);
}

/**
 * Whether a file installed over a copy of the same app may offer "Update and
 * keep my changes" (app-update.ts updateCopyKeepingChanges): an official file,
 * and a person's export that carries a stable `personalId` - the newer version
 * of an app received from its maker, whose earlier version is the copy's first
 * baseline, hence the merge's base. An export without a valid id never lands on
 * an installed app (its slug is made unique): no base to merge from. Pure.
 */
export function canKeepChangesOnUpdate(isExport: boolean, personalId: unknown): boolean {
  return !isExport || isValidPersonalId(personalId);
}

/**
 * The deterministic on-disk slug for a PERSONAL export carrying a stable
 * `personalId`: `local-<personalId>` Deterministic - NOT uniquified - so a
 * re-import of the same copy lands in the SAME folder and updates in place; the
 * `local-` prefix keeps it out of the marketplace / reserved namespace. Pure.
 * Caller must pass an `isValidPersonalId` id.
 */
export function personalAppSlugFromId(personalId: string): string {
  return `local-${personalId}`;
}

/**
 * The app copy on THIS computer an export was made from, found by its stable
 * export id: the copy whose core-owned record (`cloneMeta`, keyed
 * `<appSlug>/<copy>`) holds `exportId === personalId` and that still exists
 * (`isInstalledCopy` - the app's one copy, on disk). Such a file is the user's
 * own backup of that app, so opening it restores the data in place instead of
 * installing a second app. An app whose slug IS `local-<personalId>` (made with
 * New app) is left out: the file lands on it anyway, through the ordinary
 * Replace. null = a friend's file, a new computer, or an export with no id.
 * The id is minted on the computer that exported it and never copied to a
 * receiver's record, so a match can only be the copy the file came from. Pure.
 */
export function findExportSourceCopy(
  cloneMeta: Record<string, { exportId?: unknown }> | undefined,
  personalId: string | undefined,
  isInstalledCopy: (appSlug: string, copy: string) => boolean,
): { appSlug: string; copy: string } | null {
  if (!isValidPersonalId(personalId) || !cloneMeta) return null;
  for (const key of Object.keys(cloneMeta).sort()) {
    if (cloneMeta[key]?.exportId !== personalId) continue;
    const slash = key.indexOf('/');
    const appSlug = key.slice(0, slash);
    const copy = key.slice(slash + 1);
    if (slash <= 0 || !isValidCloneSlug(appSlug) || !isValidCloneSlug(copy)) continue;
    if (appSlug === personalAppSlugFromId(personalId)) continue;
    if (isInstalledCopy(appSlug, copy)) return { appSlug, copy };
  }
  return null;
}

/**
 * A payload's `.tweakable/app.json` read from its bytes WITHOUT extracting the
 * rest (only that one entry is written, to a private temp dir), and whether its
 * app carries data (`app/data.db` / `app/app-prefs.json`) - so the receiver can
 * recognize the user's own backup before it asks anything. Tolerant: null when
 * the bytes are not a readable payload (the full install reports it).
 */
export function peekPayload(bytes: Buffer): { appJson: PayloadAppJson; hasData: boolean } | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-peek-'));
  const tgz = path.join(dir, 'payload.tgz');
  try {
    fs.writeFileSync(tgz, bytes);
    const out = path.join(dir, 'x');
    fs.mkdirSync(out);
    let hasData = false;
    tar.extract({
      file: tgz,
      cwd: out,
      sync: true,
      filter: (p) => {
        const rel = p.replace(/^\.\//, '');
        if (rel === 'app/data.db' || rel === 'app/app-prefs.json') hasData = true;
        return rel === '.tweakable/app.json';
      },
    });
    return { appJson: readPayloadAppJson(path.join(out, '.tweakable')), hasData };
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Read + validate `<envelopeDir>/app.json`. Throws a human-readable Error on a
 * missing/malformed descriptor (a payload the Core will not place). `slug` +
 * `targetKitSlug` must be valid path segments (they become on-disk dirs);
 * `coreMajor` a positive integer.
 */
export function readPayloadAppJson(envelopeDir: string): PayloadAppJson {
  const p = path.join(envelopeDir, 'app.json');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    throw new Error(
      `payload .tweakable/app.json is missing or unreadable (${p}): ${errorText(err)}`,
      {
        cause: err,
      },
    );
  }
  const j = raw as Record<string, unknown>;
  if (j.kind !== 'app')
    throw new Error(`payload app.json "kind" must be "app" (got ${String(j.kind)})`);
  const slug = j.slug;
  if (typeof slug !== 'string' || !isValidCloneSlug(slug))
    throw new Error(`payload app.json "slug" is missing or malformed (got ${String(slug)})`);
  const version = j.version;
  if (typeof version !== 'string' || !version.trim())
    throw new Error(`payload app.json "version" is missing (got ${String(version)})`);
  const targetKitSlug = j.targetKitSlug;
  if (typeof targetKitSlug !== 'string' || !isValidCloneSlug(targetKitSlug))
    throw new Error(
      `payload app.json "targetKitSlug" is missing or malformed (got ${String(targetKitSlug)})`,
    );
  const coreMajor = j.coreMajor;
  if (typeof coreMajor !== 'number' || !Number.isInteger(coreMajor) || coreMajor < 1)
    throw new Error(
      `payload app.json "coreMajor" must be a positive integer (got ${String(coreMajor)})`,
    );
  return {
    kind: 'app',
    slug,
    version,
    targetKitSlug,
    coreMajor,
    os: typeof j.os === 'string' ? j.os : undefined,
    arch: typeof j.arch === 'string' ? j.arch : undefined,
    origin: typeof j.origin === 'string' ? j.origin : undefined,
    // Accepted only when path-safe (it becomes a directory name); a malformed
    // one is dropped so the receiver falls back to the filename-derived local
    // slug rather than minting an unsafe path segment.
    personalId: isValidPersonalId(j.personalId) ? j.personalId : undefined,
    // The licensing marker block, kept as-is (free OR paid, with its signature)
    // when well-shaped; the gate verifies the signature from the core-owned
    // record, so nothing here is trusted yet.
    licensing: coerceLicensingBlock(j.licensing) ?? undefined,
    // An export's licensing lineage: the pointer is validated here; the record
    // is kept verbatim (the gate verifies its signature, so a forged or edited
    // one reads as invalid = paid, never as free).
    lineage: ((): PayloadAppJson['lineage'] => {
      const l = j.lineage as Record<string, unknown> | undefined;
      const pointer = l && typeof l === 'object' ? coerceLineagePointer(l.pointer) : null;
      return pointer ? { pointer, record: l!.record ?? null } : undefined;
    })(),
    dataSavedAt:
      typeof j.dataSavedAt === 'string' && Number.isFinite(Date.parse(j.dataSavedAt))
        ? j.dataSavedAt
        : undefined,
  };
}

/**
 * Standardize an app NAME into a safe file base (no extension) for an export's
 * default filename:
 * LOWERCASED, cross-OS / shell safe, readable. Diacritics transliterated to
 * ASCII, unsafe chars dropped, spaces to `-`, capped; falls back to "app" when
 * nothing usable remains. e.g. "Tweakable Starter App" ->
 * "tweakable-starter-app".
 */
export function exportFileBaseName(displayName: string): string {
  const base = (displayName || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics (é -> e)
    .toLowerCase()
    .replace(/[^a-z0-9 _-]+/g, ' ') // drop path/shell-unsafe chars
    .replace(/[\s_]+/g, ' ')
    .trim()
    .replace(/ /g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
  return base || 'app';
}

/**
 * The folder an export's save dialog opens in: the last export's folder while
 * it still exists, else the user's Downloads, else their home. Downloads can
 * fail to resolve (on Windows a known folder redirected to a missing drive, or
 * a profile without one) - only the dialog's starting point, so never a failed
 * export.
 */
export function exportDefaultDir(
  rememberedDir: string | undefined,
  exists: (dir: string) => boolean,
  downloadsDir: () => string,
  homeDir: string,
): string {
  if (rememberedDir && exists(rememberedDir)) return rememberedDir;
  try {
    const downloads = downloadsDir();
    if (downloads && exists(downloads)) return downloads;
  } catch {
    // not resolvable here - the home folder below
  }
  return homeDir;
}

/**
 * The collision-proof on-disk slug for a PERSONAL (unsigned) app install - a
 * friend's export / a moved copy. `fileBase` is the file the user named minus
 * its extension; it is slugified, prefixed `local-` (so it can NEVER equal a
 * reserved or marketplace slug, which never start with "local-"), and
 * uniquified against `existingSlugs` (the app dirs already under apps/). This
 * keeps personal apps inside the normal `apps/<slug>/` layout - so
 * launch/list/uninstall all work unchanged - while guaranteeing they cannot
 * overwrite the recipient's own or a marketplace app. Pure.
 */
export function localAppSlug(fileBase: string, existingSlugs: Iterable<string>): string {
  const s = slugifyDisplayName(fileBase);
  const prefixed = s.startsWith('local-') ? s : `local-${s}`;
  return uniquifySlug(prefixed, existingSlugs);
}

/**
 * The `.tweakable/app.json` descriptor an EXPORTED copy carries: the same
 * fields the receiver reads (readPayloadAppJson) plus `origin: "export"`, which
 * lets the receiver WORD its "personal / unsigned" trust tier. The tier is
 * decided by the SIGNATURE check, never by this field - an export carries no
 * signature (the user holds no ring key).
 */
export interface ExportDescriptor {
  slug: string;
  version: string;
  targetKitSlug: string;
  coreMajor: number;
  os?: string;
  arch?: string;
  /**
   * The stable per-copy id (see `PayloadAppJson.personalId`) - minted once for
   * the source copy and reused on every export, so a re-import updates in
   * place. The writer always sets it; optional for tests.
   */
  personalId?: string;
  /**
   * The exported app's licensing lineage, when it is (or comes from) a paid app
   * (`PayloadAppJson.lineage`).
   */
  lineage?: { pointer: { slug: string; major: number }; record: unknown };
  /**
   * When the data was saved (`PayloadAppJson.dataSavedAt`); written only when
   * data is actually packed.
   */
  dataSavedAt?: string;
}

export interface ExportAppInputs {
  /**
   * The app's source tree to pack (the copy's APPROVED version, staged by the
   * caller); its contents become the payload's `app/` source.
   */
  sourceAppDir: string;
  /**
   * The LICENSE text to embed (the core-owned
   * `<dataRoot>/<kitSlug>/.tweakable/LICENSE`), or null. Its `LICENSE.<lang>`
   * translations beside it are embedded too.
   */
  licenseSrcPath: string | null;
  /**
   * An icon file to embed in `.tweakable/install/icons/`, or null (the receiver
   * falls back to a brand mark).
   */
  iconSrcPath?: string | null;
  /**
   * Include the copy's `data.db`? false = a fresh-start export.
   */
  includeData: boolean;
  /**
   * When `includeData`, the path to a CONSISTENT snapshot of the copy's
   * `data.db` (produced by the caller via the SQLite online-backup API, so a
   * live / mid-write database is never captured torn). It is shipped as
   * `app/data.db` on its own: a backup is a self-contained database, so NO
   * `-wal` / `-shm` / `-journal` sidecar is carried. When omitted, falls back
   * to a raw copy of the source `data.db` - kept for pure unit tests and
   * callers with no SQLite handle.
   */
  dataDbSnapshotPath?: string | null;
  /**
   * When `includeData`, the copy's OTHER data files (e.g. `app-prefs.json`),
   * each shipped as `app/<basename>` when it exists - for a `sourceAppDir` that
   * holds the code only (the approved version, never the data).
   */
  extraDataFiles?: string[];
  descriptor: ExportDescriptor;
  /**
   * Where to write the finished `.tweakable-<kitSlug>` file (the user's chosen
   * save path).
   */
  outPath: string;
  /**
   * A unique staging-dir suffix (default process.pid) so concurrent exports
   * never clash.
   */
  stagingSuffix?: string | number;
  log?: (m: string) => void;
}

/**
 * Build a shareable `.tweakable-<kitSlug>` App payload FROM a copy's source
 * tree - the file a user hands to a friend or moves to another computer. It
 * produces the SAME envelope shape as the marketplace builder
 * (tools/kit-packaging/build-app.mjs:
 * `.tweakable/{app.json,LICENSE,install/icons}`
 * + `app/`), so the ordinary receiver places it; the only differences are
 *   `origin: "export"` and the absence
 * of a signature (the receiver's "personal" trust tier). It NEVER reaches the
 * secrets vault or the per-copy private store (history, conversations): both
 * live OUTSIDE the work tree by construction, so reading only `sourceAppDir`
 * excludes them. Pure fs + node-tar (no Electron), so it unit-tests.
 */
export function buildExportedAppPayload(inp: ExportAppInputs): { outPath: string; bytes: number } {
  const log = inp.log ?? (() => {});
  // The tree copy follows the release builders' rule (app-source-skip.ts): no
  // generated output, `.env` secrets, OS clutter, local state - and never the
  // database (a live file could be captured mid-write) nor the app's settings:
  // "with my data" places a consistent snapshot + the copy's own settings
  // afterwards (step 1b).
  const stage = fs.mkdtempSync(
    path.join(os.tmpdir(), `twkb-export-${inp.stagingSuffix ?? process.pid}-`),
  );
  try {
    // 1. The app SOURCE (the database is added consistently in 1b).
    copyAppSourceTree(inp.sourceAppDir, path.join(stage, 'app'), '');

    // 1b. "With my data": place a CONSISTENT `data.db` snapshot (no stale
    //     sidecars). Prefer the caller's SQLite-backup snapshot; fall back to a
    //     raw copy of the source DB (pure tests / no SQLite handle).
    if (inp.includeData) {
      const destDb = path.join(stage, 'app', 'data.db');
      if (inp.dataDbSnapshotPath && fs.existsSync(inp.dataDbSnapshotPath)) {
        fs.copyFileSync(inp.dataDbSnapshotPath, destDb);
        log('[export] included a consistent data.db snapshot.');
      } else {
        const srcDb = path.join(inp.sourceAppDir, 'data.db');
        if (fs.existsSync(srcDb)) {
          fs.copyFileSync(srcDb, destDb);
          log('[export] included data.db (raw copy - no consistent snapshot was provided).');
        } else {
          log(
            '[export] "with my data" requested but no data.db exists yet - exported without data.',
          );
        }
      }
      for (const file of inp.extraDataFiles ?? []) {
        if (fs.existsSync(file))
          fs.copyFileSync(file, path.join(stage, 'app', path.basename(file)));
      }
    }

    // 2. The .tweakable envelope: app.json (+ origin) + LICENSE + icon.
    const stageTweak = path.join(stage, '.tweakable');
    fs.mkdirSync(stageTweak, { recursive: true });
    const appJson = {
      kind: 'app' as const,
      slug: inp.descriptor.slug,
      version: inp.descriptor.version,
      targetKitSlug: inp.descriptor.targetKitSlug,
      coreMajor: inp.descriptor.coreMajor,
      os: inp.descriptor.os,
      arch: inp.descriptor.arch,
      origin: 'export' as const,
      // The stable per-copy id: lets the receiver recognize a re-import of this
      // copy and update in place.
      // Omitted if the writer has none (a test).
      ...(inp.descriptor.personalId ? { personalId: inp.descriptor.personalId } : {}),
      ...(inp.descriptor.lineage ? { lineage: inp.descriptor.lineage } : {}),
      // When the data was saved - only when some data is actually packed
      // (Replace offers it by that date).
      ...(inp.descriptor.dataSavedAt &&
      ['data.db', 'app-prefs.json'].some((f) => fs.existsSync(path.join(stage, 'app', f)))
        ? { dataSavedAt: inp.descriptor.dataSavedAt }
        : {}),
    };
    // The lineage's second signal, like New app's: the pointer in the packed
    // manifest (licensedFrom).
    if (inp.descriptor.lineage) {
      const manifestPath = path.join(stage, 'app', 'tweakable.json');
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        m[LINEAGE_POINTER_FIELD] = inp.descriptor.lineage.pointer;
        fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2) + '\n');
      } catch {
        log(
          '[export] could not add the lineage pointer to the packed manifest (the envelope keeps it).',
        );
      }
    }
    fs.writeFileSync(path.join(stageTweak, 'app.json'), JSON.stringify(appJson, null, 2) + '\n');
    // The whole license set: LICENSE + its LICENSE.<lang> translations
    // (license-files.ts).
    if (inp.licenseSrcPath && fs.existsSync(inp.licenseSrcPath)) {
      copyLicenseSet(inp.licenseSrcPath, path.join(stageTweak, 'LICENSE'));
    } else {
      log('[export] no LICENSE found to embed - the export ships without one.');
    }
    if (inp.iconSrcPath && fs.existsSync(inp.iconSrcPath)) {
      const lower = inp.iconSrcPath.toLowerCase();
      const dst = lower.endsWith('.ico')
        ? 'icon.ico'
        : lower.endsWith('.svg')
          ? 'icon.svg'
          : 'icon.png';
      const iconsDir = path.join(stageTweak, 'install', 'icons');
      fs.mkdirSync(iconsDir, { recursive: true });
      fs.copyFileSync(inp.iconSrcPath, path.join(iconsDir, dst));
    }

    // 3. Deterministic gzip'd tar (portable headers + fixed mtime + sorted
    //    entries), contents at root - the SAME shape build-app.mjs emits, so
    //    the receiver's extractPayload accepts it unchanged.
    fs.mkdirSync(path.dirname(inp.outPath), { recursive: true });
    tar.create(
      {
        gzip: true,
        file: inp.outPath,
        cwd: stage,
        portable: true,
        mtime: new Date('1980-01-01T00:00:00Z'),
        sync: true,
      },
      sortedFileEntries(stage),
    );
    const bytes = fs.statSync(inp.outPath).size;
    log(
      `[export] wrote ${inp.outPath} (${bytes} bytes; data ${inp.includeData ? 'included' : 'excluded'}).`,
    );
    return { outPath: inp.outPath, bytes };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Recursive copy of `src` into `dst`, leaving out what isSkippedAppEntry names
 * (`rel` = the folder's path inside the app, POSIX, '' = the app's top).
 * Preserves symlinks as links (never follows them); a link this system cannot
 * make (Windows without the symlink privilege - a junction reads back as a
 * symlink too) is left out instead of failing the whole Export, like
 * tree-copy.ts.
 */
function copyAppSourceTree(src: string, dst: string, rel: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (isSkippedAppEntry(e.name, rel)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyAppSourceTree(s, d, rel ? `${rel}/${e.name}` : e.name);
    else if (e.isSymbolicLink()) {
      try {
        fs.symlinkSync(fs.readlinkSync(s), d);
      } catch {
        /* a link this system cannot make is left out */
      }
    } else fs.copyFileSync(s, d);
  }
}

/**
 * Every FILE under `root`, relative + POSIX-separated + sorted - a stable entry
 * list so node-tar's archive is deterministic regardless of readdir order (the
 * build-app.mjs rule).
 */
function sortedFileEntries(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs
      .readdirSync(path.join(root, rel), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(childRel);
      else out.push(childRel);
    }
  };
  walk('');
  return out.sort();
}

/**
 * Extract a payload (gzip'd tar) into `destDir` (created if absent). node-tar
 * refuses `..` / absolute paths by default, so an untrusted archive cannot
 * escape the dir - and the caller verifies the bytes against the embedded ring
 * BEFORE calling this anyway. Synchronous (the payloads are small).
 */
export function extractPayload(payloadFile: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  tar.extract({ file: payloadFile, cwd: destDir, sync: true });
}

/**
 * Extract a payload from in-memory bytes (the PURE gzip'd-tar head, after any
 * signature trailer is stripped). node-tar's gunzip rejects trailing bytes, so
 * the head - not the downloaded file - is what we extract. Writes the bytes to
 * a private temp file, extracts it, and removes it.
 */
export function extractPayloadBytes(bytes: Buffer, destDir: string): void {
  const tmpFile = path.join(os.tmpdir(), `twkb-payload-${process.pid}-${Date.now()}.tgz`);
  fs.writeFileSync(tmpFile, bytes);
  try {
    extractPayload(tmpFile, destDir);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

/**
 * The error for a file that is no app (not an archive, damaged, no valid
 * descriptor): one sentence in the user's language, the technical reason
 * (e.g. node-tar's "TAR_BAD_ARCHIVE") only in the log.
 */
function notAnAppFile(err: unknown, tr: Translate): Error {
  console.error(`[install-app] not an app file: ${errorText(err)}`);
  return new Error(
    tr.t(
      'this file is not a Tweakable app, or it is damaged.',
      "ce fichier n'est pas une application Tweakable, ou il est endommagé.",
      'Diese Datei ist keine Tweakable-App oder sie ist beschädigt.',
      'este archivo no es una app de Tweakable, o está dañado.',
      'このファイルはTweakableのアプリではないか、破損しています。',
    ),
    { cause: err },
  );
}

/**
 * extractPayloadBytes for an app file the user opened: a file that cannot be
 * unpacked throws notAnAppFile's sentence. A system error (a full disk, a
 * refused write in the temporary folder: it has a `syscall`) is no fault of
 * the file and is thrown as it is.
 */
export function extractAppFile(bytes: Buffer, destDir: string, tr: Translate): void {
  try {
    extractPayloadBytes(bytes, destDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.syscall) throw err;
    throw notAnAppFile(err, tr);
  }
}

/**
 * readPayloadAppJson for an app file the user opened: a missing or invalid
 * descriptor throws notAnAppFile's sentence.
 */
export function readAppFileJson(envelopeDir: string, tr: Translate): PayloadAppJson {
  try {
    return readPayloadAppJson(envelopeDir);
  } catch (err) {
    throw notAnAppFile(err, tr);
  }
}

// The App-installer SIGNATURE trailer. The App-alone download / a friend's
// export is a SINGLE `.tweakable-<kitSlug>` file; it carries its own signed
// sidecar as an appended, uncompressed trailer so the Core can verify it
// fail-closed with nothing beside it. Framing (symmetric, tail-scannable):
//   [MAGIC 16B] [uint32LE jsonLen] [sidecar JSON UTF-8]
//   [uint32LE jsonLen] [MAGIC 16B]
// APP_SIG_TRAILER_MAGIC is a FORMAT constant shared byte-for-byte with the
// website's trailer writer. Distinct from the Kit `.exe`'s KIT_ENVELOPE_MAGIC.
/**
 * Raw bytes of the UUID 5f2ac1e0-7d9b-4e3a-8c6f-1b0d34e9a7c2.
 */
export const APP_SIG_TRAILER_MAGIC = Buffer.from('5f2ac1e07d9b4e3a8c6f1b0d34e9a7c2', 'hex');
const MAX_SIG_TRAILER_JSON = 64 * 1024;

/**
 * The signed sidecar carried in the trailer / a sibling `.tweakable-sig.json` -
 * `{ manifest, signature }` (the verifier validates their shapes; typed loosely
 * here so a malformed trailer just fails verification).
 */
export interface AppSignatureSidecar {
  manifest: unknown;
  signature: unknown;
  minisig?: string;
}

/**
 * Split a payload file's bytes into the pure gzip'd-tar HEAD + the appended
 * signature sidecar, when a valid trailer is present at the tail; null when
 * there is none (a bare payload, or a sibling-sidecar download). Tolerant: any
 * framing/JSON error returns null ("no trailer"), never throws.
 */
export function splitAppSignatureTrailer(
  bytes: Buffer,
): { head: Buffer; sidecar: AppSignatureSidecar } | null {
  const M = APP_SIG_TRAILER_MAGIC.length; // 16
  if (bytes.length < M + 4 + 4 + M) return null;
  if (!bytes.subarray(bytes.length - M).equals(APP_SIG_TRAILER_MAGIC)) return null;
  const jsonLen = bytes.readUInt32LE(bytes.length - M - 4);
  if (jsonLen <= 0 || jsonLen > MAX_SIG_TRAILER_JSON) return null;
  const jsonEnd = bytes.length - M - 4;
  const jsonStart = jsonEnd - jsonLen;
  const magicStart = jsonStart - 4 - M;
  if (magicStart < 0) return null;
  if (!bytes.subarray(magicStart, magicStart + M).equals(APP_SIG_TRAILER_MAGIC)) return null;
  if (bytes.readUInt32LE(magicStart + M) !== jsonLen) return null;
  let sidecar: AppSignatureSidecar;
  try {
    const parsed: unknown = JSON.parse(bytes.subarray(jsonStart, jsonEnd).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    sidecar = parsed as AppSignatureSidecar;
  } catch {
    return null;
  }
  return { head: bytes.subarray(0, magicStart), sidecar };
}

/**
 * The refusal text for an app file whose signature does not verify. It opens
 * with "signature check failed (<reason>...)", the phrase scripts and the Linux
 * e2e key on. An `unknown-keyid` file is signed, only not with a key this Kit
 * trusts (a developer's test build on a released Kit, or a file from somewhere
 * else) - not "corrupted". `--force` is named only where the user can pass it
 * (`cli`: a terminal or headless install), never in the window's error box.
 */
export function signatureRefusalText(
  failure: { reason: string; detail?: string },
  cli: boolean,
  tr: Translate,
): string {
  const detail = `${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}`;
  const why =
    failure.reason === 'unknown-keyid'
      ? tr.t(
          `This app was not signed by Tweakable: its signature uses a key this Kit does not ` +
            `trust (a developer's test build, or a file from somewhere else). Download the app ` +
            `again from tweakable.app.`,
          `Cette application n'a pas été signée par Tweakable : sa signature utilise une clé à ` +
            `laquelle ce Kit ne fait pas confiance (une version de test d'un développeur, ou un ` +
            `fichier venu d'ailleurs). Téléchargez de nouveau l'application depuis tweakable.app.`,
          'Diese App wurde nicht von Tweakable signiert: Ihre Signatur verwendet einen Schlüssel, dem dieses Kit nicht vertraut (ein Test-Build eines Entwicklers oder eine Datei von anderswo). Lade die App erneut von tweakable.app herunter.',
          'Tweakable no firmó esta app: su firma usa una clave en la que este Kit no confía (una compilación de prueba de un desarrollador, o un archivo de otro lugar). Descarga la app de nuevo desde tweakable.app.',
          'このアプリはTweakableによって署名されていません：その署名には、このKitが信頼していない鍵が使われています（開発者のテストビルド、または別の場所から入手したファイル）。tweakable.appからアプリをもう一度ダウンロードしてください。',
        )
      : tr.t(
          `This file's signature does not match its content - it may be damaged or tampered ` +
            `with. Download the app again.`,
          `La signature de ce fichier ne correspond pas à son contenu - il est peut-être ` +
            `endommagé ou falsifié. Téléchargez de nouveau l'application.`,
          'Die Signatur dieser Datei passt nicht zu ihrem Inhalt - sie ist möglicherweise beschädigt oder manipuliert. Lade die App erneut herunter.',
          'La firma de este archivo no coincide con su contenido - puede estar dañado o manipulado. Descarga la app de nuevo.',
          'このファイルの署名が内容と一致しません：破損しているか、改ざんされている可能性があります。アプリをもう一度ダウンロードしてください。',
        );
  const force = cli
    ? tr.t(
        ' Or pass --force to install it anyway (not recommended).',
        " Ou passez --force pour l'installer quand même (non recommandé).",
        ' Oder gib --force an, um sie trotzdem zu installieren (nicht empfohlen).',
        ' O usa --force para instalarla de todos modos (no recomendado).',
        'または、--forceを指定するとそのままインストールできます（非推奨）。',
      )
    : '';
  return tr.t(
    `signature check failed (${detail}). ${why}${force}`,
    `échec de la vérification de la signature (${detail}). ${why}${force}`,
    `Signaturprüfung fehlgeschlagen (${detail}). ${why}${force}`,
    `falló la comprobación de la firma (${detail}). ${why}${force}`,
    `署名の確認に失敗しました（${detail}）。${why}${force}`,
  );
}

// The Windows Kit `.exe`'s kit.json ENVELOPE trailer
// (tools/kit-packaging/kit-envelope.mjs), read back on device by `tweakable.exe
// --extract-kit-json <installer>` so the NSIS installer can place the (signed)
// marketplace licensing marker core-owned. Framing (symmetric, tail-scannable):
//   [MAGIC 16B] [uint32LE jsonLen] [kit.json UTF-8]
//   [uint32LE jsonLen] [MAGIC 16B]
// KIT_ENVELOPE_MAGIC is a FORMAT constant shared byte-for-byte with
// kit-envelope.mjs and the website's bundle inspector. The LAST magic anchors
// the frame, so bytes after it (a future Authenticode cert table) are
// tolerated, like the website inspector.
/**
 * Raw bytes of the UUID 3a771dab-7adc-4fcc-a827-22532f188c4e.
 */
export const KIT_ENVELOPE_MAGIC = Buffer.from('3a771dab7adc4fcca82722532f188c4e', 'hex');
const MAX_KIT_ENVELOPE_JSON = 64 * 1024;

/**
 * The parsed kit.json from an `.exe`'s envelope trailer (or from any TAIL of
 * the file that still contains the whole frame), or null when there is no valid
 * one. Tolerant: never throws.
 */
export function readKitEnvelopeJson(bytes: Buffer): Record<string, unknown> | null {
  const M = KIT_ENVELOPE_MAGIC.length;
  const trailingMagicAt = bytes.lastIndexOf(KIT_ENVELOPE_MAGIC);
  const trailingLenAt = trailingMagicAt - 4;
  if (trailingMagicAt < 0 || trailingLenAt < 0) return null;
  const jsonLen = bytes.readUInt32LE(trailingLenAt);
  if (jsonLen <= 0 || jsonLen > MAX_KIT_ENVELOPE_JSON) return null;
  const jsonStart = trailingLenAt - jsonLen;
  const leadingMagicAt = jsonStart - 4 - M;
  if (leadingMagicAt < 0) return null;
  if (bytes.readUInt32LE(jsonStart - 4) !== jsonLen) return null;
  if (!bytes.subarray(leadingMagicAt, leadingMagicAt + M).equals(KIT_ENVELOPE_MAGIC)) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.subarray(jsonStart, trailingLenAt).toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface PlaceAppInputs {
  /**
   * The app SOURCE tree to install as the immutable template (the payload's
   * `app/`, or the mac bundle's embedded `starter-app/`).
   */
  sourceAppDir: string;
  /**
   * The payload's `.tweakable/LICENSE` to place core-owned, or null (no license
   * shipped). Its `LICENSE.<lang>` translations beside it are placed with it
   * (license-files.ts).
   */
  licenseSrcPath: string | null;
  /**
   * `<dataRoot>/<kitSlug>/apps/<appSlug>/<major>/template` - the immutable seed
   * (overwritten on update).
   */
  templateDir: string;
  /**
   * `<dataRoot>/<kitSlug>/apps/<appSlug>/<major>/user-apps` - the clones
   * parent.
   */
  userAppsRoot: string;
  /**
   * `<dataRoot>/<kitSlug>/.tweakable/LICENSE` - where the first-launch gate
   * reads the license (cross-OS).
   */
  licenseDestPath: string;
  /**
   * The initial clone's display name (default "main") - materialized ONCE on a
   * fresh install.
   */
  initialCloneName?: string;
  /**
   * A unique suffix for the template staging dir (default process.pid), so
   * concurrent runs never clash.
   */
  stagingSuffix?: string | number;
  /**
   * Top-level fields written into the placed template's `tweakable.json`
   * (patchTemplateManifest): into the staged template BEFORE the swap, so the
   * initial clone carries them too, and into an unchanged template in place
   * (best-effort). An import stamps its `personalId`; "New app" also writes the
   * chosen `name`.
   */
  templateManifestPatch?: Record<string, unknown>;
  /**
   * Re-seed an existing template even when the versions match: the user chose
   * to REPLACE the installed app with this file (a rebuilt app keeps its
   * version until it is bumped).
   */
  refreshTemplate?: boolean;
  log?: (m: string) => void;
}

export interface PlaceAppResult {
  /**
   * What happened to the template: a fresh install, a refresh (version
   * differed), or left as-is.
   */
  templateAction: 'installed' | 'updated' | 'unchanged';
  /**
   * The initial clone dir created on a fresh install, or null (an update -
   * existing clones kept).
   */
  initialCloneDir: string | null;
  /**
   * How many clones exist AFTER placement (kept + any created) - for the
   * caller's report.
   */
  cloneCount: number;
}

/**
 * The SHARED on-device placement of a downloaded/bundled App: place the LICENSE
 * core-owned, (re)seed the immutable template (atomic-ish stage+swap; refreshed
 * on a fresh install or a version change), and materialize the initial clone
 * ONCE on a fresh install (never clobbering an existing clone - the user's
 * reshaped copy + its data survive a version update). Every install path - the
 * receiver, the macOS self-install (install-flow.ts
 * ensureBundledStarterInstalled) - lays an app down through here, the same way.
 * Pure fs
 * + clones.ts, so it unit-tests without Electron.
 */
export function placeApp(inp: PlaceAppInputs): PlaceAppResult {
  const log = inp.log ?? (() => {});
  const initialCloneName = inp.initialCloneName ?? 'main';
  const suffix = inp.stagingSuffix ?? process.pid;

  // (1) LICENSE + its LICENSE.<lang> translations -> core-owned kit root (a
  //     SIBLING of the app source, OUTSIDE the agent cage); the first-launch
  //     gate reads the one in the user's language there. Copied whenever the
  //     payload ships one (a new license is picked up; a dropped translation is
  //     removed).
  if (inp.licenseSrcPath && fs.existsSync(inp.licenseSrcPath)) {
    copyLicenseSet(inp.licenseSrcPath, inp.licenseDestPath);
  }

  // (2) Template: the immutable seed. Re-seed it (atomic-ish: stage a sibling,
  //     then swap) when it is missing, or when both versions are known and the
  //     source differs (a version update refreshes the template; clones are
  //     NEVER touched here), or when the caller asks (refreshTemplate: a
  //     Replace). The copy itself is replaced afterwards by its own core
  //     (app-update.ts). freshInstall = the template did not exist before this
  //     run.
  const templateExists = fs.existsSync(path.join(inp.templateDir, 'tweakable.json'));
  const sourceVer = readTemplateVersion(inp.sourceAppDir);
  const templateVer = templateExists ? readTemplateVersion(inp.templateDir) : null;
  const freshInstall = !templateExists;
  let templateAction: PlaceAppResult['templateAction'] = 'unchanged';
  if (
    freshInstall ||
    inp.refreshTemplate ||
    (sourceVer != null && templateVer != null && sourceVer !== templateVer)
  ) {
    const staging = `${inp.templateDir}.new.${suffix}`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(inp.templateDir), { recursive: true });
    fs.cpSync(inp.sourceAppDir, staging, { recursive: true });
    if (inp.templateManifestPatch) patchTemplateManifest(staging, inp.templateManifestPatch);
    fs.rmSync(inp.templateDir, { recursive: true, force: true });
    fs.renameSync(staging, inp.templateDir);
    templateAction = freshInstall ? 'installed' : 'updated';
    log(`[install-app] template ${templateAction} -> ${inp.templateDir}`);
  } else if (inp.templateManifestPatch) {
    // A template left as-is (e.g. a same-version re-import) still gets the
    // fields; never blocks the install.
    try {
      if (patchTemplateManifest(inp.templateDir, inp.templateManifestPatch))
        log(`[install-app] template manifest updated -> ${inp.templateDir}`);
    } catch (err) {
      log(`[install-app] could not update the template manifest: ${errorText(err)}`);
    }
  }

  // (3) Initial clone: materialize ONCE on a fresh install; never clobber an
  //     existing clone (the user's edits + data are safe). The "all clones
  //     deleted" recovery is the GUI zero-clone self-heal, not here.
  let initialCloneDir: string | null = null;
  if (freshInstall && listCloneSlugs(inp.userAppsRoot).length === 0) {
    const created = createCloneFromTemplate({
      templateDir: inp.templateDir,
      userAppsRoot: inp.userAppsRoot,
      displayName: initialCloneName,
    });
    initialCloneDir = created.cloneDir;
    log(`[install-app] initial clone -> ${created.cloneDir}`);
  }

  return { templateAction, initialCloneDir, cloneCount: listCloneSlugs(inp.userAppsRoot).length };
}

/**
 * Write `patch`'s top-level fields into `<dir>/tweakable.json`, rewriting the
 * file only when one differs.
 * Returns whether it wrote. Throws on an unreadable / malformed manifest.
 */
export function patchTemplateManifest(dir: string, patch: Record<string, unknown>): boolean {
  const file = path.join(dir, 'tweakable.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (Object.entries(patch).every(([k, v]) => manifest[k] === v)) return false;
  fs.writeFileSync(file, JSON.stringify({ ...manifest, ...patch }, null, 2) + '\n');
  return true;
}

/**
 * The longest name "New app" accepts (it names the app's Start-menu / "Open
 * with" entry).
 */
export const NEW_APP_NAME_MAX = 80;

/**
 * The name the user typed for a new app, cleaned for the manifest: one line,
 * inner whitespace collapsed, trimmed. null when nothing is left, it is too
 * long, or it holds a control character. Pure.
 */
export function normalizeNewAppName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)) return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  return name && name.length <= NEW_APP_NAME_MAX ? name : null;
}
