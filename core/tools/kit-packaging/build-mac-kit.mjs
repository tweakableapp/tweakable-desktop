// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build-mac-kit.mjs - assemble the SELF-CONTAINED macOS Core .app.
// The macOS counterpart of build-linux-kit.mjs, but the shape differs because
// macOS is `.dmg` + CORE-DRIVEN: the friendly download is a `.dmg` the user
// drags to /Applications, and a drag only moves the `.app`
// - nothing beside it survives. So the app payload + envelope must travel
//   INSIDE the bundle. This tool takes
// the electron-builder `--mac dir` output (`<name>.app`) + the starter app
// SOURCE and produces:
//
//   release/kit/<name>.app                                   (the finished,
//       self-contained Core bundle)
//   └── Contents/Resources/
//       ├── native/            (trimmed to darwin-<arch>: node + toolbox; no
//       │                       toolchain / wrong-OS)
//       ├── .tweakable/        (the invariant envelope - kit.json os:mac +
//       │                       LICENSE + install/icons)
//       └── starter-app/       (the app SOURCE - no node_modules / build
//                               output / data.db)
//   release/kit/<slug>-<version>-mac-<arch>.tar.gz   (a .tar.gz of that .app;
//       the stable byte-stream our ring signature covers; slug from
//       ../tweakable.json)
//
// On first launch the Core (running in place from /Applications, no self-copy)
// reads its EMBEDDED Contents/Resources/{starter-app,.tweakable}, materializes
// the app `template/` + initial clone into the shared apps folder, and places
// the LICENSE for its first-launch gate (install-flow.ts
// ensureBundledStarterInstalled, mirroring install.sh). The `.dmg`
// (make-mac-dmg.mjs) simply wraps this `.app`. The bundle is code-signed here,
// inside-out (mac-codesign.mjs: ad-hoc by default, a Developer ID for a
// release); make-mac-dmg.mjs signs + notarizes the `.dmg`, and our Ed25519 ring
// signature goes over the final, stapled `.dmg` (sign-kit.mjs).
//
// macOS-specific vs build-linux-kit.mjs:
//   - payload is EMBEDDED in Contents/Resources (not laid beside a `core/`
//     dir): a .dmg carries only the .app.
//   - the .app is a BUNDLE with symlinks (Frameworks, Versions/Current) -
//     copied with `ditto`, archived with tar (which preserves symlinks + exec
//     bits).
//   - kept native arch is darwin-<arch> (universal keeps both); the Linux-musl
//     native/toolchain/ is dropped.
//   - runs ON macOS: BSD tar flags (--uid/--gid/--numeric-owner; no GNU
//     --owner/--group/--sort) + COPYFILE_DISABLE=1 (no ._ AppleDouble entries).
//     Determinism is best-effort; the ring signs THIS build.
//
// The .tar.gz keeps the code signatures: they live in the files themselves
// (each Mach-O's embedded signature, each bundle's _CodeSignature/), not in
// extended attributes, so COPYFILE_DISABLE=1 drops nothing they need.
//
// Usage:
//   node tools/kit-packaging/build-mac-kit.mjs [--arch arm64|x64|universal]
//     [--core <dir>] [--app <dir>] [--out <dir>] [--license <path>]
//==============================================================================

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertStarterManifest,
  brandedKitExtension,
  copyLicenseSet,
  kitBundleName,
  paidLicensingFromEnv,
  readKitIdentity,
  resolveKitLicense,
} from './kit-identity.mjs';
import { localBuildLicensing } from './licensing-marker.mjs';
import { describeMacConfig, macSignConfig, signMacApp } from './mac-codesign.mjs';
import { nonExecutableSpawnHelpers } from './node-pty-spawn-helper.mjs';
import { pruneAndAssertSqliteAddon } from './sqlite-addon.mjs';
import { copyAppSource } from './app-source.mjs';
import { arg, archArg, defaultStarterApp } from './cli-args.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * The core folder: core/ in the Kit repo.
 */
const CORE_ROOT = path.resolve(HERE, '..', '..');

/**
 * --- The Kit's identity, READ from the root tweakable.json beside the core
 *     (kit-identity.mjs; never baked).
 */
const { slug: SLUG, name: KIT_NAME } = readKitIdentity(CORE_ROOT);
/**
 * the target token (linux | mac | win)
 */
const KIT_OS = 'mac';
/**
 * electron-builder executableName
 */
