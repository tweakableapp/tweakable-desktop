// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// sign-app.mjs - sign the APP-ALONE payload for any OS. The ONE App signer (the
// same code for every OS).
//
// The SEPARATE signing step (no build tools involved) for the installable
// `.tweakable-<...>` file build-app.mjs produced. It drives the SAME shared
// core-packaging tools over the payload, signed with the `app-installer`
// manifest kind - {slug, kitSlug, version, os, arch, sha256, size}, the SAME
// kind the website's `sign:request` signs a listed App's installer with, so the
// installed Core verifies either origin alike:
//   1. generate-manifest.mjs  - records {kind, slug, kitSlug, version, os,
//                               arch, sha256, size} (keyless)
//   2. sign-artifacts.mjs     - signs it (dev key via --dev, or
//                               TWKB_SIGNING_KEY) -> detached sidecar
//   3. verify-artifacts.mjs   - round-trips it through the SHIPPED verifier +
//                               embedded ring (fail-closed)
//
// The payload's IDENTITY (slug + version + kitSlug + os) is read from its OWN
// `.tweakable/app.json` (via node-tar, so this runs on any admin OS), and the
// arch from the filename. The signature sidecar `<payload>.tweakable-sig.json`
// travels BESIDE the download; on-device the already-installed Core verifies it
// (the `--install-app` receiver) before it places anything.
//
// Usage (npm script `app:sign`):
//         node tools/kit-packaging/sign-app.mjs
//           (newest .tweakable-* payload in release/app, dev key)
//         node tools/kit-packaging/sign-app.mjs --file <path>
//           (a specific payload)
//         TWKB_SIGNING_KEY='<b64 pkcs8 der>' \
//           node tools/kit-packaging/sign-app.mjs   (real key)
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as tar from 'tar';
import { arg } from './cli-args.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(HERE, '..', '..');
const APP_DIR = path.join(CORE_ROOT, 'release', 'app');
const CORE_PKG = path.join(HERE, '..', 'core-packaging');

/**
 * The App payload filename: <slug>-<version>-<os>-<arch>.tweakable-<...>, on
 * every OS. The extension body takes no dot, so the payload's own sidecars
 * (`.tweakable-sig.json`, `.minisig`) never match. The arch (before the
 * extension) is captured here; the rest of the identity comes from the
 * envelope.
 */
const PAYLOAD_RE = /^.+-(linux|win|macos)-(x64|arm64|universal)\.tweakable-[a-z0-9-]+$/;

/**
 * The payload to sign: --file, else the NEWEST payload in release/app (a
 * version bump that leaves an older payload behind can't make us sign the stale
 * one).
 */
const payload = (() => {
  const explicit = arg('--file', '');
  if (explicit) return path.resolve(explicit);
  if (!fs.existsSync(APP_DIR)) return '';
  const cand = fs
    .readdirSync(APP_DIR)
    .filter((f) => PAYLOAD_RE.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(APP_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return cand.length ? path.join(APP_DIR, cand[0].f) : '';
})();

if (!payload || !fs.existsSync(payload)) {
  console.error(
    `ERROR: no app payload found (looked in ${APP_DIR})\n(run \`npm run app:build -- --os <linux|win|mac>\` first)`,
  );
  process.exit(1);
}

/**
 * Arch from the filename; identity (slug + version + kitSlug + os) from the
 * payload's own .tweakable/app.json.
 */
const archMatch = path.basename(payload).match(PAYLOAD_RE);
const arch = archMatch ? archMatch[2] : 'x64';
const appJson = (() => {
  let buf = Buffer.alloc(0);
  tar.list({
    file: payload,
    sync: true,
    filter: (p) => p === '.tweakable/app.json',
    onentry: (e) => e.on('data', (d) => (buf = Buffer.concat([buf, d]))),
  });
  if (!buf.length) throw new Error(`payload has no .tweakable/app.json: ${payload}`);
  return JSON.parse(buf.toString('utf8'));
})();
const slug = String(appJson.slug || '');
const version = String(appJson.version || '');
const kitSlug = String(appJson.targetKitSlug || '');
const osToken = String(appJson.os || (archMatch ? archMatch[1] : ''));
if (!slug || !version || !kitSlug || !osToken) {
  console.error(
    `ERROR: payload .tweakable/app.json missing slug/version/targetKitSlug/os: ${payload}`,
  );
  process.exit(1);
}

const manifest = path.join(APP_DIR, 'app-installer.manifest.json');
/**
 * real key via env, else the gitignored dev key
 */
const useDev = !process.env.TWKB_SIGNING_KEY;

const run = (script, args) =>
  execFileSync('node', [path.join(CORE_PKG, script), ...args], { stdio: 'inherit' });

// The signing + round-trip verify below read the trusted ring from the BUILT
// core (dist/signing-manifest.js). A RELEASE build (`npm run build` with
// TWKB_SIGNING_KEY = a production key, or TWEAKABLE_LICENSE_SECRET) drops every
// dev-* key from it (__KIT_TRUST_DEV_KEYS__, build-core.mjs), so after one the
// dev key is refused - rightly: a core built from that dist/ would refuse the
// app too. A dev-key signature is only for a dev core, so rebuild dist/ as a
// DEV build first (no prod key, no explicit license secret in its env). A
// prod-key signature works with either build (both rings hold the prod key).
if (useDev) {
  const distRing = path.join(CORE_ROOT, 'dist', 'signing-manifest.js');
  const trustsDevKey =
    fs.existsSync(distRing) &&
    (await import(pathToFileURL(distRing).href)).KIT_SIGNING_KEY_RING.some((k) =>
      k.keyid.startsWith('dev-'),
    );
  if (!trustsDevKey) {
    console.log(
      `[sign] the built core (dist/) ${fs.existsSync(distRing) ? 'is a RELEASE build that trusts no dev key' : 'is missing'} - rebuilding it as a dev build first (npm run build)...`,
    );
    const env = { ...process.env };
    delete env.TWKB_SIGNING_KEY;
    delete env.TWEAKABLE_LICENSE_SECRET;
    execFileSync('node', ['build-core.mjs'], { cwd: CORE_ROOT, stdio: 'inherit', env });
  }
}

console.log(`[sign] app payload:  ${payload}`);
console.log(
  `[sign] identity:     slug=${slug} kitSlug=${kitSlug} version=${version} os=${osToken} arch=${arch}`,
);
// An App installer is signed with the `app-installer` manifest kind (it also
// binds the target Kit), the SAME kind the website's `sign:request` uses - so
// the installed Core verifies either origin alike.
run('generate-manifest.mjs', [
  '--kind',
  'app-installer',
  '--kit-slug',
  kitSlug,
  '--slug',
  slug,
  '--version',
  version,
  '--out',
  manifest,
  `${payload}:${osToken}:${arch}`,
]);
run('sign-artifacts.mjs', ['--manifest', manifest, ...(useDev ? ['--dev'] : [])]);
run('verify-artifacts.mjs', ['--manifest', manifest]);
console.log(`\n[sign] signed + verified. Sidecar: ${payload}.tweakable-sig.json`);
