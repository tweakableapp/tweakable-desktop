// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the shell-owned config store (shell-config.ts). This is where the
// SHELL-OWNED INVARIANTS are persisted, OUTSIDE every app payload so the
// malleable app can never reach them: each app's containment level, apply mode,
// and applied baseline are keyed PER APP. The invariant that matters most for
// the cage is ISOLATION: writing one app's record must never clobber or widen a
// SIBLING app's - otherwise app A's agent could weaken app B's confinement.
//
// Runs headless via the node:sqlite-backed core.db (see core-db-fixture.ts).
//==============================================================================

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { freshCoreDb, test } from './core-db-fixture.ts';
import {
  readConfig,
  writeConfig,
  readContainment,
  writeContainment,
  readApplyMode,
  writeApplyMode,
  readDataAccess,
  readOutsideGuard,
  readUserInstructions,
  writeOutsideGuard,
  writeUserInstructions,
  readReproDataCopyAllowed,
  readRuntimeMode,
  writeDataAccess,
  writeReproDataCopyAllowed,
  writeRuntimeMode,
  readTypeCheckMode,
  writeTypeCheckMode,
  readAppliedOid,
  writeAppliedOid,
  clearAppBaselineState,
  clearBaselineStateForAllClones,
  forgetAppState,
  readAppBinding,
  writeAppBinding,
  readLinkedFolder,
  readAllLinkedFolders,
  writeLinkedFolder,
  deleteLinkedFolder,
  readLastGoodOid,
  writeLastGoodOid,
  readCloneMeta,
  writeCloneMeta,
  readWinCageGrants,
  writeWinCageGrants,
} from '../src/shell-config.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

test('a fresh core.db starts from an empty config', (t) => {
  freshCoreDb(t);
  assert.deepEqual(readConfig(), {});
});

test('a never-configured app resolves to the safe Confined default', (t) => {
  freshCoreDb(t);
  const c = readContainment('app.tweakable.unseen');
  assert.equal(c.level, 'confined');
  assert.equal(c.networkAllowAll, false);
  assert.deepEqual(c.extraReadPaths, []);
});

test('writeContainment persists a normalized record (relative grants dropped)', (t) => {
  freshCoreDb(t);
  const saved = writeContainment(context, 'app.a', {
    level: 'extended',
    extraReadPaths: ['/data/ro', 'relative/climb'],
    networkAllowAll: true,
  });
  assert.equal(saved.level, 'extended');
  assert.deepEqual(saved.extraReadPaths, ['/data/ro']); // the relative path is stripped
  assert.equal(saved.networkAllowAll, true);
  // It round-trips through the DB.
  assert.deepEqual(readContainment('app.a'), saved);
});

test("ISOLATION: writing one app's containment never touches a sibling's cage", (t) => {
  freshCoreDb(t);
  // App A is left at the Confined default (unwritten). App B is widened to
  // Unconfined.
  writeContainment(context, 'app.b', { level: 'unconfined' });
  // Then App A is written (a narrow, unrelated change).
  writeContainment(context, 'app.a', { level: 'extended', extraReadPaths: ['/a/ro'] });
  // Writing B then A must not have changed the OTHER app's stored level.
  assert.equal(readContainment('app.b').level, 'unconfined', 'B must keep its own level');
  assert.equal(readContainment('app.a').level, 'extended', 'A must keep its own level');
  // And widening A must not have widened B (the whole point of per-app keying).
  writeContainment(context, 'app.a', { level: 'unconfined' });
  assert.equal(readContainment('app.b').level, 'unconfined');
  // Both records coexist in the map.
  assert.deepEqual(Object.keys(readConfig().containment ?? {}).sort(), ['app.a', 'app.b']);
});

