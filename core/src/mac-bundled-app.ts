// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mac-bundled-app.ts - macOS: the app that came WITH the Kit (an export "with
// the Kit", kit-bundle.ts), found by the Kit itself so that the person who
// received it has one thing to do.
//
// Such a bundle extracts into a folder that holds the Kit's disk image, named
// `Install <App name>.dmg`, and `data/<App name>.tweakable-<kit>` beside it.
// A disk image runs nothing, so the person opens it, drags the Kit to
// Applications and starts it: THAT launch looks for the image it came from and
// hands the app's file to a receiver, instead of opening the starter (main.ts
// handOverMacBundledApp) - what the Windows installer does from its finish
// page (win-installer.nsh).
//
// What macOS lets a program do in Downloads without asking decides the shape:
// - the list of mounted images and the file each one comes from: no question;
// - whether ONE path exists: no question;
// - anything else on a file the person never opened themselves - listing its
//   folder, reading it, handing it to Launch Services (`open`), having Finder
//   show it - brings "... would like to access files in your Downloads
//   folder", and "Don't Allow" leaves the file unreadable.
// So the file's name is never looked up: it is the image's own name
// (macBundledAppFile), and only its existence is checked. macOS's question
// then comes ONLY for a Kit that did come with an app - never for a Kit
// installed from its own image - and the file is handed over only once it can
// be read (fileIsReadable: the read that brings the question, waited for
// without blocking anything).
//
// Once per file: the handover is remembered before the question, so the Kit's
// next launch with the image still mounted opens the starter as usual, and a
// "Don't Allow" is not asked about again. Nothing found (the image ejected or
// renamed, an older Kit in the bundle), or not allowed, changes nothing: the
// README of the bundle names the double-click that does the same.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeFileAtomic } from './atomic-file';
import { macBundledAppFile } from './kit-bundle';

/**
 * A mounted disk image: the file it comes from and where its volumes are.
 */
export interface MountedImage {
  imagePath: string;
  mountPoints: string[];
}

/**
 * The text of an XML property-list string, as it was before it was escaped.
 */
function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, name: string) => {
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    const code = name.startsWith('#x')
      ? Number.parseInt(name.slice(2), 16)
      : Number.parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : whole;
  });
}

/**
 * The mounted images named by `hdiutil info -plist`. Read as text, without a
 * property-list parser: the dicts of its `images` array are walked by depth,
 * taking each one's own `image-path` and the `mount-point` of its volumes
 * (`system-entities`). An image with no file (a RAM disk) or no mounted volume
 * is left out; text of another shape gives an empty list.
 */
export function parseMountedImages(plist: string): MountedImage[] {
  const images: MountedImage[] = [];
  const token = /<(\/?)(dict|array)>|<key>([^<]*)<\/key>|<string>([^<]*)<\/string>/g;
  let depth = 0;
  // The depth of the `images` array (0 = not met yet, -1 = behind us).
  let imagesDepth = 0;
  let image: MountedImage | null = null;
  let key = '';
  for (const found of plist.matchAll(token)) {
    const [, closing, container, keyText, stringText] = found;
    if (container && !closing) {
      depth++;
      if (container === 'array' && key === 'images' && imagesDepth === 0 && depth === 2) {
        imagesDepth = depth;
      } else if (container === 'dict' && imagesDepth > 0 && depth === imagesDepth + 1) {
        image = { imagePath: '', mountPoints: [] };
      }
      key = '';
    } else if (container) {
      if (container === 'dict' && image && depth === imagesDepth + 1) {
        if (image.imagePath && image.mountPoints.length) images.push(image);
        image = null;
      } else if (container === 'array' && depth === imagesDepth) {
        imagesDepth = -1;
      }
      depth--;
      key = '';
    } else if (keyText !== undefined) {
      key = keyText;
    } else if (stringText !== undefined) {
      if (image && key === 'image-path' && depth === imagesDepth + 1) {
        image.imagePath = unescapeXml(stringText);
      } else if (image && key === 'mount-point' && stringText) {
        image.mountPoints.push(unescapeXml(stringText));
      }
      key = '';
    }
  }
  return images;
}

/**
 * The disk images mounted now, asked of the system (`hdiutil info`: no
 * question, a few tens of milliseconds); none when it cannot be asked.
 */
