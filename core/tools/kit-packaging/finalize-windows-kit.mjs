// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// finalize-windows-kit.mjs - POST-pack finalize for the Windows Kit installer.
//
// Runs AFTER electron-builder has produced the NSIS `.exe`. It first checks the
// packed Core (step 0), then does the two producer-side steps that must happen
// in this exact order:
//
//   1. Append the `.tweakable/kit.json` envelope trailer to the `.exe`: the
//      Kit's identity (kind / slug / version / os / arch / core major, the same
//      descriptor a Linux bundle carries) + its signed licensing marker, which
//      the installed Core reads back out of the installer
//      (`--extract-kit-json`).
//   2. Authenticode (authenticode.mjs) - a no-op until a signing setup is
//      configured, then `signtool` in this SAME slot. The files INSIDE the
//      installer were signed at pack time by win-sign-hook.mjs.
//      It must run AFTER step 1 (appending after an Authenticode signature
//      would invalidate it) and BEFORE the Ed25519 ring signature + minisign
//      over the final bytes (signtool rewrites the bytes, so the Ed25519
//      signature must come last).
//
// The Ed25519 signature is made over the resulting `.exe` (NSIS + our trailer +
// any Authenticode cert table), so the order trailer -> Authenticode -> Ed25519
// holds.
//
// Usage:
//   node tools/kit-packaging/finalize-windows-kit.mjs [--app <dir>]
//     [--exe <path>] [--arch x64|arm64]
//==============================================================================

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticodeConfig, describeConfig, signFile } from './authenticode.mjs';
import { appendEnvelopeTrailer, hasEnvelopeTrailer } from './kit-envelope.mjs';
import {
  assertStarterManifest,
  kitBundleName,
  paidLicensingFromEnv,
  readKitIdentity,
} from './kit-identity.mjs';
import { localBuildLicensing } from './licensing-marker.mjs';
import { assertPayloadDecodable } from './nsis-payload.mjs';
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
const { slug: KIT_SLUG } = readKitIdentity(CORE_ROOT);
const KIT_OS = 'win';

/**
 * Target arch: x64 (default) or arm64. Mirrors electron-builder --<arch> + the
 * win-<arch> native payload; picks the installer file name
 * (electron-builder.win.yml artifactName uses ${arch}) and the kit.json arch.
 */
const KIT_ARCH = archArg(['x64', 'arm64'], 'x64');

const version = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;
const coreMajor = Number(String(version).split('.')[0]) || 0;

/**
 * The starter app's manifest slug keys the core's per-app private store; mirror
 * build-windows-kit.mjs.
 * The starter's manifest must carry the reserved appSlug as its `slug` + this
 * Kit's slug as `targetKit.slug`
 * + this Core's major as `targetKit.majorVersion` (the same check
 *   build-windows-kit.mjs ran; the appSlug IS
 * the identity, so the envelope carries no separate app id).
 */
const starterApp = path.resolve(arg('--app', defaultStarterApp(CORE_ROOT)));
assertStarterManifest(starterApp, KIT_SLUG, 'starter-app', coreMajor);

/**
 * electron-builder.win.yml artifactName: <slug>-<version>-win-<arch>.exe
 * (kitBundleName), output dir release/.
 */
const exeName = kitBundleName(KIT_SLUG, version, KIT_OS, KIT_ARCH, 'exe');
const exePath = path.resolve(arg('--exe', path.join(CORE_ROOT, 'release', exeName)));
if (!fs.existsSync(exePath)) {
  console.error(
    `ERROR: built installer not found: ${exePath}\n(run the electron-builder step first?)`,
  );
  process.exit(1);
}

/**
 * The Authenticode signing setup (authenticode.mjs), or null = unsigned. Read
 * up front so a half-configured setup fails before any work.
 */
const authenticode = authenticodeConfig();

