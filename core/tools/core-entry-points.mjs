// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// core-entry-points.mjs - the main-process build's entry points: every
// top-level `src/*.ts`.
//
// build-core.mjs transpiles the main process with esbuild `bundle: false`,
// which emits ONLY its entry points. A module reached by an import but not
// emitted is missing from dist/, and the packaged core dies at launch on
// "Cannot find module" while type-checking, lint and the unit tests stay green.
// Taking the whole folder emits a new module with nothing to remember. Two
// files are emitted for nothing, harmlessly: shell-bridge.ts (types only) and
// pro-unlock-blocker.ts (the assistant's shell bundles it). Shared with
// test/build-entrypoints.test.ts.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * The `src/<name>.ts` paths (relative to `coreDir`, sorted) the main-process
 * build emits.
 */
export function mainEntryPoints(coreDir) {
  return fs
    .readdirSync(path.join(coreDir, 'src'), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts'))
    .map((e) => `src/${e.name}`)
    .sort();
}
