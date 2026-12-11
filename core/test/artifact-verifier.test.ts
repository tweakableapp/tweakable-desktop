// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// artifact-verifier.ts + signing-manifest.ts unit tests: the on-device trust
// check.
//
// Proves the CORE verifies exactly what the marketplace signs (same canonical
// bytes, same Ed25519, same embedded ring), and that it is FAIL-CLOSED against
// every kind of tamper: wrong bytes, wrong size, wrong identity, unknown key,
// garbage/missing signature, unreadable file. Includes the round-trip interop
// case that signs with the shared dev key (whose public half IS the embedded
// `dev-0471015c`) and verifies against the embedded ring - i.e. a signature the
// website would produce is accepted here.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAppInstallerManifest,
  buildKitArtifactManifest,
  canonicalAppInstallerManifestString,
  canonicalManifestString,
  canonicalSignedManifestString,
  findSigningPublicKey,
  KIT_SIGNING_KEY_RING,
  type AppInstallerManifest,
  type KitArtifactManifest,
  type KitSignature,
  type KitSigningPublicKey,
  type SignedManifest,
} from '../src/signing-manifest.ts';
import {
  sha256Hex,
  verifyCanonicalSignature,
  verifyKitArtifactBytes,
  verifyKitArtifactFile,
} from '../src/artifact-verifier.ts';

/**
 * Helpers: an ephemeral ed25519 key + a ring holding it, and a signer.
 */
function ephemeralKey(keyid: string): {
  key: KeyObject;
  ring: KitSigningPublicKey[];
  keyid: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDerB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { key: privateKey, keyid, ring: [{ keyid, algorithm: 'ed25519', publicKeyDerB64 }] };
}

function signCanonical(privateKey: KeyObject, canonical: string, keyid: string): KitSignature {
  const signature = cryptoSign(null, Buffer.from(canonical, 'utf-8'), privateKey).toString(
    'base64',
  );
  return { keyid, algorithm: 'ed25519', signature };
}

/**
 * A real payload (arbitrary bytes) + its true digest/size, so tests bind to
 * real hashing.
 */
const PAYLOAD = Buffer.from('the malleable core artifact bytes\n');
const SHA256 = sha256Hex(PAYLOAD);
const SIZE = PAYLOAD.length;

function kitManifest(over: Partial<KitArtifactManifest> = {}): KitArtifactManifest {
  return buildKitArtifactManifest({
    slug: 'desktop-electron',
    version: '2.0.0',
    os: 'linux',
    arch: 'x64',
    sha256: SHA256,
    size: SIZE,
    ...over,
  });
}

//==========================================
// 1. Canonical serialization is byte-identical to the website's contract.
//    These exact strings are what the website's canonicalManifestString
//    produces - the signer and verifier MUST agree.
//==========================================
test('canonicalManifestString matches the normative byte layout', () => {
  const s = canonicalManifestString(
    buildKitArtifactManifest({
      slug: 'my-kit',
      version: '2.1.0',
      os: 'linux',
      arch: 'x64',
      sha256: 'abc123',
      size: 42,
    }),
  );
  assert.equal(
    s,
    '{"kind":"kit-artifact","slug":"my-kit","version":"2.1.0","os":"linux","arch":"x64","sha256":"abc123","size":42}',
  );
});

//==========================================
// 2. The embedded ring is the on-device trust anchor and includes the dev key
//    whose public half matches the website's ring.
//==========================================
test('the embedded ring contains dev-0471015c with the expected public key', () => {
  const dev = findSigningPublicKey('dev-0471015c');
  assert.ok(dev, 'dev-0471015c is in the embedded ring');
  assert.equal(dev!.algorithm, 'ed25519');
  assert.equal(
    dev!.publicKeyDerB64,
    'MCowBQYDK2VwAyEAhdG0ZRRIlouT4CaVXQfybnllfwuY3IVAGqwa3CFq4rc=',
  );
});

test('findSigningPublicKey returns null for an unknown keyid', () => {
  assert.equal(findSigningPublicKey('nope'), null);
});