// electron-builder produces a fresh .exe each run, so a present trailer means
// finalize already ran on THIS file - skip rather than double-append (the
// inspector reads the last frame, but stay clean).
if (hasEnvelopeTrailer(exePath)) {
  console.log(
    `[win-finalize] ${path.basename(exePath)} already carries an envelope trailer - skipping.`,
  );
  process.exit(0);
}

/**
 * The programs the bundled plain node runs from app.asar.unpacked (the
 * template's asarUnpack). Declared before step 0 below: assertTerminalPieces
 * runs at top level, so a later `const` would still be in its TDZ.
 */
const UNPACKED_PROGRAMS = [
  'claude-hook.js',
  'antigravity-mcp.js',
  'repro-cli.js',
  'data-cli.js',
  'data-change-runner.js',
  'repro-tree-reader.js',
  'tree-copy.js',
  'error-text.js',
];

/**
 * --- 0. The packed Core must carry the agent terminal's pieces (the Windows
 *     peer of build-linux-kit.mjs assertNodePty), and its trimmed
 *     better-sqlite3 must still be complete - both checked in
 *     electron-builder's unpacked tree before it is deleted.
 */
const unpackedTree = path.join(
  CORE_ROOT,
  'release',
  KIT_ARCH === 'x64' ? 'win-unpacked' : 'win-arm64-unpacked',
);
assertTerminalPieces(unpackedTree);
assertSqliteAddon(unpackedTree);
assertCagePieces(unpackedTree);
// ...and the installer must be able to UNPACK all of it: a payload coder the
// install-time decoder cannot read makes the install silently skip those files
// (e.g. every .exe/.dll under 7za's ARM64 filter).
await assertPayloadDecodable(CORE_ROOT, exePath);

/**
 * --- 1. Append the .tweakable/kit.json envelope trailer. Mirrors
 *     build-linux-kit.mjs's kit.json.
 */
const kitJson = {
  kind: 'kit',
  slug: KIT_SLUG,
  version,
  os: KIT_OS,
  arch: KIT_ARCH,
  coreMajor,
  installerEntry: exeName,
};
/**
 * The licensing marker (licensing-marker.mjs localBuildLicensing): free unless
 * TWEAKABLE_PAID=1, signed with the production kit signing key when
 * TWKB_SIGNING_KEY holds it, else the dev kit signing key (unsigned when none
 * is found) - so a local build verifies like a release (a packaged Windows core
 * treats a MISSING marker as paid).
 */
const kitLicensing = await localBuildLicensing({
  coreRoot: CORE_ROOT,
  itemType: 'kit',
  slug: KIT_SLUG,
  kitSlug: '',
  version,
  paidLicensing: paidLicensingFromEnv(),
  log: (m) => console.log(`[win-finalize]${m}`),
});
if (kitLicensing) kitJson.licensing = kitLicensing;
const appended = appendEnvelopeTrailer(exePath, kitJson);

// --- 2. Authenticode of the installer, AFTER the trailer append above.
// electron-builder's sign hook (win-sign-hook.mjs) signed the files INSIDE the
// installer at pack time but skipped the installer itself, so THIS is the only
// place the .exe is Authenticode-signed. It is a no-op until a signing setup
// is configured (authenticode.mjs), so such a build stays unsigned +
// byte-for-byte unchanged. When one IS configured, signtool runs over the
// FINAL bytes (NSIS + our trailer): the Authenticode signature then COVERS the
// trailer (tamper-evident) and PRECEDES the Ed25519 ring signature + minisign
// (which must run LAST because signtool rewrites the bytes by appending a PE
// cert table).
//
// A REAL Authenticode signature is what makes this .exe a release, so it is
// refused on anything but a production build: the licensing marker signed with
// a `prod-*` key, which localBuildLicensing only signs over a core built with
// the release license-store secret. A dev build stays Authenticode-unsigned.
if (authenticode && !kitLicensing?.signature?.keyid?.startsWith('prod-')) {
  console.error(
    'ERROR: refusing to Authenticode-sign a DEV build: a real code signature is for a release, and this .exe\n' +
      `       carries ${kitLicensing?.signature ? `a ${kitLicensing.signature.keyid}-signed` : 'an unsigned'} ` +
      'licensing marker. Rebuild with ' +
      'TWKB_SIGNING_KEY = the production kit signing key\n' +
      '       (the core build then derives the release license-store secret), or unset the signing env.',
  );
  process.exit(1);
}
const signed = signAuthenticode(exePath, authenticode);

