// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// make-mac-dmg.mjs - wrap the FINISHED, self-contained macOS Core .app into a
// POLISHED distributable .dmg.
// The friendly macOS download: a disk image the user double-clicks to a
// laid-out install window - the app icon on the left, an Applications shortcut
// on the right, and a branded arrow between them (assets/dmg-background.png) -
// then drags across. On first launch the Core self-installs its embedded
// starter app + shows the license gate (install-flow.ts
// ensureBundledStarterInstalled), running in place from /Applications. The
// image also carries a custom VOLUME icon (the brand mark) so both the mounted
// volume AND the `.dmg` file itself show it in Finder, not the generic disk
// icon.
//
// It wraps the `.app` produced by build-mac-kit.mjs (payload embedded, native
// trimmed, ad-hoc re-sealed) - NOT a fresh electron-builder `.app`, which would
// lack the embedded payload. Uses macOS-native `hdiutil`
// + `osascript` (Finder drives the icon layout), no external deps. The
//   osascript step needs a normal Finder
// GUI session (works on a Mac desktop; NOT headless CI).
//
// Apple signing nests AROUND the image: the `.app` inside is already signed
// (build-mac-kit.mjs); with TWEAKABLE_MAC_SIGN_IDENTITY set the finished `.dmg`
// is signed too, and with TWEAKABLE_MAC_NOTARY_PROFILE it is notarized by
// Apple and the ticket stapled to it (mac-codesign.mjs) - a Developer ID
// identity on a RELEASE build only. Our ring signature (sign-kit.mjs --dmg)
// comes after, over these final bytes.
//
// Usage:
//   node tools/kit-packaging/make-mac-dmg.mjs [--arch arm64|x64|universal]
//     [--app <path>] [--out <dir>] [--background <png>]
//==============================================================================

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitBundleName, readKitIdentity } from './kit-identity.mjs';
import { arg, archArg } from './cli-args.mjs';
import { buildKitIcns } from './mac-icns.mjs';
import { describeMacConfig, macSignConfig, notarizeAndStaple, signDmg } from './mac-codesign.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * The core folder: core/ in the Kit repo.
 */
const CORE_ROOT = path.resolve(HERE, '..', '..');

/**
 * The Kit's slug + display name, READ from the root tweakable.json beside the
 * core (kit-identity.mjs; never baked).
 */
const { slug: SLUG, name: KIT_NAME } = readKitIdentity(CORE_ROOT);

/**
 * Install-window geometry (must match the arrow position in
 * assets/dmg-background.png, 660x400).
 */
const WIN = { x: 200, y: 120, w: 660, h: 400 };
const ICON_SIZE = 128;
/**
 * left
 */
const APP_POS = { x: 160, y: 190 };
/**
 * right (Applications shortcut)
 */
const APPS_POS = { x: 500, y: 190 };

const KIT_ARCH = archArg(['arm64', 'x64', 'universal'], 'arm64');

const version = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;
/**
 * The mounted-volume name the user sees (Kit display name + full version), e.g.
 * "Tweakable Desktop v1.0.0".
 */
const VOLNAME = `${KIT_NAME} v${version}`;
const kitDir = path.resolve(arg('--out', path.join(CORE_ROOT, 'release', 'kit')));
const background = path.resolve(
  arg('--background', path.join(CORE_ROOT, 'assets', 'dmg-background.png')),
);
/**
 * The brand mark for the mounted volume + the `.dmg` file icon in Finder (a
 * custom volume icon). Prefer the build/icon.icns build-core.mjs already
 * generated; regenerate from the brand PNG if run standalone.
 */
const volumeIcns = resolveVolumeIcns(arg('--icon', ''));

/**
 * The finished, self-contained bundle build-mac-kit.mjs left in release/kit/
 * (or an explicit --app).
 */
function resolveApp() {
  const explicit = arg('--app', '');
  if (explicit) return path.resolve(explicit);
  const found = fs.existsSync(kitDir) && fs.readdirSync(kitDir).find((e) => e.endsWith('.app'));
  if (!found) {
    console.error(
      `ERROR: no .app found in ${kitDir}\n(run \`npm run kit:mac\` first, or pass --app <path>)`,
    );
    process.exit(1);
  }
  return path.join(kitDir, found);
}
const appPath = resolveApp();
const appName = path.basename(appPath);
if (!fs.existsSync(path.join(appPath, 'Contents', 'MacOS'))) {
  console.error(`ERROR: ${appPath} is not a .app bundle`);
  process.exit(1);
}