test('apply mode defaults to the safe manual gate and is keyed per app', (t) => {
  freshCoreDb(t);
  assert.equal(readApplyMode('app.a'), 'manual'); // unwritten -> manual
  writeApplyMode(context, 'app.a', 'hot');
  writeApplyMode(context, 'app.b', 'manual');
  assert.equal(readApplyMode('app.a'), 'hot');
  // A corrupt/unknown stored value still fails safe on read
  // (normalizeApplyMode).
  writeApplyMode(context, 'app.b', 'auto' as never);
  assert.equal(readApplyMode('app.b'), 'manual');
  // Writing B did not flip A's gate.
  assert.equal(readApplyMode('app.a'), 'hot');
});

// What the assistant gets of an app's data without asking (data-access.ts):
// nothing unless the user chose a wider level, for that app only.
test('the data access level is "ask" by default, keyed per app, and unknown values are "ask"', (t) => {
  freshCoreDb(t);
  assert.equal(readDataAccess('app.a'), 'ask');
  assert.equal(writeDataAccess(context, 'app.a', 'all'), 'all');
  assert.equal(readDataAccess('app.a'), 'all');
  // Another app is not touched.
  assert.equal(readDataAccess('app.b'), 'ask');
  assert.equal(writeDataAccess(context, 'app.b', 'read'), 'read');
  assert.equal(readDataAccess('app.a'), 'all');
  // Anything unknown is the safe level.
  assert.equal(writeDataAccess(context, 'app.b', 'everything' as never), 'ask');
  assert.equal(writeDataAccess(context, 'app.a', true as never), 'ask');
  assert.equal(readDataAccess('app.a'), 'ask');
});

// "Always allow a copy of my data in the assistant's test copies": the agent
// has no access to the app's data, so only a stored literal true lets its
// throwaway copy start on a copy of it without asking.
test('the data-copy permission is off by default, keyed per app, and on only for a literal true', (t) => {
  freshCoreDb(t);
  assert.equal(readReproDataCopyAllowed('app.a'), false);
  assert.equal(writeReproDataCopyAllowed(context, 'app.a', true), true);
  assert.equal(readReproDataCopyAllowed('app.a'), true);
  // Another app is not touched.
  assert.equal(readReproDataCopyAllowed('app.b'), false);
  // Anything but true is a no.
  assert.equal(writeReproDataCopyAllowed(context, 'app.b', 'yes' as never), false);
  assert.equal(writeReproDataCopyAllowed(context, 'app.b', 1 as never), false);
  assert.equal(readReproDataCopyAllowed('app.b'), false);
  // Off again.
  assert.equal(writeReproDataCopyAllowed(context, 'app.a', false), false);
  assert.equal(readReproDataCopyAllowed('app.a'), false);
});

test('runtime mode defaults to stable, honors an env fallback, and is keyed per app', (t) => {
  freshCoreDb(t);
  // Unwritten + no env default -> stable-mode ('prod').
  assert.equal(readRuntimeMode('app.a'), 'prod');
  // Unwritten but the low-level env opt-in says dev -> dev (the seed the toggle
  // supersedes).
  assert.equal(readRuntimeMode('app.a', 'dev'), 'dev');
  // Once a value is STORED, it wins over the env default.
  writeRuntimeMode(context, 'app.a', 'dev');
  writeRuntimeMode(context, 'app.b', 'prod');
  assert.equal(readRuntimeMode('app.a', 'prod'), 'dev'); // stored dev beats env prod
  assert.equal(readRuntimeMode('app.b', 'dev'), 'prod'); // stored prod beats env dev
  // A corrupt/unknown stored value fails safe to stable-mode on read
  // (normalizeRuntimeMode).
  writeRuntimeMode(context, 'app.b', 'edit' as never);
  assert.equal(readRuntimeMode('app.b'), 'prod');
  // Writing B did not touch A's runtime.
  assert.equal(readRuntimeMode('app.a'), 'dev');
});