//==========================================
// 3. Happy path (ephemeral key + injected ring): a valid artifact verifies.
//==========================================
test('a correctly signed kit artifact verifies', () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const result = verifyKitArtifactBytes(PAYLOAD, manifest, sig, { ring });
  assert.deepEqual(result, { ok: true, keyid: 'test-kit' });
});

test('identity expectations pass when they match the manifest', () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const result = verifyKitArtifactBytes(PAYLOAD, manifest, sig, {
    ring,
    expect: { slug: 'desktop-electron', version: '2.0.0', os: 'linux', arch: 'x64' },
  });
  assert.equal(result.ok, true);
});

//==========================================
// 4. Fail-closed matrix (each tamper is refused with the right reason).
//==========================================
test('tampered bytes (sha256 mismatch) are refused', () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const tampered = Buffer.concat([PAYLOAD, Buffer.from('x')]);
  const result = verifyKitArtifactBytes(tampered, manifest, sig, { ring });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'size-mismatch');
});

test('right size but different bytes -> sha256 mismatch', () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const swapped = Buffer.from(PAYLOAD);
  swapped[0] = swapped[0] ^ 0xff; // same length, one byte flipped
  const result = verifyKitArtifactBytes(swapped, manifest, sig, { ring });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'sha256-mismatch');
});

test('a wrong-identity manifest (re-served under another os) fails signature verify', () => {
  // Sign the true manifest, then present a manifest claiming a different os
  // with the same bytes/sha256: the canonical string differs, so the signature
  // (over the original) no longer verifies.
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const trueManifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(trueManifest), keyid);
  const forged = kitManifest({ os: 'win' });
  const result = verifyKitArtifactBytes(PAYLOAD, forged, sig, { ring });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'signature-invalid');
});

test('the optional expect guard catches an identity mismatch before crypto', () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const result = verifyKitArtifactBytes(PAYLOAD, manifest, sig, {
    ring,
    expect: { version: '9.9.9' },
  });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'identity-mismatch');
});

test('an unknown keyid is refused (not in the ring)', () => {
  const { key } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), 'some-other-key');
  // Verify against a DIFFERENT ring that does not hold "some-other-key".
  const otherRing = ephemeralKey('unrelated').ring;
  const result = verifyKitArtifactBytes(PAYLOAD, manifest, sig, { ring: otherRing });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'unknown-keyid');
});

test('a signature by the wrong key is refused', () => {
  const good = ephemeralKey('test-kit');
  const evil = generateKeyPairSync('ed25519').privateKey;
  const manifest = kitManifest();
  // Signed by evil, but the ring entry "test-kit" holds good's public key.
  const sig = signCanonical(evil, canonicalManifestString(manifest), 'test-kit');
  const result = verifyKitArtifactBytes(PAYLOAD, manifest, sig, { ring: good.ring });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'signature-invalid');
});

test('a missing signature is refused', () => {
  const manifest = kitManifest();
  const result = verifyKitArtifactBytes(PAYLOAD, manifest, null);
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'missing-signature');
});

test('a non-ed25519 algorithm is refused', () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const result = verifyCanonicalSignature(
    canonicalManifestString(manifest),
    { ...sig, algorithm: 'rsa' as unknown as 'ed25519' },
    ring,
  );
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'bad-algorithm');
});

test('a garbage signature string is refused, never throws', () => {
  const { ring } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const result = verifyKitArtifactBytes(
    PAYLOAD,
    manifest,
    { keyid: 'test-kit', algorithm: 'ed25519', signature: 'not-base64-!!!' },
    { ring },
  );
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'signature-invalid');
});

