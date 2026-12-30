// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build-windows-kit.mjs - PREP step for the Windows Kit installer.
// Windows counterpart of build-linux-kit.mjs, but it runs BEFORE
// electron-builder (electron-builder then packs the .exe). It does four things
// electron-builder can't do on its own:
//
//   1. Stages a CLEAN copy of the starter app SOURCE (no node_modules / build /
//      .svelte-kit / data.db)
//      into  .kit-staging-win/<appSlug>/  - electron-builder ships that as
//      resources/<appSlug> (extraResources in the generated win config), and
//      the installer's customInstall macro copies it into the shared Tweakable
//      data root at install time.
//   2. Generates build/win-installer.generated.nsh from
//      templates/win-installer.nsh, substituting the concrete <kitSlug> /
//      <major> / <appSlug>, so customInstall targets the right per-user
//      location. (The generated win config wires it via nsis.include.)
//   3. Generates build/electron-builder.win.generated.yml from
//      templates/electron-builder.win.yml.tmpl, substituting the target arch
//      (--arch x64|arm64): sets win.target.arch and drops the OTHER win arch's
//      native payload (one arch per Kit installer).
//   4. Generates the installer's license page files build/license_<lang>.txt
//      (license_en.txt from the Kit's LICENSE + one per LICENSE.<lang>
//      translation): electron-builder's multi-language NSIS shows the one
//      matching the Windows display language, English for every other language.
//      It also stages the same license set as resources/kit-license/ for the
//      Core's --place-kit-license.
//
// After this runs, pack with (arch must match --arch):
//   ./node_modules/.bin/electron-builder \
//     --config build/electron-builder.win.generated.yml \
//     --<arch> --publish never
// or just `npm run kit:win` (x64) / `npm run kit:win:arm64`, which chain all of
// it (finalize-windows-kit.mjs included).
//
// Usage:
//   node tools/kit-packaging/build-windows-kit.mjs [--app <dir>]
//     [--arch x64|arm64]
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  assertStarterManifest,
  brandedKitExtension,
  copyLicenseSet,
  licenseTranslations,
  readKitIdentity,
  resolveKitLicense,
} from './kit-identity.mjs';
import { copyAppSource } from './app-source.mjs';
import { pickupMessagesNsh } from './nsis-pickup-messages.mjs';
import { kitMessagesNsh } from './nsis-kit-messages.mjs';
import { runningMessagesNsh } from './nsis-running-messages.mjs';
import { arg, archArg, defaultStarterApp } from './cli-args.mjs';

/**
 * Deterministic RFC-4122 v5 UUID (SHA-1 of namespace + name). Used to give each
 * Kit MAJOR its own stable NSIS product GUID so v1 and v2 cores coexist as
 * SEPARATE installs (own Add/Remove entry + own uninstaller) instead of one
 * looking like the other's upgrade. Same slug+major always yields the same GUID
 * (so a same-major minor bump upgrades in place); a different major yields a
 * different GUID.
 */
