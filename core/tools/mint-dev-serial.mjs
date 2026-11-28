// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Mint a DEV Tweakable Pro serial (twkb6) the installed Core will accept, for
// local trial/licensing testing.
//
// It reuses the Core's OWN serial code (src/serial-token.ts) for the canonical
// payload, base32 and token framing - so a minted token is byte-identical to
// what the website's serialSigner would produce and verifies against the Core's
// embedded key ring. It signs with the shared DEV serial signing key
// (`.dev-keys/serial-signing.json`, keyid `dev-0e5a2bf6`, found by
// kit-packaging/dev-keys.mjs), whose PUBLIC half is embedded in the ring - or,
// with TWKB_PROD_SERIAL_KEY set, with the PRODUCTION serial key: a release core
// trusts no dev key, so testing Pro on a released Kit needs a production
// serial.
//
// A Pro serial carries the licensee NAME (a nameless serial is refused
// on-device, so `--name` defaults to "Tweakable Test") and `updatesUntil`, the
// last day of included new things: a paid app / app major / Pro feature unlocks
// when it shipped on or before that day. Default: one year from today (a fresh
// purchase).
//
// This is a development tool: the website mints real serials at purchase. It is
// NOT shipped in a Kit.
// Usage:
//   node tools/mint-dev-serial.mjs [--name "..."] \
//     [--updates-until YYYY-MM-DD] [--key <path.json>]
//   TWKB_PROD_SERIAL_KEY=<base64 PKCS8 DER> node tools/mint-dev-serial.mjs ...
//==============================================================================

import { createPrivateKey, createPublicKey, randomUUID, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSerialToken,
  canonicalSerialPayloadString,
  ISO_DAY_RE,
  SERIAL_EDITION_PRO,
  SERIAL_SIGNING_KEY_RING,
  verifySerial,
} from '../src/serial-token.ts';
import { KIT_SIGNING_KEY_RING } from '../src/signing-manifest.ts';
import { arg } from './kit-packaging/cli-args.mjs';
import { DEV_SERIAL_SIGNING_KEY, findDevKey } from './kit-packaging/dev-keys.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(HERE, '..');

// --- args --------------------------------------------------------------------

/**
 * One year from today (UTC), the window a fresh purchase gets.
 */