//==========================================
// 5. App-payload variant round-trips too.
//==========================================
test('verifyKitArtifactFile verifies a real file and refuses a missing one', async () => {
  const { key, ring, keyid } = ephemeralKey('test-kit');
  const manifest = kitManifest();
  const sig = signCanonical(key, canonicalManifestString(manifest), keyid);
  const dir = mkdtempSync(join(tmpdir(), 'twkb-verify-'));
  const file = join(dir, 'core.bin');
  writeFileSync(file, PAYLOAD);

  const ok = await verifyKitArtifactFile(file, manifest, sig, { ring });
  assert.deepEqual(ok, { ok: true, keyid: 'test-kit' });

  const missing = await verifyKitArtifactFile(join(dir, 'nope.bin'), manifest, sig, { ring });
  assert.equal(missing.ok, false);
  assert.equal((missing as { reason: string }).reason, 'read-error');
});

/**
 * 6. INTEROP: a signature made with the shared dev key (its public half is the
 *    embedded dev-0471015c) verifies against the EMBEDDED ring - i.e. exactly a
 *    signature the website's dev pipeline would produce is accepted on-device.
 *    Skipped when the gitignored dev key is absent (prod/CI), mirroring the
 *    website's kitSigner degrade-when-no-dev-key behaviour.
 */
const DEV_KEY_PATH = fileURLToPath(new URL('../.dev-keys/kit-signing.json', import.meta.url));

