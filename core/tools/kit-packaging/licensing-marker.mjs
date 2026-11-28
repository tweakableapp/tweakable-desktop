// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// licensing-marker.mjs - the BUILD-TIME licensing marker.
//
// Every Kit / App bundle carries a SIGNED
// `licensing:{paid,proSince?,signature}` block in its kit.json / app.json:
// whether it is PAID and, if so, the day its major first shipped (`proSince`,
// `YYYY-MM-DD`; a Tweakable Pro serial unlocks it when proSince <= the serial's
// updatesUntil). A packaged core treats a MISSING or unverifiable marker as
// paid (so deleting the file is not a free unlock), so every build signs one.
//
// The key: TWKB_SIGNING_KEY (base64 PKCS8 DER, the PRODUCTION kit-signing key -
// the same one sign-artifacts.mjs / sign-app.mjs take) when set, so a release
// build carries a production-signed marker; otherwise the DEV key (keyid
// dev-0471015c, in the core's ring), so a local build exercises the exact
// on-device verify path a released one does. No key at all -> an UNSIGNED
// marker, with a loud warning (a paid build still gates: unsigned reads as
// INVALID -> paid).
//
// The canonical string below MUST stay byte-identical to
// src/signing-manifest.ts canonicalLicensingMarkerString (pinned by
// test/licensing-marker.test.ts).
//==============================================================================

import { createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEV_KIT_SIGNING_KEY, findDevKey } from './dev-keys.mjs';

/**
 * The dev key's public half (SPKI DER, base64) = the core ring's `dev-0471015c`
 * entry: it identifies a dev key file that carries no keyid of its own.
 */
const DEV_KEY_PUBLIC_DER_B64 = 'MCowBQYDK2VwAyEAhdG0ZRRIlouT4CaVXQfybnllfwuY3IVAGqwa3CFq4rc=';
const DEV_KEYID = 'dev-0471015c';

/**
 * A UTC day, `YYYY-MM-DD` (mirror of src/serial-token.ts ISO_DAY_RE).
 */
export const ISO_DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * The canonical `licensing-marker` manifest string (mirror of
 * src/signing-manifest.ts). `proSince` is only emitted when present (a paid
 * marker), so a free marker's canonical string carries no `proSince` key.
 */
export function canonicalLicensingMarkerString({
  itemType,
  slug,
  kitSlug,
  version,
  paid,
  proSince,
}) {
  return JSON.stringify({
    kind: 'licensing-marker',
    itemType,
    slug,
    kitSlug,
    version,
    paid,
    ...(proSince !== undefined ? { proSince } : {}),
  });
}

/**
 * Load the dev kit-signing key, or null (with the paths tried) when none is
 * found / usable.
 */
