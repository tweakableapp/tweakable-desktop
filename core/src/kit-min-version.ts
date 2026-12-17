// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-min-version.ts - the oldest Kit an app needs, within its major.
//
// A Kit MAJOR is the compatibility promise: every 1.x core runs an app made for
// "1". A later MINOR only ADDS features; an app that uses one declares the
// oldest Kit it needs in its tweakable.json, `"targetKit": { "majorVersion":
// "1", "minVersion": "1.5" }` ("MAJOR.MINOR"). The receiver refuses to install
// it on an older core (install-flow.ts) and says what to update; the website
// shows "1.5 or newer". A core older than this check ignores the field: the
// app itself must still notice an older core for those (its version reaches
// the app as TWEAKABLE_CORE_VERSION).
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import type { Manifest } from './manifest';

/**
 * A parsed `targetKit.minVersion`: the major it names and its minor.
 */
export interface MinKitVersion {
  major: number;
  minor: number;
}

const MIN_VERSION_RE = /^(\d{1,6})\.(\d{1,6})$/;

/**
 * The manifest's `targetKit.minVersion`: null when absent, 'malformed' when it
 * is not "MAJOR.MINOR" or names another major than `targetKit.majorVersion`.
 */
export function readMinKitVersion(m: Manifest): MinKitVersion | null | 'malformed' {
  const raw = m.targetKit?.minVersion;
  if (raw === undefined) return null;
  const match = typeof raw === 'string' ? MIN_VERSION_RE.exec(raw.trim()) : null;
  if (!match) return 'malformed';
  const major = Number(match[1]);
  const declared = m.targetKit?.majorVersion;
  if (declared !== undefined && Number(declared) !== major) return 'malformed';
  return { major, minor: Number(match[2]) };
}

/**
 * Why this core cannot install the app, or null when it can: 'malformed' (a
 * minVersion the core cannot read - fail closed), or the "MAJOR.MINOR" the app
 * needs when this core (`coreVersion`, "MAJOR.MINOR.PATCH") is older. A
 * minVersion of ANOTHER major than this core's is left to the major routing
 * (install-flow.ts), never refused here.
 */
export function kitTooOldFor(
  m: Manifest,
  coreVersion: string,
): { needs: string } | 'malformed' | null {
  const min = readMinKitVersion(m);
  if (min === null) return null;
  if (min === 'malformed') return 'malformed';
  const [major, minor] = coreVersion.split('.').map((p) => parseInt(p, 10));
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  if (min.major !== major) return null;
  return minor < min.minor ? { needs: `${min.major}.${min.minor}` } : null;
}

/**
 * The agents' instructions with `{{kitMinVersion}}` = this core's
 * "MAJOR.MINOR" (`coreVersion` "MAJOR.MINOR.PATCH"), the value an app's
 * `targetKit.minVersion` takes when the agent makes it depend on a feature of
 * this core (built-in-agents.md, agent-cli-instructions.md).
 */
export function withKitMinVersion(text: string, coreVersion: string): string {
  const [major, minor] = coreVersion.split('.');
  return text.replace(/\{\{kitMinVersion\}\}/g, `${major ?? '0'}.${minor ?? '0'}`);
}
