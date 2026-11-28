// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// "The core was updated while it was running": a Kit install over a running
// core (install.sh) stages the new core beside the old one, deletes the old
// folder and renames the new one into place. The running core keeps its own
// (now-unlinked) files, so it goes on working - but it is stale, and on Linux
// its caged agent breaks: Landlock ties the cage's read + execute grant to the
// folder that existed when the cage started, not to its path, so the same path
// now names a folder outside the cage. Claude Code's hooks (the bundled node's
// musl loader) then fail with "Permission denied".
// The only fix is a restart, so the core watches its
// install folder's identity (device + inode) and asks for one once it changes.
//
// Pure so it unit-tests under node --test; kit-identity.ts takes the baseline
// at startup (INSTALL_DIR_IDENTITY), main.ts polls and shows the assistant's
// "restart to finish the update" banner.
//==============================================================================

import fs from 'node:fs';

export interface DirIdentity {
  dev: number;
  ino: number;
}

/**
 * The folder's identity, or null when it cannot be read (absent, no access).
 */
export function dirIdentity(dir: string): DirIdentity | null {
  try {
    const st = fs.statSync(dir);
    return st.isDirectory() ? { dev: st.dev, ino: st.ino } : null;
  } catch {
    return null;
  }
}

/**
 * True when the install folder was replaced since `baseline`: a folder is there
 * again, and it is a different one. An unreadable baseline proves nothing, and
 * a folder that is gone (an uninstall, or the instant between install.sh's
 * delete and its rename) has no new core to restart into.
 */
export function installDirReplaced(
  baseline: DirIdentity | null,
  current: DirIdentity | null,
): boolean {
  if (!baseline || !current) return false;
  return baseline.dev !== current.dev || baseline.ino !== current.ino;
}
