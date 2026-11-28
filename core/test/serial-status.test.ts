// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// serial-status.ts + the license store's serial verdicts: the weekly serial
// check.
//
// Proves the core takes ONLY a signed answer for the serial it asked about and
// the nonce it sent (a fake server, a replayed or a tampered answer changes
// nothing), pins the canonical bytes the website signs, and that a "revoked"
// verdict sticks in the sealed store: a late (older) answer cannot undo it,
// merging two copies keeps it, deleting or editing one copy keeps it, and only
// a NEWER signed "valid" clears it.
//
// Signing uses a THROWAWAY keypair injected as the ring (nothing depends on the
// website's dev key).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalSerialStatusString,
  newCheckNonce,
  newInstallId,
  SERIAL_CHECK_CLOCK_SLACK_SECONDS,
  SERIAL_CHECK_INTERVAL_SECONDS,
  SERIAL_STATUS_TYPE,
  serialCheckDue,
  verifySerialStatusResponse,
  type SerialStatusAnswer,
} from '../src/serial-status.ts';
import {
  emptyLicenseStore,
  loadLicenseStore,
  makeStoreCodec,
  mergeStores,
  putInstallId,
  putSerial,
  putSerialVerdict,
  revokedSerialIds,
  saveLicenseStore,
  type StoreSource,
} from '../src/license-store.ts';
import type { SerialSigningPublicKey } from '../src/serial-token.ts';

const SID = '11111111-2222-3333-4444-555555555555';

function ephemeralRing(keyid = 'test-key'): { key: KeyObject; ring: SerialSigningPublicKey[] } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDerB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { key: privateKey, ring: [{ keyid, algorithm: 'ed25519', publicKeyDerB64 }] };
}

/**
 * What the website's serialSigner.signSerialStatus sends.
 */
function answerBody(
  key: KeyObject,
  over: Partial<SerialStatusAnswer> & { nonce: string },
): { answer: SerialStatusAnswer; sig: string } {
  const answer: SerialStatusAnswer = {
    type: SERIAL_STATUS_TYPE,
    kid: 'test-key',
    sid: SID,
    status: 'valid',
    at: 1_800_000_000,
    ...over,
  };
  const sig = cryptoSign(null, Buffer.from(canonicalSerialStatusString(answer), 'utf8'), key);
  return { answer, sig: sig.toString('base64') };
}

test('the canonical bytes are pinned (the website signs exactly this string)', () => {
  assert.equal(
    canonicalSerialStatusString({
      at: 1_800_000_000,
      status: 'revoked',
      nonce: 'ab'.repeat(16),
      sid: SID,
      kid: 'prod-4f1661d7',
      type: SERIAL_STATUS_TYPE,
    }),
    `{"type":"tweakable-serial-status/1","kid":"prod-4f1661d7","sid":"${SID}","nonce":"${'ab'.repeat(16)}","status":"revoked","at":1800000000}`,
  );
});

// Fixed vector: an answer signed by the WEBSITE's own code
// (serialStatusToken.ts + the shared dev serial signing key `dev-0e5a2bf6`).
// The same vector is pinned in the website's own tests
// (serialStatusToken.test.ts), so a drift on EITHER side fails a test.
test('interop: an answer signed by the website code verifies against the embedded ring', () => {
  const body = {
    answer: {
      type: 'tweakable-serial-status/1',
      kid: 'dev-0e5a2bf6',
      sid: SID,
      nonce: '0123456789abcdef0123456789abcdef',
      status: 'revoked',
      at: 1792800000,
    },
    sig: '4Iba1M75U3uCFD4w9Ogk3CUKVHO7u7EJkqSIA2/O2mzIGg7sooGgA0cw95oEi8RKcGXjeaS0HSgg6R7kxcQnBg==',
  };
  assert.deepEqual(
    verifySerialStatusResponse(body, { sid: SID, nonce: '0123456789abcdef0123456789abcdef' }),
    { ok: true, status: 'revoked', at: 1792800000 },
  );
});

test('a signed answer for this serial + this nonce is taken (valid and revoked)', () => {
  const { key, ring } = ephemeralRing();
  const nonce = newCheckNonce();
  for (const status of ['valid', 'revoked'] as const) {
    const r = verifySerialStatusResponse(
      answerBody(key, { nonce, status }),
      { sid: SID, nonce },
      ring,
    );
    assert.deepEqual(r, { ok: true, status, at: 1_800_000_000 });
  }
});