const CORE_EXE = 'tweakable';
/**
 * on-disk apps folder name (appSlug) for the bundled starter (matches
 * kit-identity.ts BUNDLED_APP_SLUG)
 */
const APP_SLUG = 'starter-app';
// Installed-bundle DISPLAY naming. Because the mac core runs in place from
// /Applications, no two installs can share a bundle name there - so the name
// carries BOTH the Kit's NAME (from tweakable.json) AND the core major:
// Finder/Applications show that descriptive full name, the macOS menu bar
// (CFBundleName) shows the shorter APP name, and the bundle id encodes
// slug+major+app so majors/apps stay distinct to macOS. (INITIAL_SLUG="main",
// ICON_NAME live in build-linux-kit.mjs for the install.sh template.)

/**
 * Target arch: arm64 (default), x64, or universal (both darwin arches kept for
 * a universal2 core).
 */
const KIT_ARCH = archArg(['arm64', 'x64', 'universal'], 'arm64');
/**
 * The native/ arch subdir(s) to KEEP under node + toolbox (drop every other os
 * x arch + the release-asset tarballs).
 */
const NATIVE_KEEP = new Set(
  KIT_ARCH === 'universal'
    ? ['darwin-arm64', 'darwin-x64']
    : [KIT_ARCH === 'x64' ? 'darwin-x64' : 'darwin-arm64'],
);

/**
 * electron-builder `--mac dir` output dir per arch: arm64 -> mac-arm64, x64 ->
 * mac, universal -> mac-universal.
 */
const MAC_OUT_DIR = { arm64: 'mac-arm64', x64: 'mac', universal: 'mac-universal' }[KIT_ARCH];
const coreOutDir = path.resolve(arg('--core', path.join(CORE_ROOT, 'release', MAC_OUT_DIR)));

/**
 * The starter app sits beside the core: `starter-app/`. An explicit --app wins
 * (cli-args.mjs defaultStarterApp).
 */
const starterApp = path.resolve(arg('--app', defaultStarterApp(CORE_ROOT)));
const outDir = path.resolve(arg('--out', path.join(CORE_ROOT, 'release', 'kit')));

const version = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;
const coreMajor = Number(version.split('.')[0]);

/**
 * The Kit's menu-bar name (CFBundleName) = electron-builder's productName
 * (electron-builder.yml), which also names the helpers. "Tweakable": it is the
 * CORE's name (the assistant window) - each app runs from its own app bundle
 * named after it.
 */
const APP_DISPLAY = arg('--app-name', 'Tweakable');
/**
 * e.g. "Tweakable Desktop v1" - the Finder / /Applications name +
 * CFBundleDisplayName (the Kit's tweakable.json name + the core MAJOR). The
 * bundled starter is deliberately NOT named here: a Kit installer shouldn't
 * advertise its starter app (parity with the Windows productName rename). The
 * menu-bar CFBundleName still shows APP_DISPLAY (owned by productName - see
 * patchBundleIdentity).
 * MAJOR, not the full version: a same-major update must REPLACE the bundle in
 * place, as on Linux / Windows.
 * Every `~/Applications` wrapper (and so "Open with", the per-type "Always"
 * default, Dock entries) runs the Core by this bundle's PATH: a new name per
 * version would leave them all on the old Kit, dead once it is trashed. Another
 * major is another bundle (its own name + MAJOR-keyed bundleId below), so
 * majors still coexist. The full version stays on the download
 * (make-mac-dmg.mjs: the `.dmg` file + volume title) and in Get Info
 * (CFBundleShortVersionString) - the Windows split (major-only shortcut name,
 * full-version installer).
 */
const bundleDisplayName = `${KIT_NAME} v${coreMajor}`;
const bundleName = `${bundleDisplayName}.app`;
/**
 * e.g. "com.tweakable.tweakable-desktop.1.starter-app" - distinct to macOS per
 * Kit + core major + app (`com.tweakable.` = Tweakable's reverse-DNS namespace,
 * then the Kit's slug).
 */
const bundleId = `com.tweakable.${SLUG}.${coreMajor}.${APP_SLUG}`;

// --- Locate the .app bundle in the electron-builder output dir. ---
if (!fs.existsSync(coreOutDir)) {
  console.error(
    `ERROR: core output dir not found: ${coreOutDir}\n(run \`npx electron-builder --mac dir --${KIT_ARCH} --publish never\` first?)`,
  );
  process.exit(1);
}
const appBundleName = fs.readdirSync(coreOutDir).find((e) => e.endsWith('.app'));
if (!appBundleName) {
  console.error(`ERROR: no .app bundle found in ${coreOutDir}`);
  process.exit(1);
}
const srcAppBundle = path.join(coreOutDir, appBundleName);