function uuidv5(name, namespace = '6ba7b810-9dad-11d1-80b4-00c04fd430c8') {
  const nsBytes = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const b = crypto
    .createHash('sha1')
    .update(nsBytes)
    .update(Buffer.from(name, 'utf8'))
    .digest()
    .subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // RFC-4122 variant
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * The core folder: core/ in the Kit repo.
 */
const CORE_ROOT = path.resolve(HERE, '..', '..');

/**
 * --- The Kit's identity, READ from the root tweakable.json beside the core
 *     (kit-identity.mjs; never baked).
 * KIT_SLUG = the admin-bound marketplace slug = the on-disk path segment;
 * KIT_NAME = the user-facing name (the installer's productName / shortcuts).
 */
const { slug: KIT_SLUG, name: KIT_NAME } = readKitIdentity(CORE_ROOT);
/**
 * Apps are pinned to a Kit MAJOR, so they install under apps/<slug>/<major>/
 * (from OUR core version).
 * CORE_VERSION is the full x.y.z (shown in the installer name); CORE_MAJOR is
 * its first segment (the coexistence identity - the on-disk apps/<major>/ path
 * AND the per-major nsis.guid, see below).
 */
const CORE_VERSION = String(
  JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version,
);
const CORE_MAJOR = Number(CORE_VERSION.split('.')[0]) || 0;
/**
 * The Start-menu / desktop shortcuts carry the MAJOR only: they are the starter
 * APP's launchers (and its "Open with" entry mirrors them), so they must not be
 * renamed by every minor update - and two majors' shortcuts coexist, so the
 * major stays. The installer's messages about the running Kit name it so too
 * (nsis-running-messages.mjs).
 */
const SHORTCUT_NAME = `${KIT_NAME} v${CORE_MAJOR}`;
/**
 * referenced by the generated win config
 */
const STAGING_DIR = path.join(CORE_ROOT, '.kit-staging-win');
const GENERATED_NSH = path.join(CORE_ROOT, 'build', 'win-installer.generated.nsh');
const TEMPLATE_NSH = path.join(HERE, 'templates', 'win-installer.nsh');
/**
 * The electron-builder win config is arch-specific (target arch + which
 * win-<arch> native payload ships), so it is GENERATED per-arch from a template
 * rather than kept as a static file (avoids x64/arm64 drift).
 */
const GENERATED_WIN_YML = path.join(CORE_ROOT, 'build', 'electron-builder.win.generated.yml');
const TEMPLATE_WIN_YML = path.join(HERE, 'templates', 'electron-builder.win.yml.tmpl');

/**
 * Target arch: x64 (default) or arm64. Selects the win.target.arch and the
 * win-<arch> native payload that ships (the other win arch + all non-win
 * platforms are dropped from extraResources).
 */
const ARCH = archArg(['x64', 'arm64'], 'x64');
/**
 * the OTHER win arch, excluded from the installer
 */
const DROP_ARCH = ARCH === 'x64' ? 'arm64' : 'x64';

/**
 * The starter app sits beside the core: `starter-app/`. An explicit --app wins
 * (cli-args.mjs defaultStarterApp).
 */
const starterApp = path.resolve(arg('--app', defaultStarterApp(CORE_ROOT)));

if (!fs.existsSync(path.join(starterApp, 'tweakable.json'))) {
  console.error(
    `ERROR: starter app manifest not found: ${path.join(starterApp, 'tweakable.json')}`,
  );
  process.exit(1);
}
/**
 * The ON-DISK apps folder name (appSlug) for the bundled STARTER app is the
 * reserved `starter-app` (= the app's identity: its manifest `slug`, what the
 * Core keys its private store by). The starter app ships with the Core and has
 * no marketplace listing, so it gets this reserved appSlug; `starter-app` is a
 * reserved App slug on the website (and build-app.mjs refuses it), so a listed
 * app can never collide with it.
 */
const APP_SLUG = 'starter-app';
assertStarterManifest(starterApp, KIT_SLUG, APP_SLUG, Number(CORE_MAJOR));

/**
 * The on-disk <slug> of the INITIAL clone the installer materializes from the
 * template: the app installs as an immutable template\ seed plus this first
 * malleable clone at user-apps\<INITIAL_SLUG>\ (what the user launches +
 * reshapes). Kept identical to build-linux-kit.mjs (`main`) so the two OSes
 * match; the user renames the DISPLAY name (core.db) freely and the on-disk
 * slug stays put.
 */
const INITIAL_SLUG = 'main';

// --- 1. Stage a clean app source copy at .kit-staging-win/<APP_SLUG>/
//     (app-source.mjs)
fs.rmSync(STAGING_DIR, { recursive: true, force: true });
const stagedApp = path.join(STAGING_DIR, APP_SLUG);
copyAppSource(starterApp, stagedApp);

/**
 * --- 2. Generate the NSIS include from the template ---
 */
const subst = {
  '@@KIT_SLUG@@': KIT_SLUG,
  '@@APP_EXT@@': brandedKitExtension(KIT_SLUG),
  '@@CORE_MAJOR@@': String(CORE_MAJOR),
  '@@APP_SLUG@@': APP_SLUG,
  '@@INITIAL_SLUG@@': INITIAL_SLUG,
  '@@RUNNING_APP_MESSAGES@@': runningMessagesNsh(SHORTCUT_NAME),
  '@@PICKUP_MESSAGES@@': pickupMessagesNsh(KIT_NAME),
  '@@KIT_MESSAGES@@': kitMessagesNsh(),
  // NB no per-app store path is substituted into the NSIS template: the
  // uninstaller never deletes app data, so it never needs the core's per-app
  // store path (%APPDATA%\<slug>-<major>\apps\<appSlug>).
};
let nsh = fs.readFileSync(TEMPLATE_NSH, 'utf8');
for (const [k, v] of Object.entries(subst)) nsh = nsh.split(k).join(v);
fs.mkdirSync(path.dirname(GENERATED_NSH), { recursive: true });
fs.writeFileSync(GENERATED_NSH, nsh);

/**
 * --- 3. Generate the arch-specific electron-builder win config from the
 *     template
 * The identity tokens too: the installer's appId / productName / artifactName
 * all derive from tweakable.json.
 * KIT_NAME is emitted as a JSON string (valid YAML) so a name with ':' / '(' /
 * '-' can never break the config.
 * Per-MAJOR product identity. The COEXISTENCE IDENTITY is keyed on the MAJOR
 * only: a unique nsis.guid per (slug, major) so different majors coexist as
 * separate installs while a same-major minor bump (2.0.0 -> 2.1.0) still
 * upgrades cores\<major> IN PLACE (same GUID).
 * The DISPLAYED name, by contrast, carries the FULL version (`v2.0.0`, not
 * `(v2)`, so the installer window + Installed-apps row name the exact minor the
 * user has). productName drives the installer window title;
 * uninstallDisplayName is set to the SAME string so the Add/Remove row reads
 * cleanly `<name> v2.0.0` instead of electron-builder's default `<productName>
 * <version>` (which would double the version -> `... v2.0.0 2.0.0`). appId
 * stays per-Kit (AppUserModelID / marketplace namespace); with nsis.guid set,
 * it does not drive the GUID.
 */
const NSIS_GUID = uuidv5(`app.tweakable.${KIT_SLUG}.${CORE_MAJOR}`);
const PRODUCT_NAME = `${KIT_NAME} v${CORE_VERSION}`;
const ymlSubst = {
  '@@ARCH@@': ARCH,
  '@@DROP_ARCH@@': DROP_ARCH,
  '@@KIT_SLUG@@': KIT_SLUG,
  '@@NSIS_GUID@@': NSIS_GUID,
  '@@PRODUCT_NAME_YAML@@': JSON.stringify(PRODUCT_NAME),
  '@@UNINSTALL_DISPLAY_NAME_YAML@@': JSON.stringify(PRODUCT_NAME),
  '@@SHORTCUT_NAME_YAML@@': JSON.stringify(SHORTCUT_NAME),
};
let yml = fs.readFileSync(TEMPLATE_WIN_YML, 'utf8');
for (const [k, v] of Object.entries(ymlSubst)) yml = yml.split(k).join(v);
fs.mkdirSync(path.dirname(GENERATED_WIN_YML), { recursive: true });
fs.writeFileSync(GENERATED_WIN_YML, yml);

// --- 4. The installer's license page, one file per language ---
/**
 * No `license:` key in the win config on purpose: electron-builder then builds
 * a localized license page from build/license_<lang>.txt (LicenseLangString per
 * language; every language without its own file gets the FIRST, i.e.
 * license_en.txt, which it always sorts first), and the multi-language NSIS
 * installer picks the Windows display language. That is also why build/ must
 * NOT hold a plain license.txt (it would win as the single license for every
 * language).
 * Source: --license, else the Kit's root LICENSE beside the core
 * (resolveKitLicense).
 */
const licenseSrc = resolveKitLicense(CORE_ROOT, arg('--license', ''));
const buildDir = path.join(CORE_ROOT, 'build');
for (const name of fs.readdirSync(buildDir)) {
  if (/^license_[a-z]{2,3}\.txt$/i.test(name))
    fs.rmSync(path.join(buildDir, name), { force: true });
}
const winLicenses = [
  { lang: 'en', file: licenseSrc },
  ...licenseTranslations(licenseSrc).filter((t) => t.lang !== 'en'),
];
for (const l of winLicenses) {
  // CRLF for the NSIS RichEdit license box (a bare LF can render as one run-on
  // paragraph); electron-builder adds the UTF-8 BOM NSIS needs.
  const text = fs.readFileSync(l.file, 'utf8').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(path.join(buildDir, `license_${l.lang}.txt`), text);
}
/**
 * The SAME license set, byte for byte (LF, the text install.sh places on
 * Linux), shipped as resources/kit-license/ (extraResources copies
 * .kit-staging-win/ into resources/): the installer's customInstall runs
 * `tweakable.exe --place-kit-license`, which places it at
 * <kitRoot>/.tweakable/LICENSE and records it accepted for the starter - the
 * license page above WAS that acceptance (license-acceptance.ts
 * placeInstallerAcceptedLicense).
 */
const kitLicenseLangs = copyLicenseSet(
  licenseSrc,
  path.join(STAGING_DIR, 'kit-license', 'LICENSE'),
);

const relYml = path.relative(CORE_ROOT, GENERATED_WIN_YML).split(path.sep).join('/');
console.log('[win-kit] prep done:');
console.log(`  target arch   win-${ARCH}  (drops win-${DROP_ARCH} + non-win natives)`);
console.log(`  kit slug      ${KIT_SLUG}  (major ${CORE_MAJOR}; name "${KIT_NAME}")`);
console.log(`  product name  ${PRODUCT_NAME}  (installer title + Add/Remove row; full version)`);
console.log(`  shortcut name ${SHORTCUT_NAME}  (Start menu + desktop; major only)`);
console.log(
  `  nsis guid     ${NSIS_GUID}  (per-MAJOR identity -> majors coexist, minors upgrade in place)`,
);
console.log(`  app appSlug   ${APP_SLUG}  (= the starter's slug / identity)`);
console.log(
  `  license page  ${winLicenses.map((l) => `license_${l.lang}.txt`).join(' + ')}  (from ${licenseSrc})`,
);
console.log(
  `  kit license   resources\\kit-license\\LICENSE (${kitLicenseLangs.join(' + ')}) -> placed + accepted for the starter at install`,
);
console.log(`  core -> to    %LOCALAPPDATA%\\Tweakable\\${KIT_SLUG}\\cores\\${CORE_MAJOR}`);
{
  const appMajor = `%LOCALAPPDATA%\\Tweakable\\${KIT_SLUG}\\apps\\${APP_SLUG}\\${CORE_MAJOR}`;
  console.log(`  template ->   ${appMajor}\\template  (immutable seed, overwritten each install)`);
  console.log(
    `  clone    ->   ${appMajor}\\user-apps\\${INITIAL_SLUG}  (initial malleable copy, kept on update)`,
  );
}
console.log(
  `  staged app    ${stagedApp}  (${countFiles(stagedApp)} files, ${(dirSize(stagedApp) / 1e6).toFixed(1)} MB)`,
);
console.log(`  nsh generated ${GENERATED_NSH}`);
console.log(`  yml generated ${GENERATED_WIN_YML}`);
console.log(
  `  next: ./node_modules/.bin/electron-builder --config ${relYml} --${ARCH} --publish never`,
);

// ---------------------------------------------------------------------------

function countFiles(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) n += countFiles(path.join(dir, e.name));
    else n += 1;
  }
  return n;
}

function dirSize(dir) {
  let bytes = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) bytes += dirSize(p);
    else bytes += fs.statSync(p).size;
  }
  return bytes;
}
