// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build-linux-kit.mjs - assemble the signable Linux Kit archive. Takes the
// electron-builder `dir` output (the core tree) + the starter app SOURCE and
// produces:
//
//   <slug>-<version>-linux-<x64|arm64>.tar.gz   (slug from ../tweakable.json;
//       arch from `--arch`, default x64)
//   ├── install.sh          (root, human-facing entry - generated with
//   │                        concrete paths)
//   ├── README.txt          (root, human-facing)
//   ├── .tweakable/         (invariant machine-facing envelope)
//   │   ├── kit.json        (the Core Profile descriptor)
//   │   ├── LICENSE         (the text the Core shows + requires accepting at
//   │   │                    first launch)
//   │   └── install/icons/  (icons install.sh places; the .desktop is
//   │                        GENERATED at install time)
//   ├── core/               (the electron-builder dir tree, native/ trimmed to
//   │                        this arch)
//   └── starter-app/        (the app SOURCE - no node_modules / build output;
//                            NO data.db: the device creates + migrates a fresh
//                            one on first launch)
//
// The whole .tar.gz's bytes are what our Ed25519 ring signature covers
// (sign-kit.mjs). A tarball (not a zip) preserves exec bits + symlinks in the
// core tree. This is a build-time tool (not shipped in the core), so it may
// shell out to the system `tar`.
//
// Usage:
//   node tools/kit-packaging/build-linux-kit.mjs [--core <dir>] [--app <dir>]
//     [--out <dir>]
//==============================================================================

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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
 *     (never a baked constant).
 * `slug` = the Kit's identity (its slug on the website) = the top path segment
 * its core + apps are namespaced under, SLUG-FIRST: `<slug>/cores/<major>` +
 * `<slug>/apps/<appSlug>/<major>`. Matches app-location.ts + the other OS
 * builders (kit-identity.mjs).
 */
const { slug: SLUG, name: KIT_NAME } = readKitIdentity(CORE_ROOT);
const KIT_OS = 'linux';
/**
 * The ON-DISK apps folder name (appSlug) for the bundled STARTER app is the
 * reserved `starter-app` (matches build-windows-kit.mjs + kit-identity.ts
 * BUNDLED_APP_SLUG). The starter app ships with the Core and has no listing of
 * its own, so it gets this reserved appSlug; the website refuses `starter-app`
 * as a real App slug, so a listed app can never collide with it. The appSlug IS
 * the app's identity (it also keys the core's private per-app store, the one
 * `--reset-app` clears), so the starter's manifest `slug` must be this very
 * string - asserted below.
 */
const APP_SLUG = 'starter-app';
/**
 * The slug of the INITIAL clone the installer materializes under
 * `apps/<appSlug>/<major>/user-apps/`: the app is installed as an immutable
 * `template/` seed plus this first malleable clone (what the user actually
 * launches + reshapes). `main` is a clean, predictable default; the user
 * renames the display name (core.db) freely, and the on-disk slug stays.
 */
const INITIAL_SLUG = 'main';
/**
 * Target arch: `--arch x64|arm64` (default x64). Drives the electron-builder
 * `dir` output picked up below, the native/ subdir kept, and the archive name.
 * The arm64 Kit is built on arm64 (a real host or QEMU emulation, e.g. `docker
 * buildx --platform linux/arm64`), so here process.arch already matches
 * KIT_ARCH; this stays a pure naming/trim switch.
 */
const KIT_ARCH = archArg(['x64', 'arm64'], 'x64');
/**
 * native/ subdir kept
 */
const NATIVE_ARCH_KEEP = KIT_ARCH === 'arm64' ? 'linux-arm64' : 'linux-x86_64';
/**
 * electron-builder executableName
 */
const CORE_EXE = 'tweakable';
// ICON_NAME (the hicolor icon basename + the .desktop launcher filename) is
// defined below, once `coreMajor` is known - it is scoped `<slug>-<major>` so
// two majors of the same Kit coexist as two distinct menu entries + icons
// instead of clobbering each other's single unscoped `<slug>.desktop`.

/**
 * electron-builder names the x64 `dir` output `linux-unpacked` and non-x64
 * `linux-<arch>-unpacked`.
 */
const defaultUnpacked = KIT_ARCH === 'arm64' ? 'linux-arm64-unpacked' : 'linux-unpacked';
const coreUnpacked = path.resolve(arg('--core', path.join(CORE_ROOT, 'release', defaultUnpacked)));
/**
 * The starter app sits beside the core: `starter-app/`. An explicit --app wins
 * (cli-args.mjs defaultStarterApp).
 */
