// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Core packaging - step C: verify the signed artifacts with the on-device
// verifier (round-trip).
//
// The CI/QA round-trip check: for every artifact in the manifest, read its
// detached sidecar and run the SAME fail-closed verifier the shipped core uses
// (dist/artifact-verifier.js) against the EMBEDDED ring. Proves the bytes, the
// identity and the signature all line up before anything is published. Exits
// non-zero if any artifact fails. Run `npm run build` first (imports dist/).
//
// Usage:
//   node tools/core-packaging/verify-artifacts.mjs \
//     [--manifest release/core-artifacts.manifest.json]
//==============================================================================

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const distUrl = pathToFileURL(resolve(import.meta.dirname, '../../dist/artifact-verifier.js')).href;
const { verifyKitArtifactFile } = await import(distUrl);

function parseArgs(argv) {
  let manifestPath = 'release/core-artifacts.manifest.json';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--manifest') manifestPath = argv[++i] ?? manifestPath;
  }
  return { manifestPath };
}

async function main() {
  const { manifestPath } = parseArgs(process.argv.slice(2));
  const entries = JSON.parse(readFileSync(resolve(manifestPath), 'utf-8'));

  let failures = 0;
  for (const e of entries) {
    let sidecar;
    try {
      sidecar = JSON.parse(readFileSync(`${e.file}.tweakable-sig.json`, 'utf-8'));
    } catch (err) {
      failures += 1;
      console.error(`  FAIL ${e.os}/${e.arch}: no/unreadable sidecar (${err.message})`);
      continue;
    }
    const result = await verifyKitArtifactFile(e.file, sidecar.manifest, sidecar.signature, {
      expect: {
        slug: e.slug,
        version: e.version,
        os: e.os,
        arch: e.arch,
        ...(e.kind === 'app-installer' ? { kitSlug: e.kitSlug } : {}),
      },
    });
    if (result.ok) {
      console.log(`  OK   ${e.os}/${e.arch}  (${result.keyid})  ${e.file}`);
    } else {
      failures += 1;
      console.error(
        `  FAIL ${e.os}/${e.arch}: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`,
      );
    }
  }

  if (failures > 0) {
    console.error(`\n${failures} artifact(s) FAILED verification.`);
    process.exit(1);
  }
  console.log(`\nAll ${entries.length} artifact(s) verified against the embedded ring.`);
}

main();