// The starter's manifest must carry the reserved appSlug as its `slug` (= the
// identity the Core keys the private store by), this Kit's slug as
// `targetKit.slug` and this Core's major as `targetKit.majorVersion`.
assertStarterManifest(starterApp, SLUG, APP_SLUG, coreMajor);

// --- Sanity ---
for (const [label, p] of [
  ['core .app bundle', srcAppBundle],
  ['core launcher', path.join(srcAppBundle, 'Contents', 'MacOS', CORE_EXE)],
  ['starter app', starterApp],
  ['app manifest', path.join(starterApp, 'tweakable.json')],
]) {
  if (!fs.existsSync(p)) {
    console.error(`ERROR: ${label} not found: ${p}`);
    process.exit(1);
  }
}

// Start from a CLEAN release/kit: a stale bundle from a prior build (e.g. an
// old, differently-named .app) left here would otherwise be picked up later by
// make-mac-dmg, which images ANY .app it finds in this dir
// - and the .dmg (and the installed /Applications app) would carry a previous
//   build's name.
// kit:mac:universal already wipes release/kit via its npm script; do it
// centrally so EVERY arch is deterministic. electron-builder's own output lives
// in release/mac-*, not here, so this is safe.
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

/**
 * 1. Copy the .app faithfully (ditto preserves the bundle: symlinks, exec bits,
 *    perms) to the output dir UNDER ITS DISPLAY NAME, set its bundle identity,
 *    then trim native/ to this arch. This is the finished, self-contained
 *    bundle the .dmg and the signing steps take.
 */
const outApp = path.join(outDir, bundleName);
fs.rmSync(outApp, { recursive: true, force: true });
console.log(`[mac-kit] copying core bundle -> ${outApp}`);
execFileSync('ditto', [srcAppBundle, outApp], { stdio: 'inherit' });
patchBundleIdentity(outApp);
patchDocumentTypes(outApp);
const resources = path.join(outApp, 'Contents', 'Resources');
trimNativeMac(path.join(resources, 'native'));
// The agent terminal: node-pty for this Kit's arch(es) + the unpacked hook
// program; and the electron-builder.yml `files` trim of better-sqlite3. A gap
// fails the build.
trimNodePtyMac(path.join(resources, 'node-pty'));
assertTerminalPiecesMac(resources);
pruneAndAssertSqliteAddon(
  path.join(resources, 'app.asar.unpacked', 'node_modules', 'better-sqlite3'),
  [...NATIVE_KEEP],
  'mac-kit',
);

// 2. Embed the app SOURCE (app-source.mjs: no generated dirs, no database, no
//    local dev state such as app-prefs.json; the device seeds a fresh db on
//    first launch).
copyAppSource(starterApp, path.join(resources, 'starter-app'));

/**
 * 3. Embed the .tweakable envelope: kit.json + LICENSE + icon.
 */
const tweak = path.join(resources, '.tweakable');
const icons = path.join(tweak, 'install', 'icons');
fs.mkdirSync(icons, { recursive: true });
const kitJson = {
  kind: 'kit',
  slug: SLUG,
  version,
  os: KIT_OS,
  arch: KIT_ARCH,
  coreMajor,
  /**
   * The launch/install entry under the .dmg model: the .app the user runs; the
   * Core self-installs (two-layer placement + license gate) on first launch.
   * The .dmg just wraps this bundle.
   */
  installerEntry: bundleName,
};
/**
 * The licensing marker. A `.dmg` is never rewritten after its build (Apple
 * codesign / notarization seal it), so the marker goes in HERE, before step 3.5
 * seals the bundle: production-signed when TWKB_SIGNING_KEY is set, else
 * dev-signed; free unless TWEAKABLE_PAID is set (localBuildLicensing).
 */
const kitLicensing = await localBuildLicensing({
  coreRoot: CORE_ROOT,
  itemType: 'kit',
  slug: SLUG,
  kitSlug: '',
  version,
  paidLicensing: paidLicensingFromEnv(),
});
if (kitLicensing) kitJson.licensing = kitLicensing;
fs.writeFileSync(path.join(tweak, 'kit.json'), JSON.stringify(kitJson, null, 2) + '\n');

