// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// serial-token.ts unit tests: the on-device serial (license) VERIFIER.
//
// Proves the Core verifies exactly what the website mints - same twkb6 wire
// format, same lowercase base32, same canonical payload bytes, same Ed25519
// against an embedded ring - and that it is FAIL-CLOSED against every tamper:
// wrong key, unknown keyid, flipped payload byte, garbage base32, wrong shape,
// not-our-format.
//
// Signing here uses a THROWAWAY keypair injected as the ring, so nothing
// depends on the website's gitignored dev private key. One case pins the real
// embedded ring's key id so a byte-for-byte drift from the website is caught.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEV_SERIAL_SIGNING_KEY, findDevKey } from '../tools/kit-packaging/dev-keys.mjs';
import {
  buildSerialToken,
  canonicalSerialPayloadString,
  findSerialSigningPublicKey,
  fromBase32,
  parseSerialToken,
  SERIAL_SIGNING_KEY_RING,
  SERIAL_TOKEN_TAG,
  toBase32,
  verifySerial,
  type SerialPayload,
  type SerialSigningPublicKey,
} from '../src/serial-token.ts';

/**
 * Helpers: an ephemeral ed25519 key + a ring holding it, and a token minter
 * that mirrors exactly what the website's serialSigner does (sign the canonical
 * payload bytes, then twkb6 + base32(payload || sig)).
 */
function ephemeralKey(keyid: string): {
  key: KeyObject;
  ring: SerialSigningPublicKey[];
  keyid: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDerB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { key: privateKey, keyid, ring: [{ keyid, algorithm: 'ed25519', publicKeyDerB64 }] };
}

function mintToken(privateKey: KeyObject, payload: SerialPayload): string {
  const payloadBytes = Buffer.from(canonicalSerialPayloadString(payload), 'utf-8');
  const signature = cryptoSign(null, payloadBytes, privateKey);
  return buildSerialToken(payloadBytes, signature);
}

function samplePayload(over: Partial<SerialPayload> = {}): SerialPayload {
  return {
    kid: 'test-key',
    sid: '11111111-2222-3333-4444-555555555555',
    name: 'Test Licensee',
    ed: 'pro',
    iat: 1_758_000_000,
    updatesUntil: '2027-10-20',
    ...over,
  };
}

//==========================================
// Happy path: a website-shaped serial verifies + returns the payload verbatim.
//==========================================
test('verifySerial: a validly signed serial verifies and returns its payload', () => {
  const k = ephemeralKey('test-key');
  const payload = samplePayload({ kid: k.keyid });
  const token = mintToken(k.key, payload);

  const result = verifySerial(token, k.ring);
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.payload);
  assert.deepEqual(result.ok && result.payload, payload);
  assert.equal(result.ok && result.payload.name, 'Test Licensee');
});

test('verifySerial: a payload missing the name field is malformed (wrong shape)', () => {
  const k = ephemeralKey('test-key');
  // Hand-build a payload with no `name` - it must be refused as malformed.
  const noName = Buffer.from(
    JSON.stringify({
      kid: k.keyid,
      sid: '11111111-2222-3333-4444-555555555555',
      ed: 'pro',
      iat: 1_758_000_000,
      updatesUntil: '2027-10-20',
    }),
    'utf-8',
  );
  const signature = cryptoSign(null, noName, k.key);
  const token = buildSerialToken(noName, signature);

  const result = verifySerial(token, k.ring);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'malformed');
});

test('verifySerial: an empty name still VERIFIES here (nameless refusal is the gate/enterSerial job)', () => {
  const k = ephemeralKey('test-key');
  const token = mintToken(k.key, samplePayload({ kid: k.keyid, name: '' }));
  const result = verifySerial(token, k.ring);
  // The signature is valid; verifySerial checks only the signature + shape, not
  // name policy.
  assert.ok(result.ok);
  assert.equal(result.ok && result.payload.name, '');
});

test('verifySerial: an old per-item twkb5-shaped payload is malformed (twkb6 replaces it)', () => {
  const k = ephemeralKey('test-key');
  const v5 = Buffer.from(
    JSON.stringify({
      kid: k.keyid,
      sid: '11111111-2222-3333-4444-555555555555',
      name: 'Old Buyer',
      grants: [{ itemType: 'app', itemId: 'a', itemSlug: 'my-app', major: 2 }],
      ed: 'full',
      seats: 1,
      iat: 1_758_000_000,
      exp: null,
    }),
    'utf-8',
  );
  const token = buildSerialToken(v5, cryptoSign(null, v5, k.key));
  const result = verifySerial(token, k.ring);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'malformed');
});