// For a universal image, refuse a single-arch .app: make-mac-dmg picks ANY .app
// in release/kit/, so a stale arm64/x64 bundle left over from a prior build
// would silently be imaged under the -mac-universal.dmg name (and then resolve
// to nothing / crash on the other arch). Assert the bundle's MAIN executable is
// a fat Mach-O carrying BOTH arches - the sign that electron-builder
// --universal actually LIPO-merged it.
if (KIT_ARCH === 'universal') {
  assertUniversalApp(appPath);
}

fs.mkdirSync(kitDir, { recursive: true });
const mount = `/Volumes/${VOLNAME}`;
const rwDmg = path.join(kitDir, `.tmp-${KIT_ARCH}.rw.dmg`);
/**
 * The download's name, the one the website lists (kitReleaseInspector):
 * `<slug>-<version>-macos-<arch>.dmg` - `macos`, the website's OS token (the
 * bundle's own kit.json says `mac`).
 */
const outName = kitBundleName(SLUG, version, 'macos', KIT_ARCH, 'dmg');
/**
 * The Apple signing setup (mac-codesign.mjs), read BEFORE the long imaging so
 * a wrong identity fails fast; null = an unsigned image.
 */
const macSign = macSignConfig();
if (macSign?.developerId) assertReleaseApp(appPath);
const outPath = path.join(kitDir, outName);

// Detach any stale mount + clear old temp image (make the build idempotent).
try {
  execFileSync('hdiutil', ['detach', mount, '-force'], { stdio: 'ignore' });
} catch {
  /* not mounted */
}
fs.rmSync(rwDmg, { force: true });

/**
 * 1. A read-write image sized to the bundle + slack, so Finder can write the
 *    layout (.DS_Store) into it.
 */
const appMB = Number(
  String(execFileSync('du', ['-sm', appPath]))
    .split(/\s/)[0]
    .trim() || '400',
);
const sizeMB = appMB + 80;
console.log(`[mac-dmg] creating a ${sizeMB} MB read-write image...`);
// A blank, sized image is read-write (UDRW) by default; `-format` is only valid
// with `-srcfolder`.
execFileSync(
  'hdiutil',
  ['create', '-size', `${sizeMB}m`, '-fs', 'HFS+', '-volname', VOLNAME, rwDmg],
  { stdio: 'inherit' },
);

// 2. Mount it and lay out the drag-install contents: the .app, an /Applications
//    shortcut, the background.
execFileSync('hdiutil', ['attach', rwDmg, '-nobrowse', '-noverify', '-noautoopen'], {
  stdio: 'inherit',
});
try {
  console.log(`[mac-dmg] copying ${appName} into the image...`);
  execFileSync('ditto', [appPath, path.join(mount, appName)], { stdio: 'inherit' });
  fs.symlinkSync('/Applications', path.join(mount, 'Applications'));
  fs.mkdirSync(path.join(mount, '.background'), { recursive: true });
  fs.copyFileSync(background, path.join(mount, '.background', 'dmg-background.png'));
  if (volumeIcns) applyVolumeIcon(mount, volumeIcns);

  // 3. Drive Finder to set the window size, icon-view layout, background
  //    picture, and icon positions.
  const script = `
tell application "Finder"
  tell disk "${VOLNAME}"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {${WIN.x}, ${WIN.y}, ${WIN.x + WIN.w}, ${WIN.y + WIN.h}}
    set theViewOptions to the icon view options of container window
    set arrangement of theViewOptions to not arranged
    set icon size of theViewOptions to ${ICON_SIZE}
    set background picture of theViewOptions to file ".background:dmg-background.png"
    set position of item "${appName}" of container window to {${APP_POS.x}, ${APP_POS.y}}
    set position of item "Applications" of container window to {${APPS_POS.x}, ${APPS_POS.y}}
    update without registering applications
    delay 1
    close
  end tell
end tell`;
  console.log('[mac-dmg] laying out the install window (Finder/osascript)...');
  execFileSync('osascript', ['-e', script], { stdio: 'inherit' });
} finally {
  // Always detach, even if the layout step failed, so the image is not left
  // mounted.
  execFileSync('sync', [], { stdio: 'ignore' });
  execFileSync('hdiutil', ['detach', mount, '-force'], { stdio: 'inherit' });
}

