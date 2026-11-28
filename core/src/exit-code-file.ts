// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// exit-code-file.ts - a core's exit code handed back through a file, for a core
// started with `open -n -W` (the import's receiver on macOS, apps-actions.ts):
// `open` always exits 0, so the starter names a file in
// TWEAKABLE_EXIT_CODE_FILE and the receiver's exit (core-exit.ts exitCore)
// writes its code there.
//==============================================================================

import fs from 'node:fs';

export const EXIT_CODE_FILE_ENV = 'TWEAKABLE_EXIT_CODE_FILE';

/**
 * The file this core must write its exit code to ('' = none), taken OUT of the
 * environment so nothing this core starts (an app, a relaunched core) inherits
 * it.
 */
export function takeExitCodeFile(env: NodeJS.ProcessEnv): string {
  const file = env[EXIT_CODE_FILE_ENV] ?? '';
  delete env[EXIT_CODE_FILE_ENV];
  return file;
}

export function writeExitCode(file: string, code: number): void {
  try {
    fs.writeFileSync(file, String(code));
  } catch {
    // the starter then reads no code (null), as for a crash
  }
}

/**
 * The exit code the receiver wrote, or null when it wrote none (it crashed).
 * The file is removed.
 */
export function readExitCode(file: string): number | null {
  try {
    const code = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
    return Number.isNaN(code) ? null : code;
  } catch {
    return null;
  } finally {
    fs.rmSync(file, { force: true });
  }
}