const starterApp = path.resolve(arg('--app', defaultStarterApp(CORE_ROOT)));
const outDir = path.resolve(arg('--out', path.join(CORE_ROOT, 'release', 'kit')));

const version = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;
const coreMajor = Number(version.split('.')[0]);

/**
 * The hicolor icon + .desktop launcher name is the slug scoped by MAJOR
 * (`<slug>-<major>`; no `tweakable-` prefix - the slug carries the name).
 * Major-scoping keeps two installed majors of the same Kit from sharing one
 * `<slug>.desktop` file (a v2 install would overwrite v1's launcher, and a v2
 * uninstall then orphan v1) - the Linux counterpart to the Windows per-major
 * product identity.
 */
const ICON_NAME = `${SLUG}-${coreMajor}`;

// The starter app's manifest must carry the reserved appSlug as its `slug`, OUR
// Kit's slug as `targetKit.slug` and THIS Core's major as
// `targetKit.majorVersion`: the Core keys the app's private store by the
// appSlug, and a mismatch would ship a starter that identifies as something
// else or claims another Core.
assertStarterManifest(starterApp, SLUG, APP_SLUG, coreMajor);

// --- Sanity ---
for (const [label, p] of [
  ['core dir', coreUnpacked],
  ['core launcher', path.join(coreUnpacked, CORE_EXE)],
  ['starter app', starterApp],
  ['app manifest', path.join(starterApp, 'tweakable.json')],
]) {
  if (!fs.existsSync(p)) {
    console.error(
      `ERROR: ${label} not found: ${p}\n(run \`npm run kit:linux\`, which builds it first)`,
    );
    process.exit(1);
  }
}

/**
 * --- Stage in a temp dir, then tar it. ---
 */
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-kit-'));
const stageCore = path.join(stage, 'core');
const stageApp = path.join(stage, 'starter-app');
const stageTweak = path.join(stage, '.tweakable');
const stageIcons = path.join(stageTweak, 'install', 'icons');

console.log(`[kit] staging in ${stage}`);

// 1. Core tree (preserve symlinks + exec bits), then trim native/ to this arch.
execFileSync('cp', ['-a', coreUnpacked + '/.', stageCore], { stdio: 'inherit' });
trimNative(path.join(stageCore, 'resources', 'native'));
// Fail the build NOW if the trim (or a missing native fetch) left the shipped
// Core without a COMPLETE native-addon toolchain - shipping a half-toolchain
// Core makes on-device native builds fail only at runtime ("no bundled build
// toolchain"), which is far harder to trace. Checks the exact pieces
// src/build-toolchain.ts resolveToolchain requires, in the staged tree that
// will be packaged.
assertToolchainComplete(path.join(stageCore, 'resources', 'native'));
// The agent terminal's node-pty (electron-builder.yml linux.extraResources):
// without it - or with a pty.node built for another CPU - the shipped Core
// silently hides the Claude Code terminal (or its terminal host dies at the
// first start).
assertNodePty(path.join(stageCore, 'resources', 'node-pty'));
// better-sqlite3: only this arch's prebuilt addon ships, and what the Core
// loads survived the trim.
pruneAndAssertSqliteAddon(
  path.join(stageCore, 'resources', 'app.asar.unpacked', 'node_modules', 'better-sqlite3'),
  [`linux-${KIT_ARCH}`],
  'kit',
);

// 2. Starter app SOURCE (app-source.mjs: no generated dirs, no database, no
//    local dev state such as app-prefs.json; the device seeds a fresh db on
//    first launch).
copyAppSource(starterApp, stageApp);

// 3. The .tweakable envelope: kit.json + icons.
fs.mkdirSync(stageIcons, { recursive: true });
const kitJson = {
  kind: 'kit',
  slug: SLUG,
  version,
  os: KIT_OS,
  arch: KIT_ARCH,
  coreMajor,
  installerEntry: 'install.sh',
};
/**
 * The licensing marker (licensing-marker.mjs localBuildLicensing):
 * production-signed when TWKB_SIGNING_KEY is set, else dev-signed so an
 * installed local build verifies like a released one; free unless
 * TWEAKABLE_PAID is set.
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
fs.writeFileSync(path.join(stageTweak, 'kit.json'), JSON.stringify(kitJson, null, 2) + '\n');

/**
 * The LICENSE the user must ACCEPT before the app opens. It rides INSIDE the
 * signed .tweakable/ envelope (so the accepted text is tamper-proof), and
 * install.sh places it core-owned at <kitRoot>/.tweakable/LICENSE for the
 * Core's first-launch gate to read. Source: --license, else the Kit's root
 * LICENSE beside the core (resolveKitLicense).
 * One file per language: LICENSE (English) + its LICENSE.<lang> translations
 * travel as a set; install.sh places them all and the Core shows the one in the
 * user's language.
 */