test('verifySerial: a malformed updatesUntil or another edition is malformed', () => {
  const k = ephemeralKey('test-key');
  for (const bad of [
    samplePayload({ kid: k.keyid, updatesUntil: '2027-13-01' }),
    samplePayload({ kid: k.keyid, updatesUntil: '20271020' }),
    samplePayload({ kid: k.keyid, ed: 'full' }),
  ]) {
    const result = verifySerial(mintToken(k.key, bad), k.ring);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.reason, 'malformed');
  }
});

//==========================================
// Fail-closed: every tamper is refused with a stable reason, never a throw.
//==========================================
test('verifySerial: a signature made by a DIFFERENT key is refused', () => {
  const signer = ephemeralKey('test-key');
  const attacker = ephemeralKey('test-key'); // same keyid, different key material
  const token = mintToken(signer.key, samplePayload({ kid: 'test-key' }));

  const result = verifySerial(token, attacker.ring);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'signature-invalid');
});

test('verifySerial: an unknown keyid (not in the ring) is refused', () => {
  const k = ephemeralKey('test-key');
  const token = mintToken(k.key, samplePayload({ kid: 'some-other-kid' }));

  const result = verifySerial(token, k.ring);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'unknown-keyid');
});

test('verifySerial: a flipped payload byte breaks the signature', () => {
  const k = ephemeralKey('test-key');
  const token = mintToken(k.key, samplePayload({ kid: k.keyid }));

  // Corrupt one character in the base32 body (still valid base32, wrong bytes).
  const body = token.slice(SERIAL_TOKEN_TAG.length);
  const flipChar = body[0] === 'a' ? 'b' : 'a';
  const tampered = SERIAL_TOKEN_TAG + flipChar + body.slice(1);

  const result = verifySerial(tampered, k.ring);
  assert.equal(result.ok, false);
  // Either the JSON does not parse (malformed) or the signature does not match.
  assert.ok(!result.ok && (result.reason === 'signature-invalid' || result.reason === 'malformed'));
});

test('verifySerial: a token not starting with the tag is malformed', () => {
  const result = verifySerial('nope-not-a-serial', SERIAL_SIGNING_KEY_RING);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'malformed');
});

test('verifySerial: an empty body after the tag is malformed', () => {
  const result = verifySerial(SERIAL_TOKEN_TAG, SERIAL_SIGNING_KEY_RING);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'malformed');
});

test('verifySerial: non-base32 characters in the body are malformed', () => {
  // `0`, `1`, `8`, `9` are outside the a-z2-7 alphabet.
  const result = verifySerial(`${SERIAL_TOKEN_TAG}0189!!`, SERIAL_SIGNING_KEY_RING);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'malformed');
});

test('verifySerial: valid JSON but wrong payload shape is malformed', () => {
  const k = ephemeralKey('test-key');
  // Hand-build a token whose "payload" is JSON but not a SerialPayload.
  const bogus = Buffer.from(JSON.stringify({ hello: 'world' }), 'utf-8');
  const signature = cryptoSign(null, bogus, k.key);
  const token = buildSerialToken(bogus, signature);

  const result = verifySerial(token, k.ring);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'malformed');
});

test('verifySerial: leading/trailing whitespace is tolerated (paste-safe)', () => {
  const k = ephemeralKey('test-key');
  const token = mintToken(k.key, samplePayload({ kid: k.keyid }));
  const result = verifySerial(`  \n${token}\t `, k.ring);
  assert.ok(result.ok);
});

//==========================================
// The embedded ring + format constants: pin them so a website drift is caught.
//==========================================
test('the embedded ring carries the shared dev serial-signing key', () => {
  assert.equal(SERIAL_TOKEN_TAG, 'twkb6');
  const found = findSerialSigningPublicKey('dev-0e5a2bf6');
  assert.ok(found, 'the dev serial-signing key must be embedded (mirrors the website ring)');
  assert.equal(found.algorithm, 'ed25519');
  assert.equal(findSerialSigningPublicKey('nope'), null);
});

