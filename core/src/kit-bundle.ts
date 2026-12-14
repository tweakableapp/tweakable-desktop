// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-bundle.ts - composes the "with the Kit" export: ONE archive that holds
// the Kit's own installer (kit-installer-fetch.ts: the byte-exact file the
// website publishes; on Linux with its signature record) and an exported app,
// so that a person who has never heard of the Kit gets a working app from one
// download.
//
// The shapes of the website's own "with the Kit" downloads. On Linux a
// `.tar.gz` with an `install.sh` that installs the Kit (when missing or older)
// and then hands the app file to it; the app member is an ordinary export, not
// signed, so the script asks the "not reviewed" question itself, before
// installing anything.
// On Windows and macOS a `.zip` (zip-writer.ts) with a README, the Kit's
// installer at its top and the app file in `data/` beside it: the person runs
// the installer, then the app file opens in the Kit, which asks the question.
//
// The app's name and version are its maker's text. They reach a shell script
// only as quoted values (posixQuote) and a file name only through
// exportFileBaseName / a strict version, so no name can run a command or leave
// the bundle's folder.
//
// Electron-free: the caller gives the files and the templates folder.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { posixQuote } from './agent-hooks';
import { appPayloadExtension, exportFileBaseName } from './install-app';
import {
  kitInstallerExtension,
  kitInstallerFileName,
  writeKitInstallerRecord,
  type KitInstallerInfo,
} from './kit-installer-fetch';
import { singleLineText } from './launcher-sync';
import { SIGNATURE_SIDECAR_SUFFIX } from './signing-manifest';
import { writeZip } from './zip-writer';

/**
 * The folder, inside the core's assets, that holds the bundle's templates.
 */
function kitBundleTemplatesDir(): string {
  return path.join(__dirname, '..', 'assets', 'with-kit');
}

/**
 * The systems a bundle can be composed for (the website's names).
 */
const KIT_BUNDLE_SYSTEMS = ['linux', 'win', 'macos'] as const;

/**
 * What a bundle is made of.
 */
export interface KitBundleInputs {
  /**
   * The app's name and version, as its manifest gives them (its maker's text).
   */
  appName: string;
  appVersion: string;
  /**
   * The exported app file (an ordinary export, written by the caller).
   */
  appFile: string;
  /**
   * The Kit's display name ("Tweakable Desktop").
   */
  kitName: string;
  /**
   * The Kit's installer: its checked description and its file in the cache.
   */
  installer: { info: KitInstallerInfo; file: string };
  /**
   * The templates folder; default: the core's own (kitBundleTemplatesDir).
   */
  templatesDir?: string;
  /**
   * The moment a Windows / macOS bundle's files carry (what a file manager
   * shows as "modified" once extracted); default: now.
   */
  when?: Date;
}

/**
 * How long a maker's name may be in a README or a prompt.
 */
const MAX_NAME_CHARS = 80;

/**
 * The app's version as a file name may hold it: digits, letters, `.`, `+`,
 * `-`; anything else is dropped ("0" when nothing is left).
 */
export function fileSafeVersion(version: string): string {
  return (
    version
      .replace(/[^0-9A-Za-z.+-]+/g, '')
      .replace(/^[.+-]+/, '')
      .slice(0, 40) || '0'
  );
}

/**
 * The app member's file name: `<app-name>-<version>.tweakable-<kit>`, close to
 * what an "app only" export of it is named by default.
 */
export function kitBundleAppFileName(appName: string, appVersion: string, kitSlug: string): string {
  return `${exportFileBaseName(appName)}-${fileSafeVersion(appVersion)}${appPayloadExtension(kitSlug)}`;
}

/**
 * The bundle's name, without its extension - also the folder it extracts into:
 * `<app-name>-<version>-with-<kit>-<kitVersion>-<os>-<arch>`.
 */
function kitBundleBaseName(
  appName: string,
  appVersion: string,
  installer: KitInstallerInfo,
): string {
  const { slug, version, os: system, arch } = installer.manifest;
  return `${exportFileBaseName(appName)}-${fileSafeVersion(appVersion)}-with-${slug}-${version}-${system}-${arch}`;
}

/**
 * The bundle's file name: a `.tar.gz` on Linux, a `.zip` on Windows and macOS
 * (what Explorer and Finder open by themselves).
 */
export function kitBundleFileName(
  appName: string,
  appVersion: string,
  installer: KitInstallerInfo,
): string {
  const ext = installer.manifest.os === 'linux' ? 'tar.gz' : 'zip';
  return `${kitBundleBaseName(appName, appVersion, installer)}.${ext}`;
}

