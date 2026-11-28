// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license-gate.ts unit tests: the pure kitOk && appOk launch decision + the
// Tweakable Pro rule (a serial unlocks a paid item when the item's proSince <=
// the serial's updatesUntil).
//
// Covers the whole truth table - free items (inert gate), Pro unlock (inside /
// outside / on the edge of the window, renewals stacking, an item with no
// proSince), trial countdown, trial expiry blocking the launch, the AND across
// both items, and that trials are started/advanced in nextStore. Plus a Pro
// FEATURE with a trial (evaluateFeatureTrial: the Claude Code terminal) on the
// same trial rule. No filesystem, no real clock.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLOCK_SLACK_SECONDS,
  DEFAULT_TRIAL_MS,
  evaluateFeatureTrial,
  evaluateLicense,
  featureTrialKey,
  includedInWindow,
  latestUpdatesUntil,
  licenseBadge,
  serialUnlockingItem,
  type GateItem,
} from '../src/license-gate.ts';
import { emptyLicenseStore, trialKey } from '../src/license-store.ts';
import type { SerialPayload } from '../src/serial-token.ts';

/**
 * seconds
 */
const DAY = 86400;
const T0 = 1_758_000_000;

function kitItem(over: Partial<GateItem> = {}): GateItem {
  return { itemType: 'kit', itemSlug: 'my-kit', major: 2, paid: false, ...over };
}

function appItem(over: Partial<GateItem> = {}): GateItem {
  return { itemType: 'app', itemSlug: 'my-app', major: 1, paid: false, ...over };
}

/**
 * A verified Pro serial payload (these tests feed the gate ALREADY-verified
 * payloads; signature checking is serial-token.ts's job).
 */
function serial(updatesUntil: string, name = 'Ada Lovelace'): SerialPayload {
  return {
    kid: 'k',
    sid: `sid-${Math.random().toString(36).slice(2)}`,
    name,
    ed: 'pro',
    iat: T0,
    updatesUntil,
  };
}

//==========================================
// Free items: the gate is inert (our base kit).
//==========================================
test('a free Kit + free app always runs, both unlocked-free', () => {
  const d = evaluateLicense([kitItem(), appItem()], [], emptyLicenseStore(), T0);
  assert.equal(d.allowed, true);
  assert.deepEqual(
    d.statuses.map((s) => s.state),
    ['unlocked-free', 'unlocked-free'],
  );
  assert.equal(Object.keys(d.nextStore.trials).length, 0, 'no trial started for free items');
});

//==========================================
// Pro unlock: proSince <= updatesUntil.
//==========================================
test('a paid app that shipped inside the Pro window is unlocked-serial and runs', () => {
  const app = appItem({ paid: true, proSince: '2026-11-15' });
  const d = evaluateLicense([app], [serial('2027-11-01')], emptyLicenseStore(), T0);
  assert.equal(d.allowed, true);
  assert.equal(d.statuses[0].state, 'unlocked-serial');
});

test('a paid app that shipped ON the last day of the window is still included', () => {
  const app = appItem({ paid: true, proSince: '2027-11-01' });
  const d = evaluateLicense([app], [serial('2027-11-01')], emptyLicenseStore(), T0);
  assert.equal(d.statuses[0].state, 'unlocked-serial');
});

test('a paid app (or a new major) that shipped AFTER the window is NOT unlocked (falls to trial)', () => {
  const app = appItem({ paid: true, major: 2, proSince: '2027-11-02' });
  const d = evaluateLicense([app], [serial('2027-11-01')], emptyLicenseStore(), T0);
  assert.equal(d.statuses[0].state, 'trial');
});

test('an OLDER major keeps working after the window ends ("keep what you bought")', () => {
  // The buyer's window ended before major 2 shipped; major 1 (inside it) stays
  // unlocked for good.
  const v1 = appItem({ paid: true, major: 1, proSince: '2026-11-15' });
  const d = evaluateLicense([v1], [serial('2027-11-01')], emptyLicenseStore(), T0);
  assert.equal(d.statuses[0].state, 'unlocked-serial');
});

