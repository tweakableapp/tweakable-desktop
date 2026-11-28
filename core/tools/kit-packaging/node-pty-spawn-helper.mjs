// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// node-pty-spawn-helper.mjs - keep node-pty's macOS `spawn-helper` executable.
//
// On macOS node-pty forks every terminal through a small `spawn-helper` program
// shipped next to pty.node (prebuilds/darwin-<arch>/spawn-helper, or
// build/Release/ after a source build). The node-pty 1.1.0 npm tarball carries
// it WITHOUT the execute bit (mode 0644), so every spawn fails with
// "posix_spawnp failed." and the agent terminal never starts.
// Linux and Windows do not use the helper. Run from the core's postinstall (dev
// installs) and checked by the macOS Kit build (build-mac-kit.mjs).
//
// CLI: `node tools/kit-packaging/node-pty-spawn-helper.mjs` (from the core
// folder) - fixes every helper found under node_modules/node-pty; a missing
// node-pty is not an error.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Every `spawn-helper` under a node-pty package folder (its darwin prebuilds +
 * a source build).
 * @param {string} nodePtyDir
 * @returns {string[]}
 */
export function findSpawnHelpers(nodePtyDir) {
  const found = [];
  const prebuilds = path.join(nodePtyDir, 'prebuilds');
  if (fs.existsSync(prebuilds)) {
    for (const entry of fs.readdirSync(prebuilds)) {
      if (!entry.startsWith('darwin-')) continue;
      const helper = path.join(prebuilds, entry, 'spawn-helper');
      if (fs.existsSync(helper)) found.push(helper);
    }
  }
  for (const sub of ['build/Release', 'build/Debug']) {
    const helper = path.join(nodePtyDir, sub, 'spawn-helper');
    if (fs.existsSync(helper)) found.push(helper);
  }
  return found;
}

/**
 * Add the execute bits (u+x, g+x, o+x where read is allowed) to every
 * `spawn-helper` lacking them.
 * @param {string} nodePtyDir
 * @returns {string[]} the helpers that were changed
 */
export function ensureSpawnHelpersExecutable(nodePtyDir) {
  const changed = [];
  for (const helper of findSpawnHelpers(nodePtyDir)) {
    const mode = fs.statSync(helper).mode & 0o777;
    // Execute wherever read is granted (0644 -> 0755).
    const wanted = mode | ((mode & 0o444) >> 2);
    if (wanted !== mode) {
      fs.chmodSync(helper, wanted);
      changed.push(helper);
    }
  }
  return changed;
}

/**
 * The helpers that are NOT executable by their owner (a packaging check: empty
 * = fine).
 * @param {string} nodePtyDir
 * @returns {string[]}
 */
export function nonExecutableSpawnHelpers(nodePtyDir) {
  return findSpawnHelpers(nodePtyDir).filter((h) => (fs.statSync(h).mode & 0o100) === 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const nodePtyDir = path.resolve('node_modules', 'node-pty');
  if (fs.existsSync(nodePtyDir)) {
    for (const helper of ensureSpawnHelpersExecutable(nodePtyDir)) {
      console.log(`[core] node-pty: made ${path.relative(process.cwd(), helper)} executable`);
    }
  }
}