test('a replayed answer (another nonce) or one for another serial is refused', () => {
  const { key, ring } = ephemeralRing();
  const body = answerBody(key, { nonce: newCheckNonce(), status: 'valid' });
  assert.deepEqual(verifySerialStatusResponse(body, { sid: SID, nonce: newCheckNonce() }, ring), {
    ok: false,
    reason: 'wrong-nonce',
  });
  assert.deepEqual(
    verifySerialStatusResponse(
      body,
      { sid: '99999999-2222-3333-4444-555555555555', nonce: body.answer.nonce },
      ring,
    ),
    { ok: false, reason: 'wrong-serial' },
  );
});

test('a forged answer is refused: unsigned, another key, a field changed after signing', () => {
  const { key, ring } = ephemeralRing();
  const other = ephemeralRing();
  const nonce = newCheckNonce();
  const expect = { sid: SID, nonce };

  // Signed by a key the ring does not hold (same keyid, different key = a fake
  // server's own key).
  assert.deepEqual(
    verifySerialStatusResponse(answerBody(other.key, { nonce, status: 'revoked' }), expect, ring),
    { ok: false, reason: 'signature-invalid' },
  );
  // A real "valid" answer turned into "revoked" (or its time moved) after
  // signing.
  const real = answerBody(key, { nonce, status: 'valid' });
  for (const answer of [
    { ...real.answer, status: 'revoked' as const },
    { ...real.answer, at: real.answer.at + 1 },
  ]) {
    assert.deepEqual(verifySerialStatusResponse({ answer, sig: real.sig }, expect, ring), {
      ok: false,
      reason: 'signature-invalid',
    });
  }
  // No / empty / truncated signature.
  for (const sig of ['', 'AAAA', real.sig.slice(0, 40)]) {
    assert.equal(
      verifySerialStatusResponse({ answer: real.answer, sig }, expect, ring).ok,
      false,
      `sig "${sig.slice(0, 8)}" refused`,
    );
  }
  // An unknown key id.
  assert.deepEqual(
    verifySerialStatusResponse(answerBody(key, { nonce, kid: 'nope' }), expect, ring),
    { ok: false, reason: 'unknown-keyid' },
  );
  // The answer of another protocol (a serial payload's shape, another type
  // tag).
  assert.deepEqual(
    verifySerialStatusResponse(
      answerBody(key, { nonce, type: 'tweakable-serial-status/2' }),
      expect,
      ring,
    ),
    { ok: false, reason: 'wrong-type' },
  );
});

test('malformed bodies are refused, never a throw', () => {
  const { ring } = ephemeralRing();
  const expect = { sid: SID, nonce: newCheckNonce() };
  for (const body of [
    null,
    'revoked',
    42,
    {},
    { answer: {} },
    { answer: { status: 'revoked' }, sig: 'x' },
    {
      answer: {
        type: SERIAL_STATUS_TYPE,
        kid: 'k',
        sid: SID,
        nonce: expect.nonce,
        status: 'gone',
        at: 1,
      },
      sig: 'x',
    },
    {
      answer: {
        type: SERIAL_STATUS_TYPE,
        kid: 'k',
        sid: SID,
        nonce: expect.nonce,
        status: 'revoked',
        at: 1.5,
      },
      sig: 'x',
    },
  ]) {
    assert.deepEqual(verifySerialStatusResponse(body, expect, ring), {
      ok: false,
      reason: 'malformed',
    });
  }
});

test('nonce and installation id: 32 lowercase hex, fresh each time', () => {
  const a = newCheckNonce();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, newCheckNonce());
  assert.match(newInstallId(), /^[0-9a-f]{32}$/);
});

test('a serial is due when never checked, after a week, or when the clock was set back', () => {
  const t = 1_800_000_000;
  assert.equal(serialCheckDue(undefined, t), true);
  assert.equal(serialCheckDue(t, t + 60), false);
  assert.equal(serialCheckDue(t, t + SERIAL_CHECK_INTERVAL_SECONDS - 1), false);
  assert.equal(serialCheckDue(t, t + SERIAL_CHECK_INTERVAL_SECONDS), true);
  // A small skew back is not "set back"; well before the last check is.
  assert.equal(serialCheckDue(t, t - 60), false);
  assert.equal(serialCheckDue(t, t - SERIAL_CHECK_CLOCK_SLACK_SECONDS - 1), true);
});

//==========================================
// The verdicts in the license store.
//==========================================