test('a renewal stacks: the latest window wins', () => {
  const app = appItem({ paid: true, proSince: '2028-03-01' });
  const old = serial('2027-11-01');
  const renewal = serial('2028-11-01');
  const d = evaluateLicense([app], [old, renewal], emptyLicenseStore(), T0);
  assert.equal(d.statuses[0].state, 'unlocked-serial');
  assert.equal(serialUnlockingItem(app, [old, renewal])?.sid, renewal.sid);
});

test('a paid item with NO proSince (tampered / missing marker) can never be serial-unlocked', () => {
  const app = appItem({ paid: true });
  const d = evaluateLicense([app], [serial('2999-12-31')], emptyLicenseStore(), T0);
  assert.equal(d.statuses[0].state, 'trial');
});

test('one Pro serial unlocks BOTH a paid Kit and a paid app inside its window', () => {
  const kit = kitItem({ paid: true, proSince: '2026-10-20' });
  const app = appItem({ paid: true, proSince: '2027-01-10' });
  const d = evaluateLicense([kit, app], [serial('2027-10-20')], emptyLicenseStore(), T0);
  assert.equal(d.allowed, true);
  assert.deepEqual(
    d.statuses.map((s) => s.state),
    ['unlocked-serial', 'unlocked-serial'],
  );
});

test('latestUpdatesUntil / includedInWindow: plain YYYY-MM-DD comparisons', () => {
  assert.equal(latestUpdatesUntil([]), null);
  assert.equal(
    latestUpdatesUntil([serial('2027-01-31'), serial('2028-01-01'), serial('2027-12-31')]),
    '2028-01-01',
  );
  assert.equal(includedInWindow('2027-09-30', '2027-10-01'), true);
  assert.equal(includedInWindow('2027-10-01', '2027-10-01'), true);
  assert.equal(includedInWindow('2027-10-02', '2027-10-01'), false);
});

//==========================================
// A LAPSED Pro: the clock is past the serial's updatesUntil. What it included
// stays unlocked for good; what ships later (a new paid app, a new major of an
// app or of a paid Kit) runs its own trial, then is blocked, until a renewal.
// (The tests above run before the window ends; these run after it.)
//==========================================

/**
 * Epoch seconds at noon UTC of a `YYYY-MM-DD` day.
 */
function at(day: string): number {
  return Date.parse(`${day}T12:00:00Z`) / 1000;
}

const LAPSED = serial('2026-11-01');

test('a lapsed Pro keeps unlocking what shipped inside its window, years later', () => {
  const kit = kitItem({ paid: true, proSince: '2026-10-20' });
  const app = appItem({ paid: true, proSince: '2026-11-01' });
  for (const now of [at('2026-11-02'), at('2030-06-15')]) {
    const d = evaluateLicense([kit, app], [LAPSED], emptyLicenseStore(), now);
    assert.equal(d.allowed, true);
    assert.deepEqual(
      d.statuses.map((s) => s.state),
      ['unlocked-serial', 'unlocked-serial'],
    );
    assert.deepEqual(d.nextStore.trials, {}, 'no trial clock for an included item');
    assert.deepEqual(licenseBadge(d.statuses), { kind: 'registered' });
  }
});

test('a lapsed Pro + a NEW paid app released after the window: trial, then blocked, then a renewal unlocks it', () => {
  const app = appItem({ itemSlug: 'new-app', paid: true, proSince: '2026-11-15' });
  const day0 = evaluateLicense([app], [LAPSED], emptyLicenseStore(), at('2026-11-20'));
  assert.equal(day0.allowed, true);
  assert.equal(day0.statuses[0].state, 'trial');
  assert.equal(day0.statuses[0].trialRemainingMs, DEFAULT_TRIAL_MS);
  assert.ok(day0.nextStore.trials[trialKey('app', 'new-app', 1)]);

  const day15 = evaluateLicense([app], [LAPSED], day0.nextStore, at('2026-12-05'));
  assert.equal(day15.allowed, false);
  assert.equal(day15.statuses[0].state, 'expired');
  assert.equal(day15.statuses[0].clockBehind, undefined);

  // Renewed: a new serial whose window includes the release day.
  const renewed = evaluateLicense(
    [app],
    [LAPSED, serial('2027-12-05')],
    day15.nextStore,
    at('2026-12-06'),
  );
  assert.equal(renewed.allowed, true);
  assert.equal(renewed.statuses[0].state, 'unlocked-serial');
});

