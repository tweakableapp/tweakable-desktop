// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// win-sign-hook.mjs - electron-builder's Windows sign hook (the Windows
// template's win.signtoolOptions.sign): Authenticode for every program and
// library INSIDE the Kit installer.
//
// electron-builder calls it once per file it would sign: the core's .exe
// (after its icon + version info are set), Electron's DLLs, the native/
// programs and libraries (sandbox helper, cage shim, toolbox, "Open with"
// launcher, the bundled node), node-pty's, the NSIS uninstaller - and last the
// installer itself, which this hook SKIPS: finalize-windows-kit.mjs signs it
// after appending the envelope trailer (an append would break a signature
// made here).
//
// With no signing setup configured (authenticode.mjs) every call is a no-op
// and the build is byte-for-byte the unsigned one. With one, only a RELEASE
// build is signed (the production kit signing key + a core built with the
// release license-store secret, licensing-marker.mjs assertKitSignable), as
// finalize-windows-kit.mjs requires for the installer. A file that already
// carries a valid signature (the official node.exe) keeps it.
//==============================================================================

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import {
  authenticodeConfig,
  describeConfig,
  hasValidSignature,
  signFile,
} from './authenticode.mjs';
import { kitBundleName, readKitIdentity } from './kit-identity.mjs';
import { assertKitSignable } from './licensing-marker.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The core folder: core/ in the Kit repo.
 */
const CORE_ROOT = path.resolve(HERE, '..', '..');

/**
 * True when `file` is the Kit installer electron-builder just produced
 * (`<releaseDir>/<slug>-<version>-win-<arch>.exe`) - signed later by
 * finalize-windows-kit.mjs, never here. The uninstaller electron-builder
 * builds beside it (`...__uninstaller.exe`) is not the installer.
 */
export function isKitInstaller(file, { releaseDir, slug, version }) {
  if (path.resolve(path.dirname(file)) !== path.resolve(releaseDir)) return false;
  const name = path.basename(file);
  return ['x64', 'arm64'].some((arch) => name === kitBundleName(slug, version, 'win', arch, 'exe'));
}

/**
 * The release check, made once per build (the first file to sign).
 */
let releaseChecked = null;

async function assertReleaseBuild() {
  releaseChecked ??= assertKitSignable(CORE_ROOT).then((keyid) => {
    if (!keyid?.startsWith('prod-')) {
      throw new Error(
        'refusing to Authenticode-sign a DEV build: a real code signature is for a release.\n' +
          'Build with TWKB_SIGNING_KEY = the production kit signing key, or unset the signing env.',
      );
    }
  });
  return releaseChecked;
}

/**
 * The hook electron-builder calls (`configuration.path` = the file to sign).
 */
export default async function sign(configuration) {
  const file = configuration.path;
  const config = authenticodeConfig();
  if (!config) return;

  const { slug } = readKitIdentity(CORE_ROOT);
  const { version } = JSON.parse(fs.readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8'));
  const releaseDir = path.join(CORE_ROOT, 'release');
  if (isKitInstaller(file, { releaseDir, slug, version })) {
    console.log(`[win-sign] ${path.basename(file)}: left for finalize (after the trailer)`);
    return;
  }

  await assertReleaseBuild();
  const shown = path.relative(releaseDir, file);
  if (hasValidSignature(config, file)) {
    console.log(`[win-sign] ${shown}: already signed, kept`);
    return;
  }
  console.log(`[win-sign] ${shown}: signing (${describeConfig(config)})`);
  signFile(config, file);
}