/**
 * The app's name as a file name inside a Windows / macOS bundle may hold it.
 * It is its maker's text: only letters, digits, spaces and `. _ ' ( ) -` are
 * kept (no path or control character, nothing that reorders text), a dot only
 * between two letters or digits ("v2.1", never ".."), not endless, no space at
 * its ends (Windows drops them); "app" when nothing is left. Cleaning a cleaned
 * name changes nothing (macBundledAppFile relies on it).
 */
export function kitBundleAppLabel(appName: string): string {
  const name = appName
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N} ._'()-]+/gu, ' ')
    .replace(/(?<![\p{L}\p{M}\p{N}])\.|\.(?![\p{L}\p{M}\p{N}])/gu, ' ')
    .replace(/ +/g, ' ')
    .trim();
  // Cut between characters, never inside one.
  const cut = Array.from(name)
    .slice(0, 60)
    .join('')
    .replace(/^[ .]+|[ .]+$/g, '');
  return cut || exportFileBaseName(appName);
}

/**
 * What the Kit's installer is named with, before the app's name, inside a
 * Windows / macOS bundle. On macOS the Kit reads the app's name back from it
 * (macBundledAppFile): once a Kit that does is published, it cannot change.
 */
const KIT_BUNDLE_INSTALLER_PREFIX = 'Install ';

/**
 * The name the Kit's installer has INSIDE the bundle. On Windows and macOS it
 * is named after what the person came for: `Install <App name>.exe` / `.dmg` -
 * they may never have heard of the Kit, and its published name would look like
 * the main thing of the download. The file is the published one, byte for byte:
 * a name is not part of its signature (Authenticode, Apple's notarization), and
 * the installer finds itself by its path. On Linux, the published name.
 */
export function kitBundleInstallerName(appName: string, installer: KitInstallerInfo): string {
  const system = installer.manifest.os;
  if (system !== 'win' && system !== 'macos') return kitInstallerFileName(installer.manifest);
  return `${KIT_BUNDLE_INSTALLER_PREFIX}${kitBundleAppLabel(appName)}.${kitInstallerExtension(system)}`;
}

/**
 * The app's file name INSIDE the bundle. On Windows and macOS it is named as
 * the installer is, `<App name>.tweakable-<kit>` beside `Install <App
 * name>.exe` / `.dmg`. macOS needs it: the Kit may check that ONE path exists
 * without a word from macOS, but listing a folder of Downloads brings a
 * permission question - so the image's name must give the file's
 * (macBundledAppFile). Windows takes the same name for a bundle that reads the
 * same (its installer finds any `data\*.tweakable-<kit>`). On Linux, the name
 * of an "app only" export.
 */
export function kitBundleAppMemberName(
  appName: string,
  appVersion: string,
  installer: KitInstallerInfo,
): string {
  const { os: system, slug } = installer.manifest;
  if (system === 'win' || system === 'macos') {
    return `${kitBundleAppLabel(appName)}${appPayloadExtension(slug)}`;
  }
  return kitBundleAppFileName(appName, appVersion, slug);
}

/**
 * Replace each `@@KEY@@` of a template by its value. One pass: a value is never
 * read again, so a name that holds `@@...@@` stays text. An unknown key is an
 * error (a template and this file out of step).
 */
export function fillKitBundleTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/@@([A-Z0-9_]+)@@/g, (_whole, key: string) => {
    if (!(key in values)) throw new Error(`bundle template: no value for @@${key}@@`);
    return values[key];
  });
}

/**
 * The folder of a Windows / macOS bundle that holds the app's file, beside the
 * Kit's installer. A plain word, on purpose: beside "Install <App name>", a
 * folder named "app" read as a second thing to install. The Windows installer
 * looks for THIS name beside itself (win-installer.nsh, tweakableFindAppFile):
 * once an installer that does is published, the name cannot change.
 */
export const KIT_BUNDLE_ZIP_APP_FOLDER = 'data';

/**
 * macOS: where the app's file is when `imagePath` is the Kit's disk image of a
 * bundle (`Install <App name>.dmg`, with `data/<App name>.tweakable-<kit>`
 * beside it); null for an image under another name. Only names are read: the
 * caller checks that the file exists.
 */
export function macBundledAppFile(imagePath: string, kitSlug: string): string | null {
  const name = path.basename(imagePath);
  if (!name.startsWith(KIT_BUNDLE_INSTALLER_PREFIX) || !name.endsWith('.dmg')) return null;
  // A file system may hand a name back with its accents written apart: the
  // composer's form (NFC) is the one compared and looked for.
  const label = name.slice(KIT_BUNDLE_INSTALLER_PREFIX.length, -'.dmg'.length).normalize('NFC');
  if (!label || label !== kitBundleAppLabel(label)) return null;
  return path.join(
    path.dirname(imagePath),
    KIT_BUNDLE_ZIP_APP_FOLDER,
    `${label}${appPayloadExtension(kitSlug)}`,
  );
}