test('a lapsed Pro + a NEW MAJOR of an app: the old major still runs, the new one trials on its own clock, then is blocked', () => {
  const v1 = appItem({ paid: true, major: 1, proSince: '2026-10-20' });
  const v2 = appItem({ paid: true, major: 2, proSince: '2026-11-15' });
  const now = at('2026-11-20');
  assert.equal(evaluateLicense([v1], [LAPSED], emptyLicenseStore(), now).allowed, true);
  const d = evaluateLicense([v2], [LAPSED], emptyLicenseStore(), now);
  assert.equal(d.statuses[0].state, 'trial');
  assert.deepEqual(Object.keys(d.nextStore.trials), [trialKey('app', 'my-app', 2)]);
  const later = evaluateLicense([v2], [LAPSED], d.nextStore, now + 15 * DAY);
  assert.equal(later.allowed, false);
  // Major 1 is untouched by major 2's ended trial.
  assert.equal(evaluateLicense([v1], [LAPSED], later.nextStore, now + 15 * DAY).allowed, true);
});

test('a lapsed Pro + a NEW MAJOR of a paid Kit: trial, then the launch is blocked even for an included app', () => {
  const kit3 = kitItem({ paid: true, major: 3, proSince: '2026-11-15' });
  const app = appItem({ paid: true, proSince: '2026-10-20' });
  const now = at('2026-11-20');
  const d = evaluateLicense([kit3, app], [LAPSED], emptyLicenseStore(), now);
  assert.equal(d.allowed, true);
  assert.deepEqual(
    d.statuses.map((s) => s.state),
    ['trial', 'unlocked-serial'],
  );
  assert.deepEqual(Object.keys(d.nextStore.trials), [trialKey('kit', 'my-kit', 3)]);
  const later = evaluateLicense([kit3, app], [LAPSED], d.nextStore, now + 15 * DAY);
  assert.equal(later.allowed, false);
  assert.deepEqual(
    later.statuses.map((s) => s.state),
    ['expired', 'unlocked-serial'],
  );
  // The previous Kit major (included) still runs the same app.
  const kit2 = kitItem({ paid: true, major: 2, proSince: '2026-10-20' });
  assert.equal(
    evaluateLicense([kit2, app], [LAPSED], later.nextStore, now + 15 * DAY).allowed,
    true,
  );
});

test('a new major gets a FRESH trial even when the previous major used its trial up', () => {
  const v1Key = trialKey('app', 'my-app', 1);
  const store = { serials: {}, trials: { [v1Key]: { firstLaunchAt: T0, lastSeenAt: T0 } } };
  const now = T0 + 60 * DAY;
  const v1 = evaluateLicense([appItem({ paid: true, major: 1 })], [], store, now);
  assert.equal(v1.allowed, false);
  const v2 = evaluateLicense([appItem({ paid: true, major: 2 })], [], v1.nextStore, now);
  assert.equal(v2.allowed, true);
  assert.equal(v2.statuses[0].trialRemainingMs, DEFAULT_TRIAL_MS);
});

test('a lapsed Pro + a NEW Pro feature with a trial: trial from its first use, then over; the old features stay', () => {
  const since = '2026-12-01'; // a feature made Pro after the window
  const first = evaluateFeatureTrial(
    'newFeature',
    since,
    [LAPSED],
    emptyLicenseStore(),
    at('2026-12-10'),
  );
  assert.equal(first.state, 'trial');
  assert.equal(first.started, false);
  const over = evaluateFeatureTrial(
    'newFeature',
    since,
    [LAPSED],
    first.nextStore,
    at('2026-12-25'),
  );
  assert.equal(over.state, 'expired');
  // A feature that was Pro inside the window stays unlocked, with no clock.
  const old = evaluateFeatureTrial(
    'claudeCode',
    '2026-10-24',
    [LAPSED],
    over.nextStore,
    at('2030-01-01'),
  );
  assert.equal(old.state, 'unlocked-serial');
  assert.equal(old.nextStore, over.nextStore);
});

