// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-installer-fixture.ts - a fake website for the tests that get the Kit's
// installer (kit-installer-fetch.test.ts, with-kit-export.test.ts): a signing
// key of the test's own and the ring that trusts it, signed installers, the
// website's answers, and a fetch that serves them and records what was asked.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { KitInstallerInfo, KitInstallerTarget } from '../src/kit-installer-fetch.ts';
import {
  buildKitArtifactManifest,
  canonicalManifestString,
  type KitSignature,
  type KitSigningPublicKey,
} from '../src/signing-manifest.ts';

export const SITE = 'https://site.example';
export const TARGET: KitInstallerTarget = {
  slug: 'tweakable-desktop',
  os: 'linux',
  arch: 'x64',
  major: 1,
};

/**
 * A signing key of the test's own, and the ring that trusts it.
 */
export function testKey(keyid: string): {
  key: KeyObject;
  keyid: string;
  ring: KitSigningPublicKey[];
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDerB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { key: privateKey, keyid, ring: [{ keyid, algorithm: 'ed25519', publicKeyDerB64 }] };
}

export const SIGNER = testKey('test-key');

/**
 * A fake installer: `size` bytes of noise.
 */
export function installerBytes(size = 200_000): Buffer {
  return crypto.randomBytes(size);
}

/**
 * The signed description of `bytes` as the installer of `version` for
 * `target`.
 */
export function signedInfo(
  bytes: Buffer,
  version: string,
  target: KitInstallerTarget = TARGET,
  signer = SIGNER,
): KitInstallerInfo {
  const manifest = buildKitArtifactManifest({
    slug: target.slug,
    version,
    os: target.os,
    arch: target.arch,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  });
  const signature: KitSignature = {
    keyid: signer.keyid,
    algorithm: 'ed25519',
    signature: cryptoSign(
      null,
      Buffer.from(canonicalManifestString(manifest)),
      signer.key,
    ).toString('base64'),
  };
  return { manifest, signature };
}

/**
 * The website's `resolve` answer for a signed installer.
 */
export function resolveAnswer(info: KitInstallerInfo): Record<string, unknown> {
  const { version, os: system, arch, sha256, size, slug } = info.manifest;
  return {
    kind: 'kit',
    slug,
    version,
    os: system,
    arch,
    sha256,
    size_bytes: size,
    signature: info.signature,
    download_url: 'https://elsewhere.example/not-this-one',
  };
}

/**
 * A fetch that answers from `routes` (by path + query; a function gets the
 * URL), 404 for the rest, and records what was asked.
 */
export function fakeSite(routes: Record<string, () => Response>): {
  fetch: typeof fetch;
  asked: string[];
} {
  const asked: string[] = [];
  const fetchImpl = ((input: string | URL) => {
    const url = String(input);
    asked.push(url);
    assert.ok(url.startsWith(`${SITE}/`), `asked another site: ${url}`);
    const route = routes[url.slice(SITE.length)];
    return Promise.resolve(route ? route() : new Response('not found', { status: 404 }));
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, asked };
}

export const RESOLVE = '/api/kits/tweakable-desktop/resolve?os=linux&arch=x64&major=1';

/**
 * The download path of a version, for the default target.
 */
export const download = (version: string): string =>
  `/api/kits/tweakable-desktop/download?version=${version}&os=linux&arch=x64`;

/**
 * A JSON answer.
 */
export const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/**
 * A file answer, with its length announced.
 */
export const file = (bytes: Buffer): Response =>
  new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } });

/**
 * A fetch that must not be called.
 */
export const never = (() => {
  throw new Error('fetched');
}) as unknown as typeof fetch;

/**
 * A throwaway folder, removed when the test ends.
 */
export function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-installer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