//==========================================
// The primitives: base32 + canonical serialization round-trip / stability.
//==========================================
test('toBase32/fromBase32 round-trips arbitrary bytes', () => {
  for (const len of [0, 1, 2, 5, 7, 32, 33, 64, 97]) {
    const bytes = Buffer.alloc(len);
    for (let i = 0; i < len; i++) bytes[i] = (i * 37 + 11) & 0xff;
    assert.deepEqual(fromBase32(toBase32(bytes)), bytes, `round-trip failed at len ${len}`);
  }
});

test('canonicalSerialPayloadString is stable regardless of key insertion order', () => {
  const a: SerialPayload = samplePayload();
  // Rebuild with the object keys in a different order.
  const b: SerialPayload = {
    updatesUntil: a.updatesUntil,
    iat: a.iat,
    ed: a.ed,
    name: a.name,
    sid: a.sid,
    kid: a.kid,
  };
  assert.equal(canonicalSerialPayloadString(a), canonicalSerialPayloadString(b));
});

test('parseSerialToken returns null for a non-token and framing garbage', () => {
  assert.equal(parseSerialToken('hello'), null);
  assert.equal(parseSerialToken(`${SERIAL_TOKEN_TAG}aa`), null); // too short to hold a 64-byte sig
});

// REAL interop: mint a serial with the website's actual dev PRIVATE key and
// verify it against the Core's EMBEDDED (default) ring. This is the strongest
// proof the mirror is byte-exact - it fails if the format, canonicalization,
// base32 or the embedded public key ever drift from the website. Gated on the
// gitignored dev key (found like the packaging tools find it:
// $TWEAKABLE_SERIAL_SIGNING_KEY, else the core's .dev-keys/), so CI is not
// weakened by its absence.
test('interop: a serial minted with the dev serial signing key verifies against the embedded ring', (t) => {
  const devKeyPath = findDevKey(
    path.resolve(import.meta.dirname, '..'),
    DEV_SERIAL_SIGNING_KEY,
  ).file;
  if (!devKeyPath) {
    t.skip('dev serial signing key not present (expected in CI)');
    return;
  }
  const dev = JSON.parse(readFileSync(devKeyPath, 'utf-8')) as {
    keyid: string;
    algorithm: string;
    privateKeyDerB64: string;
  };
  const privateKey = createPrivateKey({
    key: Buffer.from(dev.privateKeyDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const payload = samplePayload({ kid: dev.keyid });
  const token = mintToken(privateKey, payload);

  // No custom ring -> uses SERIAL_SIGNING_KEY_RING, the embedded production/dev
  // ring.
  const result = verifySerial(token);
  assert.ok(result.ok, 'website-minted serial must verify against the Core embedded ring');
  assert.equal(result.payload.kid, dev.keyid);
  assert.equal(result.payload.updatesUntil, '2027-10-20');
});

// Fixed vector: a serial minted by the WEBSITE's own code (its serialToken.ts
// canonical payload + base32, signed with the shared dev key `dev-0e5a2bf6`).
// The same vector is pinned in the website's own tests (serialToken.test.ts),
// so a drift on EITHER side fails a test. Needs no private key (verification
// only).
test('interop: a fixed serial minted by the website code verifies against the embedded ring', () => {
  const vector =
    'twkb6pmrgw2leei5cezdfoywtazjvmezgezrweiwce43jmqrduirygzqtizrthbtc2ntggvqs2nbwgvqs2yrxmjrc2nbsgvstqnzwg4zwkyrueiwce3tbnvsseorcifsgcicmn53gk3dbmnsselbcmvsceorcobzg6irmejuwc5bchiytoojsgq2tinbqgawce5lqmrqxizltkvxhi2lmei5cemrqgi3s2mjqfuzdait5heolnrgegi3v2jbrz57czyvyjqwiicdbrroia3orrwtjkz3qfxoietclubyimaehhmooermp7o3eq6apawwddw46f7y6k5ru5riasby';
  const result = verifySerial(vector);
  assert.ok(result.ok, 'the website-minted vector must verify on the Core');
  assert.deepEqual(result.payload, {
    kid: 'dev-0e5a2bf6',
    sid: '86a4f38f-6f5a-465a-b7bb-425e87673eb4',
    name: 'Ada Lovelace',
    ed: 'pro',
    iat: 1792454400,
    updatesUntil: '2027-10-20',
  });
});
