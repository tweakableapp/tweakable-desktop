// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build-stamp.ts - skip the app's prod build at launch when the dist tree
// already holds a successful build of exactly the approved commit.
//
// Launch re-materializes the approved commit into the dist tree
// (promoteTreeToDir's full, self-healing walk). Rebuilding it every time would
// cost a full vite build (~2-3s) whose output is identical to the previous
// launch's. The stamp records what the LAST SUCCESSFUL prod build built: the
// dist source oid + the core version (a core update can change the bundled node
// / build toolchain). It lives in the copy's core-owned private store (never
// the app folder - the caged agent can't reach it), is CLEARED before any build
// starts (so a failed / interrupted / dev-mode provision-only build never
// leaves a stale one), and written only after a prod build succeeds.
//
// The launch skips the build only when ALL hold: prod runtime; the stamp's oid
// is the oid dist was just promoted to; the launch walk rewrote NOTHING (any
// healed drift in dist source => rebuild); the stamp's core version is this
// core's; node_modules and the manifest's server entry are present. Anything
// else builds. Electron-free so it unit-tests.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file';

export const BUILD_STAMP_FILENAME = 'build-stamp.json';

export interface BuildStamp {
  /**
   * The commit whose tree the dist source held when it was built.
   */
  oid: string;
  /**
   * The core version that built it.
   */
  core: string;
}

export function readBuildStamp(storeDir: string): BuildStamp | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(storeDir, BUILD_STAMP_FILENAME), 'utf8')) as {
      oid?: unknown;
      core?: unknown;
    };
    if (typeof v.oid !== 'string' || !v.oid || typeof v.core !== 'string') return null;
    return { oid: v.oid, core: v.core };
  } catch {
    return null;
  }
}

export function writeBuildStamp(storeDir: string, stamp: BuildStamp): void {
  const file = path.join(storeDir, BUILD_STAMP_FILENAME);
  writeFileAtomic(file, JSON.stringify(stamp));
}

export function clearBuildStamp(storeDir: string): void {
  fs.rmSync(path.join(storeDir, BUILD_STAMP_FILENAME), { force: true });
}

/**
 * The manifest's declared prod server entry (tweakable.json `server.entry`),
 * relative to the dist tree, or null when undeclared / unreadable / not a plain
 * relative path.
 */
export function manifestServerEntry(distDir: string): string | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(distDir, 'tweakable.json'), 'utf8')) as {
      server?: { entry?: unknown };
    };
    const entry = m?.server?.entry;
    if (typeof entry !== 'string' || !entry || path.isAbsolute(entry)) return null;
    const abs = path.resolve(distDir, entry);
    return abs.startsWith(path.resolve(distDir) + path.sep) ? entry : null;
  } catch {
    return null;
  }
}

export function canSkipLaunchBuild(i: {
  stamp: BuildStamp | null;
  /**
   * The oid the launch promoted the dist tree to (null = nothing promoted).
   */
  distOid: string | null;
  coreVersion: string;
  runtimeMode: 'prod' | 'dev';
  /**
   * Files the launch's full walk wrote or removed in the dist tree.
   */
  promoteWrites: number;
  hasNodeModules: boolean;
  hasServerEntry: boolean;
}): boolean {
  return (
    i.runtimeMode === 'prod' &&
    !!i.stamp &&
    !!i.distOid &&
    i.stamp.oid === i.distOid &&
    !!i.coreVersion &&
    i.stamp.core === i.coreVersion &&
    i.promoteWrites === 0 &&
    i.hasNodeModules &&
    i.hasServerEntry
  );
}
