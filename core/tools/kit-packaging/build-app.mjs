// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build-app.mjs - assemble the signable APP-ALONE payload for ANY OS. The ONE
// App builder (the same code for every OS). It produces an installable download
// that carries NO Core - it reuses the Core the user already installed with the
// target Kit.
//
// On EVERY OS the App-alone download is the SAME shape: a file with a per-Kit
// `.tweakable-<...>` extension (brandedKitExtension in kit-identity.mjs: the
// Kit slug, `tweakable-`-prefixed when it is not already) that the
// ALREADY-INSTALLED Core RECEIVES (double-click / open-with / in-app "Import an
// app..."). The Kit registers its own extension to its Core, so the OS routes
// an App to the right Kit when several Kits (of different technologies, or
// several majors) are installed - "the file type IS the Kit".
// The Core places the app itself via its `--install-app <file>` argv mode.
// There is NO install.sh and NO README.txt in the payload (the Core places,
// nothing is run by a human):
//
//   <slug>-<version>-<os>-<arch>.tweakable-<...>   (a gzip'd tar internally)
//   ├── .tweakable/         (invariant machine-facing envelope)
//   │   ├── app.json        (the APP descriptor - kind:"app"; os is the
//   │   │                    stored OsType: linux/win/macos)
//   │   ├── LICENSE         (the canonical text; the Core places it
//   │   │                    core-owned for the first-launch gate)
//   │   └── install/icons/  (the App's OWN launcher icon; the
//   │                        launcher/shortcut is created by the Core)
//   └── app/                (the app SOURCE - the same tree served as the
//                            app's public source)
//
// The whole file's bytes are what our Ed25519 ring signature covers (the
// sign-app.mjs peer / the website's `sign:request`), the SAME `app-installer`
// manifest kind on every OS - so the Core verifies either origin alike. This is
// a build-time tool (not shipped in the core); it uses the bundled `tar`
// package (node-tar) rather than shelling out, so it produces a DETERMINISTIC
// archive on ANY admin OS (Linux / macOS / Windows) - the payload is not tied
// to a GNU-vs-bsd `tar` on the build host.
//
// IDENTITY: the app's `slug` and its `targetKit` block (`slug` +
// `majorVersion`) are READ FROM THE APP'S OWN tweakable.json - no --slug /
// --kit-slug / --core-major flag and no baked default. Checking that the
// manifest carries the slugs the website ASSIGNED is the caller's job (the
// website's admin review); this tool only refuses a malformed or reserved slug.
//
// Usage (npm scripts: `app:build`, `app:linux`, `app:win`, ...):
//   node tools/kit-packaging/build-app.mjs --os <linux|win|mac> \
//        --app <appSrcDir> [--icon <path>] [--license <path>] \
//        [--arch x64|arm64|universal] [--app-version <v>] [--out <dir>]
//==============================================================================

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import {
  brandedKitExtension,
  copyLicenseSet,
  isReservedAppSlug,
  paidLicensingFromEnv,
  readAppIdentity,
} from './kit-identity.mjs';
import { localBuildLicensing } from './licensing-marker.mjs';
import { copyAppSource } from './app-source.mjs';
import { arg, archArg } from './cli-args.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * the core package dir
 */
const CORE_ROOT = path.resolve(HERE, '..', '..');