function oneYearFromToday() {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

const name = String(arg('--name', 'Tweakable Test')).trim();
const updatesUntil = String(arg('--updates-until', oneYearFromToday())).trim();

if (!name) {
  console.error('error: --name must be a non-blank licensee name (a nameless serial is refused).');
  process.exit(1);
}
if (!ISO_DAY_RE.test(updatesUntil)) {
  console.error(
    `error: --updates-until must be a day as YYYY-MM-DD (got ${JSON.stringify(updatesUntil)}).`,
  );
  process.exit(1);
}

/**
 * --- the signing key: the production one (TWKB_PROD_SERIAL_KEY) or the dev key
 *     file
 * The production key is accepted as the bare base64 PKCS8 DER, or as the
 * `serial-key:generate` line (`PAYMENTS_SERIAL_SIGNING_KEYS=<keyid>:<base64>`)
 * or its `<keyid>:<base64>` value. Its keyid is the ring entry whose public
 * half matches, so a key the Core does not trust is refused before anything is
 * minted.
 */
function prodSigningKey(raw) {
  const b64 = raw
    .replace(/\s+/g, '')
    .replace(/^PAYMENTS_SERIAL_SIGNING_KEYS=/, '')
    .replace(/^[a-z0-9]+-[0-9a-f]+:/, '');
  let privateKey;
  try {
    privateKey = createPrivateKey({
      key: Buffer.from(b64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
  } catch {
    console.error('error: TWKB_PROD_SERIAL_KEY is not a base64 PKCS8 DER private key.');
    process.exit(1);
  }
  const spki = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
  const entry = SERIAL_SIGNING_KEY_RING.find((k) => k.publicKeyDerB64 === spki);
  if (!entry && KIT_SIGNING_KEY_RING.some((k) => k.publicKeyDerB64 === spki)) {
    // The two production keys look alike (both base64 PKCS8, MC4CA...).
    console.error(
      'error: that is a KIT signing key (for Kit / App signing) - paste the prod serial signing key here. Nothing was minted.',
    );
    process.exit(1);
  }
  if (!entry) {
    console.error(
      'error: that key is not in the Core serial ring (src/serial-token.ts) - nothing was minted.',
    );
    console.error('  Add its public half to both serial rings first.');
    process.exit(1);
  }
  return { keyid: entry.keyid, privateKey };
}

/**
 * The dev serial signing key: `--key <path>`, else
 * tools/kit-packaging/dev-keys.mjs's lookup ($TWEAKABLE_SERIAL_SIGNING_KEY,
 * else the core's `.dev-keys/serial-signing.json`).
 */
function devSigningKey() {
  const { file: keyPath, tried } = findDevKey(CORE_ROOT, DEV_SERIAL_SIGNING_KEY, arg('--key', ''));
  if (!keyPath) {
    console.error('error: could not find the dev signing key. Tried:');
    for (const p of tried) console.error(`  - ${p}`);
    console.error(
      "  Pass --key <path>, set TWEAKABLE_SERIAL_SIGNING_KEY to its path, or copy it into the core's .dev-keys/.",
    );
    process.exit(1);
  }

  let keyRaw;
  try {
    keyRaw = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  } catch (err) {
    console.error(`error: could not read the dev signing key at ${keyPath}`);
    console.error(`  ${err?.message ?? err}`);
    process.exit(1);
  }
  if (!keyRaw.keyid || keyRaw.algorithm !== 'ed25519' || !keyRaw.privateKeyDerB64) {
    console.error(
      `error: ${keyPath} is not a valid ed25519 dev signing key (need keyid + privateKeyDerB64).`,
    );
    process.exit(1);
  }
  const privateKey = createPrivateKey({
    key: Buffer.from(keyRaw.privateKeyDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  return { keyid: keyRaw.keyid, privateKey };
}

const prodKeyRaw = String(process.env.TWKB_PROD_SERIAL_KEY ?? '').trim();
const signingKey = prodKeyRaw ? prodSigningKey(prodKeyRaw) : devSigningKey();
const isDevKey = signingKey.keyid.startsWith('dev-');

/**
 * --- mint (mirrors the website's serialSigner.mint exactly) ------------------
 */
const payload = {
  kid: signingKey.keyid,
  sid: randomUUID(),
  name,
  ed: SERIAL_EDITION_PRO,
  iat: Math.floor(Date.now() / 1000),
  updatesUntil,
};
const payloadBytes = Buffer.from(canonicalSerialPayloadString(payload), 'utf8');
const signature = cryptoSign(null, payloadBytes, signingKey.privateKey);
const token = buildSerialToken(payloadBytes, signature);

/**
 * --- self-check: the Core must accept what we just minted --------------------
 */
const check = verifySerial(token);
if (!check.ok) {
  console.error(
    `error: the minted serial did NOT verify against the Core ring (reason: ${check.reason}).`,
  );
  console.error('  The key public half is probably not embedded in src/serial-token.ts.');
  process.exit(1);
}

console.log(
  `>> Minted a ${isDevKey ? 'dev' : 'PRODUCTION'} Tweakable Pro serial (twkb6), verified against the Core key ring:`,
);
console.log(`>>   registered to : ${name}`);
console.log(`>>   updates until : ${updatesUntil} (unlocks what shipped on or before this day)`);
console.log(`>>   signed with   : the ${isDevKey ? 'dev' : 'prod'} serial signing key`);
if (isDevKey) {
  console.log(
    '>>   (a dev serial: dev launches + Kits built without the production key accept it, a release Kit does not)',
  );
} else {
  console.log('>>   (a REAL Pro serial: every released Kit accepts it - keep it to yourself)');
}
console.log('');
console.log(token);
console.log('');
console.log(
  '>> Enter it in the app: Settings > License (or, for a DEV launch only, launch with TWEAKABLE_SERIAL=<token>).',
);
