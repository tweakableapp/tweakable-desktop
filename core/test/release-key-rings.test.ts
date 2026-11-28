// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: a RELEASE build trusts no `dev-*` key. The dev private keys sit
// on every dev machine, so a shipped core that still trusted them would accept
// any serial or marker a dev key signed. build-core.mjs bakes
// `__KIT_TRUST_DEV_KEYS__` = !release into both ring files; this compiles them
// the same way (esbuild + the define) and reads the resulting rings.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import esbuild from 'esbuild';

const CORE_ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

/**
 * The keyids of `ringName` exported by src/<file>, compiled with
 * __KIT_TRUST_DEV_KEYS__ = trustDev.
 */
function ringKeyids(file: string, ringName: string, trustDev: boolean): string[] {
  // Bundled so the module's own relative imports come along (node: built-ins
  // stay external).
  const built = esbuild.buildSync({
    entryPoints: [path.join(CORE_ROOT, 'src', file)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    define: { __KIT_TRUST_DEV_KEYS__: JSON.stringify(trustDev) },
  });
  const code = built.outputFiles[0].text;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-rings-'));
  try {
    const out = path.join(dir, `${path.basename(file, '.ts')}.cjs`);
    fs.writeFileSync(out, code);
    const ring = require(out)[ringName] as { keyid: string }[];
    return ring.map((key) => key.keyid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const RINGS: [string, string][] = [
  ['serial-token.ts', 'SERIAL_SIGNING_KEY_RING'],
  ['signing-manifest.ts', 'KIT_SIGNING_KEY_RING'],
];

test('a dev build keeps the dev keys in both rings', () => {
  for (const [file, ring] of RINGS) {
    const keyids = ringKeyids(file, ring, true);
    assert.ok(
      keyids.some((k) => k.startsWith('dev-')),
      `${ring}: dev key kept (${keyids.join(', ')})`,
    );
  }
});

test('a release build drops every dev key from both rings', () => {
  for (const [file, ring] of RINGS) {
    const keyids = ringKeyids(file, ring, false);
    assert.deepEqual(
      keyids.filter((k) => k.startsWith('dev-')),
      [],
      `${ring}: no dev key (${keyids.join(', ')})`,
    );
  }
  // Both rings keep their production key: a released core must still verify
  // what we sign and sell.
  assert.ok(
    ringKeyids('signing-manifest.ts', 'KIT_SIGNING_KEY_RING', false).includes('prod-9832e1ee'),
  );
  assert.ok(
    ringKeyids('serial-token.ts', 'SERIAL_SIGNING_KEY_RING', false).includes('prod-4f1661d7'),
  );
});

test('build-core.mjs bakes the flag from the release mode', () => {
  const build = fs.readFileSync(path.join(CORE_ROOT, 'build-core.mjs'), 'utf8');
  assert.match(build, /__KIT_TRUST_DEV_KEYS__: JSON\.stringify\(!licenseStore\.release\)/);
});
