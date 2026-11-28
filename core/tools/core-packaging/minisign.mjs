// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// minisign.mjs - emit a minisign-compatible signature over an artifact, REUSING
// our existing Ed25519 key (the same key of record in the signing ring). This
// is the "human / third-party" verification channel that pairs with our own
// detached `.tweakable-sig.json`: anyone can verify a download with the stock
// `minisign` tool and our published public key, no bespoke tooling.
//
// Why we can reuse the key: a minisign key IS an Ed25519 key - the public half
// is just re-encoded (raw 32 bytes + an 8-byte key id) instead of SPKI DER, and
// signing is plain Ed25519. So the minisign public key we publish is derivable
// from the SAME public key already embedded in the core's ring, and the
// `.minisig` is produced with the SAME private key the marketplace signs with
// (offline / in memory for prod). Reusing one Ed25519 key across the two
// formats is safe: minisign (prehashed) signs a BLAKE2b-512 file digest, our
// own scheme signs a canonical JSON manifest - structurally disjoint message
// spaces, so a signature from one context is never valid in the other.
//
// minisign format reference: https://jedisct1.github.io/minisign/  (we
//     implement the PREHASHED variant,
// "ED", which minisign uses for large files: the signature covers
// BLAKE2b-512(file), not the raw bytes.)
//==============================================================================

import { createHash, createPrivateKey, sign as edSign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

/**
 * 0x45 0x44 - signature over BLAKE2b-512(file)
 */
const SIGALG_PREHASHED = Buffer.from('ED', 'latin1');
/**
 * 0x45 0x64 - the public-key algorithm tag
 */
const KEYALG_PUBLIC = Buffer.from('Ed', 'latin1');

/**
 * The raw 32-byte Ed25519 public key carried inside a 44-byte SPKI DER (the
 * last 32 bytes).
 */
export function rawEd25519PublicKeyFromSpkiDerB64(spkiDerB64) {
  const spki = Buffer.from(spkiDerB64, 'base64');
  if (spki.length !== 44) throw new Error(`expected 44-byte Ed25519 SPKI DER, got ${spki.length}`);
  return spki.subarray(spki.length - 32);
}

/**
 * A stable 8-byte minisign key id, derived from the public key so the .pub and
 * .minisig always agree (minisign only requires the two to match; the value
 * itself is free). Deterministic + reproducible.
 */
export function deriveMinisignKeyId(rawPublicKey) {
  return createHash('sha256').update(rawPublicKey).digest().subarray(0, 8);
}

/**
 * The published minisign public key STRING (the base64 line users paste after
 * `-P`, "RW...").
 */
export function minisignPublicKeyBase64(rawPublicKey, keyId) {
  return Buffer.concat([KEYALG_PUBLIC, keyId, rawPublicKey]).toString('base64');
}

/**
 * The full two-line minisign `.pub` file text (what `minisign -V -p key.pub`
 * reads).
 */
export function minisignPublicKeyFile(
  rawPublicKey,
  keyId,
  untrustedComment = 'minisign public key',
) {
  return `untrusted comment: ${untrustedComment}\n${minisignPublicKeyBase64(rawPublicKey, keyId)}\n`;
}

/**
 * Produce a minisign `.minisig` (prehashed) over `filePath` using an Ed25519
 * private key in PKCS8 DER (base64). Writes `<filePath>.minisig` (or `outPath`)
 * and returns its text.
 *
 * The trusted comment is COVERED by a second (global) signature, so anything we
 * put there is tamper-proof - we record the artifact identity so a verifier
 * sees what they verified.
 */
export function signFileMinisign(filePath, pkcs8DerB64, keyId, opts = {}) {
  const priv = createPrivateKey({
    key: Buffer.from(pkcs8DerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const fileBytes = readFileSync(filePath);
  const prehash = createHash('blake2b512').update(fileBytes).digest(); // 64 bytes

  // 1. The artifact signature: Ed25519 over the file's BLAKE2b-512 digest.
  const signature = edSign(null, prehash, priv); // 64 bytes
  const sigLine = Buffer.concat([SIGALG_PREHASHED, keyId, signature]).toString('base64');

  // 2. The global signature binds the trusted comment: Ed25519 over (signature
  //    || trustedComment).
  const trustedComment = opts.trustedComment ?? '';
  const globalSig = edSign(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]),
    priv,
  );

  const untrusted = opts.untrustedComment ?? 'signature from the Tweakable minisign key';
  const text =
    `untrusted comment: ${untrusted}\n` +
    `${sigLine}\n` +
    `trusted comment: ${trustedComment}\n` +
    `${globalSig.toString('base64')}\n`;

  const outPath = opts.outPath ?? `${filePath}.minisig`;
  writeFileSync(outPath, text);
  return { outPath, text };
}