// 4. Convert the read-write image to the compressed read-only image we ship.
fs.rmSync(outPath, { force: true });
console.log('[mac-dmg] compressing -> UDZO...');
execFileSync(
  'hdiutil',
  ['convert', rwDmg, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', outPath],
  { stdio: 'inherit' },
);
fs.rmSync(rwDmg, { force: true });

/**
 * 5. Stage a COPY of the .app's embedded kit.json next to the image
 *    (`<dmg>.kit.json`). The website cannot open a .dmg, and the image is
 *    sealed from here on (Apple codesign / notarization), so this copy is what
 *    it reads: the Kit identity AND the licensing marker build-mac-kit.mjs
 *    embedded. Upload both files together.
 */
const kitJsonCopy = `${outPath}.kit.json`;
fs.copyFileSync(path.join(appPath, 'Contents', 'Resources', '.tweakable', 'kit.json'), kitJsonCopy);

/**
 * 6. Apple: sign the image, then (a notary profile set) notarize + staple it.
 *    Stapling rewrites the bytes, so the hash below is the final one.
 */
let appleState = 'unsigned (no TWEAKABLE_MAC_SIGN_IDENTITY)';
if (macSign) {
  console.log(`[mac-dmg] signing the image: ${describeMacConfig(macSign)}`);
  signDmg(outPath, macSign);
  appleState = macSign.developerId ? 'Developer ID signed' : 'TEST-identity signed';
  if (macSign.notaryProfile) {
    notarizeAndStaple(outPath, macSign);
    appleState = 'Developer ID signed, notarized + stapled';
  } else if (macSign.developerId) {
    appleState += ', NOT notarized (no TWEAKABLE_MAC_NOTARY_PROFILE): Gatekeeper blocks a download';
  }
}

const bytes = fs.readFileSync(outPath);
const sha256 = createHash('sha256').update(bytes).digest('hex');
console.log('\n[mac-dmg] built the macOS disk image:');
console.log(`  file   ${outPath}`);
console.log(`  volume ${VOLNAME}  (${appName} + Applications shortcut + arrow background)`);
console.log(`  icon   ${volumeIcns ? volumeIcns : '(default disk icon - no icns found)'}`);
console.log(`  size   ${bytes.length} bytes (${(bytes.length / 1e6).toFixed(1)} MB)`);
console.log(`  sha256 ${sha256}`);
console.log(`  apple  ${appleState}`);
console.log(`  kit.json copy ${kitJsonCopy}  (stage it next to the .dmg)`);

// ---------------------------------------------------------------------------

/**
 * A Developer ID signs a RELEASE only (as build-mac-kit.mjs does for the .app
 * inside): the bundle's kit.json licensing marker must be signed with a
 * production key.
 */
function assertReleaseApp(app) {
  const kitJson = path.join(app, 'Contents', 'Resources', '.tweakable', 'kit.json');
  let keyid = '';
  try {
    keyid = JSON.parse(fs.readFileSync(kitJson, 'utf8')).licensing?.signature?.keyid ?? '';
  } catch {
    // no readable kit.json: refused below
  }
  if (!keyid.startsWith('prod-')) {
    console.error(
      `ERROR: refusing to sign a DEV build's image with a Developer ID (${kitJson}: licensing ` +
        `signed by "${keyid || 'nothing'}"). Rebuild with TWKB_SIGNING_KEY = the production kit ` +
        'signing key, or unset TWEAKABLE_MAC_SIGN_IDENTITY.',
    );
    process.exit(1);
  }
}

/**
 * Assert the .app's main executable is a universal (fat) Mach-O carrying BOTH
 * x86_64 and arm64. Reads the bundle's CFBundleExecutable from Info.plist
 * (falls back to the single file in Contents/MacOS/), then `lipo -archs` on it.
 * Exits non-zero with a clear message on a thin binary or a missing
 * executable - a stale single-arch .app must never be imaged as the universal
 * download.
 */
function assertUniversalApp(app) {
  const macosDir = path.join(app, 'Contents', 'MacOS');
  let exeName = '';
  try {
    exeName = String(
      execFileSync('plutil', [
        '-extract',
        'CFBundleExecutable',
        'raw',
        path.join(app, 'Contents', 'Info.plist'),
      ]),
    ).trim();
  } catch {
    /* fall back to reading the MacOS dir below */
  }
  let exePath = exeName ? path.join(macosDir, exeName) : '';
  if (!exePath || !fs.existsSync(exePath)) {
    const files = fs.existsSync(macosDir)
      ? fs.readdirSync(macosDir).filter((f) => fs.statSync(path.join(macosDir, f)).isFile())
      : [];
    if (files.length !== 1) {
      console.error(
        `ERROR: --arch universal but cannot locate the main executable in ${macosDir} (found: ${files.join(', ') || 'none'})`,
      );
      process.exit(1);
    }
    exePath = path.join(macosDir, files[0]);
  }
  let archs = '';
  try {
    archs = String(execFileSync('lipo', ['-archs', exePath])).trim();
  } catch (err) {
    console.error(`ERROR: could not run \`lipo -archs\` on ${exePath}: ${err?.message}`);
    process.exit(1);
  }
  if (!(archs.includes('x86_64') && archs.includes('arm64'))) {
    console.error(
      `ERROR: --arch universal but ${exePath} is not a universal (fat) binary: "${archs}".\n` +
        `A stale single-arch .app is likely left in release/kit/ - rebuild with \`npm run kit:mac:universal\` (it cleans release/kit/ first).`,
    );
    process.exit(1);
  }
  console.log(`[mac-dmg] verified universal main executable: ${exePath} (${archs})`);
}

/**
 * Locate the brand `.icns` for the volume icon: prefer build/icon.icns
 * (build-core.mjs generates it during `npm run build`, i.e. as part of `npm run
 * kit:mac`), fall back to an explicit --icon, else regenerate it from
 * assets/tweakable-icon.png so `kit:mac:dmg` still brands the image when run on
 * its own, with build-core.mjs's recipe (mac-icns.mjs, step 0.6).
 * Best-effort: returns null (default disk icon) on failure.
 */
function resolveVolumeIcns(explicit) {
  if (explicit) return path.resolve(explicit);
  const icns = path.join(CORE_ROOT, 'build', 'icon.icns');
  if (fs.existsSync(icns)) return icns;
  const srcPng = path.join(CORE_ROOT, 'assets', 'tweakable-icon.png');
  if (!fs.existsSync(srcPng)) {
    console.warn(
      `[mac-dmg] no build/icon.icns and no ${srcPng}; volume keeps the default disk icon`,
    );
    return null;
  }
  try {
    buildKitIcns(srcPng, icns);
    console.log(`[mac-dmg] generated volume icon -> ${icns}`);
    return icns;
  } catch (err) {
    console.warn(`[mac-dmg] could not generate the volume icon (non-fatal): ${err?.message}`);
    return null;
  }
}

/**
 * Brand the mounted volume: drop `.VolumeIcon.icns` at the volume root and set
 * the volume's "has custom icon" Finder flag (SetFile -a C). macOS then shows
 * the brand mark for the mounted volume AND renders the `.dmg` file itself with
 * it (instead of the generic disk-image icon). `SetFile -c icnC` tags the icns
 * as a volume icon. Needs SetFile (Xcode command line tools, already present -
 * codesign/sips/iconutil are too); best-effort so a missing SetFile only costs
 * the icon, not the build.
 */
function applyVolumeIcon(mountPoint, icns) {
  try {
    const dst = path.join(mountPoint, '.VolumeIcon.icns');
    fs.copyFileSync(icns, dst);
    execFileSync('SetFile', ['-c', 'icnC', dst], { stdio: 'inherit' });
    execFileSync('SetFile', ['-a', 'C', mountPoint], { stdio: 'inherit' });
    console.log('[mac-dmg] set the custom volume/file icon (.VolumeIcon.icns)');
  } catch (err) {
    console.warn(`[mac-dmg] could not set the volume icon (non-fatal): ${err?.message}`);
  }
}