export function listMountedImages(): MountedImage[] {
  try {
    return parseMountedImages(
      execFileSync('/usr/bin/hdiutil', ['info', '-plist'], {
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return [];
  }
}

/**
 * What is known of a path without listing or reading anything; null when it
 * is not there (or cannot be asked).
 */
export interface PathFacts {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

/**
 * The facts of a path on the real disk.
 */
export function pathFacts(target: string): PathFacts | null {
  try {
    const stat = fs.statSync(target);
    return {
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

/**
 * Whether the file can be read, by reading its first byte. On macOS this is
 * the read that brings the system's own question for a file of Downloads,
 * Desktop or Documents: the answer is waited for (the promise), and "Don't
 * Allow" is a plain false.
 */
export async function fileIsReadable(file: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, 'r');
    await handle.read(Buffer.alloc(1), 0, 1, 0);
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Whether a volume that holds this Kit is mounted at all: the cheap look
 * before asking the system for its images (`bundleName` = the Kit's own
 * `<name>.app`).
 */
export function kitVolumeMounted(
  bundleName: string,
  volumesDir = '/Volumes',
  facts: (target: string) => PathFacts | null = pathFacts,
): boolean {
  let volumes: string[];
  try {
    volumes = fs.readdirSync(volumesDir);
  } catch {
    return false;
  }
  return volumes.some((volume) => !!facts(path.join(volumesDir, volume, bundleName))?.isDirectory);
}

/**
 * What names one app file for the record of handovers: its place, its size and
 * when it was written - the same bundle extracted again is another file.
 */
export function bundledAppKey(file: string, facts: PathFacts): string {
  return `${file}|${facts.size}|${Math.round(facts.mtimeMs)}`;
}

/**
 * The search for the app that came with this Kit.
 */
export interface BundledAppLookup {
  images: MountedImage[];
  /**
   * The Kit's own bundle name (`Tweakable Desktop v1.app`): an image is this
   * Kit's when one of its volumes holds it.
   */
  bundleName: string;
  kitSlug: string;
  /**
   * The files already handed over (bundledAppKey).
   */
  handed: readonly string[];
  /**
   * The facts of a path; default: the real disk.
   */
  facts?: (target: string) => PathFacts | null;
}

/**
 * The app's file beside a mounted image of this Kit, not handed over yet - or
 * null. Nothing is listed and nothing is read: an image under another name
 * than a bundle gives it, or with no file where its name says, is passed over.
 */
export function findMacBundledApp(lookup: BundledAppLookup): { file: string; key: string } | null {
  const facts = lookup.facts ?? pathFacts;
  for (const image of lookup.images) {
    const file = macBundledAppFile(image.imagePath, lookup.kitSlug);
    if (!file) continue;
    const holdsKit = image.mountPoints.some(
      (mount) => !!facts(path.join(mount, lookup.bundleName))?.isDirectory,
    );
    if (!holdsKit) continue;
    const found = facts(file);
    if (!found?.isFile) continue;
    const key = bundledAppKey(file, found);
    if (!lookup.handed.includes(key)) return { file, key };
  }
  return null;
}

/**
 * The record of handovers, in the Kit's own store (`<userData>`).
 */
export const BUNDLED_APP_RECORD_FILE = 'bundled-app-handed.json';

/**
 * How many handovers are remembered (the oldest go first).
 */
const BUNDLED_APP_RECORD_MAX = 50;

/**
 * The files handed over so far; none when there is no record, or an unreadable
 * one.
 */
export function readHandedBundledApps(storeDir: string): string[] {
  try {
    const record = JSON.parse(
      fs.readFileSync(path.join(storeDir, BUNDLED_APP_RECORD_FILE), 'utf8'),
    ) as { handed?: unknown };
    return Array.isArray(record?.handed)
      ? record.handed.filter((key): key is string => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

/**
 * Remember one handover (the record replaced whole, never read half-written).
 */
export function recordHandedBundledApp(storeDir: string, key: string): void {
  const handed = readHandedBundledApps(storeDir).filter((known) => known !== key);
  handed.push(key);
  fs.mkdirSync(storeDir, { recursive: true });
  writeFileAtomic(
    path.join(storeDir, BUNDLED_APP_RECORD_FILE),
    JSON.stringify({ handed: handed.slice(-BUNDLED_APP_RECORD_MAX) }),
  );
}

/**
 * How long `open` may take to hand the file over.
 */
const OPEN_TIMEOUT_MS = 20_000;

/**
 * Hand `file` to a new process of the Kit `bundle` (`open -n -a`: the
 * cold-launch-by-document path, what a double-click on it does). Null =
 * handed over; else why not, for the log.
 */
export async function openWithNewKitProcess(bundle: string, file: string): Promise<string | null> {
  const env = { ...process.env };
  // The receiver must start as a real Electron app.
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    await promisify(execFile)('/usr/bin/open', ['-n', '-a', bundle, file], {
      env,
      timeout: OPEN_TIMEOUT_MS,
    });
    return null;
  } catch (err) {
    const failed = err as { killed?: boolean; code?: unknown; message?: string };
    if (failed.killed) return 'no answer';
    return typeof failed.code === 'number' ? `exit ${failed.code}` : String(failed.message);
  }
}
