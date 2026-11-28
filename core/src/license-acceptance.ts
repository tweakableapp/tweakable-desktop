// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Kit-level record of which license TEXT the user accepted, for the
// first-launch gate (license-actions.ts).
//
// WHY IT LIVES HERE, NOT IN core.db. core.db is scoped per Kit+major
// (`<userData>/<kitSlug>-<major>/core.db`), so a record kept there would start
// empty on every NEW major and RE-PROMPT the license even when the text had not
// changed. The LICENSE itself, by contrast, is kit-level: the gate reads ONE
// file at `<kitRoot>/.tweakable/LICENSE`, shared by every major. This module
// puts the acceptance record at that SAME kit level -
// `<kitRoot>/.tweakable/license-accepted.json`, beside the LICENSE it is
// about - so acceptance is shared across ALL majors of the Kit. The rule:
// re-prompt ONLY when the license TEXT changes, never merely because a new
// major installed.
//
// Keyed per appId: a genuinely NEW app still accepts once; a relaunch OR a
// major bump of the SAME app (same appId, e.g. the reserved `starter-app`) with
// unchanged text is silent.
// The `.tweakable/` dir is core-owned and OUTSIDE the agent's cage, so the
// malleable app can neither rewrite the license text nor forge its own
// acceptance.
//==============================================================================

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { copyLicenseSet } from './license-files';
import { writeFileAtomic } from './atomic-file';

/**
 * The acceptance store path for a Kit, given its core-owned `.tweakable/` dir
 * (the same dir the LICENSE is placed in). Kept as a helper so the layout lives
 * in ONE place.
 */
export function licenseAcceptedStorePath(kitTweakableDir: string): string {
  return path.join(kitTweakableDir, 'license-accepted.json');
}

/**
 * The canonical sha256 (hex) of a license text - the identity we store +
 * compare, so a changed license re-prompts. PURE (no fs) so it unit-tests
 * directly and both the read + write path agree.
 */
export function licenseTextHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Does this app still need to ACCEPT (or RE-accept) the given license text?
 * True when nothing is stored for the app, OR the stored hash differs from the
 * current text's (a new license version). PURE.
 */
export function licenseNeedsAcceptance(storedHash: string | undefined, text: string): boolean {
  return !storedHash || storedHash !== licenseTextHash(text);
}

type AcceptedMap = Record<string, string>;

/**
 * Read the whole appId -> accepted-hash map, tolerating a
 * missing/corrupt/foreign file (start empty rather than brick launch - the gate
 * simply re-prompts if the record can't be read).
 */
function readStore(storePath: string): AcceptedMap {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: AcceptedMap = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * The sha256 (hex) of the license this app last accepted, or undefined if it
 * never has.
 */
export function readLicenseAccepted(storePath: string, appId: string): string | undefined {
  return readStore(storePath)[appId];
}

/**
 * Has SOME app already accepted this exact license TEXT (by any appId)? Lets a
 * PERSONAL (exported) app INHERIT the Kit's existing license acceptance instead
 * of re-prompting: the license is kit-level and the recipient accepted it when
 * they installed the Kit, so a personal app under the same, unchanged license
 * should be silent. Returns false when nothing matches, so a genuinely
 * un-accepted license still gates.
 * PURE-ish (reads the store; no writes).
 */
export function isLicenseTextAcceptedByAny(storePath: string, text: string): boolean {
  const hash = licenseTextHash(text);
  return Object.values(readStore(storePath)).includes(hash);
}

/**
 * Record that this app's license (identified by its text HASH) was accepted,
 * merging into the FULL existing map so sibling apps' acceptances survive.
 * Written atomically (tmp + rename). Best-effort: a write failure is caught +
 * logged so a persistence hiccup never blocks launch (the app just re-prompts
 * next time). Returns the stored hash.
 */
export function writeLicenseAccepted(storePath: string, appId: string, text: string): string {
  const hash = licenseTextHash(text);
  try {
    const map: AcceptedMap = { ...readStore(storePath), [appId]: hash };
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    writeFileAtomic(storePath, `${JSON.stringify(map, null, 2)}\n`);
  } catch (err) {
    console.warn(`[license] could not persist acceptance to ${storePath}:`, err);
  }
  return hash;
}

/**
 * A Kit installer that shows the license ITSELF (the Windows NSIS license page)
 * does not place `<kitRoot>/.tweakable/LICENSE`, which the Core's gate reads.
 * Left alone, the first App install would place the App payload's LICENSE there
 * (install-app.ts placeApp), arming the gate for the bundled starter, which
 * would then ask AGAIN for the license the user had just accepted in the
 * installer. So the installer hands its license set to the Core
 * (`--place-kit-license`), which places it core-owned - the same state
 * install.sh (Linux) and the bundled self-install (macOS) reach - and records
 * it as ACCEPTED for the app that installer lays down (its license page was
 * that acceptance). Other apps keep their own per-app record: one installed
 * later still accepts once, and a changed text still re-prompts every app.
 * Returns the stored hash, or null when the source license is missing (nothing
 * placed, nothing recorded).
 */
export function placeInstallerAcceptedLicense(
  srcMainPath: string,
  kitTweakableDir: string,
  appId: string,
): string | null {
  const destMainPath = path.join(kitTweakableDir, 'LICENSE');
  if (copyLicenseSet(srcMainPath, destMainPath).length === 0) return null;
  return writeLicenseAccepted(
    licenseAcceptedStorePath(kitTweakableDir),
    appId,
    fs.readFileSync(destMainPath, 'utf8'),
  );
}