//==========================================
// Trial: start, count down, expire, block. AND across items.
//==========================================
test('a paid app with no serial starts a trial and runs while time remains', () => {
  const app = appItem({ paid: true });
  const d = evaluateLicense([app], [], emptyLicenseStore(), T0);
  assert.equal(d.allowed, true);
  assert.equal(d.statuses[0].state, 'trial');
  assert.equal(d.statuses[0].trialRemainingMs, DEFAULT_TRIAL_MS);
  // The trial clock was recorded in nextStore.
  const key = trialKey('app', 'my-app', 1);
  assert.ok(d.nextStore.trials[key]);
  assert.equal(d.nextStore.trials[key].firstLaunchAt, T0);
});

test('a paid app past its trial is expired and BLOCKS the launch', () => {
  const app = appItem({ paid: true });
  const key = trialKey('app', 'my-app', 1);
  const store = { serials: {}, trials: { [key]: { firstLaunchAt: T0, lastSeenAt: T0 } } };
  const later = T0 + 30 * DAY; // well past a 14-day trial
  const d = evaluateLicense([app], [], store, later);
  assert.equal(d.allowed, false);
  assert.equal(d.statuses[0].state, 'expired');
});

test('the launch is blocked if EITHER item is expired (AND rule)', () => {
  const kit = kitItem({ paid: true, proSince: '2026-10-20' });
  const app = appItem({ paid: true, proSince: '2027-06-01' });
  const appKey = trialKey('app', 'my-app', 1);
  // Kit unlocked by serial; app (shipped after the window) trial expired ->
  // blocked overall.
  const s = serial('2027-01-01');
  const store = {
    serials: {},
    trials: { [appKey]: { firstLaunchAt: T0, lastSeenAt: T0 } },
  };
  const d = evaluateLicense([kit, app], [s], store, T0 + 30 * DAY);
  assert.equal(d.allowed, false);
  assert.deepEqual(
    d.statuses.map((s) => s.state),
    ['unlocked-serial', 'expired'],
  );
});

test('a custom (short) trial duration expires accordingly', () => {
  const app = appItem({ paid: true });
  const key = trialKey('app', 'my-app', 1);
  const store = { serials: {}, trials: { [key]: { firstLaunchAt: T0, lastSeenAt: T0 } } };
  // 1-day trial, 2 days later -> expired.
  const d = evaluateLicense([app], [], store, T0 + 2 * DAY, { trialDurationMs: 1 * 86400 * 1000 });
  assert.equal(d.allowed, false);
  assert.equal(d.statuses[0].state, 'expired');
});

test('a zero trial duration expires on the VERY FIRST launch (TWEAKABLE_TRIAL_DAYS=0)', () => {
  // The dev knob: a fresh machine (empty store), so the trial starts THIS
  // launch (firstLaunchAt == now).
  // With trialDurationMs 0 the remaining time is 0, which must block
  // immediately - the whole point of a TWEAKABLE_TRIAL_DAYS=0 build
  // (license-actions.ts trialOpts passes a baked `0` through).
  const app = appItem({ paid: true });
  const d = evaluateLicense([app], [], emptyLicenseStore(), T0, { trialDurationMs: 0 });
  assert.equal(d.allowed, false);
  assert.equal(d.statuses[0].state, 'expired');
});