const licenseSrc = resolveKitLicense(CORE_ROOT, arg('--license', ''));
const licenseLangs = copyLicenseSet(licenseSrc, path.join(stageTweak, 'LICENSE'));
console.log(`[linux-kit] license: ${licenseLangs.join(', ')} (${licenseSrc})`);

// The launcher/menu icon = the Tweakable BRAND mark (the same 512x512
// tweakable-icon.png the Windows installer uses), a self-contained COLORED
// raster. We deliberately do NOT ship the brand SVG: it is a `currentColor`
// glyph (meant to be CSS-tinted) and would render solid black as a standalone
// menu icon, and a scalable SVG is preferred over a raster by most desktops -
// so shipping it would hide the brand. window-icon.png = the same badge at
// 87 % of its canvas (transparent margin, like the apps' window icons): the
// icon of the hidden core-window entry, so the assistant's taskbar icon is no
// bigger than its app's (install.sh core_window_icon).
for (const [src, dst] of [
  [path.join(CORE_ROOT, 'assets', 'tweakable-icon.png'), 'icon.png'],
  [path.join(CORE_ROOT, 'assets', 'tweakable-icon-window.png'), 'window-icon.png'],
]) {
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stageIcons, dst));
}

/**
 * 4. Root human-facing files: install.sh (generated with concrete values) +
 *    README.txt.
 * The launcher's StartupWMClass = the window class the starter app's Electron
 * main gives its window: its manifest NAME (`app.setName`). GNOME's Dock ties a
 * window to its launcher icon ONLY by that class; the core's launcher sync
 * keeps it in step after a rename (launcher-sync.ts setDesktopEntryWmClass). It
 * lands in a double-quoted shell string and an unquoted heredoc of install.sh,
 * so a name with a control or shell-special character falls back to the slug
 * (the sync then fixes the entry at the first launch).
 */
function starterWmClass(dir) {
  try {
    const name = JSON.parse(fs.readFileSync(path.join(dir, 'tweakable.json'), 'utf8')).name;
    // eslint-disable-next-line no-control-regex
    const unsafe = /[\x00-\x1f\x7f"$`\\]/;
    if (typeof name === 'string' && name && name === name.trim() && !unsafe.test(name)) return name;
  } catch {
    // unreadable manifest: the slug below
  }
  return APP_SLUG;
}

/**
 * The class Electron gives the CORE's own windows (the assistant, the license
 * gate, the splash, ...): the core's package.json name, since the core never
 * calls app.setName. GNOME's Dock takes a window's icon ONLY from a menu entry
 * whose StartupWMClass matches, so install.sh adds a hidden one with the brand
 * icon for them.
 */
function coreWmClass() {
  const name = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name))
    throw new Error(`core package.json name ${JSON.stringify(name)} is not a plain window class`);
  return name;
}

/**
 * The starter app's own icon (its manifest `icon`: a PNG / SVG inside the app),
 * relative to starter-app/ - install.sh installs it for the app WINDOW's hidden
 * menu entry (the visible Kit entry keeps the brand icon, as the Windows Start
 * menu does). '' = nothing usable: that entry then shows the brand icon too.
 */
function starterIconRel(dir) {
  try {
    const rel = JSON.parse(fs.readFileSync(path.join(dir, 'tweakable.json'), 'utf8')).icon;
    if (
      typeof rel === 'string' &&
      /^[A-Za-z0-9._/-]+\.(png|svg)$/.test(rel) &&
      !rel.startsWith('/') &&
      !rel.split('/').includes('..') &&
      fs.statSync(path.join(dir, rel)).isFile()
    )
      return rel;
  } catch {
    // unreadable manifest / missing file: no app icon
  }
  return '';
}