test(
  'a dev-key signature verifies against the EMBEDDED ring (website<->core interop)',
  { skip: !existsSync(DEV_KEY_PATH) ? 'no dev key present' : false },
  () => {
    const raw = JSON.parse(readFileSync(DEV_KEY_PATH, 'utf-8')) as {
      keyid: string;
      privateKeyDerB64: string;
    };
    const privateKey = createPrivateKey({
      key: Buffer.from(raw.privateKeyDerB64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    const manifest = kitManifest();
    // Sign with the dev key, name its ring id, and verify with NO ring override
    // (so it uses the embedded KIT_SIGNING_KEY_RING).
    const sig = signCanonical(privateKey, canonicalManifestString(manifest), raw.keyid);
    const result = verifyKitArtifactBytes(PAYLOAD, manifest, sig);
    assert.deepEqual(result, { ok: true, keyid: 'dev-0471015c' });
    // And it is genuinely gated on the embedded ring: an empty ring rejects it.
    assert.equal(verifyKitArtifactBytes(PAYLOAD, manifest, sig, { ring: [] }).ok, false);
    assert.equal(KIT_SIGNING_KEY_RING.length >= 1, true);
  },
);

/**
 * 7. APP INSTALLERS: the second manifest kind. The website signs a listed App's
 *    per-{os,arch} installer with `app-installer` (+ kitSlug); the installed
 *    Core verifies that sidecar at App-install time (the App's install.sh, and
 *    the "With the Kit" bundle). Same canonical-bytes discipline as the Kit
 *    kind, and the two kinds are NOT interchangeable.
 */
function appManifest(over: Partial<AppInstallerManifest> = {}): AppInstallerManifest {
  return buildAppInstallerManifest({
    slug: 'reactor',
    kitSlug: 'desktop-electron',
    version: '1.0.26',
    os: 'linux',
    arch: 'x64',
    sha256: SHA256,
    size: SIZE,
    ...over,
  });
}

test('canonicalAppInstallerManifestString matches the website byte layout', () => {
  const s = canonicalAppInstallerManifestString(
    buildAppInstallerManifest({
      slug: 'my-app',
      kitSlug: 'my-kit',
      version: '1.0.26',
      os: 'linux',
      arch: 'x64',
      sha256: 'abc123',
      size: 42,
    }),
  );
  assert.equal(
    s,
    '{"kind":"app-installer","slug":"my-app","kitSlug":"my-kit","version":"1.0.26","os":"linux","arch":"x64","sha256":"abc123","size":42}',
  );
});

test('canonicalSignedManifestString dispatches by kind and refuses an unknown one', () => {
  assert.equal(
    canonicalSignedManifestString(kitManifest()),
    canonicalManifestString(kitManifest()),
  );
  assert.equal(
    canonicalSignedManifestString(appManifest()),
    canonicalAppInstallerManifestString(appManifest()),
  );
  // A stray extra field never leaks into the canonical bytes (rebuilt from
  // typed fields).
  const padded = { ...appManifest(), extra: 'x' } as unknown as SignedManifest;
  assert.equal(
    canonicalSignedManifestString(padded),
    canonicalAppInstallerManifestString(appManifest()),
  );
  const bogus = { ...kitManifest(), kind: 'something-else' } as unknown as SignedManifest;
  assert.equal(canonicalSignedManifestString(bogus), null);
});

test('a correctly signed app installer verifies (bytes + kitSlug bound)', () => {
  const { key, ring, keyid } = ephemeralKey('test-app');
  const manifest = appManifest();
  const sig = signCanonical(key, canonicalAppInstallerManifestString(manifest), keyid);
  assert.deepEqual(verifyKitArtifactBytes(PAYLOAD, manifest, sig, { ring }), {
    ok: true,
    keyid: 'test-app',
  });
  // The caller can pin the target Kit too.
  assert.equal(
    verifyKitArtifactBytes(PAYLOAD, manifest, sig, {
      ring,
      expect: { slug: 'reactor', kitSlug: 'desktop-electron', os: 'linux', arch: 'x64' },
    }).ok,
    true,
  );
  const wrongKit = verifyKitArtifactBytes(PAYLOAD, manifest, sig, {
    ring,
    expect: { kitSlug: 'other-kit' },
  });
  assert.equal(wrongKit.ok, false);
  assert.equal((wrongKit as { reason: string }).reason, 'identity-mismatch');
  // Tampered kitSlug in the sidecar -> the signature no longer matches.
  const retargeted = verifyKitArtifactBytes(PAYLOAD, appManifest({ kitSlug: 'other-kit' }), sig, {
    ring,
  });
  assert.equal(retargeted.ok, false);
  assert.equal((retargeted as { reason: string }).reason, 'signature-invalid');
});

test('the two manifest kinds are not interchangeable', () => {
  const { key, ring, keyid } = ephemeralKey('test-x');
  // A Kit-kind signature over the same identity fields does not verify an
  // app-installer manifest.
  const kitSig = signCanonical(
    key,
    canonicalManifestString(kitManifest({ slug: 'reactor', version: '1.0.26' })),
    keyid,
  );
  const asApp = verifyKitArtifactBytes(PAYLOAD, appManifest(), kitSig, { ring });
  assert.equal(asApp.ok, false);
  assert.equal((asApp as { reason: string }).reason, 'signature-invalid');
  // And an app-installer signature does not verify a Kit manifest.
  const appSig = signCanonical(key, canonicalAppInstallerManifestString(appManifest()), keyid);
  const asKit = verifyKitArtifactBytes(
    PAYLOAD,
    kitManifest({ slug: 'reactor', version: '1.0.26' }),
    appSig,
    { ring },
  );
  assert.equal(asKit.ok, false);
  assert.equal((asKit as { reason: string }).reason, 'signature-invalid');
});

test('an unknown manifest kind is refused (fail-closed), even with a valid-looking signature', () => {
  const { key, ring, keyid } = ephemeralKey('test-u');
  const bogus = { ...kitManifest(), kind: 'future-kind' } as unknown as SignedManifest;
  const sig = signCanonical(key, canonicalManifestString(kitManifest()), keyid);
  const result = verifyKitArtifactBytes(PAYLOAD, bogus, sig, { ring });
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'unknown-manifest-kind');
});

test(
  'a dev-key app-installer signature verifies against the EMBEDDED ring (website<->core interop)',
  { skip: !existsSync(DEV_KEY_PATH) ? 'no dev key present' : false },
  () => {
    const raw = JSON.parse(readFileSync(DEV_KEY_PATH, 'utf-8')) as {
      keyid: string;
      privateKeyDerB64: string;
    };
    const privateKey = createPrivateKey({
      key: Buffer.from(raw.privateKeyDerB64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    const manifest = appManifest();
    const sig = signCanonical(privateKey, canonicalAppInstallerManifestString(manifest), raw.keyid);
    assert.deepEqual(verifyKitArtifactBytes(PAYLOAD, manifest, sig), {
      ok: true,
      keyid: 'dev-0471015c',
    });
  },
);
