// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// cli-args.mjs - the command-line helpers the packaging tools share: an
// option's value, the `--arch` check, and the default starter app.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * The value after `flag` on the command line (`--out <dir>`), or `dflt` when it
 * is absent or has no value.
 */
export function arg(flag, dflt) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

/**
 * `--arch`, one of `allowed` (default `dflt`); anything else prints the choices
 * and exits.
 */
export function archArg(allowed, dflt) {
  const a = arg('--arch', dflt);
  if (!allowed.includes(a)) {
    const choices = allowed.map((x) => `"${x}"`);
    const list =
      choices.length > 1 ? `${choices.slice(0, -1).join(', ')} or ${choices.at(-1)}` : choices[0];
    console.error(`ERROR: --arch must be ${list} (got "${a}")`);
    process.exit(1);
  }
  return a;
}

/**
 * The starter app folder beside the core: `<coreRoot>/../starter-app` (the same
 * name in the source tree and in a packaged Kit). When it carries no
 * `tweakable.json`: that path anyway (so the caller's own "no manifest" error
 * names it), or null with `{ orNull: true }`.
 */
export function defaultStarterApp(coreRoot, { orNull = false } = {}) {
  const dir = path.join(coreRoot, '..', 'starter-app');
  if (fs.existsSync(path.join(dir, 'tweakable.json'))) return dir;
  return orNull ? null : dir;
}