const subst = {
  '@@KIT_NAME@@': KIT_NAME,
  '@@VERSION@@': version,
  '@@KIT_SLUG@@': SLUG,
  '@@APP_EXT@@': brandedKitExtension(SLUG),
  '@@CORE_MAJOR@@': String(coreMajor),
  '@@APP_SLUG@@': APP_SLUG,
  '@@INITIAL_SLUG@@': INITIAL_SLUG,
  '@@CORE_EXE@@': CORE_EXE,
  '@@ICON_NAME@@': ICON_NAME,
  '@@WMCLASS@@': starterWmClass(starterApp),
  '@@CORE_WMCLASS@@': coreWmClass(),
  '@@APP_ICON_REL@@': starterIconRel(stageApp),
  '@@KIT_ARCH@@': KIT_ARCH,
};
writeTemplate(
  path.join(HERE, 'templates', 'install.sh'),
  path.join(stage, 'install.sh'),
  subst,
  0o755,
);
writeTemplate(
  path.join(HERE, 'templates', 'README.txt'),
  path.join(stage, 'README.txt'),
  subst,
  0o644,
);

// 5. Tar it (deterministic-ish: fixed owner, sorted). Contents at archive root
//    (not a wrapping dir).
//    Pass the top-level entries explicitly rather than `.`: `tar -C stage .`
//    records a leading `./` root member (a superfluous "." dir) and prefixes
//    every path with `./`; naming the entries drops both. `--sort=name` keeps
//    the archive deterministic.
fs.mkdirSync(outDir, { recursive: true });
const outName = kitBundleName(SLUG, version, KIT_OS, KIT_ARCH, 'tar.gz');
const outPath = path.join(outDir, outName);
const topLevel = fs.readdirSync(stage).sort();
execFileSync(
  'tar',
  [
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--sort=name',
    '-czf',
    outPath,
    '-C',
    stage,
    ...topLevel,
  ],
  { stdio: 'inherit' },
);

/**
 * 6. Report bytes + sha256 (what the signature will bind).
 */
const bytes = fs.readFileSync(outPath);
const sha256 = createHash('sha256').update(bytes).digest('hex');
fs.rmSync(stage, { recursive: true, force: true });

console.log('\n[kit] built the Linux Kit archive:');
console.log(`  file   ${outPath}`);
console.log(`  size   ${bytes.length} bytes (${(bytes.length / 1e6).toFixed(1)} MB)`);
console.log(`  sha256 ${sha256}`);
console.log(`  kit.json ${JSON.stringify(kitJson)}`);

// ---------------------------------------------------------------------------

/**
 * Keep only NATIVE_ARCH_KEEP under native/node + native/toolbox (drop other os
 * x arch payloads and the node-*.tar.gz release-asset sources), and only that
 * arch under sandbox-helper/prebuilt. Cuts the tree from ~1.4GB (all platforms)
 * to the one we ship.
 */
