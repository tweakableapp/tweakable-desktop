// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Core packaging - step A: generate the (UNSIGNED) artifact manifest.
//
// Runs on the build machine over the built per-os x arch artifacts (a Kit
// bundle, an App payload). For each artifact it records its identity +
// integrity metadata {kind, slug, version, os, arch, file, sha256, size} into
// one manifest JSON. This is the record the ring signature later covers (every
// field but `file`, as src/signing-manifest.ts canonicalizes them).
//
// KEYLESS BY DESIGN: the build machine holds NO signing key, so a hijacked
// build can produce a bad artifact + sha256 but CANNOT sign it. Signing is the
// separate step B (sign-artifacts.mjs), run with the key held only in memory.
//
// Usage:
//   node tools/core-packaging/generate-manifest.mjs \
//     --slug tweakable-desktop --version 2.0.0 \
//     [--kind kit-artifact|app-installer] [--kit-slug <targetKitSlug>] \
//     [--out release/core-artifacts.manifest.json] \
//     <file>:<os>:<arch> [<file>:<os>:<arch> ...]
//
// e.g.  release/kit/tweakable-desktop-2.0.0-linux-x64.tar.gz:linux:x64
//
// `--kind` picks the signed manifest KIND (src/signing-manifest.ts):
// `kit-artifact` (default - a Kit / core archive) or `app-installer` (a listed
// App's per-{os,arch} installer, which also binds the `--kit-slug` it targets -
// REQUIRED for that kind). The website signs App installers with the
// app-installer kind, so sign-app.mjs does the same.
//==============================================================================

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function parseArgs(argv) {
  const out = {
    slug: '',
    version: '',
    kind: 'kit-artifact',
    kitSlug: '',
    outPath: 'release/core-artifacts.manifest.json',
    items: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slug') out.slug = argv[++i] ?? '';
    else if (a === '--version') out.version = argv[++i] ?? '';
    else if (a === '--kind') out.kind = argv[++i] ?? '';
    else if (a === '--kit-slug') out.kitSlug = argv[++i] ?? '';
    else if (a === '--out') out.outPath = argv[++i] ?? out.outPath;
    else out.items.push(a);
  }
  return out;
}

function parseItem(spec) {
  // <file>:<os>:<arch> - split from the RIGHT twice so a Windows drive letter
  // or a colon in the path survives.
  const lastColon = spec.lastIndexOf(':');
  const prevColon = spec.lastIndexOf(':', lastColon - 1);
  if (lastColon < 0 || prevColon < 0) {
    throw new Error(`bad artifact spec "${spec}" - expected <file>:<os>:<arch>`);
  }
  return {
    file: spec.slice(0, prevColon),
    os: spec.slice(prevColon + 1, lastColon),
    arch: spec.slice(lastColon + 1),
  };
}

function main() {
  const { slug, version, kind, kitSlug, outPath, items } = parseArgs(process.argv.slice(2));
  if (!slug || !version || items.length === 0) {
    console.error(
      'usage: node tools/core-packaging/generate-manifest.mjs --slug <slug> --version <v> [--kind kit-artifact|app-installer] [--kit-slug <s>] [--out <path>] <file>:<os>:<arch> ...',
    );
    process.exit(1);
  }
  if (kind !== 'kit-artifact' && kind !== 'app-installer') {
    console.error(`--kind must be "kit-artifact" or "app-installer" (got "${kind}")`);
    process.exit(1);
  }
  if (kind === 'app-installer' && !kitSlug) {
    console.error('--kit-slug <targetKitSlug> is required for --kind app-installer');
    process.exit(1);
  }

  const entries = items.map((spec) => {
    const { file, os, arch } = parseItem(spec);
    const bytes = readFileSync(file);
    return {
      kind,
      slug,
      ...(kind === 'app-installer' ? { kitSlug } : {}),
      version,
      os,
      arch,
      file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    };
  });

  // The output folder may not exist yet (release/app on a fresh clone).
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(resolve(outPath), JSON.stringify(entries, null, 2) + '\n');
  for (const e of entries) {
    console.log(`  ${e.os}/${e.arch}  ${e.sha256}  ${e.size}B  ${e.file}`);
  }
  console.log(`Wrote ${entries.length} artifact record(s) to ${outPath} (UNSIGNED).`);
}

main();