/**
 * The width a README is wrapped to (its rule line is that long).
 */
export const KIT_BUNDLE_README_WIDTH = 70;

/**
 * A README template, filled in then wrapped: the names it is filled with have
 * any length, so the lines are cut once they are in. A template holds ONE line
 * per paragraph, and each line's own text says how it is treated (decided on
 * the template, never on a filled-in value):
 * - starting with `|`: kept whole, the mark dropped (a path, a command, a
 *   checksum, an aligned row);
 * - starting at the margin: kept whole (a title, a heading, the rule);
 * - indented: wrapped to KIT_BUNDLE_README_WIDTH, its following lines under its
 *   own text - past a list mark (`1. `, `- `). A word longer than the width
 *   stays whole.
 */
export function fillKitBundleReadme(template: string, values: Record<string, string>): string {
  return template
    .split('\n')
    .map((line) => {
      if (line.startsWith('|')) return fillKitBundleTemplate(line.slice(1), values);
      if (!line.startsWith(' ')) return fillKitBundleTemplate(line, values);
      const indent = line.length - line.trimStart().length;
      // The mark is the template's own text: never a filled-in name.
      const mark = /^(?:\d+\. |- )/.exec(line.slice(indent));
      const hang = indent + (mark ? mark[0].length : 0);
      const filled = fillKitBundleTemplate(line, values);
      const lines: string[] = [];
      let current = filled.slice(0, hang);
      let empty = true;
      for (const word of filled.slice(hang).split(' ')) {
        if (!word) continue;
        if (empty) {
          current += word;
          empty = false;
        } else if (current.length + 1 + word.length <= KIT_BUNDLE_README_WIDTH) {
          current += ` ${word}`;
        } else {
          lines.push(current);
          current = ' '.repeat(hang) + word;
        }
      }
      lines.push(current.trimEnd());
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * The values the templates use, as plain text (the README's form).
 */
function templateValues(inp: KitBundleInputs): Record<string, string> {
  const { manifest } = inp.installer.info;
  return {
    APP_NAME: singleLineText(inp.appName, MAX_NAME_CHARS) || 'App',
    APP_VERSION: fileSafeVersion(inp.appVersion),
    APP_ARCHIVE: kitBundleAppMemberName(inp.appName, inp.appVersion, inp.installer.info),
    APP_EXTENSION: appPayloadExtension(manifest.slug),
    KIT_NAME: singleLineText(inp.kitName, MAX_NAME_CHARS),
    KIT_SLUG: manifest.slug,
    // The installer as the bundle names it, and as the website does (the name
    // to look for there, to compare its sha256).
    KIT_ARCHIVE: kitBundleInstallerName(inp.appName, inp.installer.info),
    KIT_PUBLISHED_NAME: kitInstallerFileName(manifest),
    KIT_SHA256: manifest.sha256,
    CORE_VERSION: manifest.version,
    CORE_MAJOR: manifest.version.split('.')[0],
    ARCH: manifest.arch,
  };
}

/**
 * The bundle's text files for Linux: the install script (every value quoted
 * for the shell) and the README.
 */
export function linuxBundleTexts(inp: KitBundleInputs): { installSh: string; readme: string } {
  const dir = inp.templatesDir ?? kitBundleTemplatesDir();
  const values = templateValues(inp);
  const quoted = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, posixQuote(v)]));
  return {
    installSh: fillKitBundleTemplate(
      fs.readFileSync(path.join(dir, 'install-with-kit.sh'), 'utf8'),
      quoted,
    ),
    readme: fillKitBundleReadme(
      fs.readFileSync(path.join(dir, 'README-with-kit-linux.txt'), 'utf8'),
      values,
    ),
  };
}

/**
 * The README of a Windows or macOS bundle.
 */
function zipBundleReadme(inp: KitBundleInputs): string {
  const dir = inp.templatesDir ?? kitBundleTemplatesDir();
  const file =
    inp.installer.info.manifest.os === 'win'
      ? 'README-with-kit-windows.txt'
      : 'README-with-kit-macos.txt';
  return fillKitBundleReadme(fs.readFileSync(path.join(dir, file), 'utf8'), templateValues(inp));
}

/**
 * Put `source` at `target`: a hard link when the two are on one disk (an
 * installer is hundreds of MB), else a copy.
 */
function linkOrCopy(source: string, target: string): void {
  try {
    fs.linkSync(source, target);
  } catch {
    fs.copyFileSync(source, target);
  }
}

/**
 * `dir` when this process may write in it, else the temp folder.
 */
function writableOr(dir: string): string {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return dir;
  } catch {
    return os.tmpdir();
  }
}