test('a revoked verdict sticks: an older answer cannot undo it, a newer signed valid does', () => {
  let store = putSerial(emptyLicenseStore(), SID, 'twkb6token', 100);
  store = putSerialVerdict(store, SID, { status: 'revoked', at: 2000, checkedAt: 2000 });
  assert.ok(revokedSerialIds(store).has(SID));

  // A late answer (website time BEFORE the revocation) only moves the check
  // time.
  const late = putSerialVerdict(store, SID, { status: 'valid', at: 1500, checkedAt: 2100 });
  assert.ok(revokedSerialIds(late).has(SID), 'still revoked');
  assert.equal(late.serialVerdicts![SID].checkedAt, 2100);

  // A newer signed valid (an admin's undo) clears it.
  const undone = putSerialVerdict(store, SID, { status: 'valid', at: 3000, checkedAt: 3000 });
  assert.ok(!revokedSerialIds(undone).has(SID));
});

test('merging copies: the later website time wins, revoked on a tie; the first installation id', () => {
  const a = putInstallId(
    putSerialVerdict(emptyLicenseStore(), SID, { status: 'revoked', at: 2000, checkedAt: 2000 }),
    'a'.repeat(32),
  );
  const b = putInstallId(
    putSerialVerdict(emptyLicenseStore(), SID, { status: 'valid', at: 1000, checkedAt: 2500 }),
    'b'.repeat(32),
  );
  for (const order of [
    [a, b],
    [b, a],
  ]) {
    assert.equal(mergeStores(order).serialVerdicts![SID].status, 'revoked');
  }
  assert.equal(mergeStores([a, b]).installId, 'a'.repeat(32));

  const tieValid = putSerialVerdict(emptyLicenseStore(), SID, {
    status: 'valid',
    at: 2000,
    checkedAt: 2000,
  });
  assert.equal(mergeStores([tieValid, a]).serialVerdicts![SID].status, 'revoked');
  assert.equal(mergeStores([a, tieValid]).serialVerdicts![SID].status, 'revoked');
});

test('the installation id is given once and kept', () => {
  const one = putInstallId(emptyLicenseStore(), 'c'.repeat(32));
  assert.equal(putInstallId(one, 'd'.repeat(32)), one, 'unchanged store returned');
  assert.equal(one.installId, 'c'.repeat(32));
});

test('sealed in both copies: deleting or editing one copy keeps the revocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'serial-verdict-'));
  try {
    const codec = makeStoreCodec({ secret: 'test-secret' });
    const sources: StoreSource[] = [
      { path: join(dir, 'licenses.json'), codec },
      { path: join(dir, 'shadow.json'), codec },
    ];
    let store = putSerial(emptyLicenseStore(), SID, 'twkb6token', 100);
    store = putInstallId(store, 'e'.repeat(32));
    store = putSerialVerdict(store, SID, { status: 'revoked', at: 2000, checkedAt: 2000 });
    assert.ok(saveLicenseStore(sources, store));

    // Round trip.
    const loaded = loadLicenseStore(sources);
    assert.deepEqual(loaded.store.serialVerdicts, store.serialVerdicts);
    assert.equal(loaded.store.installId, 'e'.repeat(32));

    // Delete one copy: the other still says revoked.
    unlinkSync(sources[0].path);
    assert.ok(revokedSerialIds(loadLicenseStore(sources).store).has(SID));
    assert.ok(saveLicenseStore(sources, store));

    // Edit one copy by hand (the verdict turned "valid"): its seal breaks, it
    // is ignored.
    const env = JSON.parse(readFileSync(sources[1].path, 'utf8')) as { data: string };
    writeFileSync(
      sources[1].path,
      JSON.stringify({ ...env, data: env.data.replace('"revoked"', '"valid"') }),
    );
    const edited = loadLicenseStore(sources);
    assert.equal(edited.tampered, true);
    assert.ok(revokedSerialIds(edited.store).has(SID), 'the authentic copy still says revoked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hand-mangled verdict or installation id is dropped on read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'serial-verdict-'));
  try {
    const codec = makeStoreCodec({ secret: 'test-secret' });
    const src: StoreSource = { path: join(dir, 'licenses.json'), codec };
    // Sealed with the right secret but odd shapes inside (as a buggy writer
    // could leave them).
    const odd = {
      serials: {},
      trials: {},
      serialVerdicts: { [SID]: { status: 'maybe', at: 1, checkedAt: 1 }, x: 'revoked' },
      installId: 'not-hex',
    };
    writeFileSync(src.path, codec.seal(odd as never));
    const loaded = loadLicenseStore([src]);
    assert.deepEqual(loaded.store.serialVerdicts, {});
    assert.equal(loaded.store.installId, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