/**
 * The LICENSE the user must ACCEPT before the app opens; the Core places it
 * core-owned at first launch and its gate reads it. Source: --license, else the
 * Kit's root LICENSE beside the core (resolveKitLicense).
 * One file per language: LICENSE (English) + its LICENSE.<lang> translations
 * travel as a set.
 */
const licenseSrc = resolveKitLicense(CORE_ROOT, arg('--license', ''));
const licenseLangs = copyLicenseSet(licenseSrc, path.join(tweak, 'LICENSE'));
console.log(`[mac-kit] license: ${licenseLangs.join(', ')} (${licenseSrc})`);

// The brand mark (the same 512x512 tweakable-icon.png the other installers
// use), a self-contained raster.
for (const [src, dst] of [[path.join(CORE_ROOT, 'assets', 'tweakable-icon.png'), 'icon.png']]) {
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(icons, dst));
}

/**
 * 3.5. Sign the finished bundle, inside-out (mac-codesign.mjs). EVERY edit
 *    above (native trim, embedded payload, Info.plist) invalidated
 *    electron-builder's signature, and Apple Silicon refuses to launch code
 *    whose signature no longer matches. Every Mach-O is signed - the loose ones
 *    under Resources/ too (the toolbox, node-pty, the native addons), which a
 *    `--deep` bundle signature never opens - then each nested bundle, the .app
 *    last. With no TWEAKABLE_MAC_SIGN_IDENTITY: ad-hoc, a local build. With a
 *    Developer ID: the hardened runtime + entitlements + a secure timestamp,
 *    what Apple notarizes - and only for a RELEASE build (as Authenticode on
 *    Windows): a real code signature on a core that trusts the dev keys would
 *    vouch for a build anyone can unlock.
 */
const macSign = macSignConfig();
if (macSign?.developerId && !kitLicensing?.signature?.keyid?.startsWith('prod-')) {
  console.error(
    'ERROR: refusing to sign a DEV build with a Developer ID: a real code signature is for a release.\n' +
      'Build with TWKB_SIGNING_KEY = the production kit signing key, or unset TWEAKABLE_MAC_SIGN_IDENTITY.',
  );
  process.exit(1);
}
if (macSign && !macSign.developerId) {
  console.warn(
    `[mac-kit] WARNING: TEST identity "${macSign.name}" (not a Developer ID): library validation stays ` +
      'off in the core, no timestamp - for testing the signed shape only, never a download.',
  );
}
console.log(`[mac-kit] signing the bundle inside-out: ${describeMacConfig(macSign)}...`);
const signedCount = signMacApp(outApp, macSign, { log: console.log });
console.log(
  `[mac-kit] signed ${signedCount.signed} item(s), kept ${signedCount.kept} upstream signature(s); verified`,
);

/**
 * 4. Archive the finished .app (BSD tar: numeric root owner, no ._
 *    AppleDouble). One top-level member: the .app dir. This .tar.gz is the
 *    stable byte-stream our ring signature covers + a convenient transport of
 *    the bundle.
 */
const outName = kitBundleName(SLUG, version, KIT_OS, KIT_ARCH, 'tar.gz');
const outPath = path.join(outDir, outName);
execFileSync(
  'tar',
  ['--uid', '0', '--gid', '0', '--numeric-owner', '-czf', outPath, '-C', outDir, bundleName],
  { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } },
);

/**
 * 5. Report bytes + sha256 (what the ring signature will bind).
 */
const bytes = fs.readFileSync(outPath);
const sha256 = createHash('sha256').update(bytes).digest('hex');

console.log('\n[mac-kit] built the self-contained macOS Core bundle:');
console.log(`  bundle ${outApp}`);
console.log(`  tar    ${outPath}`);
console.log(`  size   ${bytes.length} bytes (${(bytes.length / 1e6).toFixed(1)} MB)`);
console.log(`  sha256 ${sha256}`);
console.log(`  kit.json ${JSON.stringify(kitJson)}`);

// ---------------------------------------------------------------------------

/**
 * Name the installed bundle: CFBundleDisplayName = the descriptive full name
 * Finder / Get Info / /Applications show; CFBundleName = the shorter APP name
 * macOS puts in the menu bar; CFBundleIdentifier = app+major, distinct to
 * LaunchServices so different apps / core majors coexist. Uses macOS-native
 * PlistBuddy (Set an existing key, else Add it). The Contents/MacOS/<exe>
 * launcher name is untouched, so the renamed bundle still launches. The .app is
 * NOT yet codesigned here, so editing Info.plist is safe.
 */
