// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: launch-time baseline resolution. Two guarantees of the review
// gate: "restart with pending changes resolves to exactly the last approved
// oid" (anti-laundering) + "no resolvable baseline -> refuse to launch" (fail
// closed). The decision is a pure function (launch-baseline.ts); here we drive
// it with recording stubs for the four effects and assert both the outcome AND
// which effects were (not) called - so a regression that silently promotes the
// work tree, or persists on a blocked path, fails the suite.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveLaunchBaseline, type BaselineDeps } from '../src/launch-baseline.ts';

/**
 * A recording harness over the injected effects. `promoteThrowsFor` makes
 * promote() reject for a given oid (a lost/corrupt history), so we can exercise
 * the fail-closed branches.
 */
function harness(opts: {
  headNow: string | null;
  persisted: string | null;
  /**
   * oid whose promote() rejects
   */
  promoteThrowsFor?: string;
  /**
   * the app's history repo was entirely wiped (user / uninstaller)
   */
  historyAbsent?: boolean;
}) {
  const calls = { promoted: [] as string[], persisted: [] as string[], snapshots: 0 };
  const deps: BaselineDeps = {
    historyAbsent: () => opts.historyAbsent ?? false,
    snapshot: async () => {
      calls.snapshots++;
      return opts.headNow;
    },
    readPersistedOid: () => opts.persisted,
    promote: async (oid) => {
      calls.promoted.push(oid);
      if (opts.promoteThrowsFor === oid) throw new Error(`history for ${oid} is missing`);
    },
    persistOid: (oid) => {
      calls.persisted.push(oid);
    },
  };
  return { deps, calls };
}

// --- anti-laundering: the persisted oid wins, never the work tree ------------

test('with a persisted baseline, resolves to EXACTLY that oid - not the (edited) work tree', async () => {
  // The work tree HEAD (an un-approved edit from last session) differs from the
  // approved oid.
  const h = harness({ headNow: 'work-tree-EDITED', persisted: 'approved-oid' });
  const d = await resolveLaunchBaseline(h.deps);

  assert.deepEqual(d, { kind: 'run', baselineOid: 'approved-oid', adopted: false });
  assert.deepEqual(h.calls.promoted, ['approved-oid'], 'ONLY the approved oid is promoted');
  assert.ok(!h.calls.promoted.includes('work-tree-EDITED'), 'the work tree is never promoted');
  assert.deepEqual(h.calls.persisted, [], 'a known baseline is not re-persisted');
});

test('the persisted oid is honoured even when the work tree has no commits at all', async () => {
  const h = harness({ headNow: null, persisted: 'approved-oid' });
  const d = await resolveLaunchBaseline(h.deps);
  assert.deepEqual(d, { kind: 'run', baselineOid: 'approved-oid', adopted: false });
  assert.deepEqual(h.calls.promoted, ['approved-oid']);
});

// --- fail closed: an unpromotable approved baseline refuses to run -----------

test('a persisted baseline that cannot be promoted FAILS CLOSED (no work-tree fallback)', async () => {
  const h = harness({
    headNow: 'work-tree-EDITED',
    persisted: 'approved-oid',
    promoteThrowsFor: 'approved-oid', // its history is lost/corrupt
  });
  const d = await resolveLaunchBaseline(h.deps);

  assert.equal(d.kind, 'blocked');
  assert.equal(d.kind === 'blocked' && d.reason, 'persisted-unpromotable');
  assert.equal(d.kind === 'blocked' && d.oid, 'approved-oid');
  assert.match(d.kind === 'blocked' ? d.cause : '', /history for approved-oid is missing/);
  // The laundering guard: we tried ONLY the approved oid, never fell back to
  // the work tree, and adopted nothing.
  assert.deepEqual(h.calls.promoted, ['approved-oid'], 'never attempts the work tree');
  assert.deepEqual(h.calls.persisted, [], 'a blocked launch adopts / persists nothing');
});

// --- first run: adopt the work tree as the first baseline, and persist it ----