function die(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

/**
 * Target OS. The CLI accepts the kit-side tokens (linux/win/mac); the
 * ENVELOPE + filename store the canonical marketplace OsType
 * (linux/win/macos) - the website + the Core's inspector hard-match against
 * that. `mac`/`macos` both map to `macos`.
 */
const OS_TOKENS = { linux: 'linux', win: 'win', mac: 'macos', macos: 'macos' };
const osArg = arg('--os', '');
if (!osArg) die('--os <linux|win|mac> is required');
const KIT_OS = OS_TOKENS[osArg];
if (!KIT_OS) die(`--os must be one of linux, win, mac (got "${osArg}")`);

/**
 * Target arch: the app SOURCE is arch-agnostic, but we keep per-{os,arch}
 * naming for parity with the Kit.
 * Pure naming here.
 */
const KIT_ARCH = archArg(['x64', 'arm64', 'universal'], 'x64');

/**
 * The app SOURCE dir (must carry a tweakable.json). For a Creator SUBMISSION it
 * is the normalized `app/` tree of the extracted submission. No default: an
 * App-alone build is always for a specific listed app, never for the Kit's own
 * bundled starters (their slugs are reserved below).
 */
const appSrcArg = arg('--app', '');
if (!appSrcArg) die('--app <appSrcDir> is required (the app source holding tweakable.json)');
const appSrc = path.resolve(appSrcArg);

/**
 * The app's identity + target Kit + Core major, from the manifest (validated:
 * well-formed slugs, a positive-integer `targetKit.majorVersion`; obsolete `id`
 * / `kitSlug` / `core.version` fields reported).
 */
const {
  slug: SLUG,
  kitSlug: KIT_SLUG,
  coreMajor,
  manifest: appManifest,
  manifestPath,
} = readAppIdentity(appSrc);
// The on-disk apps folder name (the appSlug) for a downloaded app IS its slug.
// The app slugs a Kit's bundled starters install under are reserved
// (RESERVED_APP_SLUGS, mirrored on the website): an App-alone download claiming
// one would overwrite the Kit's own template - refused here regardless of who
// calls it.
if (isReservedAppSlug(SLUG))
  die(
    `manifest slug "${SLUG}" is reserved (the bundled starter's "starter-app", or the "local-" personal-app ` +
      `namespace an exported app installs under) - an App-alone download cannot use it`,
  );

const version = String(arg('--app-version', appManifest.version || ''));
if (!version) die(`app manifest has no "version" (and no --app-version given): ${manifestPath}`);

/**
 * `coreMajor` = the manifest's `targetKit.majorVersion` (validated by
 * readAppIdentity): the compatibility promise - any installed Core of that
 * major runs the app. An optional `targetKit.minVersion` ("MAJOR.MINOR" of
 * that major) names the oldest Kit the app needs, a feature a later minor
 * added: the receiver refuses an older Core (src/kit-min-version.ts), so a
 * malformed one is refused here, before anyone downloads it.
 */
const minVersion = appManifest.targetKit?.minVersion;
if (minVersion !== undefined) {
  const m =
    typeof minVersion === 'string' ? /^(\d{1,6})\.(\d{1,6})$/.exec(minVersion.trim()) : null;
  if (!m || Number(m[1]) !== coreMajor)
    die(
      `manifest "targetKit.minVersion" must be "${coreMajor}.MINOR" (got ${JSON.stringify(minVersion)}): ${manifestPath}`,
    );
}

const outDir = path.resolve(arg('--out', path.join(CORE_ROOT, 'release', 'app')));

/**
 * --- Stage in a temp dir, then tar it. ---
 */
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-app-'));
const stageApp = path.join(stage, 'app');
const stageTweak = path.join(stage, '.tweakable');
const stageIcons = path.join(stageTweak, 'install', 'icons');

console.log(`[app] staging in ${stage}`);

// 1. App SOURCE (app-source.mjs: no generated dirs, no database, no local dev
//    state such as app-prefs.json; the device seeds a fresh db on first
//    launch).
copyAppSource(appSrc, stageApp);

// 2. The .tweakable envelope: app.json + LICENSE + icon.
fs.mkdirSync(stageIcons, { recursive: true });
const appJson = {
  kind: 'app',
  slug: SLUG,
  version,
  targetKitSlug: KIT_SLUG,
  /**
   * the Core MAJOR this app targets; any installed core of this major runs it,
   * from the manifest's `targetKit.minVersion` minor on when it names one
   */
  coreMajor,
  /**
   * the stored OsType (linux/win/macos); the website + Core hard-match os +
   * arch against the target
   */
  os: KIT_OS,
  arch: KIT_ARCH,
  // No `installerEntry`: on every OS the Core places the app (its
  // `--install-app` mode); there is no in-payload entry script to run.
};
/**
 * The signed licensing marker: paid when TWEAKABLE_PAID is set or the app's own
 * manifest declares `licensing.paid` (+ its `proSince`), production-signed when
 * TWKB_SIGNING_KEY is set, else dev-signed - so an installed local build
 * verifies like a released one (a packaged core treats an app with NO marker as
 * paid).
 */
const appLicensing = await localBuildLicensing({
  coreRoot: CORE_ROOT,
  itemType: 'app',
  slug: SLUG,
  kitSlug: KIT_SLUG,
  version,
  paidLicensing: paidLicensingFromEnv(process.env, appManifest),
});
if (appLicensing) appJson.licensing = appLicensing;
fs.writeFileSync(path.join(stageTweak, 'app.json'), JSON.stringify(appJson, null, 2) + '\n');

/**
 * LICENSE: the text the user accepts, one file per language (LICENSE =
 * English + its LICENSE.<lang> translations, copied as a set). --license, else
 * a LICENSE at the app's root, else the Kit's root LICENSE beside the core; the
 * build stops when there is none (the signed envelope must carry one). The core
 * places the set core-owned and its first-launch gate shows the one in the
 * user's language.
 */
const licenseSrc = (() => {
  const explicit = arg('--license', '');
  if (explicit) return path.resolve(explicit);
  const atApp = path.join(appSrc, 'LICENSE');
  if (fs.existsSync(atApp)) return atApp;
  return path.join(CORE_ROOT, '..', 'LICENSE');
})();
if (!fs.existsSync(licenseSrc))
  die(
    `license text not found: ${licenseSrc} (put a LICENSE at the app's root, or pass --license <path>)`,
  );
copyLicenseSet(licenseSrc, path.join(stageTweak, 'LICENSE'));

// The launcher/menu icon = the App's OWN icon (manifest `icon`, relative to the
// app source), falling back to the Tweakable BRAND mark so an entry is never
// icon-less. The Core picks the form its OS needs (Linux uses png/svg into
// hicolor/, Windows a .ico for the shortcut).
placeIcon();

// 3. Tar it (deterministic: portable headers zero
//    uid/gid/uname/gname/ctime/atime, a fixed mtime, entries sorted), gzipped.
//    Contents at archive root (not a wrapping dir). The `.tweakable-<...>`
//    (brand-prefixed Kit slug) extension is what the OS associates with the
//    Kit's Core - "the file type IS the Kit".
fs.mkdirSync(outDir, { recursive: true });
/**
 * No `app-` prefix: the extension already says it is an app for that Kit.
 */
const outName = `${SLUG}-${version}-${KIT_OS}-${KIT_ARCH}.${brandedKitExtension(KIT_SLUG)}`;
const outPath = path.join(outDir, outName);
tar.create(
  {
    gzip: true,
    file: outPath,
    cwd: stage,
    // Deterministic across hosts + rebuilds: `portable` drops
    // uid/gid/uname/gname/ctime/atime and zeroes the gzip header, but node-tar
    // KEEPS the real mtime - so we also pin a fixed mtime (the 1980 epoch the
    // website's source normalizer uses). The entry list is explicitly sorted
    // (below).
    portable: true,
    mtime: new Date('1980-01-01T00:00:00Z'),
    sync: true,
  },
  sortedEntries(stage),
);

/**
 * 4. Report bytes + sha256 (what the signature will bind).
 */
const bytes = fs.readFileSync(outPath);
const sha256 = createHash('sha256').update(bytes).digest('hex');
fs.rmSync(stage, { recursive: true, force: true });

console.log(`\n[app] built the ${KIT_OS}/${KIT_ARCH} App payload:`);
console.log(`  file    ${outPath}`);
console.log(`  size    ${bytes.length} bytes (${(bytes.length / 1e6).toFixed(1)} MB)`);
console.log(`  sha256  ${sha256}`);
console.log(`  app.json ${JSON.stringify(appJson)}`);
console.log(
  `  next: sign it (npm run app:sign), then the installed\n` +
    `        Core receives it via  tweakable --install-app "${outName}"  (or double-click / "Import an app...").`,
);

// ---------------------------------------------------------------------------

/**
 * Return every FILE path under `root`, relative to `root`, POSIX-separated +
 * sorted - a stable entry list for node-tar so the archive layout is
 * deterministic regardless of the host filesystem's readdir order.
 */
function sortedEntries(root) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    for (const e of fs
      .readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(childRel);
      else out.push(childRel);
    }
  };
  walk('');
  return out.sort();
}