//==========================================
// licenseBadge: the titlebar summary.
//==========================================
test('licenseBadge: none for free items, trial with the smallest days-left, registered, expired', () => {
  // Free Kit + free app -> none.
  const free = evaluateLicense([kitItem(), appItem()], [], emptyLicenseStore(), T0);
  assert.deepEqual(licenseBadge(free.statuses), { kind: 'none' });

  // Two paid items on trial with different days left -> trial, the SMALLER
  // count.
  const kitKey = trialKey('kit', 'my-kit', 2);
  const appKey = trialKey('app', 'my-app', 1);
  const store = {
    serials: {},
    trials: {
      [kitKey]: { firstLaunchAt: T0, lastSeenAt: T0 }, // 14 days left at T0
      [appKey]: { firstLaunchAt: T0 - 10 * DAY, lastSeenAt: T0 - 10 * DAY }, // ~4 days left
    },
  };
  const trial = evaluateLicense([kitItem({ paid: true }), appItem({ paid: true })], [], store, T0);
  const badge = licenseBadge(trial.statuses);
  assert.equal(badge.kind, 'trial');
  assert.equal(badge.trialDaysLeft, 4);

  // All paid items serial-unlocked -> registered.
  const reg = evaluateLicense(
    [
      kitItem({ paid: true, proSince: '2026-10-20' }),
      appItem({ paid: true, proSince: '2026-10-20' }),
    ],
    [serial('2027-10-20')],
    emptyLicenseStore(),
    T0,
  );
  assert.deepEqual(licenseBadge(reg.statuses), { kind: 'registered' });

  // A paid item past its trial -> expired.
  const exp = evaluateLicense(
    [appItem({ paid: true })],
    [],
    { serials: {}, trials: { [appKey]: { firstLaunchAt: T0, lastSeenAt: T0 } } },
    T0 + 30 * DAY,
  );
  assert.equal(licenseBadge(exp.statuses).kind, 'expired');
});

test('a free app on a PAID Kit: the Kit gates, the app rides along as free', () => {
  const kit = kitItem({ paid: true });
  const app = appItem({ paid: false });
  // No serial -> Kit is on trial, app is free. Runs while the Kit trial lasts.
  const d = evaluateLicense([kit, app], [], emptyLicenseStore(), T0);
  assert.equal(d.allowed, true);
  assert.deepEqual(
    d.statuses.map((s) => s.state),
    ['trial', 'unlocked-free'],
  );
});

// blockNewTrials: when the on-disk store failed integrity or was unreadable,
// the gate must NOT hand a fresh trial to an item with no surviving record.
test('blockNewTrials refuses a fresh trial for a paid item with no record (expired, blocked)', () => {
  const kit = kitItem({ paid: true });
  const d = evaluateLicense([kit], [], emptyLicenseStore(), T0, { blockNewTrials: true });
  assert.equal(d.allowed, false);
  assert.equal(d.statuses[0].state, 'expired');
  assert.equal(
    Object.keys(d.nextStore.trials).length,
    0,
    'a tampered/unreadable store must not start a new trial',
  );
});

test('blockNewTrials still honors a SURVIVING valid trial record (a good copy alongside a tampered one)', () => {
  const kit = kitItem({ paid: true });
  // A merged store where the item already has a real, still-valid trial record
  // (e.g. recovered from the shadow copy). blockNewTrials must not punish it -
  // it only blocks BRAND-NEW trials.
  const key = trialKey('kit', 'my-kit', 2);
  const store = { serials: {}, trials: { [key]: { firstLaunchAt: T0, lastSeenAt: T0 } } };
  const d = evaluateLicense([kit], [], store, T0 + 3 * DAY, {
    blockNewTrials: true,
    trialDurationMs: DEFAULT_TRIAL_MS,
  });
  assert.equal(d.allowed, true);
  assert.equal(d.statuses[0].state, 'trial');
});

test('blockNewTrials is irrelevant when a serial unlocks the item', () => {
  const app = appItem({ paid: true, proSince: '2026-10-20' });
  const s = serial('2027-10-20');
  const d = evaluateLicense([app], [s], emptyLicenseStore(), T0, { blockNewTrials: true });
  assert.equal(d.allowed, true);
  assert.equal(d.statuses[0].state, 'unlocked-serial');
});

