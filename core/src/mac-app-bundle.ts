// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mac-app-bundle.ts - macOS: each installed app runs from its OWN app bundle.
//
// macOS names a process - the bold menu-bar title, the Dock icon, System
// Settings > Login Items, the "can run in the background" notice - after the
// `.app` that holds its EXECUTABLE. Started on the core's own binary, every app
// would show the Kit's name. So: an APFS clone of the Kit's `.app`, renamed
// after the app (its helpers too - Electron finds them by the main bundle's
// CFBundleName), signed ad-hoc, excluded from Time Machine, kept inside the
// app's `~/Applications` wrapper; the core starts the app's process from the
// clone's copy of the Kit executable. Rebuilt whenever what it was made from
// changes (stamp.json): a Kit update, a rename, a new icon. Best-effort: a null
// result means "start on the core's own binary".
//==============================================================================

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { errorText } from './error-text';

const run = promisify(execFile);

/**
 * Electron's fs treats every `.asar` FILE as a folder, and every app bundle
 * holds the Kit's Contents/Resources/app.asar: removing a bundle with it fails
 * (ENOTDIR, e.g. on the rebuild after a rename). Electron's `original-fs` is
 * the unpatched one; plain node (the tests) has no asar support to avoid.
 */
const fs: typeof nodeFs = process.versions.electron
  ? (createRequire(__filename)('original-fs') as typeof nodeFs)
  : nodeFs;

/**
 * Where the app bundle lives inside the wrapper (Spotlight and Launchpad do not
 * list a nested bundle).
 */
export const MAC_APP_BUNDLE_DIR = path.join('Contents', 'Library', 'AppBundle');

/**
 * Empty a wrapper for a rewrite in place (an import or a Replace of an
 * installed app), but keep its app bundle (MAC_APP_BUNDLE_DIR): a running copy
 * executes from it, and deleting it under that copy crashes it at its next new
 * process (a window, a helper). The copy's next launch rebuilds it when its
 * stamp differs.
 */
export function clearMacWrapperKeepingAppBundle(wrapper: string): void {
  if (!fs.existsSync(path.join(wrapper, MAC_APP_BUNDLE_DIR))) {
    fs.rmSync(wrapper, { recursive: true, force: true });
    return;
  }
  let dir = wrapper;
  for (const keep of MAC_APP_BUNDLE_DIR.split(path.sep)) {
    for (const entry of fs.readdirSync(dir)) {
      if (entry !== keep) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
    dir = path.join(dir, keep);
  }
}
/**
 * The app bundle's Info.plist key naming the Kit executable it was cloned from
 * (the hand-over, main.ts).
 */
export const MAC_KIT_EXE_KEY = 'TweakableKitExe';
/**
 * The `LSArchitecturePriority` of every bundle whose CFBundleExecutable is a
 * shell script (this app bundle, the `~/Applications` wrapper). Launch Services
 * cannot read an architecture from a script, so on Apple silicon it runs it
 * under Rosetta (or asks to install Rosetta), and every universal program the
 * translated shell `exec`s - the Kit core, then the app's own process and node
 * - takes its Intel half: slow, the bundled `darwin-x64` node, and macOS's
 * "Intel-based apps" notice. arm64 first = native; an Intel Mac skips it.
 */
export const MAC_LAUNCH_ARCH_PRIORITY: readonly string[] = ['arm64', 'x86_64'];
/**
 * Bumped when the bundle's layout changes, so existing bundles get rebuilt. 2 =
 * the launch architecture priority + no download quarantine.
 */
const BUNDLE_FORMAT = 2;
const PLUTIL = '/usr/bin/plutil';
/**
 * Time Machine's sticky "exclude this item" marker: the xattr `tmutil
 * addexclusion` sets, its value a binary plist of the string
 * "com.apple.backupd" (read back from tmutil on macOS 26; `tmutil isexcluded`
 * honors it).
 */
const TM_EXCLUDE_XATTR = 'com.apple.metadata:com_apple_backup_excludeItem';
/**
 * The mark a browser download leaves on the Kit (and macOS copies with it).
 */
const QUARANTINE_XATTR = 'com.apple.quarantine';
const TM_EXCLUDE_VALUE_HEX =
  '62706C69737430305F1011636F6D2E6170706C652E6261636B75706408000000000000010100000000000000010000000000000000000000000000001C';
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

function oneLine(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim() : '';
}

/**
 * The menu-bar name (CFBundleName): the manifest's `shortName`, else its
 * `name`, else `fallback`.
 */
export function macAppMenuName(
  m: { name?: unknown; shortName?: unknown },
  fallback: string,
): string {
  return oneLine(m.shortName) || oneLine(m.name) || fallback;
}

/**
 * `s` as a file / folder name: no `/` or `:` (both path separators to macOS),
 * no leading dot, capped.
 */
export function macAppFileName(s: string): string {
  const name = s
    .replace(/[/:\0]/g, '-')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100)
    .trim();
  return name || 'App';
}

