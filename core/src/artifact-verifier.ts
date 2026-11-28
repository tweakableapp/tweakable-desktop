// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// On-device artifact verification (the core's trust check).
//
// The core is the security authority: before it would ever install/run a
// fetched core update, app payload, or bundle, it verifies the bytes against
// the EMBEDDED public-key ring (signing-manifest.ts) - never against the web
// server. A compromised web server therefore cannot ship a tampered artifact
// the core will accept.
//
// The check is FAIL-CLOSED: any problem (missing/garbage signature, unknown
// keyid, sha256 or size mismatch, identity mismatch, an unknown manifest kind,
// unreadable file) returns a negative result with a reason; only a fully valid
// artifact returns ok. Two manifest kinds are known: the Kit (core) artifact
// and the App INSTALLER (signing-manifest.ts).
//
// This module is the on-device mirror of the website's own artifact verifier -
// same canonical bytes, same ring. There is NO signing here (the core never
// signs; the website does, offline / with an in-memory admin key).
//==============================================================================

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  canonicalSignedManifestString,
  findSigningPublicKey,
  KIT_SIGNING_KEY_RING,
  type KitSignature,
  type KitSigningPublicKey,
  type SignedManifest,
} from './signing-manifest';
import { errorText } from './error-text';

/**
 * Why a verification failed (a stable, loggable set of machine reasons).
 */
export type VerifyFailureReason =
  | 'missing-signature'
  | 'bad-algorithm'
  | 'unknown-keyid'
  | 'sha256-mismatch'
  | 'size-mismatch'
  | 'identity-mismatch'
  | 'unknown-manifest-kind'
  | 'signature-invalid'
  | 'read-error';

/**
 * The result of a verification: a valid artifact, or a reason it was refused.
 */
export type VerifyResult =
  { ok: true; keyid: string } | { ok: false; reason: VerifyFailureReason; detail?: string };

/**
 * The lowercase hex sha256 of some bytes (the digest the manifest binds).
 */
export function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Verify a detached signature over an already-canonicalized string against a
 * ring. Fail-closed: a non-ed25519 algorithm, an unknown keyid, a malformed key
 * or a bad signature all return false. This is the raw crypto step; the
 * artifact helpers below wrap it with the bytes<->manifest binding.
 */
export function verifyCanonicalSignature(
  canonical: string,
  signature: KitSignature | null | undefined,
  ring: KitSigningPublicKey[] = KIT_SIGNING_KEY_RING,
): VerifyResult {
  if (!signature || typeof signature.signature !== 'string' || !signature.keyid) {
    return { ok: false, reason: 'missing-signature' };
  }
  if (signature.algorithm !== 'ed25519') {
    return { ok: false, reason: 'bad-algorithm', detail: String(signature.algorithm) };
  }
  const trusted = findSigningPublicKey(signature.keyid, ring);
  if (!trusted) {
    return { ok: false, reason: 'unknown-keyid', detail: signature.keyid };
  }
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(trusted.publicKeyDerB64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const ok = cryptoVerify(
      null,
      Buffer.from(canonical, 'utf-8'),
      publicKey,
      Buffer.from(signature.signature, 'base64'),
    );
    return ok ? { ok: true, keyid: signature.keyid } : { ok: false, reason: 'signature-invalid' };
  } catch (err) {
    // A malformed key or signature buffer -> refuse, never throw.
    return {
      ok: false,
      reason: 'signature-invalid',
      detail: errorText(err),
    };
  }
}

/**
 * Assert the raw bytes match the manifest's `sha256` + `size` (the bytes<->
 * manifest binding). Returns null when they match, or a failure result.
 */
function checkBytesAgainstManifest(
  bytes: Buffer,
  sha256: string,
  size: number,
): Extract<VerifyResult, { ok: false }> | null {
  if (bytes.length !== size) {
    return {
      ok: false,
      reason: 'size-mismatch',
      detail: `expected ${size}, got ${bytes.length}`,
    };
  }
  const actual = sha256Hex(bytes);
  if (actual !== sha256) {
    return { ok: false, reason: 'sha256-mismatch', detail: `expected ${sha256}, got ${actual}` };
  }
  return null;
}

/**
 * The identity fields a caller may pin (`expect`): the ones every manifest kind
 * shares, plus the App installer's target Kit (`kitSlug`) - a pinned field that
 * the manifest lacks (a Kit manifest has no kitSlug) is a mismatch.
 */
export interface ExpectedIdentity {
  slug?: string;
  version?: string;
  os?: string;
  arch?: string;
  kitSlug?: string;
}

/**
 * Verify a signed artifact's bytes against its manifest + signature: a Kit
 * (core) artifact or an App installer - the manifest's `kind` says which, and
 * the signature covers that kind's canonical bytes, so a signature made over
 * one kind can never be replayed as the other.
 *
 * Steps (all fail-closed):
 *   1. the bytes hash to `manifest.sha256` and are `manifest.size` long;
 *   2. (optional) the manifest identity matches what the caller requested, so a
 *      valid blob cannot be accepted under a wrong slug/version/os/arch/kit;
 *   3. the manifest kind is one this Core knows;
 *   4. the signature over the canonical manifest verifies against the ring.
 */
export function verifyKitArtifactBytes(
  bytes: Buffer,
  manifest: SignedManifest,
  signature: KitSignature | null | undefined,
  opts: {
    ring?: KitSigningPublicKey[];
    expect?: ExpectedIdentity;
  } = {},
): VerifyResult {
  const bytesCheck = checkBytesAgainstManifest(bytes, manifest.sha256, manifest.size);
  if (bytesCheck) {
    return bytesCheck;
  }
  if (opts.expect) {
    const mismatch = identityMismatch(opts.expect, manifest as unknown as Record<string, unknown>);
    if (mismatch) {
      return { ok: false, reason: 'identity-mismatch', detail: mismatch };
    }
  }
  // Re-derive the canonical string from the manifest's typed fields, by kind,
  // so the verifier checks exactly the shape the signer signed (never a
  // caller-supplied canonical string, never a stray extra field).
  const canonical = canonicalSignedManifestString(manifest);
  if (canonical === null) {
    return {
      ok: false,
      reason: 'unknown-manifest-kind',
      detail: String((manifest as { kind?: unknown }).kind),
    };
  }
  return verifyCanonicalSignature(canonical, signature, opts.ring);
}

/**
 * Verify a signed artifact FILE on disk (reads it, then verifies the bytes).
 * A read error is a fail-closed refusal, never a throw.
 */
export async function verifyKitArtifactFile(
  filePath: string,
  manifest: SignedManifest,
  signature: KitSignature | null | undefined,
  opts: {
    ring?: KitSigningPublicKey[];
    expect?: ExpectedIdentity;
  } = {},
): Promise<VerifyResult> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (err) {
    return {
      ok: false,
      reason: 'read-error',
      detail: errorText(err),
    };
  }
  return verifyKitArtifactBytes(bytes, manifest, signature, opts);
}

/**
 * The first `expect` field that disagrees with the manifest, or null when they
 * all match. Only fields present in `expect` are checked.
 */
function identityMismatch(
  expect: ExpectedIdentity,
  manifest: Record<string, unknown>,
): string | null {
  for (const [key, value] of Object.entries(expect)) {
    if (value !== undefined && manifest[key] !== value) {
      return `${key}: expected ${value}, got ${String(manifest[key])}`;
    }
  }
  return null;
}