// noNewTrial: an app paid ONLY because its signed marker is missing at this
// major (e.g. a major invented by editing tweakable.json) gets no fresh trial;
// a real earlier record still runs.
test('noNewTrial refuses a fresh trial for that item only', () => {
  const kit = kitItem({ paid: true });
  const app = appItem({ paid: true, noNewTrial: true });
  const d = evaluateLicense([kit, app], [], emptyLicenseStore(), T0);
  assert.equal(d.allowed, false);
  assert.deepEqual(
    d.statuses.map((s) => s.state),
    ['trial', 'expired'],
  );
  assert.equal(Object.keys(d.nextStore.trials).length, 1, 'only the Kit trial started');
});

test('noNewTrial still honors an existing trial record for that item', () => {
  const app = appItem({ paid: true, noNewTrial: true });
  const key = trialKey('app', app.itemSlug, app.major);
  const store = { serials: {}, trials: { [key]: { firstLaunchAt: T0, lastSeenAt: T0 } } };
  const d = evaluateLicense([app], [], store, T0 + 2 * DAY, { trialDurationMs: DEFAULT_TRIAL_MS });
  assert.equal(d.allowed, true);
  assert.equal(d.statuses[0].state, 'trial');
});

// Clock guard: a clock well before an item's last-seen time puts its trial ON
// HOLD (no time counts, nothing is lost); the right date resumes it. Small
// corrections stay fine.
test('a clock set back puts the trial on hold, and the right date resumes it', () => {
  const app = appItem({ paid: true });
  const day0 = evaluateLicense([app], [], emptyLicenseStore(), T0);
  const day10 = evaluateLicense([app], [], day0.nextStore, T0 + 10 * DAY);
  assert.equal(day10.statuses[0].state, 'trial');

  // Rolled back to day 0: on hold, store unchanged (no lastSeenAt rewrite, no
  // new clock).
  const rolled = evaluateLicense([app], [], day10.nextStore, T0);
  assert.equal(rolled.allowed, false);
  assert.equal(rolled.statuses[0].state, 'expired');
  assert.equal(rolled.statuses[0].clockBehind, true);
  assert.equal(rolled.nextStore, day10.nextStore);

  // The right date again: 4 days left, as before the rollback.
  const back = evaluateLicense([app], [], rolled.nextStore, T0 + 10 * DAY + 60);
  assert.equal(back.statuses[0].state, 'trial');
  assert.equal(Math.ceil((back.statuses[0].trialRemainingMs ?? 0) / (DAY * 1000)), 4);
});

test('a trial started with the clock far ahead does not run on once the clock is put right', () => {
  const app = appItem({ paid: true });
  const future = T0 + 3650 * DAY; // the clock set ten years ahead at the first launch
  const started = evaluateLicense([app], [], emptyLicenseStore(), future);
  const now = evaluateLicense([app], [], started.nextStore, T0 + 60 * DAY);
  assert.equal(now.allowed, false);
  assert.equal(now.statuses[0].clockBehind, true);
});

test('a small clock correction (within the slack) is not treated as a rollback', () => {
  const app = appItem({ paid: true });
  const day0 = evaluateLicense([app], [], emptyLicenseStore(), T0);
  const day5 = evaluateLicense([app], [], day0.nextStore, T0 + 5 * DAY);
  const corrected = evaluateLicense(
    [app],
    [],
    day5.nextStore,
    T0 + 5 * DAY - CLOCK_SLACK_SECONDS + 60,
  );
  assert.equal(corrected.allowed, true);
  assert.equal(corrected.statuses[0].state, 'trial');
  assert.equal(corrected.statuses[0].clockBehind, undefined);
});

//==========================================
// A Pro feature with a trial (evaluateFeatureTrial: the Claude Code terminal).
//==========================================

const SINCE = '2026-10-24';

test('feature trial: a serial whose window includes the feature unlocks it, no clock started', () => {
  const store = emptyLicenseStore();
  const d = evaluateFeatureTrial('claudeCode', SINCE, [serial('2027-10-24')], store, T0);
  assert.equal(d.state, 'unlocked-serial');
  assert.equal(d.nextStore, store);
  assert.deepEqual(d.nextStore.trials, {});
});

test('feature trial: a serial window that ended before the feature became Pro does not unlock it', () => {
  const d = evaluateFeatureTrial(
    'claudeCode',
    SINCE,
    [serial('2026-10-23')],
    emptyLicenseStore(),
    T0,
  );
  assert.equal(d.state, 'trial');
});

