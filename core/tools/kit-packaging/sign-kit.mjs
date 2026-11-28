// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// sign-kit.mjs - ring-sign a Kit bundle (Linux, macOS or Windows).
//
// The separate signing step after a Kit build (build-linux-kit.mjs /
// build-mac-kit.mjs / the kit:win chain), with no build tools involved. It
// finds the bundle the build left (a `.tar.gz` in release/kit/, or the Windows
// installer `.exe` in release/) and drives the core-packaging tools over it:
//   1. generate-manifest.mjs - records {slug, version, os, arch, sha256, size}
//      for the bundle (keyless)
//   2. sign-artifacts.mjs    - signs it (the dev key, or TWKB_SIGNING_KEY) ->
//                              the `<bundle>.tweakable-sig.json` sidecar, plus
//                              `<bundle>.minisig` (the same key, for stock
//                              minisign)
//   3. verify-artifacts.mjs  - verifies the sidecar against the core's trusted
//                              ring (a round trip)
//
// The bundle is a `kit-artifact` bound to its os and arch, whose bytes are the
// whole download. The sidecar travels beside the download; on the device an
// already trusted core verifies it with `tweakable --verify-artifact <bundle>`
// before extracting or installing. This Ed25519 ring signature is separate
// from the OS signatures, which are made BEFORE this step (both rewrite the
// bytes, so the ring signs last): Windows Authenticode
// (finalize-windows-kit.mjs) and, for the macOS download (`--dmg`: the `.dmg`
// make-mac-dmg.mjs left, under the website's OS token `macos`), Apple's
// Developer ID signature + notarization staple (mac-codesign.mjs).
//
// Usage (npm scripts `kit:linux:sign`, `kit:mac:sign`, ...):
//         node tools/kit-packaging/sign-kit.mjs --os linux [--arch x64|arm64]
//           (default x64)
//         node tools/kit-packaging/sign-kit.mjs --os mac \
//           [--arch arm64|x64|universal]   (default arm64)
//         node tools/kit-packaging/sign-kit.mjs --os mac --dmg [--arch ...]
//           (the .dmg download instead of the .app's .tar.gz)
//         node tools/kit-packaging/sign-kit.mjs --os win [--arch x64|arm64]
//           (default x64)
//         TWKB_SIGNING_KEY='<b64 pkcs8 der>' \
//           node tools/kit-packaging/sign-kit.mjs ...   (the production key)
// `--arch` must match the one the bundle was built with.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitBundleName, readKitIdentity } from './kit-identity.mjs';
import { assertKitSignable } from './licensing-marker.mjs';
import { arg, archArg } from './cli-args.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(HERE, '..', '..');
const KIT_DIR = path.join(CORE_ROOT, 'release', 'kit');
const CORE_PKG = path.join(HERE, '..', 'core-packaging');

/**
 * Per OS: the arches its Kit builds for (the first is the default), the npm
 * script that builds the bundle, and where the build leaves it (folder +
 * extension).
 */
const TARGETS = {
  linux: {
    arches: ['x64', 'arm64'],
    build: (arch) => `kit:linux${arch === 'x64' ? '' : ':' + arch}`,
    dir: KIT_DIR,
    ext: 'tar.gz',
  },
  mac: {
    arches: ['arm64', 'x64', 'universal'],
    build: (arch) => `kit:mac${arch === 'arm64' ? '' : ':' + arch}`,
    dir: KIT_DIR,
    ext: 'tar.gz',
  },
  win: {
    arches: ['x64', 'arm64'],
    build: (arch) => `kit:win${arch === 'x64' ? '' : ':' + arch}`,
    dir: path.join(CORE_ROOT, 'release'),
    ext: 'exe',
  },
};
const OS = arg('--os', '');
if (!TARGETS[OS]) {
  console.error(`ERROR: --os must be "linux", "mac" or "win" (got "${OS}")`);
  process.exit(1);
}
const ARCH = archArg(TARGETS[OS].arches, TARGETS[OS].arches[0]);
/**
 * macOS: sign the `.dmg` download (what the website lists) rather than the
 * `.app`'s `.tar.gz` (the local install-and-verify loop).
 */
const DMG = process.argv.includes('--dmg');
if (DMG && OS !== 'mac') {
  console.error('ERROR: --dmg is for --os mac only');
  process.exit(1);
}
/**
 * The OS token the manifest binds and the file is named with: the website's
 * `macos` for the `.dmg` (kitReleaseInspector), else the build's own.
 */
const FILE_OS = DMG ? 'macos' : OS;
const target = DMG
  ? {
      dir: KIT_DIR,
      ext: 'dmg',
      hint: (arch) =>
        `npm run ${TARGETS.mac.build(arch)}\` then \`node tools/kit-packaging/make-mac-dmg.mjs --arch ${arch}`,
    }
  : { ...TARGETS[OS], hint: (arch) => `npm run ${TARGETS[OS].build(arch)}` };

/**
 * The Kit's slug, read from the root tweakable.json beside the core
 * (kit-identity.mjs). It names the bundle AND is the identity the signed
 * manifest binds.
 */
const { slug: SLUG } = readKitIdentity(CORE_ROOT);
const version = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;

const bundle = path.join(target.dir, kitBundleName(SLUG, version, FILE_OS, ARCH, target.ext));
if (!fs.existsSync(bundle)) {
  console.error(`ERROR: no bundle at ${bundle}\n(run \`${target.hint(ARCH)}\` first)`);
  process.exit(1);
}
fs.mkdirSync(KIT_DIR, { recursive: true });
const manifest = path.join(KIT_DIR, 'kit-artifacts.manifest.json');
/**
 * the production key via the environment, else the dev key
 */
const useDev = !process.env.TWKB_SIGNING_KEY;

// A production-signed Kit must carry a release license-store secret: checked
// from the stamp build-core.mjs writes into dist/ (the core this bundle was
// built from), by assertKitSignable in licensing-marker.mjs.
try {
  await assertKitSignable(CORE_ROOT);
} catch (e) {
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
}

const run = (script, args) =>
  execFileSync('node', [path.join(CORE_PKG, script), ...args], { stdio: 'inherit' });

console.log(`[sign] bundle: ${bundle}`);
run('generate-manifest.mjs', [
  '--slug',
  SLUG,
  '--version',
  version,
  '--out',
  manifest,
  `${bundle}:${FILE_OS}:${ARCH}`,
]);
run('sign-artifacts.mjs', ['--manifest', manifest, ...(useDev ? ['--dev'] : [])]);
run('verify-artifacts.mjs', ['--manifest', manifest]);
console.log(
  `\n[sign] signed + verified. Sidecars: ${bundle}.tweakable-sig.json + ${bundle}.minisig`,
);
