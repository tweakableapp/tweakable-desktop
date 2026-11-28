// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// tools/kit-packaging/licensing-marker.mjs unit tests: the LOCAL-BUILD
// licensing marker.
// Pins its canonical string byte-for-byte to the core's
// (src/signing-manifest.ts), and proves a dev-signed block verifies through the
// SAME reader the gate uses (installed-licensing.ts) - with a ring that trusts
// the key, and as INVALID with one that does not.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertKitSignable,
  assertReleaseLicenseStore,
  canonicalLicensingMarkerString as toolCanonical,
  localBuildLicensing,
} from '../tools/kit-packaging/licensing-marker.mjs';
import {
  buildLicensingMarkerManifest,
  canonicalLicensingMarkerString,
  type KitSigningPublicKey,
} from '../src/signing-manifest.ts';
import { verifyLicensingBlock } from '../src/installed-licensing.ts';

const FIELDS = {
  itemType: 'kit' as const,
  slug: 'tweakable-desktop',
  kitSlug: '',
  version: '2.0.21',
  paid: true,
  proSince: '2026-11-15',
};

test('the tool canonical string is byte-identical to the core one', () => {
  assert.equal(
    toolCanonical(FIELDS),
    canonicalLicensingMarkerString(buildLicensingMarkerManifest(FIELDS)),
  );
  const app = {
    ...FIELDS,
    itemType: 'app' as const,
    slug: 'notes',
    kitSlug: 'k',
    paid: false,
    proSince: undefined,
  };
  assert.equal(
    toolCanonical(app),
    canonicalLicensingMarkerString(buildLicensingMarkerManifest(app)),
  );
  // A free marker's bytes carry no proSince key at all (the core's canonical
  // form for a free marker).
  assert.equal(toolCanonical(app).includes('proSince'), false);
});

/**
 * A throwaway "dev" key written where the helper looks first
 * ($TWEAKABLE_DEV_KIT_SIGNING_KEY).
 */
function withTempKey(): { ring: KitSigningPublicKey[]; restore: () => void } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-devkey-'));
  const file = path.join(dir, 'kit-signing.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      keyid: 'test-dev',
      privateKeyDerB64: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    }),
  );
  const prev = process.env.TWEAKABLE_DEV_KIT_SIGNING_KEY;
  process.env.TWEAKABLE_DEV_KIT_SIGNING_KEY = file;
  const ring: KitSigningPublicKey[] = [
    {
      keyid: 'test-dev',
      algorithm: 'ed25519',
      publicKeyDerB64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    },
  ];
  return {
    ring,
    restore: () => {
      if (prev === undefined) delete process.env.TWEAKABLE_DEV_KIT_SIGNING_KEY;
      else process.env.TWEAKABLE_DEV_KIT_SIGNING_KEY = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a dev-signed FREE block verifies through the gate reader (valid, free)', async () => {
  const { ring, restore } = withTempKey();
  try {
    const block = await localBuildLicensing({
      coreRoot: os.tmpdir(),
      itemType: 'kit',
      slug: FIELDS.slug,
      kitSlug: '',
      version: FIELDS.version,
      paidLicensing: null,
      log: () => {},
    });
    const status = verifyLicensingBlock(
      'kit',
      { slug: FIELDS.slug, kitSlug: '', version: FIELDS.version },
      block,
      { slug: FIELDS.slug, kitSlug: '', major: 2 },
      ring,
    );
    assert.equal(status.state, 'valid');
    assert.equal(status.state === 'valid' && status.paid, false);
    // A core whose ring does not trust that key reads it as INVALID (-> treated
    // paid), never as free.
    assert.equal(
      verifyLicensingBlock(
        'kit',
        { slug: FIELDS.slug, kitSlug: '', version: FIELDS.version },
        block,
        { slug: FIELDS.slug, kitSlug: '', major: 2 },
        [],
      ).state,
      'invalid',
    );
  } finally {
    restore();
  }
});

test('a dev-signed PAID app block binds the target Kit and its proSince', async () => {
  const { ring, restore } = withTempKey();
  try {
    const block = await localBuildLicensing({
      coreRoot: os.tmpdir(),
      itemType: 'app',
      slug: 'notes',
      kitSlug: 'tweakable-desktop',
      version: '3.0.0',
      paidLicensing: { paid: true, proSince: '2026-11-15' },
      log: () => {},
    });
    const id = { slug: 'notes', kitSlug: 'tweakable-desktop', version: '3.0.0' };
    const ok = verifyLicensingBlock('app', id, block, { ...id, major: 3 }, ring);
    assert.deepEqual(ok, { state: 'valid', paid: true, proSince: '2026-11-15', keyid: 'test-dev' });
    const other = verifyLicensingBlock('app', id, block, { ...id, kitSlug: 'x', major: 3 }, ring);
    assert.equal(other.state, 'invalid');
    // An edited proSince (an earlier day, to fit an older Pro window) breaks
    // the signature.
    const edited = { ...(block as object), proSince: '2026-01-01' };
    assert.equal(
      verifyLicensingBlock('app', id, edited, { ...id, major: 3 }, ring).state,
      'invalid',
    );
  } finally {
    restore();
  }
});