test('feature trial: the first use starts the full trial (started = false), keyed per feature, major 1', () => {
  const d = evaluateFeatureTrial('claudeCode', SINCE, [], emptyLicenseStore(), T0);
  assert.equal(d.state, 'trial');
  assert.equal(d.started, false);
  assert.equal(d.trialRemainingMs, DEFAULT_TRIAL_MS);
  assert.equal(featureTrialKey('claudeCode'), 'feature:claudeCode:1');
  assert.deepEqual(d.nextStore.trials[featureTrialKey('claudeCode')], {
    firstLaunchAt: T0,
    lastSeenAt: T0,
  });
});

test('feature trial: it counts down from the first use, then is over', () => {
  const first = evaluateFeatureTrial('claudeCode', SINCE, [], emptyLicenseStore(), T0).nextStore;
  const later = evaluateFeatureTrial('claudeCode', SINCE, [], first, T0 + 10 * DAY);
  assert.equal(later.state, 'trial');
  assert.equal(later.started, true);
  assert.equal(later.trialRemainingMs, DEFAULT_TRIAL_MS - 10 * DAY * 1000);
  const over = evaluateFeatureTrial('claudeCode', SINCE, [], later.nextStore, T0 + 14 * DAY);
  assert.equal(over.state, 'expired');
  assert.equal(over.clockBehind, undefined);
  // A Pro serial registered afterwards unlocks it.
  const pro = evaluateFeatureTrial(
    'claudeCode',
    SINCE,
    [serial('2027-01-01')],
    over.nextStore,
    T0 + 20 * DAY,
  );
  assert.equal(pro.state, 'unlocked-serial');
});

test('feature trial: its clock is its own - a paid app trial does not start or end it', () => {
  const launched = evaluateLicense(
    [appItem({ paid: true, proSince: '2026-01-01' })],
    [],
    emptyLicenseStore(),
    T0,
  ).nextStore;
  const d = evaluateFeatureTrial('claudeCode', SINCE, [], launched, T0 + 20 * DAY);
  assert.equal(d.state, 'trial');
  assert.equal(d.started, false);
});

test('feature trial: a tampered / unreadable store gives no fresh trial, but honors a surviving record', () => {
  const none = evaluateFeatureTrial('claudeCode', SINCE, [], emptyLicenseStore(), T0, {
    blockNewTrials: true,
  });
  assert.equal(none.state, 'expired');
  assert.deepEqual(none.nextStore.trials, {});
  const first = evaluateFeatureTrial('claudeCode', SINCE, [], emptyLicenseStore(), T0).nextStore;
  const kept = evaluateFeatureTrial('claudeCode', SINCE, [], first, T0 + DAY, {
    blockNewTrials: true,
  });
  assert.equal(kept.state, 'trial');
});

test('feature trial: a clock set back puts it on hold (store untouched); the right date resumes it', () => {
  const first = evaluateFeatureTrial('claudeCode', SINCE, [], emptyLicenseStore(), T0).nextStore;
  const seen = evaluateFeatureTrial('claudeCode', SINCE, [], first, T0 + 5 * DAY).nextStore;
  const back = evaluateFeatureTrial(
    'claudeCode',
    SINCE,
    [],
    seen,
    T0 + 5 * DAY - CLOCK_SLACK_SECONDS - 60,
  );
  assert.equal(back.state, 'expired');
  assert.equal(back.clockBehind, true);
  assert.equal(back.nextStore, seen);
  const resumed = evaluateFeatureTrial('claudeCode', SINCE, [], seen, T0 + 6 * DAY);
  assert.equal(resumed.state, 'trial');
  assert.equal(resumed.trialRemainingMs, DEFAULT_TRIAL_MS - 6 * DAY * 1000);
});

test('feature trial: a custom (build-baked) length; 0 = over at once', () => {
  const d = evaluateFeatureTrial('claudeCode', SINCE, [], emptyLicenseStore(), T0, {
    trialDurationMs: 0,
  });
  assert.equal(d.state, 'expired');
});
