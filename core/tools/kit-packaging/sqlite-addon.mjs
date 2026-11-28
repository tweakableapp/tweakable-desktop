// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The staged Core's better-sqlite3 (unpacked beside the asar), shared by
// build-linux-kit.mjs and build-mac-kit.mjs. better-sqlite3 13+ is an N-API
// addon that ships one prebuilt binary per os x arch
// (prebuilds/<os>-<arch>.node) and loads the one for process.platform +
// process.arch, so nothing is rebuilt for Electron. electron-builder.yml's
// `files` rules drop its sources and the prebuilds no Linux / macOS Kit runs
// (musl, Windows); this drops the ones THIS Kit does not run (the other OS, the
// other arch), then checks what the Core loads is there and nothing the rules
// trim came back. Exits 1 on a gap.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * keep: the prebuild targets this Kit runs, e.g. ['linux-x64'] or
 * ['darwin-arm64', 'darwin-x64'].
 */
export function pruneAndAssertSqliteAddon(addonDir, keep, label) {
  const prebuilds = path.join(addonDir, 'prebuilds');
  const want = new Set(keep.map((t) => `${t}.node`));
  if (fs.existsSync(prebuilds)) {
    for (const f of fs.readdirSync(prebuilds)) {
      if (!want.has(f)) fs.rmSync(path.join(prebuilds, f), { recursive: true, force: true });
    }
  }
  const missing = [
    'package.json',
    'lib/index.js',
    ...[...want].map((f) => `prebuilds/${f}`),
  ].filter((f) => !fs.existsSync(path.join(addonDir, f)));
  const leftovers = ['deps', 'src', 'build', 'binding.gyp'].filter((f) =>
    fs.existsSync(path.join(addonDir, f)),
  );
  if (missing.length || leftovers.length) {
    console.error(
      `ERROR: the staged Core's better-sqlite3 (app.asar.unpacked) is wrong:\n` +
        (missing.length ? `  missing: ${missing.join(', ')}\n` : '') +
        (leftovers.length ? `  not trimmed: ${leftovers.join(', ')}\n` : '') +
        `Fix: run "npm ci" in the core (better-sqlite3 13+ ships its prebuilds), then check the\n` +
        `'!node_modules/better-sqlite3/...' rules in electron-builder.yml.`,
    );
    process.exit(1);
  }
  const size = (p) =>
    fs.statSync(p).isDirectory()
      ? fs.readdirSync(p).reduce((sum, e) => sum + size(path.join(p, e)), 0)
      : fs.statSync(p).size;
  console.log(
    `[${label}] better-sqlite3 addon present + trimmed (${keep.join(' + ')}, ${(size(addonDir) / 1024 / 1024).toFixed(2)} MB unpacked)`,
  );
}