test('type-check mode defaults to ask, round-trips, fails safe, and is keyed per app', (t) => {
  freshCoreDb(t);
  // Unwritten -> the default 'ask'.
  assert.equal(readTypeCheckMode('app.a'), 'ask');
  // Stored values round-trip, per app.
  writeTypeCheckMode(context, 'app.a', 'automatic');
  writeTypeCheckMode(context, 'app.b', 'never');
  assert.equal(readTypeCheckMode('app.a'), 'automatic');
  assert.equal(readTypeCheckMode('app.b'), 'never');
  // A corrupt/unknown stored value fails safe to 'ask' on read
  // (normalizeTypeCheckMode).
  writeTypeCheckMode(context, 'app.b', 'auto' as never);
  assert.equal(readTypeCheckMode('app.b'), 'ask');
  // Writing B did not touch A's mode.
  assert.equal(readTypeCheckMode('app.a'), 'automatic');
});

test('applied baseline oid: null until set, then round-trips, keyed per app', (t) => {
  freshCoreDb(t);
  assert.equal(readAppliedOid('app.a'), null);
  writeAppliedOid(context, 'app.a', 'deadbeef');
  writeAppliedOid(context, 'app.b', 'cafef00d');
  assert.equal(readAppliedOid('app.a'), 'deadbeef');
  assert.equal(readAppliedOid('app.b'), 'cafef00d');
  // Re-applying A moves only A's baseline.
  writeAppliedOid(context, 'app.a', 'feedface');
  assert.equal(readAppliedOid('app.a'), 'feedface');
  assert.equal(readAppliedOid('app.b'), 'cafef00d');
});

test('last-good oid: null until set, then round-trips, keyed per app', (t) => {
  freshCoreDb(t);
  assert.equal(readLastGoodOid('app.a'), null); // no version ever proved healthy yet
  writeLastGoodOid(context, 'app.a', 'good1111');
  writeLastGoodOid(context, 'app.b', 'good2222');
  assert.equal(readLastGoodOid('app.a'), 'good1111');
  assert.equal(readLastGoodOid('app.b'), 'good2222');
  // A newer healthy launch advances only that app's last-good.
  writeLastGoodOid(context, 'app.a', 'good3333');
  assert.equal(readLastGoodOid('app.a'), 'good3333');
  assert.equal(readLastGoodOid('app.b'), 'good2222');
});

test('last-good and applied oids are independent per-app maps', (t) => {
  freshCoreDb(t);
  // The two baselines coexist without clobbering each other (recovery can roll
  // the applied baseline back to the last-good while both stay recorded).
  writeAppliedOid(context, 'app.a', 'applied00');
  writeLastGoodOid(context, 'app.a', 'lastgood0');
  assert.equal(readAppliedOid('app.a'), 'applied00');
  assert.equal(readLastGoodOid('app.a'), 'lastgood0');
  // Writing one does not disturb the other.
  writeAppliedOid(context, 'app.a', 'applied11');
  assert.equal(readLastGoodOid('app.a'), 'lastgood0');
});

test("clearAppBaselineState: forgets one app's applied + last-good oids, never a sibling's", (t) => {
  freshCoreDb(t);
  // Two apps, each with both baselines recorded.
  writeAppliedOid(context, 'app.a', 'applied.a');
  writeLastGoodOid(context, 'app.a', 'good.a');
  writeAppliedOid(context, 'app.b', 'applied.b');
  writeLastGoodOid(context, 'app.b', 'good.b');
  // The human-gated reset forgets ONLY app.a's baseline state (so its next
  // launch adopts the work tree).
  clearAppBaselineState(context, 'app.a');
  assert.equal(readAppliedOid('app.a'), null);
  assert.equal(readLastGoodOid('app.a'), null);
  // The sibling app is completely untouched.
  assert.equal(readAppliedOid('app.b'), 'applied.b');
  assert.equal(readLastGoodOid('app.b'), 'good.b');
  // Idempotent: clearing an app with nothing recorded is a no-op that does not
  // throw.
  clearAppBaselineState(context, 'app.never');
  assert.equal(readAppliedOid('app.never'), null);
});