test('a PAID build without a valid proSince is refused at build time', async () => {
  const { restore } = withTempKey();
  try {
    for (const proSince of [undefined, '2026-1-5', 'today']) {
      await assert.rejects(
        localBuildLicensing({
          coreRoot: os.tmpdir(),
          itemType: 'app',
          slug: 'notes',
          kitSlug: 'k',
          version: '1.0.0',
          paidLicensing: { paid: true, proSince },
          log: () => {},
        }),
        /needs the day its major first shipped/,
      );
    }
  } finally {
    restore();
  }
});

// --- The release license-store gate ---

/**
 * A fake built core: dist/license-store-mode (when `mode`) + a
 * dist/signing-manifest.js ring that trusts a fresh `prod-test` key, set as
 * TWKB_SIGNING_KEY for the test.
 */
function fakeProductionBuild(mode: string | null) {
  const coreRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-store-gate-'));
  const dist = path.join(coreRoot, 'dist');
  fs.mkdirSync(dist);
  if (mode !== null) fs.writeFileSync(path.join(dist, 'license-store-mode'), `${mode}\n`);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyDerB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  fs.writeFileSync(
    path.join(dist, 'signing-manifest.js'),
    `export const KIT_SIGNING_KEY_RING = [{ keyid: 'prod-test', publicKeyDerB64: '${publicKeyDerB64}' }];\n`,
  );
  const prev = process.env.TWKB_SIGNING_KEY;
  process.env.TWKB_SIGNING_KEY = privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64');
  return {
    coreRoot,
    restore: () => {
      if (prev === undefined) delete process.env.TWKB_SIGNING_KEY;
      else process.env.TWKB_SIGNING_KEY = prev;
      fs.rmSync(coreRoot, { recursive: true, force: true });
    },
  };
}

const KIT_BUILD = {
  itemType: 'kit' as const,
  slug: 'tweakable-desktop',
  kitSlug: '',
  version: '1.0.0',
  paidLicensing: null,
  log: () => {},
};

test('a production key refuses a core built with the dev license-store secret (Kit build + Kit signers)', async () => {
  for (const mode of ['dev', null]) {
    const { coreRoot, restore } = fakeProductionBuild(mode);
    try {
      const why = mode ? /built with a dev license-store secret/ : /built with a unknown/;
      await assert.rejects(localBuildLicensing({ ...KIT_BUILD, coreRoot }), why);
      await assert.rejects(assertKitSignable(coreRoot), why);
      // An App carries no core (no license store): its production marker is
      // still signed.
      const app = await localBuildLicensing({
        ...KIT_BUILD,
        coreRoot,
        itemType: 'app',
        slug: 'notes',
        kitSlug: 'tweakable-desktop',
      });
      assert.equal(app?.signature.keyid, 'prod-test');
    } finally {
      restore();
    }
  }
});

test('a production key signs a core built with the release license-store secret', async () => {
  const { coreRoot, restore } = fakeProductionBuild('release');
  try {
    const kit = await localBuildLicensing({ ...KIT_BUILD, coreRoot });
    assert.equal(kit?.signature.keyid, 'prod-test');
    assert.equal(await assertKitSignable(coreRoot), 'prod-test');
  } finally {
    restore();
  }
});

test('only a production keyid is gated: a dev key or no key passes over a dev store', async () => {
  const coreRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-store-gate-'));
  const prev = process.env.TWKB_SIGNING_KEY;
  try {
    fs.mkdirSync(path.join(coreRoot, 'dist'));
    fs.writeFileSync(path.join(coreRoot, 'dist', 'license-store-mode'), 'dev\n');
    assertReleaseLicenseStore(coreRoot, 'dev-0471015c');
    assert.throws(
      () => assertReleaseLicenseStore(coreRoot, 'prod-abc'),
      /production key "prod-abc"/,
    );
    delete process.env.TWKB_SIGNING_KEY;
    assert.equal(await assertKitSignable(coreRoot), null);
  } finally {
    if (prev === undefined) delete process.env.TWKB_SIGNING_KEY;
    else process.env.TWKB_SIGNING_KEY = prev;
    fs.rmSync(coreRoot, { recursive: true, force: true });
  }
});