/**
 * What starts the name of a Linux bundle's staging folder.
 */
const STAGE_PREFIX = '.bundle-stage-';

/**
 * Remove the staging folders a composing process left in `dir` (it crashed, or
 * was killed): a day old, so never one still in use.
 */
function dropOldStages(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(STAGE_PREFIX));
  } catch {
    return;
  }
  for (const name of names) {
    const stage = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(stage).mtimeMs > 24 * 60 * 60 * 1000) {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

/**
 * Compose the bundle into `outDir` under its own name (kitBundleFileName), and
 * say where. Written beside its final place first, so a failure never leaves a
 * half-written bundle under the real name.
 */
export async function writeKitBundle(
  inp: KitBundleInputs,
  outDir: string,
): Promise<{ file: string; bytes: number }> {
  const { info } = inp.installer;
  const system = info.manifest.os;
  if (!(KIT_BUNDLE_SYSTEMS as readonly string[]).includes(system)) {
    throw new Error(`no "with the Kit" bundle for ${system}`);
  }
  const base = kitBundleBaseName(inp.appName, inp.appVersion, info);
  const file = path.join(outDir, kitBundleFileName(inp.appName, inp.appVersion, info));
  fs.mkdirSync(outDir, { recursive: true });
  const kitFile = kitInstallerFileName(info.manifest);
  const appMember = kitBundleAppMemberName(inp.appName, inp.appVersion, info);

  if (system !== 'linux') {
    // Windows / macOS: a .zip with no folder of its own (Explorer and Finder
    // extract into one named after the file). The README first, the Kit's
    // installer at the top - where a person looks, named after the app
    // (kitBundleInstallerName) - and the app beside it. One timestamp
    // for all three: a file manager that groups by date keeps them together.
    // Nothing else: the installer carries its system's own signature and the
    // README gives its sha256; our signature record beside it would be a file
    // its receiver cannot make sense of (the Linux bundle keeps one in `kit/`).
    // Windows README lines end with CR LF (Notepad on an older Windows).
    const readme = zipBundleReadme(inp);
    const bytes = await writeZip(
      file,
      [
        {
          name: 'README.txt',
          content: Buffer.from(system === 'win' ? readme.replace(/\n/g, '\r\n') : readme, 'utf8'),
        },
        {
          name: kitBundleInstallerName(inp.appName, info),
          content: { path: inp.installer.file },
        },
        { name: `${KIT_BUNDLE_ZIP_APP_FOLDER}/${appMember}`, content: { path: inp.appFile } },
      ],
      inp.when ?? new Date(),
    );
    return { file, bytes };
  }

  const texts = linuxBundleTexts(inp);
  // Staged beside the installer's cache when possible (same disk = a hard link
  // instead of a copy of the installer), else in the temp folder.
  const stageDir = writableOr(path.dirname(inp.installer.file));
  dropOldStages(stageDir);
  const stage = fs.mkdtempSync(path.join(stageDir, STAGE_PREFIX));
  const part = `${file}.part`;
  try {
    const root = path.join(stage, base);
    fs.mkdirSync(path.join(root, 'kit'), { recursive: true });
    fs.mkdirSync(path.join(root, 'app'));
    fs.writeFileSync(path.join(root, 'install.sh'), texts.installSh, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'README.txt'), texts.readme, { mode: 0o644 });
    linkOrCopy(inp.installer.file, path.join(root, 'kit', kitFile));
    writeKitInstallerRecord(path.join(root, 'kit', kitFile), info);
    fs.copyFileSync(inp.appFile, path.join(root, 'app', appMember));
    // The members file by file, in a fixed order: the two texts first (what a
    // person opens), then the Kit's installer and the app.
    // Each member's mode is stated here, not read from the staged file: a
    // system without an execute bit (Windows) would write `install.sh` as a
    // plain file, and the bundle must be the same whichever system made it.
    const installSh = `${base}/install.sh`;
    await tar.create(
      {
        gzip: { level: 1 },
        file: part,
        cwd: stage,
        portable: true,
        onWriteEntry: (entry) => {
          if (entry.stat) entry.stat.mode = entry.path === installSh ? 0o755 : 0o644;
        },
      },
      [
        installSh,
        `${base}/README.txt`,
        `${base}/kit/${kitFile}`,
        `${base}/kit/${kitFile}${SIGNATURE_SIDECAR_SUFFIX}`,
        `${base}/app/${appMember}`,
      ],
    );
    fs.renameSync(part, file);
    return { file, bytes: fs.statSync(file).size };
  } finally {
    fs.rmSync(part, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