test('per-clone baseline keying: each clone (appId/slug) round-trips + isolates from its siblings', (t) => {
  freshCoreDb(t);
  // Two clones of ONE app (same appId, different slug) plus a clone of a
  // DIFFERENT app. Under the template + clone model these are keyed by the
  // per-clone STORE KEY `<appId>/<slug>`.
  writeAppliedOid(context, 'app.a/main', 'applied.a.main');
  writeLastGoodOid(context, 'app.a/main', 'good.a.main');
  writeAppliedOid(context, 'app.a/copy-2', 'applied.a.copy2');
  writeAppliedOid(context, 'app.b/main', 'applied.b.main');
  // Each clone keeps its own baseline.
  assert.equal(readAppliedOid('app.a/main'), 'applied.a.main');
  assert.equal(readAppliedOid('app.a/copy-2'), 'applied.a.copy2');
  assert.equal(readAppliedOid('app.b/main'), 'applied.b.main');
  // Resetting ONE clone leaves the app's other clone and other apps untouched.
  clearAppBaselineState(context, 'app.a/main');
  assert.equal(readAppliedOid('app.a/main'), null);
  assert.equal(readLastGoodOid('app.a/main'), null);
  assert.equal(readAppliedOid('app.a/copy-2'), 'applied.a.copy2');
  assert.equal(readAppliedOid('app.b/main'), 'applied.b.main');
});

test('clearBaselineStateForAllClones: wipes an app + ALL its clones, never another app', (t) => {
  freshCoreDb(t);
  // The `--reset-app <appId>` CLI removes the whole `apps/<appId>` tree, so it
  // must forget the bare `<appId>` key (a dev launch) AND every
  // `<appId>/<slug>` clone key - but no other app's.
  writeAppliedOid(context, 'app.a', 'applied.a.bare');
  writeAppliedOid(context, 'app.a/main', 'applied.a.main');
  writeLastGoodOid(context, 'app.a/main', 'good.a.main');
  writeAppliedOid(context, 'app.a/copy-2', 'applied.a.copy2');
  writeAppliedOid(context, 'app.b/main', 'applied.b.main');
  writeLastGoodOid(context, 'app.b/main', 'good.b.main');
  clearBaselineStateForAllClones(context, 'app.a');
  // Every app.a key (bare + both clones) is removed.
  assert.equal(readAppliedOid('app.a'), null);
  assert.equal(readAppliedOid('app.a/main'), null);
  assert.equal(readLastGoodOid('app.a/main'), null);
  assert.equal(readAppliedOid('app.a/copy-2'), null);
  // A DIFFERENT app whose id merely shares the prefix as a path SEGMENT is
  // untouched (prefix is `app.a/`, so `app.b/*` never matches; and a
  // hypothetical `app.ab/main` would not either).
  assert.equal(readAppliedOid('app.b/main'), 'applied.b.main');
  assert.equal(readLastGoodOid('app.b/main'), 'good.b.main');
});

test('the outside-text guard: what it keeps per app, and the instructions the user saved', (t) => {
  freshCoreDb(t);
  const nothing = { text: false, data: false };
  // Never written: nothing held.
  assert.deepEqual(readOutsideGuard('app.a'), { hotHeld: false, terminal: nothing });
  // A part is written, the rest kept.
  assert.deepEqual(writeOutsideGuard(context, 'app.a', { hotHeld: true }), {
    hotHeld: true,
    terminal: nothing,
  });
  writeOutsideGuard(context, 'app.a', { terminal: { text: true, data: false } });
  assert.deepEqual(readOutsideGuard('app.a'), {
    hotHeld: true,
    terminal: { text: true, data: false },
  });
  writeOutsideGuard(context, 'app.a', { hotHeld: false });
  assert.deepEqual(readOutsideGuard('app.a'), {
    hotHeld: false,
    terminal: { text: true, data: false },
  });
  // Per app; a stored value that is not the shape reads as nothing.
  assert.deepEqual(readOutsideGuard('app.b'), { hotHeld: false, terminal: nothing });
  writeOutsideGuard(context, 'app.b', {
    hotHeld: 'yes' as unknown as boolean,
    terminal: { text: 1, data: true } as unknown as { text: boolean; data: boolean },
  });
  assert.deepEqual(readOutsideGuard('app.b'), {
    hotHeld: false,
    terminal: { text: false, data: true },
  });

  // The instructions the user saved and has not applied yet: a text (an empty
  // one too: they emptied them), or none.
  assert.equal(readUserInstructions('app.a'), null);
  writeUserInstructions(context, 'app.a', 'Use tabs.\n');
  writeUserInstructions(context, 'app.b', '');
  assert.equal(readUserInstructions('app.a'), 'Use tabs.\n');
  assert.equal(readUserInstructions('app.b'), '');
  writeUserInstructions(context, 'app.a', null);
  assert.equal(readUserInstructions('app.a'), null);
  assert.equal(readUserInstructions('app.b'), '');
});