function patchBundleIdentity(appPath) {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const set = (key, val) => {
    try {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${val}`, plist], {
        stdio: 'pipe',
      });
    } catch {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${val}`, plist], {
        stdio: 'inherit',
      });
    }
  };
  // NOTE: CFBundleName is deliberately NOT set here. It is the menu-bar title
  // AND drives Electron's helper-app lookup (Contents/Frameworks/<CFBundleName>
  // Helper*.app), so it must equal the name electron-builder gave the helpers -
  // its productName, electron-builder.yml (== APP_DISPLAY).
  // Overriding CFBundleName to a name the helpers don't have makes Electron
  // FATAL "Unable to find helper app". So the menu name is owned by
  // productName; here we only add the descriptive Finder name + the app+major
  // bundle id.
  set('CFBundleDisplayName', bundleDisplayName); // Finder / Get Info (descriptive)
  set('CFBundleIdentifier', bundleId);
  console.log(
    `[mac-kit] bundle identity: "${bundleDisplayName}" (menu "${APP_DISPLAY}", id ${bundleId})`,
  );
}

/**
 * Declare this Kit's per-Kit App file type so a double-clicked / "Open with"
 * `.tweakable-<slug>` routes to THIS Core (the file type IS the Kit, so Launch
 * Services delivers each Kit's Apps only to that Kit's Core via the `open-file`
 * event handled in main.ts).
 * The Kit slug scopes both the exported UTI id and the filename extension, so
 * different Kits never claim the same type. LSHandlerRank=Owner marks us the
 * owner of the type (not merely an "Open With" option). The type conforms to
 * public.data + public.gzip (the payload is a gzip'd tar). Uses `plutil
 * -replace ... -json` (create-or-replace, so it also overrides any
 * electron-builder default) rather than PlistBuddy: PlistBuddy's nested-array
 * `Add` chain SIGABRTs on some inputs (a KIT_NAME with parentheses/spaces
 * triggers it), while plutil takes a whole JSON value with clean escaping and
 * never crashes. The .app is not yet codesigned here, so editing Info.plist is
 * safe.
 */
function patchDocumentTypes(appPath) {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  // exported UTI identifier (reverse-DNS, slug-scoped)
  const uti = `com.tweakable.${SLUG}.app-payload`;
  // the filename extension WITHOUT the leading dot (matches
  // appPayloadExtension)
  const ext = brandedKitExtension(SLUG);
  const typeName = `${KIT_NAME} app`; // shown in Finder / the "Open With" menu
  const docTypes = [
    {
      CFBundleTypeName: typeName,
      CFBundleTypeRole: 'Viewer',
      LSHandlerRank: 'Owner', // we OWN the App payload type, not merely an "Open With" option
      LSItemContentTypes: [uti],
    },
  ];
  const exportedTypes = [
    {
      UTTypeIdentifier: uti,
      UTTypeDescription: typeName,
      UTTypeConformsTo: ['public.data', 'public.gzip'], // the payload is a gzip'd tar
      UTTypeTagSpecification: { 'public.filename-extension': [ext] },
    },
  ];
  // `-replace` creates the key if absent and overwrites any existing value
  // (Electron ships a default CFBundleDocumentTypes); JSON.stringify handles
  // all the string escaping. plutil validates + preserves the plist format
  // (binary or xml). One invocation per top-level key.
  execFileSync(
    'plutil',
    ['-replace', 'CFBundleDocumentTypes', '-json', JSON.stringify(docTypes), plist],
    { stdio: 'inherit' },
  );
  execFileSync(
    'plutil',
    ['-replace', 'UTExportedTypeDeclarations', '-json', JSON.stringify(exportedTypes), plist],
    { stdio: 'inherit' },
  );
  console.log(`[mac-kit] document type: .${ext} -> ${uti} (LSHandlerRank Owner)`);
}

/**
 * Keep only NATIVE_KEEP under native/node + native/toolbox (drop other os x
 * arch payloads and the node-*.tar.gz release-asset sources), only NATIVE_KEEP
 * under sandbox-helper/prebuilt (macOS has no prebuilt - it generates the
 * Seatbelt profile at spawn - so this leaves just the README/SHA256SUMS there),
 * and drop native/toolchain wholesale (the Linux-musl build toolchain is
 * useless on macOS). Defense-in-depth: the mac electron-builder extraResources
 * already excludes the wrong-OS trees; this also drops darwin-x64 on a
 * single-arch build + any stray tarball.
 */
