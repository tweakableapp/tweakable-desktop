// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Core packaging - step B: sign the artifact manifest with the ring key.
//
// The SEPARATE signing step, away from the build: the Ed25519 private key is
// supplied at signing time, lives ONLY in this process's memory, and is never
// written to disk or printed. For each entry in the manifest (step A) it signs
// the canonical manifest (kit-artifact, or app-installer for a listed App's
// installer - the entry's `kind`) and writes a detached sidecar
// `<file>.tweakable-sig.json` = { manifest, signature }.
// The on-device verifier (src/artifact-verifier.ts) checks exactly this.
//
// It ALSO writes `<file>.minisig` with the SAME key (minisign.mjs): the human /
// stock-tool channel the website serves beside each download. Producing it here
// keeps the private key on the signing machine - the website only verifies +
// stores the two signatures.
//
// The private key comes from the TWKB_SIGNING_KEY env var (base64 PKCS8 DER),
// mirroring the website's `npm run sign` contract. In dev, pass --dev to load
// the dev kit-signing key instead (kit-packaging/dev-keys.mjs finds it). The
// key's public half MUST be in the embedded ring (src/signing-manifest.ts) or
// signing is refused.
//
// Reuses the canonical serialization from the built core (dist/), so the bytes
// are identical to what the verifier reconstructs. Run `npm run build` first.
//
// Usage:
//    TWKB_SIGNING_KEY='<b64 pkcs8 der>' \
//      node tools/core-packaging/sign-artifacts.mjs \
//        [--manifest release/core-artifacts.manifest.json]
//    node tools/core-packaging/sign-artifacts.mjs --dev
//      # dev key from .dev-keys
//==============================================================================

import { createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEV_KIT_SIGNING_KEY, findDevKey } from '../kit-packaging/dev-keys.mjs';
import {
  deriveMinisignKeyId,
  rawEd25519PublicKeyFromSpkiDerB64,
  signFileMinisign,
} from './minisign.mjs';

const distUrl = pathToFileURL(resolve(import.meta.dirname, '../../dist/signing-manifest.js')).href;
const {
  buildAppInstallerManifest,
  buildKitArtifactManifest,
  canonicalSignedManifestString,
  KIT_SIGNING_KEY_RING,
} = await import(distUrl);

/**
 * The signed manifest for one generate-manifest.mjs entry, by its `kind`
 * (kit-artifact when the entry has no `kind`). The canonical bytes come from
 * the SAME dist/ code the core verifies with.
 */
function manifestFor(e) {
  const fields = {
    slug: e.slug,
    version: e.version,
    os: e.os,
    arch: e.arch,
    sha256: e.sha256,
    size: e.size,
  };
  if (e.kind === 'app-installer') {
    return buildAppInstallerManifest({ ...fields, kitSlug: e.kitSlug });
  }
  return buildKitArtifactManifest(fields);
}

/**
 * The minisign TRUSTED comment for an entry (what `minisign -V` prints back),
 * byte-identical to the website's kitMinisigTrustedComment /
 * appInstallerMinisigTrustedComment (minisignSigner.ts).
 */
function minisigTrustedComment(e) {
  const kind = e.kind === 'app-installer' ? 'app-installer' : 'kit';
  return `tweakable ${kind} ${e.slug} ${e.version} ${e.os} ${e.arch}`;
}

function parseArgs(argv) {
  const out = { manifestPath: 'release/core-artifacts.manifest.json', dev: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--manifest') out.manifestPath = argv[++i] ?? out.manifestPath;
    else if (a === '--dev') out.dev = true;
  }
  return out;
}

function loadPrivateKeyDerB64(dev) {
  if (process.env.TWKB_SIGNING_KEY) {
    return process.env.TWKB_SIGNING_KEY;
  }
  if (dev) {
    const { file, tried } = findDevKey(resolve(import.meta.dirname, '../..'), DEV_KIT_SIGNING_KEY);
    if (!file) throw new Error(`no dev kit-signing key - tried:\n  ${tried.join('\n  ')}`);
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    if (!raw.privateKeyDerB64) throw new Error(`${file} has no privateKeyDerB64`);
    return raw.privateKeyDerB64;
  }
  throw new Error('no signing key: set TWKB_SIGNING_KEY (base64 PKCS8 DER), or pass --dev');
}

function main() {
  const { manifestPath, dev } = parseArgs(process.argv.slice(2));

  // Parse the key + match it to a trusted ring entry BEFORE touching artifacts.
  // A key not in the ring cannot sign (the website's signer applies the same
  // rule).
  const privateKeyDerB64 = loadPrivateKeyDerB64(dev);
  const privateKey = createPrivateKey({
    key: Buffer.from(privateKeyDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDerB64 = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
  const ringEntry = KIT_SIGNING_KEY_RING.find((k) => k.publicKeyDerB64 === publicDerB64);
  if (!ringEntry) {
    console.error('Refusing to sign: the supplied key is not in the trusted ring.');
    process.exit(1);
  }
  const minisignKeyId = deriveMinisignKeyId(rawEd25519PublicKeyFromSpkiDerB64(publicDerB64));

  const entries = JSON.parse(readFileSync(resolve(manifestPath), 'utf-8'));
  let signed = 0;
  for (const e of entries) {
    const manifest = manifestFor(e);
    const canonical = canonicalSignedManifestString(manifest);
    const signature = cryptoSign(null, Buffer.from(canonical, 'utf-8'), privateKey).toString(
      'base64',
    );
    const sidecar = {
      manifest,
      signature: { keyid: ringEntry.keyid, algorithm: 'ed25519', signature },
    };
    const sigPath = `${e.file}.tweakable-sig.json`;
    writeFileSync(sigPath, JSON.stringify(sidecar, null, 2) + '\n');
    const { outPath: minisigPath } = signFileMinisign(e.file, privateKeyDerB64, minisignKeyId, {
      trustedComment: minisigTrustedComment(e),
    });
    signed += 1;
    console.log(`  signed ${e.os}/${e.arch} -> ${sigPath} + ${minisigPath}`);
  }
  // Never print the key material.
  console.log(`Signed ${signed} artifact(s) with key "${ringEntry.keyid}".`);
}

main();