test('forgetAppState: forgets every per-app record of an app + its clones, never another app', (t) => {
  freshCoreDb(t);
  // `--remove-app <appId>` deletes the app for good, so every store-keyed map
  // must lose the bare `<appId>` key and every `<appId>/<slug>` key, and the
  // install-location bindings under the removed app's dir - but no sibling
  // app's record, and no binding of the same id elsewhere.
  const root = path.join(os.tmpdir(), 'twk-forget', 'apps', 'app.a', '1');
  writeAppliedOid(context, 'app.a/main', 'applied.a.main');
  writeLastGoodOid(context, 'app.a/main', 'good.a.main');
  writeApplyMode(context, 'app.a/main', 'hot');
  writeApplyMode(context, 'app.a', 'hot');
  writeCloneMeta(context, 'app.a/main', {
    displayName: 'A',
    createdAt: 1,
    fromTemplateVersion: null,
  });
  writeAppBinding(context, path.join(root, 'user-apps', 'main'), 'app.a');
  writeAppBinding(context, '/elsewhere/dev/app-a', 'app.a');
  writeWinCageGrants(context, 'app.a/main', [{ profile: 'Tweakable.Cage.a', path: 'C:\\shared' }]);
  writeAppliedOid(context, 'app.ab/main', 'applied.ab.main');
  writeApplyMode(context, 'app.b/main', 'hot');
  writeCloneMeta(context, 'app.b/main', {
    displayName: 'B',
    createdAt: 2,
    fromTemplateVersion: null,
  });
  writeAppBinding(context, path.join(root, '..', '..', 'app.b', '1', 'user-apps', 'main'), 'app.b');
  // What the user allowed the assistant on this app's data, and what the
  // outside-text guard kept: a later app of the same id starts clean.
  writeDataAccess(context, 'app.a/main', 'all');
  writeReproDataCopyAllowed(context, 'app.a/main', true);
  writeOutsideGuard(context, 'app.a/main', { hotHeld: true });
  writeUserInstructions(context, 'app.a/main', 'Use tabs.');
  writeDataAccess(context, 'app.b/main', 'read');
  writeUserInstructions(context, 'app.b/main', 'Use spaces.');
  forgetAppState(context, 'app.a', root);
  assert.equal(readDataAccess('app.a/main'), 'ask');
  assert.equal(readReproDataCopyAllowed('app.a/main'), false);
  assert.equal(readOutsideGuard('app.a/main').hotHeld, false);
  assert.equal(readUserInstructions('app.a/main'), null);
  assert.equal(readDataAccess('app.b/main'), 'read');
  assert.equal(readUserInstructions('app.b/main'), 'Use spaces.');
  assert.equal(readAppliedOid('app.a/main'), null);
  assert.equal(readLastGoodOid('app.a/main'), null);
  assert.equal(readApplyMode('app.a/main'), 'manual');
  assert.equal(readApplyMode('app.a'), 'manual');
  assert.equal(readCloneMeta('app.a/main'), null);
  assert.equal(readAppBinding(path.join(root, 'user-apps', 'main')), null);
  // A binding of the same id OUTSIDE the removed dir (e.g. a dev tree) is not
  // this install's.
  assert.equal(readAppBinding('/elsewhere/dev/app-a'), 'app.a');
  // Recorded cage grants stay: a revoke that failed must still be retried
  // later.
  assert.equal(readWinCageGrants('app.a/main').length, 1);
  // Siblings, including one whose id merely starts with the same letters, are
  // untouched.
  assert.equal(readAppliedOid('app.ab/main'), 'applied.ab.main');
  assert.equal(readApplyMode('app.b/main'), 'hot');
  assert.equal(readCloneMeta('app.b/main')?.displayName, 'B');
  assert.equal(
    readAppBinding(path.join(root, '..', '..', 'app.b', '1', 'user-apps', 'main')),
    'app.b',
  );
});

