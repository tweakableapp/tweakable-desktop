// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-identity.ts - resolve the app's internal identity (appId) SAFELY at
// launch.
//
// WHAT THE IDENTITY IS. The app's identity is its SLUG - the same string as its
// on-disk apps folder name (the appSlug:
// `<dataRoot>/<kitSlug>/apps/<slug>/<major>/`) and, for a listed app, its
// marketplace slug. There is no separate manifest `id`. The raw value the core
// resolves it from depends on the launch:
//   - an INSTALLED launch (a clone under
//     `apps/<appSlug>/<major>/user-apps/<slug>/`): the appSlug, read from the
//     resolved install PATH (core-decided, the agent cannot edit it) -
//     app-location.ts deriveAppSlug;
//   - a DEV launch of a repo work tree (no `user-apps/` parent): the manifest
//     `slug`.
//
// WHY THIS EXISTS. `appId` keys ALL of an app's per-app security state: the
// applied-baseline oid (the approval AIRGAP), the containment level, the apply
// mode, and the core-owned dist / history / scratch dirs. For a dev launch it
// is read from the app's tweakable.json manifest - which the AGENT can edit.
// Reading it raw (`appId = manifest.slug || 'app'`) would let the agent defeat
// two invariants at once:
//
//   1. LAUNDERING (critical). The launch baseline resolver adopts the current
//      work tree as the baseline whenever no applied oid is persisted FOR THIS
//      appId (launch-baseline.ts step 3, the legitimate "genuine first run").
//      Because the key is the agent-controlled manifest value, the agent can
//      manufacture a "first run": change the slug, and on the next launch
//      readAppliedOid(newId) misses, so the core ADOPTS + BUILDS + RUNS the
//      unreviewed work tree UNCONFINED - the exact approval bypass the airgap
//      exists to prevent, keyed around.
//   2. PATH TRAVERSAL. `appId` is used as a path segment
//      (`<userData>/apps/<appId>/...`) for the dist / history / scratch dirs -
//      and the run-scratch dir is in the agent's WRITE cage scope. A slug like
//      "../../x" would relocate those dirs out of the per-app sandbox.
//
// THE FIX. Pin the identity to the app's install LOCATION, which the agent
// CANNOT change (it is core/env-decided - resolveAppDir - and lives outside the
// cage):
//   - An ESTABLISHED location is pinned to the id it was first bound to. A
//     differing manifest slug is IGNORED for security-state keying - it becomes
//     an ordinary pending edit, reviewed like any other change - so it can
//     never reset the baseline. (The bound id was validated when it was bound,
//     so it is always a safe path segment.)
//   - A FIRST launch for a location VALIDATES the raw value, then binds it. An
//     invalid value fails closed (a malformed/tampered manifest must neither
//     run nor become a path).
// For an installed launch the raw value is already core-decided, so the pin is
// belt-and-braces there; the dev launch is where it does the real work. The
// logic is identical for both.
//
// Pure (no fs / Electron): main.ts supplies the stored binding and persists a
// new one.
//==============================================================================

/**
 * A valid app id = a valid SLUG: 1-64 chars of [a-z0-9-], not "." / "..". The
 * same charset as the on-disk apps folder name (appSlug) / clone slug
 * (app-location.ts isValidCloneSlug) and the marketplace slug rule, so the
 * identity is always a safe path segment AND a safe `--app=<appSlug>` launcher
 * token.
 */
const APP_ID_RE = /^[a-z0-9-]{1,64}$/;

export function isValidAppId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  if (id === '.' || id === '..') return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false;
  return APP_ID_RE.test(id);
}

/**
 * The decision. `ok` -> use `appId` (persist the binding when `bindTo` is set,
 * i.e. first launch). `blocked` -> a first launch with an invalid slug: fail
 * closed like an unresolvable baseline (main.ts shows recovery; nothing is
 * built or run).
 */
export type IdentityDecision =
  | { kind: 'ok'; appId: string; bindTo: string | null; manifestChanged: boolean }
  | { kind: 'blocked'; reason: 'invalid-id'; rawId: string };

/**
 * Resolve the appId to use for this launch.
 *   rawId   : the raw identity for this launch - the install-path segment
 *             (installed launch) or the manifest `slug` from the
 *             (agent-editable) work tree (dev launch; may be undefined / junk).
 *   boundId : the id this install LOCATION was first bound to (core.db), or
 *   null if none yet.
 */
export function resolveAppIdentity(rawId: unknown, boundId: string | null): IdentityDecision {
  const raw = typeof rawId === 'string' ? rawId.trim() : '';
  // Established location: PIN to the bound id, ignore any manifest change (it
  // can never reset the security state). The bound id was validated when bound,
  // so it stays a safe key.
  if (boundId != null) {
    return { kind: 'ok', appId: boundId, bindTo: null, manifestChanged: raw !== boundId };
  }
  // First launch for this location: default a missing slug to 'app', then
  // VALIDATE before it is ever used as a path segment or a security-state key,
  // and bind it.
  const id = raw || 'app';
  if (!isValidAppId(id)) return { kind: 'blocked', reason: 'invalid-id', rawId: String(rawId) };
  return { kind: 'ok', appId: id, bindTo: id, manifestChanged: false };
}