function trimNative(nativeDir) {
  if (!fs.existsSync(nativeDir)) return;
  for (const sub of ['node', 'toolbox']) {
    const d = path.join(nativeDir, sub);
    if (!fs.existsSync(d)) continue;
    // Directories to KEEP besides the target arch. Under native/node the
    // `headers/` tree (node-gyp headers + common.gypi) is arch-INDEPENDENT, NOT
    // an arch payload, and is REQUIRED by the bundled build toolchain
    // (src/build-toolchain.ts resolveToolchain needs
    // node/headers/include/node/common.gypi).
    // It must survive the arch trim - otherwise the shipped Core reports "no
    // toolchain" and on-device native-addon builds (any npm package compiled at
    // Apply) fail.
    const keepDirs =
      sub === 'node' ? new Set([NATIVE_ARCH_KEEP, 'headers']) : new Set([NATIVE_ARCH_KEEP]);
    for (const e of fs.readdirSync(d)) {
      const full = path.join(d, e);
      const isArchDir = fs.statSync(full).isDirectory();
      if (isArchDir && !keepDirs.has(e)) fs.rmSync(full, { recursive: true, force: true });
      // asset sources
      else if (!isArchDir && e.endsWith('.tar.gz')) fs.rmSync(full, { force: true });
    }
  }
  const prebuilt = path.join(nativeDir, 'sandbox-helper', 'prebuilt');
  if (fs.existsSync(prebuilt)) {
    for (const e of fs.readdirSync(prebuilt)) {
      const full = path.join(prebuilt, e);
      if (fs.statSync(full).isDirectory() && e !== NATIVE_ARCH_KEEP) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  }
  // Windows-only (the "Open with" launcher).
  fs.rmSync(path.join(nativeDir, 'open-with-launcher'), { recursive: true, force: true });
}

/**
 * Assert the staged Core carries a COMPLETE bundled native-addon build
 * toolchain for the target arch - the exact four pieces src/build-toolchain.ts
 * `resolveToolchain` looks up. If any is missing the shipped Core reports "no
 * bundled build toolchain" and every on-device native addon build fails, so we
 * fail the kit build LOUDLY here instead. Causes: the arch trim dropped a dir
 * it should keep (node/headers is arch-independent - see trimNative), or the
 * toolchain/headers tarballs were never extracted at core-build time (their
 * release assets not fetched, e.g. offline; build-core.mjs only WARNS and
 * skips). `nativeDir` is the staged .../resources/native.
 */
function assertToolchainComplete(nativeDir) {
  const required = {
    zig: path.join(nativeDir, 'toolchain', NATIVE_ARCH_KEEP, 'zig', 'zig'),
    python: path.join(nativeDir, 'toolchain', NATIVE_ARCH_KEEP, 'python', 'bin', 'python3'),
    make: path.join(nativeDir, 'toolchain', 'make', NATIVE_ARCH_KEEP, 'make'),
    'node headers (common.gypi)': path.join(
      nativeDir,
      'node',
      'headers',
      'include',
      'node',
      'common.gypi',
    ),
  };
  const missing = Object.entries(required)
    .filter(([, p]) => !fs.existsSync(p))
    .map(([name, p]) => `  - ${name}: ${path.relative(nativeDir, p)}`);
  if (missing.length > 0) {
    console.error(
      `ERROR: the staged Core is missing part of the ${NATIVE_ARCH_KEEP} native-addon build toolchain, so\n` +
        `on-device native addon builds would fail at runtime ("no bundled build toolchain"). Missing:\n` +
        missing.join('\n') +
        `\nFix: run "npm run native:fetch" so the toolchain/headers extract at core-build time (npm run\n` +
        `build), and that trimNative keeps node/headers. See native/toolchain/BUILD.md.`,
    );
    process.exit(1);
  }
  console.log(`[kit] toolchain complete (${NATIVE_ARCH_KEEP}: zig + python + make + node headers)`);
}

/**
 * Assert the staged Core carries node-pty for the agent terminal, its native
 * pty.node built for the target CPU (the ELF e_machine field: 0x3e x86-64, 0xb7
 * aarch64). node-pty is copied from the build host's node_modules, where `npm
 * ci` compiled it (no Linux prebuilds) - so an arm64 Kit must be built on arm64
 * (the QEMU build does), never cross-packed from an x64 checkout.
 */
function assertNodePty(ptyDir) {
  const ptyNode = path.join(ptyDir, 'build', 'Release', 'pty.node');
  const want = KIT_ARCH === 'arm64' ? 0xb7 : 0x3e;
  let problem = null;
  if (!fs.existsSync(path.join(ptyDir, 'lib', 'index.js')))
    problem = 'node-pty/lib/index.js is missing';
  else if (!fs.existsSync(ptyNode)) problem = 'node-pty/build/Release/pty.node is missing';
  else {
    const head = fs.readFileSync(ptyNode).subarray(0, 20);
    const isElf = head.length === 20 && head.readUInt32BE(0) === 0x7f454c46;
    if (!isElf) problem = 'pty.node is not an ELF file';
    else if (head.readUInt16LE(18) !== want) {
      problem = `pty.node is built for ELF machine 0x${head.readUInt16LE(18).toString(16)}, not ${KIT_ARCH}`;
    }
  }
  if (problem) {
    console.error(
      `ERROR: the staged Core's agent terminal is broken: ${problem} (resources/node-pty).\n` +
        `Fix: run "npm ci" in the core (node-pty is a devDependency, compiled at install) on a ${KIT_ARCH}\n` +
        `build host, and keep electron-builder.yml linux.extraResources' node-pty entry.`,
    );
    process.exit(1);
  }
  console.log(`[kit] node-pty present (pty.node for ${KIT_ARCH})`);
}

function writeTemplate(tplPath, outPathLocal, subst, mode) {
  let text = fs.readFileSync(tplPath, 'utf8');
  for (const [k, v] of Object.entries(subst)) text = text.split(k).join(v);
  fs.writeFileSync(outPathLocal, text);
  fs.chmodSync(outPathLocal, mode);
}
