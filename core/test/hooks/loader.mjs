// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Module-resolution hooks for the unit test run (registered via register.mjs,
// wired into the `npm test` script with `--import`). Two jobs, both test-only
// and inert for the shipped code:
//
//  1. Redirect the `better-sqlite3` specifier to the node:sqlite-backed shim,
//     so importing the core's db.ts (and anything downstream: shell-config.ts,
//     conversations.ts) does NOT pull in better-sqlite3's native module: the
//     unit tests need no native module at all.
//  2. Resolve EXTENSIONLESS relative imports to their `.ts` file. The core's
//     src uses TypeScript's extensionless import style (`import { getDbClient }
//     from './db'`), which esbuild resolves at build time; the node:test
//     type-stripping loader does not, so we append `.ts` and retry.
//
// Both hooks are conservative: (1) only the exact bare `better-sqlite3`
// specifier; (2) only relative specifiers that lack a known extension.
// Everything else falls through to the default resolver, so existing specs
// (which import `../src/*.ts` explicitly) are unaffected.
//==============================================================================

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SHIM = pathToFileURL(path.resolve(import.meta.dirname, 'better-sqlite3-shim.mjs')).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'better-sqlite3') {
    return { url: SHIM, shortCircuit: true };
  }
  if (/^\.\.?\//.test(specifier) && !/\.([cm]?[jt]s|json)$/.test(specifier)) {
    try {
      return await nextResolve(specifier + '.ts', context);
    } catch {
      // Fall through to the default resolver, which surfaces the normal error.
    }
  }
  return nextResolve(specifier, context);
}