const finalBytes = fs.readFileSync(exePath);
const sha256 = createHash('sha256').update(finalBytes).digest('hex');

console.log('[win-finalize] done:');
console.log(`  installer     ${exePath}`);
console.log(`  kit.json      ${JSON.stringify(kitJson)}`);
console.log(`  trailer       +${appended} bytes (magic-framed)`);
console.log(`  authenticode  ${signed ? 'signed' : 'SIMULATED (no signing setup configured)'}`);
console.log(`  final size    ${finalBytes.byteLength} bytes`);
console.log(`  final sha256  ${sha256}`);
console.log('  next: Ed25519 + minisign sign this .exe before publishing it.');

/**
 * Authenticode-sign the finalized .exe, IN this finalize slot (after the
 * trailer), with the signing setup the environment configures
 * (authenticode.mjs: Azure Artifact Signing, a certificate file or a store
 * subject). Returns true if it signed, false when no setup is configured (the
 * build then stays byte-for-byte unchanged). The files INSIDE the installer
 * were signed earlier, at pack time, by win-sign-hook.mjs with the same setup.
 */
function signAuthenticode(exe, config) {
  if (!config) {
    console.log(
      '[win-finalize] Authenticode: SIMULATED (no signing setup configured). Real signtool will occupy this slot.',
    );
    return false;
  }
  console.log(
    `[win-finalize] Authenticode: signing ${path.basename(exe)} with ${describeConfig(config)} (after the trailer)...`,
  );
  signFile(config, exe);
  console.log('[win-finalize] Authenticode: signed + verified.');
  return true;
}

/**
 * Assert the packed Core carries the Windows cage: the AppContainer helper +
 * the cage-pipe-shim DLL it injects (sandbox.ts winShimPath, beside the
 * helper), both PEs built for this Kit's arch, and on arm64 the x64 shim
 * beside them. Without the shim the throwaway app copy is not offered and a
 * caged node hangs at its first piped spawn (native/sandbox-helper/BUILD.md).
 * Exits 1 with the fix on any gap.
 */
function assertCagePieces(unpackedDir) {
  const dir = path.join(
    unpackedDir,
    'resources',
    'native',
    'sandbox-helper',
    'prebuilt',
    `win-${KIT_ARCH}`,
  );
  const pieces = [
    ['sandbox-helper.exe', KIT_ARCH],
    ['cage-pipe-shim.dll', KIT_ARCH],
  ];
  // Windows on ARM runs x64 programs emulated: they get this x64 shim
  // (native/cage-pipe-shim/shim-pick.h), an ARM64 one would kill them.
  if (KIT_ARCH === 'arm64') pieces.push(['cage-pipe-shim-x64.dll', 'x64']);
  for (const [name, arch] of pieces) {
    const want = arch === 'arm64' ? 0xaa64 : 0x8664;
    const file = path.join(dir, name);
    let problem = '';
    if (!fs.existsSync(file)) problem = 'is missing';
    else {
      const pe = fs.readFileSync(file);
      const at = pe.length > 0x40 ? pe.readUInt32LE(0x3c) : 0;
      const isPe = pe.readUInt16LE(0) === 0x5a4d && pe.readUInt32LE(at) === 0x00004550;
      if (!isPe) problem = 'is not a PE file';
      else if (pe.readUInt16LE(at + 4) !== want) {
        problem = `is built for machine 0x${pe.readUInt16LE(at + 4).toString(16)}, not ${arch}`;
      }
    }
    if (problem) {
      console.error(
        `ERROR: the packed Core's cage is broken: ${path.relative(unpackedDir, file)} ${problem}.
` + `Fix: rebuild it (reconstruct-native-windows.ps1 -Part sandbox-helper -Arch ${KIT_ARCH}).`,
      );
      process.exit(1);
    }
  }
}