export function findDevKitSigningKey(coreRoot) {
  const { file, tried } = findDevKey(coreRoot, DEV_KIT_SIGNING_KEY);
  if (!file) return { key: null, tried };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw.privateKeyDerB64) throw new Error(`${file} has no privateKeyDerB64`);
  const privateKey = createPrivateKey({
    key: Buffer.from(raw.privateKeyDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDerB64 = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
  const keyid = raw.keyid || (publicDerB64 === DEV_KEY_PUBLIC_DER_B64 ? DEV_KEYID : null);
  if (!keyid) throw new Error(`${file} carries no keyid and is not the ${DEV_KEYID} dev key`);
  return { key: { keyid, privateKey, file }, tried };
}

/**
 * The PRODUCTION kit-signing key from TWKB_SIGNING_KEY, or null when unset. Its
 * keyid comes from the core's embedded ring (dist/signing-manifest.js - build
 * the core first); a key the ring does not trust is refused, because the
 * installed core could never verify what it signs.
 */
export async function findProductionSigningKey(coreRoot) {
  const b64 = process.env.TWKB_SIGNING_KEY;
  if (!b64) return null;
  const privateKey = createPrivateKey({
    key: Buffer.from(b64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDerB64 = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
  const dist = path.join(coreRoot, 'dist', 'signing-manifest.js');
  if (!fs.existsSync(dist)) {
    throw new Error(
      `TWKB_SIGNING_KEY is set but ${dist} is missing - build the core first (npm run build)`,
    );
  }
  const { KIT_SIGNING_KEY_RING } = await import(pathToFileURL(dist).href);
  const entry = KIT_SIGNING_KEY_RING.find((k) => k.publicKeyDerB64 === publicDerB64);
  if (!entry)
    throw new Error('TWKB_SIGNING_KEY is not a key in the core trusted ring - refusing to sign');
  return { keyid: entry.keyid, privateKey, file: 'TWKB_SIGNING_KEY' };
}

/**
 * The license-store mode build-core.mjs stamped into the core's dist/
 * ('release' | 'dev'), or 'unknown'.
 */
export function licenseStoreMode(coreRoot) {
  const file = path.join(coreRoot, 'dist', 'license-store-mode');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() || 'unknown' : 'unknown';
}

/**
 * Refuse a PRODUCTION-signed Kit whose core was built with the public DEV
 * license-store secret because anyone could then seal a forged license store
 * from the public source. `keyid` = the ring keyid of the key about to sign;
 * only a `prod-*` key is checked (a dev-signed build is a dev build). Every
 * path that signs a Kit with the production key calls this: the three Kit
 * builders through localBuildLicensing (the Kit's licensing marker), and the
 * ring signer sign-kit.mjs (through assertKitSignable). Throws with the fix.
 */
export function assertReleaseLicenseStore(coreRoot, keyid) {
  if (!String(keyid).startsWith('prod-')) return;
  const mode = licenseStoreMode(coreRoot);
  if (mode === 'release') return;
  throw new Error(
    `refusing to sign with the production key "${keyid}": the core in dist/ was built with a ${mode} ` +
      'license-store secret. Rebuild the core with TWKB_SIGNING_KEY set.',
  );
}

/**
 * The Kit signer's gate (sign-kit.mjs): when TWKB_SIGNING_KEY is a production
 * key, the core in dist/ must carry the release license-store secret. Returns
 * the signing keyid, or null (dev key).
 */
export async function assertKitSignable(coreRoot) {
  const prod = await findProductionSigningKey(coreRoot);
  if (!prod) return null;
  assertReleaseLicenseStore(coreRoot, prod.keyid);
  return prod.keyid;
}

/**
 * The `licensing` block for a build's kit.json / app.json, or null for "no
 * block".
 * @param {object} a
 * @param {string} a.coreRoot  the core package dir
 * @param {'kit'|'app'} a.itemType
 * @param {string} a.slug      the Kit slug (kit) / the app slug (app)
 * @param {string} a.kitSlug   '' for a Kit; the target Kit slug for an app
 * @param {string} a.version   the manifest's own version (the core pins its
 *                             MAJOR)
 * @param {{paid:true, proSince:string} | null} a.paidLicensing
 *                             paidLicensingFromEnv() (null = free)
 * @param {(m: string) => void} [a.log]
 */
export async function localBuildLicensing({
  coreRoot,
  itemType,
  slug,
  kitSlug,
  version,
  paidLicensing,
  log = console.log,
}) {
  const paid = !!paidLicensing;
  const proSince = paid ? paidLicensing.proSince : undefined;
  if (paid && (typeof proSince !== 'string' || !ISO_DAY_RE.test(proSince))) {
    throw new Error(
      `a PAID ${itemType} needs the day its major first shipped (proSince, YYYY-MM-DD): set ` +
        "TWEAKABLE_PRO_SINCE or the app manifest's licensing.proSince",
    );
  }
  const prod = await findProductionSigningKey(coreRoot);
  // A Kit carries the core: a production-signed one must carry the release
  // license-store secret too. (An App carries no core, so no store secret.)
  if (prod && itemType === 'kit') assertReleaseLicenseStore(coreRoot, prod.keyid);
  const { key, tried } = prod ? { key: prod, tried: [] } : findDevKitSigningKey(coreRoot);
  if (!key) {
    const consequence = paid
      ? 'The paid marker still gates (unsigned = treated paid).'
      : 'A packaged core will run this build as a TRIAL.';
    log(
      `  WARNING: no kit-signing key found - the licensing marker is UNSIGNED.\n` +
        `  ${consequence}\n` +
        `  Set TWKB_SIGNING_KEY, or ${DEV_KIT_SIGNING_KEY.env} to the dev key's path. Tried:\n` +
        tried.map((p) => `    - ${p}`).join('\n'),
    );
    return paid ? { paid, proSince } : null;
  }
  const canonical = canonicalLicensingMarkerString({
    itemType,
    slug,
    kitSlug,
    version,
    paid,
    proSince,
  });
  const signature = cryptoSign(null, Buffer.from(canonical, 'utf-8'), key.privateKey).toString(
    'base64',
  );
  log(
    `  licensing     ${paid ? `PAID since ${proSince}` : 'free'}, ` +
      `${prod ? 'production' : 'dev'}-signed (${key.keyid})`,
  );
  return {
    paid,
    ...(paid ? { proSince } : {}),
    signature: { keyid: key.keyid, algorithm: 'ed25519', signature },
  };
}