test('clone metadata: null until written, then round-trips, isolates siblings, and deletes', (t) => {
  freshCoreDb(t);
  // Unknown clone -> null (the Core then falls back to the on-disk slug as the
  // display name).
  assert.equal(readCloneMeta('app.a/main'), null);
  // Two clones of one app + a clone of another, each with its own record keyed
  // by store key.
  writeCloneMeta(context, 'app.a/main', {
    displayName: 'Main',
    createdAt: 111,
    fromTemplateVersion: '1.0.0',
  });
  writeCloneMeta(context, 'app.a/copy-2', { displayName: 'My Copy', createdAt: 222 });
  writeCloneMeta(context, 'app.b/main', {
    displayName: 'Other',
    createdAt: 333,
    fromTemplateVersion: '2.0.0',
  });
  assert.deepEqual(readCloneMeta('app.a/main'), {
    displayName: 'Main',
    createdAt: 111,
    fromTemplateVersion: '1.0.0',
  });
  // An omitted template version normalizes to null on read.
  assert.deepEqual(readCloneMeta('app.a/copy-2'), {
    displayName: 'My Copy',
    createdAt: 222,
    fromTemplateVersion: null,
  });
  // A record with no display name is treated as absent (fail to the slug
  // fallback), not returned blank.
  writeConfig(context, { cloneMeta: { 'app.c/main': { displayName: '', createdAt: 5 } } });
  assert.equal(readCloneMeta('app.c/main'), null);
});

test('clone metadata: the stable export id round-trips + survives a re-write', (t) => {
  freshCoreDb(t);
  // The per-copy export id must PERSIST so a re-export reuses it and the
  // receiver updates in place.
  writeCloneMeta(context, 'app.a/main', {
    displayName: 'Main',
    createdAt: 111,
    fromTemplateVersion: '1.0.0',
    exportId: 'k3n8x2p9qwer',
  });
  assert.equal(readCloneMeta('app.a/main')?.exportId, 'k3n8x2p9qwer');
  // A later write that carries the id forward keeps it (e.g. a rename spreading
  // the existing record).
  const existing = readCloneMeta('app.a/main');
  writeCloneMeta(context, 'app.a/main', { ...existing!, displayName: 'Renamed' });
  assert.equal(readCloneMeta('app.a/main')?.displayName, 'Renamed');
  assert.equal(readCloneMeta('app.a/main')?.exportId, 'k3n8x2p9qwer');
  // A copy that has never been exported has no id.
  writeCloneMeta(context, 'app.a/copy-2', { displayName: 'Copy', createdAt: 222 });
  assert.equal(readCloneMeta('app.a/copy-2')?.exportId, undefined);
});