function trimNativeMac(nativeDir) {
  if (!fs.existsSync(nativeDir)) return;
  for (const sub of ['node', 'toolbox']) {
    const d = path.join(nativeDir, sub);
    if (!fs.existsSync(d)) continue;
    for (const e of fs.readdirSync(d)) {
      const full = path.join(d, e);
      const isDir = fs.statSync(full).isDirectory();
      if (isDir && !NATIVE_KEEP.has(e)) fs.rmSync(full, { recursive: true, force: true });
      else if (!isDir && e.endsWith('.tar.gz')) fs.rmSync(full, { force: true }); // asset sources
    }
  }
  const prebuilt = path.join(nativeDir, 'sandbox-helper', 'prebuilt');
  if (fs.existsSync(prebuilt)) {
    for (const e of fs.readdirSync(prebuilt)) {
      const full = path.join(prebuilt, e);
      if (fs.statSync(full).isDirectory() && !NATIVE_KEEP.has(e)) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  }
  fs.rmSync(path.join(nativeDir, 'toolchain'), { recursive: true, force: true });
  // Windows-only (the "Open with" launcher).
  fs.rmSync(path.join(nativeDir, 'open-with-launcher'), { recursive: true, force: true });
}

/**
 * node-pty's prebuilds for this Kit's arch(es) only (NATIVE_KEEP: both on
 * universal).
 */
function trimNodePtyMac(ptyDir) {
  const prebuilds = path.join(ptyDir, 'prebuilds');
  if (!fs.existsSync(prebuilds)) return;
  for (const e of fs.readdirSync(prebuilds)) {
    if (!NATIVE_KEEP.has(e)) fs.rmSync(path.join(prebuilds, e), { recursive: true, force: true });
  }
}

/**
 * A thin 64-bit Mach-O's CPU: 'arm64' / 'x64', or null (not one).
 */
function machOArch(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(8);
  fs.readSync(fd, head, 0, 8, 0);
  fs.closeSync(fd);
  if (head.readUInt32LE(0) !== 0xfeedfacf) return null;
  return { 0x0100000c: 'arm64', 0x01000007: 'x64' }[head.readUInt32LE(4)] ?? null;
}

/**
 * The staged Core carries the agent terminal: node-pty (package, JS, and per
 * kept arch a pty.node + an EXECUTABLE spawn-helper built for that CPU) and the
 * hook program outside the asar. Without them a packaged core hides the Claude
 * Code terminal (node-pty fails to load) or its turn hooks fail.
 */
function assertTerminalPiecesMac(resourcesDir) {
  const ptyDir = path.join(resourcesDir, 'node-pty');
  const problems = [];
  for (const f of ['package.json', 'lib/index.js', 'lib/unixTerminal.js']) {
    if (!fs.existsSync(path.join(ptyDir, f))) problems.push(`node-pty/${f} is missing`);
  }
  for (const a of NATIVE_KEEP) {
    const want = a === 'darwin-x64' ? 'x64' : 'arm64';
    for (const f of ['pty.node', 'spawn-helper']) {
      const file = path.join(ptyDir, 'prebuilds', a, f);
      if (!fs.existsSync(file)) problems.push(`node-pty/prebuilds/${a}/${f} is missing`);
      else if (machOArch(file) !== want)
        problems.push(`node-pty/prebuilds/${a}/${f} is not a ${want} Mach-O`);
    }
  }
  for (const h of nonExecutableSpawnHelpers(ptyDir))
    problems.push(`${path.relative(resourcesDir, h)} is not executable (run npm install in core/)`);
  for (const f of [
    'claude-hook.js',
    'antigravity-mcp.js',
    'repro-cli.js',
    'data-cli.js',
    'data-change-runner.js',
    'repro-tree-reader.js',
    'tree-copy.js',
    'error-text.js',
  ]) {
    if (!fs.existsSync(path.join(resourcesDir, 'app.asar.unpacked', 'dist', f)))
      problems.push(`app.asar.unpacked/dist/${f} is missing (electron-builder.yml mac.asarUnpack)`);
  }
  if (problems.length) {
    console.error(`ERROR: the agent terminal pieces are wrong:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(
    `[mac-kit] agent terminal pieces present (node-pty for ${[...NATIVE_KEEP].join(' + ')})`,
  );
}