/**
 * A Kit helper's new name: `<kitName> Helper (GPU).app` -> `<menuName> Helper
 * (GPU)`; null if not a helper.
 */
export function macAppHelperName(folder: string, kitName: string, menuName: string): string | null {
  const prefix = `${kitName} Helper`;
  if (!folder.endsWith('.app') || !folder.startsWith(prefix)) return null;
  return `${menuName} Helper${folder.slice(prefix.length, -'.app'.length)}`;
}

/**
 * The app bundle's CFBundleExecutable: runs the app through the Kit's core,
 * forwarding any arguments (a login item's `--background`), like the wrapper's
 * `launch` (buildMacLauncherScript).
 */
export function buildMacAppBundleLaunchScript(inp: { coreExe: string; appSlug: string }): string {
  const quoted = inp.coreExe.replace(/[\\"$`]/g, '\\$&');
  return ['#!/bin/sh', `exec "${quoted}" --app=${inp.appSlug} "$@"`, ''].join('\n');
}

/**
 * The Kit executable recorded in an app bundle's Info.plist (XML), or null.
 */
export function macKitExeFromPlist(text: string): string | null {
  const m = new RegExp(`<key>${MAC_KIT_EXE_KEY}</key>\\s*<string>([^<]*)</string>`).exec(text);
  if (!m) return null;
  return m[1]
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * What an app bundle is made from; equal stamps = nothing to rebuild.
 */
export interface MacAppBundleSource {
  kitExe: string;
  kitSize: number;
  kitMtimeMs: number;
  kitVersion: string;
  appSlug: string;
  name: string;
  menuName: string;
  bundleId: string;
  iconHash: string;
}

export function macAppBundleStamp(src: MacAppBundleSource): string {
  return `${JSON.stringify({ format: BUNDLE_FORMAT, ...src }, null, 2)}\n`;
}

/**
 * A core started from an app bundle's executable: the Kit executable to hand
 * over to, else null.
 */
export function macAppBundleKitExe(exe: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(path.dirname(exe), '..', 'Info.plist'), 'utf8');
  } catch {
    return null;
  }
  const kitExe = macKitExeFromPlist(text);
  return kitExe && path.resolve(kitExe) !== path.resolve(exe) && fs.existsSync(kitExe)
    ? kitExe
    : null;
}

export interface EnsureMacAppBundleInputs {
  /**
   * The app's `~/Applications/<App name>.app` wrapper.
   */
  wrapper: string;
  /**
   * The Kit executable (the running core's process.execPath).
   */
  kitExe: string;
  appSlug: string;
  /**
   * CFBundleDisplayName: the app's name.
   */
  name: string;
  /**
   * CFBundleName: the menu-bar name (macAppMenuName).
   */
  menuName: string;
  bundleId: string;
  /**
   * The app's `.icns` (the wrapper's current one), or null.
   */
  iconFile: string | null;
  log: (message: string) => void;
}

export interface MacAppBundle {
  /**
   * The copy of the Kit executable the core starts the app's process from.
   */
  exe: string;
  /**
   * The bundle's launch script: the entry for an app's "start at login"
   * (TWEAKABLE_APP_LAUNCHER).
   */
  launcher: string;
}

async function plistSet(plist: string, key: string, value: string): Promise<void> {
  await run(PLUTIL, ['-replace', key, '-string', value, plist]);
}

async function plistRemove(plist: string, key: string): Promise<void> {
  await run(PLUTIL, ['-remove', key, plist]).catch(() => undefined); // absent is fine
}

async function plistString(plist: string, key: string): Promise<string> {
  const { stdout } = await run(PLUTIL, ['-extract', key, 'raw', '-o', '-', plist]);
  return String(stdout).trim();
}

/**
 * The app bundle to start the app from, built or rebuilt as needed; null = use
 * the core's own binary.
 */
export async function ensureMacAppBundle(
  inp: EnsureMacAppBundleInputs,
): Promise<MacAppBundle | null> {
  const kitBundle = path.resolve(path.dirname(inp.kitExe), '..', '..');
  if (!kitBundle.endsWith('.app')) return null;
  const kitPlist = path.join(kitBundle, 'Contents', 'Info.plist');
  const exeName = path.basename(inp.kitExe);
  const dir = path.join(inp.wrapper, MAC_APP_BUNDLE_DIR);
  const bundle = path.join(dir, `${macAppFileName(inp.menuName)}.app`);
  let launchName = macAppFileName(inp.name);
  if (launchName === exeName) launchName = `${launchName} App`;
  const result: MacAppBundle = {
    exe: path.join(bundle, 'Contents', 'MacOS', exeName),
    launcher: path.join(bundle, 'Contents', 'MacOS', launchName),
  };

  const st = fs.statSync(inp.kitExe);
  const kitVersion = await plistString(kitPlist, 'CFBundleShortVersionString').catch(() => '');
  const stamp = macAppBundleStamp({
    kitExe: inp.kitExe,
    kitSize: st.size,
    kitMtimeMs: Math.floor(st.mtimeMs),
    kitVersion,
    appSlug: inp.appSlug,
    name: inp.name,
    menuName: inp.menuName,
    bundleId: inp.bundleId,
    iconHash: inp.iconFile
      ? crypto.createHash('sha256').update(fs.readFileSync(inp.iconFile)).digest('hex')
      : '',
  });
  const stampFile = path.join(dir, 'stamp.json');
  let current: string | null = null;
  try {
    current = fs.readFileSync(stampFile, 'utf8');
  } catch {
    // never built
  }
  if (current === stamp && fs.existsSync(result.exe) && fs.existsSync(result.launcher))
    return result;

  // (Re)build into a temporary bundle, then swap it in: a failure halfway never
  // leaves a broken one.
  const started = Date.now();
  const tmp = path.join(dir, '.building.app');
  // Also into build.log beside the bundle: the core's log is in memory only, so
  // a failure stays readable.
  const note = (message: string): void => {
    inp.log(message);
    try {
      fs.writeFileSync(path.join(dir, 'build.log'), `${new Date().toISOString()} ${message}\n`);
    } catch {
      // no folder to write to: the core's log has it
    }
  };
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    try {
      await run('/bin/cp', ['-cR', kitBundle, tmp]); // an APFS clone: instant, no disk space
    } catch {
      fs.rmSync(tmp, { recursive: true, force: true });
      await run('/bin/cp', ['-R', kitBundle, tmp]); // another volume: a real copy
    }
    // The clone carries the Kit's xattrs, incl. the browser download's
    // quarantine: Gatekeeper then rejects this ad-hoc signed bundle when Launch
    // Services opens it (a login item, "Open with"). It is built here, on the
    // device, not downloaded.
    await run('/usr/bin/xattr', ['-dr', QUARANTINE_XATTR, tmp]);
    const kitName = await plistString(kitPlist, 'CFBundleName');
    const contents = path.join(tmp, 'Contents');
    const plist = path.join(contents, 'Info.plist');

    // The helpers, named after the bundle's CFBundleName (Electron finds them
    // by it).
    const frameworks = path.join(contents, 'Frameworks');
    for (const folder of fs.readdirSync(frameworks)) {
      const helper = macAppHelperName(folder, kitName, inp.menuName);
      if (!helper) continue;
      const from = path.join(frameworks, folder);
      const hPlist = path.join(from, 'Contents', 'Info.plist');
      const oldExe = await plistString(hPlist, 'CFBundleExecutable');
      fs.renameSync(
        path.join(from, 'Contents', 'MacOS', oldExe),
        path.join(from, 'Contents', 'MacOS', helper),
      );
      await plistSet(hPlist, 'CFBundleExecutable', helper);
      await plistSet(hPlist, 'CFBundleName', helper);
      fs.renameSync(from, path.join(frameworks, `${helper}.app`));
    }

    // The launch script as CFBundleExecutable (opening this bundle runs the app
    // through the Kit's core).
    fs.writeFileSync(
      path.join(contents, 'MacOS', launchName),
      buildMacAppBundleLaunchScript({ coreExe: inp.kitExe, appSlug: inp.appSlug }),
      { mode: 0o755 },
    );
    await plistSet(plist, 'CFBundleExecutable', launchName);
    await run(PLUTIL, [
      '-replace',
      'LSArchitecturePriority',
      '-json',
      JSON.stringify(MAC_LAUNCH_ARCH_PRIORITY),
      plist,
    ]);
    await plistSet(plist, 'CFBundleName', inp.menuName);
    await plistSet(plist, 'CFBundleDisplayName', inp.name);
    await plistSet(plist, 'CFBundleIdentifier', inp.bundleId);
    await plistSet(plist, MAC_KIT_EXE_KEY, inp.kitExe);
    // The Kit's own file types (its installer files): never claimed by an app
    // bundle.
    await plistRemove(plist, 'CFBundleDocumentTypes');
    await plistRemove(plist, 'UTExportedTypeDeclarations');
    if (inp.iconFile) {
      fs.copyFileSync(inp.iconFile, path.join(contents, 'Resources', 'app-icon.icns'));
      await plistSet(plist, 'CFBundleIconFile', 'app-icon.icns');
    }
    await run(PLUTIL, ['-convert', 'xml1', plist]); // macKitExeFromPlist reads it as XML

    await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', tmp]);
    // The app's process runs the Kit executable's copy (result.exe), not the
    // bundle's CFBundleExecutable (the launch script): --deep leaves it with
    // a generic ad-hoc identity ("tweakable-<hash>"), and macOS's input
    // methods refuse such a client - no Japanese / Chinese / Korean typing in
    // the app. Signed again under the bundle's identifier, then the bundle
    // re-sealed around it (not --deep: the helpers keep their signatures).
    await run('/usr/bin/codesign', [
      '--force',
      '--sign',
      '-',
      '--identifier',
      inp.bundleId,
      path.join(contents, 'MacOS', exeName),
    ]);
    await run('/usr/bin/codesign', ['--force', '--sign', '-', tmp]);
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', tmp]);
    // Rebuilt from the Kit at will: never worth a ~400 MB copy in every Time
    // Machine backup. The marker `tmutil addexclusion` writes, written directly
    // (tmutil itself takes ~11s on a bundle this size).
    await run('/usr/bin/xattr', ['-wx', TM_EXCLUDE_XATTR, TM_EXCLUDE_VALUE_HEX, tmp]).catch(
      () => undefined,
    );

    // Swap it in, dropping any earlier bundle (another menu name) beside it.
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.app') && f !== '.building.app') {
        fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      }
    }
    fs.renameSync(tmp, bundle);
    fs.writeFileSync(stampFile, stamp);
    await run(LSREGISTER, ['-f', bundle]).catch(() => undefined);
    note(`[app-bundle] built ${bundle} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return result;
  } catch (err) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort: the next build starts by removing it again
    }
    note(
      `[app-bundle] could not build the app bundle (the app starts on the core's binary): ${errorText(
        err,
      )}`,
    );
    return null;
  }
}
