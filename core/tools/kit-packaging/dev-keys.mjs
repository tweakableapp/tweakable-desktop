// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// dev-keys.mjs - where the builder tools find the DEV signing keys: one lookup
// for all of them.
//
// Two keys, never shipped (each `.dev-keys/` folder is gitignored):
//   - the dev KIT signing key, `kit-signing.json`: signs dev Kits, Apps and
//     licensing markers (core-packaging/sign-artifacts.mjs --dev,
//     licensing-marker.mjs);
//   - the dev SERIAL signing key, `serial-signing.json`: mints dev Tweakable
//     Pro serials (tools/mint-dev-serial.mjs).
// Each key's public half sits in the core's trusted rings, which a release
// build drops (build-core.mjs).
//
// An explicit path (a tool's `--key`, else the key's environment variable:
// TWEAKABLE_DEV_KIT_SIGNING_KEY / TWEAKABLE_SERIAL_SIGNING_KEY) is the ONLY
// place tried: a mistyped path fails rather than silently signing with another
// key. Otherwise the key is looked for in the core's own `.dev-keys/`. A
// development setup that keeps the keys elsewhere points the environment
// variables at them.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

export const DEV_KIT_SIGNING_KEY = {
  file: 'kit-signing.json',
  env: 'TWEAKABLE_DEV_KIT_SIGNING_KEY',
};
export const DEV_SERIAL_SIGNING_KEY = {
  file: 'serial-signing.json',
  env: 'TWEAKABLE_SERIAL_SIGNING_KEY',
};

/**
 * Where `key` (DEV_KIT_SIGNING_KEY / DEV_SERIAL_SIGNING_KEY) is looked for: the
 * explicit path, else the core's.
 */
export function devKeyCandidates(coreRoot, key, explicitPath = '') {
  const explicit = explicitPath || process.env[key.env] || '';
  if (explicit) return [path.resolve(explicit)];
  return [path.join(coreRoot, '.dev-keys', key.file)];
}

/**
 * The first existing key file (`file`, null when none) and every place tried
 * (`tried`).
 */
export function findDevKey(coreRoot, key, explicitPath = '') {
  const tried = devKeyCandidates(coreRoot, key, explicitPath);
  return { file: tried.find((p) => fs.existsSync(p)) ?? null, tried };
}