test('clone metadata: the export id survives a re-write of the record', (t) => {
  freshCoreDb(t);
  writeCloneMeta(context, 'app.a/main', {
    displayName: 'Main',
    createdAt: 333,
    fromTemplateVersion: '1.21.67',
  });
  const existing = readCloneMeta('app.a/main');
  writeCloneMeta(context, 'app.a/main', { ...existing!, exportId: 'abc123def456' });
  writeCloneMeta(context, 'app.a/main', {
    ...readCloneMeta('app.a/main')!,
    displayName: 'Renamed',
  });
  assert.equal(readCloneMeta('app.a/main')?.exportId, 'abc123def456');
  assert.equal(readCloneMeta('app.a/main')?.displayName, 'Renamed');
});

// A New app's copy is marked (its Remove note differs); the mark survives a
// re-write that spreads the record (ensureAppExportId), and only `true` counts.
test('clone metadata: the "made with New app" mark round-trips, absent otherwise', (t) => {
  freshCoreDb(t);
  writeCloneMeta(context, 'local-abc/main', { displayName: 'main', createdAt: 1, newApp: true });
  writeCloneMeta(context, 'local-abc/main', {
    ...readCloneMeta('local-abc/main')!,
    exportId: 'abc',
  });
  assert.equal(readCloneMeta('local-abc/main')?.newApp, true);
  writeCloneMeta(context, 'app.a/main', { displayName: 'main', createdAt: 2 });
  assert.equal(readCloneMeta('app.a/main')?.newApp, undefined);
  writeConfig(context, {
    cloneMeta: { 'app.b/main': { displayName: 'main', createdAt: 3, newApp: 'yes' as never } },
  });
  assert.equal(readCloneMeta('app.b/main')?.newApp, undefined);
});

test('Windows cage grants: empty by default, round-trip per app, an empty write drops the key', (t) => {
  freshCoreDb(t);
  const g = { profile: 'Tweakable.Cage.aaaa', path: 'C:\\p\\one' };
  assert.deepEqual(readWinCageGrants('app.a/main'), []);
  writeWinCageGrants(context, 'app.a/main', [g, { profile: '', path: 'C:\\bad' }]);
  writeWinCageGrants(context, 'app.a/copy', [{ ...g, path: 'C:\\p\\two' }]);
  assert.deepEqual(readWinCageGrants('app.a/main'), [g]); // the malformed entry is dropped
  assert.deepEqual(readWinCageGrants('app.a/copy'), [{ ...g, path: 'C:\\p\\two' }]);
  writeWinCageGrants(context, 'app.a/main', []);
  assert.equal(readConfig().winCageGrants?.['app.a/main'], undefined);
  assert.deepEqual(readWinCageGrants('app.a/copy'), [{ ...g, path: 'C:\\p\\two' }]);
});

test('assistant "always in front" pin: absent by default, round-trips, survives merges', (t) => {
  freshCoreDb(t);
  // Unset by default - the IPC handler reads it as `=== true`, so absent means
  // "not pinned".
  assert.equal(readConfig().assistantAlwaysOnTop, undefined);
  assert.notEqual(readConfig().assistantAlwaysOnTop === true, true);
  // Turning it on round-trips through the DB.
  writeConfig(context, { assistantAlwaysOnTop: true });
  assert.equal(readConfig().assistantAlwaysOnTop, true);
  // An unrelated write must not clear the pin (shallow merge preserves it).
  writeConfig(context, { assistantZoom: 1.25 });
  assert.equal(readConfig().assistantAlwaysOnTop, true);
  // And it can be turned back off.
  writeConfig(context, { assistantAlwaysOnTop: false });
  assert.equal(readConfig().assistantAlwaysOnTop, false);
});

test('assistant "Dev Tools" button: hidden by default, round-trips, survives merges', (t) => {
  freshCoreDb(t);
  // Unset by default - the IPC handler reads it as `=== true`, so absent means
  // "hidden".
  assert.equal(readConfig().assistantDevToolsButtonVisible, undefined);
  writeConfig(context, { assistantDevToolsButtonVisible: true });
  assert.equal(readConfig().assistantDevToolsButtonVisible, true);
  writeConfig(context, { assistantZoomControlVisible: false });
  assert.equal(readConfig().assistantDevToolsButtonVisible, true);
  writeConfig(context, { assistantDevToolsButtonVisible: false });
  assert.equal(readConfig().assistantDevToolsButtonVisible, false);
});