test('first run ever (no persisted oid): adopts the work tree and persists it as the baseline', async () => {
  const h = harness({ headNow: 'template-oid', persisted: null });
  const d = await resolveLaunchBaseline(h.deps);

  assert.deepEqual(d, { kind: 'run', baselineOid: 'template-oid', adopted: true });
  assert.deepEqual(h.calls.promoted, ['template-oid'], 'the template is staged into dist');
  assert.deepEqual(h.calls.persisted, ['template-oid'], 'and recorded as the first baseline');
});

test('first-run adoption that fails to stage also FAILS CLOSED (and persists nothing)', async () => {
  const h = harness({ headNow: 'template-oid', persisted: null, promoteThrowsFor: 'template-oid' });
  const d = await resolveLaunchBaseline(h.deps);

  assert.equal(d.kind, 'blocked');
  assert.equal(d.kind === 'blocked' && d.reason, 'first-baseline-failed');
  assert.equal(d.kind === 'blocked' && d.oid, 'template-oid');
  assert.deepEqual(h.calls.persisted, [], 'a failed first stage must not record a baseline');
});

// --- self-heal: a persisted oid whose history was WIPED (uninstall
//     data-delete) re-adopts

test('persisted oid + ENTIRELY WIPED history self-heals: adopts the fresh work tree, not fail-closed', async () => {
  // The uninstall "delete my app + data" path removed the app's history.git
  // while core.db kept its applied oid. On the next launch the repo is absent
  // (re-created empty by ensureRepo, so the fresh template is the only commit).
  // This must NOT fail closed - the caged agent can't wipe the core-owned
  // history, so an absent repo is a user/uninstaller action, safe to
  // re-baseline.
  const h = harness({
    headNow: 'fresh-template-oid',
    persisted: 'stale-approved-oid',
    historyAbsent: true,
  });
  const d = await resolveLaunchBaseline(h.deps);

  assert.deepEqual(d, { kind: 'run', baselineOid: 'fresh-template-oid', adopted: true });
  assert.ok(!h.calls.promoted.includes('stale-approved-oid'), 'never tries the stale, gone oid');
  assert.deepEqual(h.calls.promoted, ['fresh-template-oid'], 'stages the fresh work tree');
  assert.deepEqual(h.calls.persisted, ['fresh-template-oid'], 'overwrites the stale persisted oid');
});

test('the self-heal is ONLY for an absent history: a PRESENT-but-corrupt one still fails closed', async () => {
  // Same stale oid, but the history repo is present (historyAbsent:false) and
  // cannot promote it - that is the laundering/corruption case, which must stay
  // fail-closed even though a work tree exists.
  const h = harness({
    headNow: 'work-tree-EDITED',
    persisted: 'stale-approved-oid',
    promoteThrowsFor: 'stale-approved-oid',
    historyAbsent: false,
  });
  const d = await resolveLaunchBaseline(h.deps);

  assert.equal(d.kind, 'blocked');
  assert.equal(d.kind === 'blocked' && d.reason, 'persisted-unpromotable');
  assert.deepEqual(h.calls.promoted, ['stale-approved-oid'], 'never falls back to the work tree');
  assert.deepEqual(h.calls.persisted, [], 'adopts nothing');
});

// --- empty repo: nothing persisted, nothing committed ------------------------

test('an empty repo (no persisted oid, no commits) runs with a null baseline, promoting nothing', async () => {
  const h = harness({ headNow: null, persisted: null });
  const d = await resolveLaunchBaseline(h.deps);

  assert.deepEqual(d, { kind: 'run', baselineOid: null, adopted: false });
  assert.deepEqual(h.calls.promoted, [], 'nothing to promote');
  assert.deepEqual(h.calls.persisted, [], 'nothing to persist');
});

// --- the snapshot always runs first (normalizes HEAD for the later pending
//     diff)

test('the work tree is snapshotted before the baseline is chosen', async () => {
  const h = harness({ headNow: 'x', persisted: 'y' });
  await resolveLaunchBaseline(h.deps);
  assert.equal(h.calls.snapshots, 1, 'snapshot() is invoked exactly once, up front');
});