/**
 * Assert the packed Core carries what the agent terminal needs on Windows:
 * node-pty beside the asar (templates/electron-builder.win.yml.tmpl), its
 * conpty.node a PE built for the target CPU (the COFF machine field: 0x8664
 * x64, 0xaa64 arm64 - node-pty ships both prebuilds, so the wrong one means the
 * filter's arch token broke), and the programs the bundled plain node runs
 * unpacked from the asar (it cannot read inside it). Exits 1 with the fix on
 * any gap.
 */
function assertTerminalPieces(unpackedDir) {
  const resources = path.join(unpackedDir, 'resources');
  const prebuilt = path.join(resources, 'node-pty', 'prebuilds', `win32-${KIT_ARCH}`);
  const want = KIT_ARCH === 'arm64' ? 0xaa64 : 0x8664;
  const required = [
    path.join(resources, 'node-pty', 'package.json'),
    path.join(resources, 'node-pty', 'lib', 'index.js'),
    path.join(resources, 'node-pty', 'lib', 'worker', 'conoutSocketWorker.js'),
    path.join(prebuilt, 'conpty.node'),
    path.join(prebuilt, 'conpty_console_list.node'),
    ...UNPACKED_PROGRAMS.map((f) => path.join(resources, 'app.asar.unpacked', 'dist', f)),
  ];
  let problem = required
    .filter((f) => !fs.existsSync(f))
    .map((f) => `${path.relative(unpackedDir, f)} is missing`)[0];
  if (!problem) {
    const pe = fs.readFileSync(path.join(prebuilt, 'conpty.node'));
    const at = pe.length > 0x40 ? pe.readUInt32LE(0x3c) : 0;
    const isPe = pe.readUInt16LE(0) === 0x5a4d && pe.readUInt32LE(at) === 0x00004550;
    if (!isPe) problem = 'conpty.node is not a PE file';
    else if (pe.readUInt16LE(at + 4) !== want) {
      problem = `conpty.node is built for machine 0x${pe.readUInt16LE(at + 4).toString(16)}, not ${KIT_ARCH}`;
    }
  }
  if (problem) {
    console.error(
      `ERROR: the packed Core's agent terminal is broken: ${problem}.\n` +
        `Fix: run "npm ci" in the core (node-pty is a devDependency) and keep the node-pty extraResources\n` +
        `entry + the asarUnpack of ${UNPACKED_PROGRAMS.map((f) => `dist/${f}`).join(', ')} in\n` +
        `templates/electron-builder.win.yml.tmpl.`,
    );
    process.exit(1);
  }
  console.log(
    `[win-finalize] agent terminal pieces present (node-pty conpty.node for ${KIT_ARCH})`,
  );
}

/**
 * Assert the electron-builder `files` trim of better-sqlite3 (sources, other
 * prebuilds) left what the Core loads at runtime: its JS, its package.json and
 * this arch's prebuilt N-API addon. Exits 1 on a gap.
 */
function assertSqliteAddon(unpackedDir) {
  const addon = path.join(
    unpackedDir,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'better-sqlite3',
  );
  const missing = [
    'package.json',
    path.join('lib', 'index.js'),
    path.join('prebuilds', `win32-${KIT_ARCH}.node`),
  ]
    .map((f) => path.join(addon, f))
    .find((f) => !fs.existsSync(f));
  if (missing) {
    console.error(
      `ERROR: the packed Core's better-sqlite3 is incomplete: ${path.relative(unpackedDir, missing)} is missing.\n` +
        `Fix: loosen the '!node_modules/better-sqlite3/...' rules in templates/electron-builder.win.yml.tmpl.`,
    );
    process.exit(1);
  }
  console.log('[win-finalize] better-sqlite3 addon present');
}