test('writeConfig merges shallowly: an unrelated write preserves the per-app maps', (t) => {
  freshCoreDb(t);
  writeContainment(context, 'app.a', { level: 'extended' });
  writeApplyMode(context, 'app.a', 'hot');
  // A global settings change must not wipe the containment / applyMode maps.
  writeConfig(context, { aiModel: 'claude-opus-5' });
  assert.equal(readConfig().aiModel, 'claude-opus-5');
  assert.equal(readContainment('app.a').level, 'extended');
  assert.equal(readApplyMode('app.a'), 'hot');
});

test('linked folder records: per copy, normalized, patchable, deletable', (t) => {
  freshCoreDb(t);
  assert.equal(readLinkedFolder('app.a/main'), null);
  assert.equal(
    writeLinkedFolder(context, 'app.a/main', { exportOnApply: false }),
    null,
    'no record to patch',
  );
  const oid = 'a'.repeat(40);
  const rec = writeLinkedFolder(context, 'app.a/main', {
    folder: '/home/u/repo',
    lastExportedOid: oid,
  });
  assert.deepEqual(rec, {
    folder: '/home/u/repo',
    exportOnApply: true,
    offerCommit: true,
    lastExportedOid: oid,
    lastExportAt: null,
    importedOids: [],
    messageFromOid: null,
    commitData: false,
    dataFingerprint: null,
    dataHash: null,
    dataWrittenAt: null,
  });
  // "Commit the data too": off by default, patchable, and its last write
  // recorded beside it.
  const data = writeLinkedFolder(context, 'app.a/main', {
    commitData: true,
    dataFingerprint: 'data.db:1:2',
    dataHash: 'sha256:x',
    dataWrittenAt: 5,
  });
  assert.deepEqual(
    [data?.commitData, data?.dataFingerprint, data?.dataHash, data?.dataWrittenAt, data?.folder],
    [true, 'data.db:1:2', 'sha256:x', 5, '/home/u/repo'],
  );
  writeLinkedFolder(context, 'app.a/copy', { folder: '/home/u/other' });
  assert.equal(
    writeLinkedFolder(context, 'app.a/main', { exportOnApply: false })?.folder,
    '/home/u/repo',
  );
  assert.equal(readLinkedFolder('app.a/main')?.exportOnApply, false);
  assert.equal(
    writeLinkedFolder(context, 'app.a/main', { offerCommit: false })?.offerCommit,
    false,
  );
  assert.equal(readLinkedFolder('app.a/main')?.exportOnApply, false, 'a patch keeps the rest');
  assert.deepEqual(Object.keys(readAllLinkedFolders()).sort(), ['app.a/copy', 'app.a/main']);
  // Untrusted stored JSON: a bad oid reads back as null, a record without a
  // folder as no record.
  writeConfig(context, {
    linkedFolder: {
      'app.a/main': {
        folder: '/x',
        lastExportedOid: 'not-an-oid',
        importedOids: [oid, 'nope', 42, 'b'.repeat(40)],
        commitData: 'yes',
        dataWrittenAt: 'soon',
      },
      'app.a/bad': { exportOnApply: true },
    } as never,
  });
  assert.equal(readLinkedFolder('app.a/main')?.lastExportedOid, null);
  assert.deepEqual(readLinkedFolder('app.a/main')?.importedOids, [oid, 'b'.repeat(40)]);
  assert.equal(readLinkedFolder('app.a/main')?.commitData, false, 'only a real true turns it on');
  assert.equal(readLinkedFolder('app.a/main')?.dataWrittenAt, null);
  assert.equal(readLinkedFolder('app.a/bad'), null);
  deleteLinkedFolder(context, 'app.a/main');
  assert.equal(readLinkedFolder('app.a/main'), null);
});
