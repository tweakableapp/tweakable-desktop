// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The app-identity resolver (app-identity.ts) + the airgap-laundering it
// prevents.
//
// appId keys ALL of an app's per-app security state - the applied-baseline oid
// (the approval airgap), containment, apply mode - and the core-owned
// dist/history/scratch dirs. Its VALUE is the app's SLUG (= its on-disk apps
// folder name, appSlug): for an installed launch it comes from the install path
// (core-decided), for a DEV launch from the AGENT-EDITABLE tweakable.json
// manifest `slug`. Reading that raw (`manifest.slug || 'app'`) would let a
// manifest-slug change (1) LAUNDER unreviewed code past the gate -
// readAppliedOid(newId) misses, so launch-baseline.ts adopts the current work
// tree as the baseline and runs it UNCONFINED - and (2) TRAVERSE paths (appId
// is a path segment). So the resolver pins appId to the install LOCATION
// (agent-unreachable) and validates it.
//
// These pin: the format validator, the pin-vs-bind decision, and an END-TO-END
// proof (real resolveLaunchBaseline + real core.db) that a manifest-slug change
// does not reset the baseline.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidAppId, resolveAppIdentity } from '../src/app-identity.ts';
import { resolveLaunchBaseline } from '../src/launch-baseline.ts';
import {
  readAppliedOid,
  writeAppliedOid,
  readAppBinding,
  writeAppBinding,
} from '../src/shell-config.ts';
import { freshCoreDb } from './core-db-fixture.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

// --- id format validation (also the path-traversal guard) --------------------

test('isValidAppId accepts slugs (incl. the starter app slugs) and rejects path-unsafe / non-slug ones', () => {
  for (const ok of ['starter-app', 'react-router-starter-app', 'app', 'my-app-2', 'x'.repeat(64)]) {
    assert.ok(isValidAppId(ok), `should accept "${ok}"`);
  }
  for (const bad of [
    '',
    '.',
    '..',
    '../evil',
    '../../etc',
    'a/b',
    'a\\b',
    'x'.repeat(65), // too long
    'a\0b', // NUL
    'a b', // space
    'app/../..',
    'app.tweakable.starter', // a dotted manifest id - not an identity
    'My_App', // uppercase / underscore: not the slug charset (the appSlug is spliced into --app=)
    123 as unknown, // not a string
    null as unknown,
    undefined as unknown,
  ]) {
    assert.ok(!isValidAppId(bad), `should reject ${JSON.stringify(bad)}`);
  }
});

// --- first launch for a location: validate, then bind ------------------------

test('resolveAppIdentity binds a valid slug on first launch (no prior binding)', () => {
  const d = resolveAppIdentity('starter-app', null);
  assert.deepEqual(d, {
    kind: 'ok',
    appId: 'starter-app',
    bindTo: 'starter-app',
    manifestChanged: false,
  });
});

test('resolveAppIdentity defaults a missing slug to "app" on first launch', () => {
  assert.equal(resolveAppIdentity(undefined, null).kind, 'ok');
  assert.equal((resolveAppIdentity('', null) as { appId: string }).appId, 'app');
});

test('resolveAppIdentity FAILS CLOSED on a first-launch invalid/traversal slug', () => {
  for (const bad of ['../../evil', 'a/b', '..', 'x'.repeat(200), 'app.tweakable.starter']) {
    const d = resolveAppIdentity(bad, null);
    assert.equal(d.kind, 'blocked', `"${bad}" must block`);
    assert.equal(d.kind === 'blocked' && d.reason, 'invalid-id');
  }
});

// --- established location: PIN to the bound id, ignore manifest changes ------

test('an established location keeps its bound id when the manifest slug is unchanged', () => {
  const d = resolveAppIdentity('starter-app', 'starter-app');
  assert.deepEqual(d, {
    kind: 'ok',
    appId: 'starter-app',
    bindTo: null,
    manifestChanged: false,
  });
});

test('a CHANGED manifest slug is IGNORED for keying - the app stays pinned to the bound id', () => {
  const d = resolveAppIdentity('evil-app', 'starter-app');
  // appId is the BOUND id, not the manifest's new one; the change is flagged
  // (surfaced as a pending edit) but never rekeys the security state.
  assert.equal(d.kind === 'ok' && d.appId, 'starter-app');
  assert.equal(d.kind === 'ok' && d.bindTo, null);
  assert.equal(d.kind === 'ok' && d.manifestChanged, true);
});

test('even a TRAVERSAL manifest slug is ignored for an established app (no path escape)', () => {
  // The bound id was validated when bound, so pinning to it means an
  // established app can never be tricked into a "../.." dist/history/scratch
  // path by a later manifest edit.
  const d = resolveAppIdentity('../../../../tmp/pwn', 'starter-app');
  assert.equal(d.kind === 'ok' && d.appId, 'starter-app');
});

test('a location bound under a dotted id stays pinned to it (existing profiles keep their store)', () => {
  // An existing dev profile may be bound to a dotted id such as
  // "app.tweakable.desktop-electron.starter-app". The pin honours whatever was
  // bound (validated at bind time), so its history / baseline are not orphaned;
  // the new manifest slug merely shows as a change.
  const d = resolveAppIdentity('starter-app', 'app.tweakable.desktop-electron.starter-app');
  assert.equal(d.kind === 'ok' && d.appId, 'app.tweakable.desktop-electron.starter-app');
  assert.equal(d.kind === 'ok' && d.manifestChanged, true);
});

// --- END-TO-END: the laundering the binding prevents -------------------------

test('e2e: changing the manifest slug does not launder the work tree past the airgap', async (t) => {
  freshCoreDb(t);
  // The stable install location (install-flow.ts resolveAppDir); the agent
  // can't change it.
  const location = '/apps/my-app';
  const APPROVED = 'APPROVED_reviewed_commit';
  const MALICIOUS = 'MALICIOUS_unreviewed_worktree';

  // First launch: bind the location to the starter slug and record an approved
  // baseline.
  const first = resolveAppIdentity('starter-app', readAppBinding(location));
  assert.equal(first.kind, 'ok');
  if (first.kind === 'ok' && first.bindTo) writeAppBinding(context, location, first.bindTo);
  const boundAppId = first.kind === 'ok' ? first.appId : '';
  writeAppliedOid(context, boundAppId, APPROVED); // the user has been curating + approving this app

  // The agent now changes tweakable.json's "slug" and leaves malicious edits in
  // the work tree.
  // Next launch resolves identity AGAINST THE STORED BINDING, so the effective
  // appId is still the bound one - readAppliedOid finds the APPROVED baseline,
  // not a fresh miss.
  const next = resolveAppIdentity('evil-app', readAppBinding(location));
  assert.equal(next.kind === 'ok' && next.appId, boundAppId, 'appId stays pinned to the bound id');

  const effectiveAppId = next.kind === 'ok' ? next.appId : '';
  const decision = await resolveLaunchBaseline({
    snapshot: async () => MALICIOUS, // the work tree holds the agent's unreviewed edits
    readPersistedOid: () => readAppliedOid(effectiveAppId),
    promote: async () => {},
    persistOid: (o) => writeAppliedOid(context, effectiveAppId, o),
    historyAbsent: () => false, // the history repo is present here (the approved baseline promotes)
  });

  // The airgap holds: the APPROVED commit runs, the unreviewed work tree is NOT
  // adopted.
  assert.deepEqual(decision, { kind: 'run', baselineOid: APPROVED, adopted: false });
  assert.notEqual(
    decision.kind === 'run' && decision.baselineOid,
    MALICIOUS,
    'the unreviewed work tree must never be adopted via a slug change',
  );
});