function placeIcon() {
  // Explicit --icon wins; else the manifest's icon relative to the app source;
  // else the brand mark.
  const explicit = arg('--icon', '');
  const manifestIcon = appManifest.icon ? path.join(appSrc, appManifest.icon) : '';
  const brand = path.join(CORE_ROOT, 'assets', 'tweakable-icon.png');
  const src = [explicit && path.resolve(explicit), manifestIcon, brand].find(
    (p) => p && fs.existsSync(p),
  );
  if (!src) {
    console.warn(
      '[app] no launcher icon found (no --icon, no manifest icon, no brand mark) - none shipped',
    );
    return;
  }
  const lower = src.toLowerCase();
  const dst = lower.endsWith('.ico')
    ? 'icon.ico'
    : lower.endsWith('.svg')
      ? 'icon.svg'
      : 'icon.png';
  fs.copyFileSync(src, path.join(stageIcons, dst));
  console.log(`[app] launcher icon <- ${path.relative(CORE_ROOT, src)} (as ${dst})`);
  // Windows: the Core turns the manifest's PNG icon into the Start-menu
  // shortcut's .ico itself (app-launchers.ts pngToIco), so only an SVG one
  // falls back to the Core brand icon there.
  if (KIT_OS === 'win' && dst === 'icon.svg')
    console.log(
      '[app] note: an SVG icon cannot become the Start-menu shortcut icon - it falls back to the' +
        ' Core brand icon (give the app a PNG icon, or an icon.ico).',
    );
}
