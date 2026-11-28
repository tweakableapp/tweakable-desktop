// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The composer's "sent message" history (compose-history.ts) in core.db, which
// feeds the composer's terminal-style up-arrow recall. Shell-owned, keyed PER
// APP so you only recall the messages you sent to the app you are in, and
// bounded per app by the "Remember sent messages" setting (the `keep`
// argument). Invariants under test: newest-first recall + round-trip, the
// per-app `keep` prune, per-app isolation, consecutive-duplicate collapsing,
// and keep=0 disabling recall (clears the app's rows and stores nothing).
// Recency ties on created_at (the tests run in microseconds) are broken by the
// autoincrement id, so ordering stays deterministic.
//
// Runs headless via the node:sqlite-backed core.db (see core-db-fixture.ts).
//==============================================================================

import assert from 'node:assert/strict';
import { freshCoreDb, test } from './core-db-fixture.ts';
import {
  addComposeEntry,
  deleteComposeHistoryForApp,
  listComposeHistory,
} from '../src/compose-history.ts';
import { getDbClient } from '../src/db.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

const KEEP = 50;

test('add + list returns sent messages newest-first, capped at the limit', (t) => {
  freshCoreDb(t);
  addComposeEntry(context, 'app.a', 'first', KEEP);
  addComposeEntry(context, 'app.a', 'second', KEEP);
  addComposeEntry(context, 'app.a', 'third', KEEP);
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), ['third', 'second', 'first']);
  // A smaller list limit returns only the newest N (recall respecting a lowered
  // setting).
  assert.deepEqual(listComposeHistory(context, 'app.a', 2), ['third', 'second']);
});

test('ISOLATION: an app only recalls its OWN sent messages', (t) => {
  freshCoreDb(t);
  addComposeEntry(context, 'app.a', 'a1', KEEP);
  addComposeEntry(context, 'app.b', 'b1', KEEP);
  addComposeEntry(context, 'app.a', 'a2', KEEP);
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), ['a2', 'a1']);
  assert.deepEqual(listComposeHistory(context, 'app.b', KEEP), ['b1']);
});

test('a consecutive duplicate of the newest entry is collapsed (resend same text)', (t) => {
  freshCoreDb(t);
  addComposeEntry(context, 'app.a', 'hello', KEEP);
  addComposeEntry(context, 'app.a', 'hello', KEEP); // resent unchanged -> not stacked
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), ['hello']);
  // The same text after a DIFFERENT message is kept (it is no longer the
  // newest).
  addComposeEntry(context, 'app.a', 'world', KEEP);
  addComposeEntry(context, 'app.a', 'hello', KEEP);
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), ['hello', 'world', 'hello']);
});

test('the prune keeps exactly the newest `keep` per app, and it is per-app', (t) => {
  freshCoreDb(t);
  // a sibling app's row must be untouched by app.a's prune
  addComposeEntry(context, 'app.b', 'sibling', 3);
  for (const m of ['m1', 'm2', 'm3', 'm4', 'm5']) addComposeEntry(context, 'app.a', m, 3);
  assert.deepEqual(listComposeHistory(context, 'app.a', 100), ['m5', 'm4', 'm3']);
  assert.deepEqual(listComposeHistory(context, 'app.b', 100), ['sibling']);
});

test('lowering `keep` on the next add prunes the tail immediately', (t) => {
  freshCoreDb(t);
  for (const m of ['a', 'b', 'c', 'd']) addComposeEntry(context, 'app.a', m, KEEP);
  addComposeEntry(context, 'app.a', 'e', 2); // user set the limit to 2, then sent again
  assert.deepEqual(listComposeHistory(context, 'app.a', 100), ['e', 'd']);
});

test('keep=0 disables recall: it clears the app rows and stores nothing; list returns []', (t) => {
  freshCoreDb(t);
  addComposeEntry(context, 'app.a', 'x', KEEP);
  addComposeEntry(context, 'app.a', 'y', KEEP);
  addComposeEntry(context, 'app.a', 'ignored', 0); // recall turned off
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), []);
  // A list limit of 0 also returns nothing even when rows exist.
  addComposeEntry(context, 'app.a', 'z', KEEP);
  assert.deepEqual(listComposeHistory(context, 'app.a', 0), []);
});

test('empty / whitespace-only bodies are ignored; oversized bodies are truncated', (t) => {
  freshCoreDb(t);
  addComposeEntry(context, 'app.a', '', KEEP);
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), []);
  const huge = 'q'.repeat(200_000);
  addComposeEntry(context, 'app.a', huge, KEEP);
  const stored = listComposeHistory(context, 'app.a', KEEP)[0];
  assert.equal(stored.length, 100_000, 'body is capped at MAX_BODY');
});

test('list uses the app_id + recency index (a raw row round-trips through list)', (t) => {
  freshCoreDb(t);
  // Insert directly to prove list reads what the schema stores, independent of
  // addComposeEntry.
  getDbClient()
    .prepare('INSERT INTO compose_history (app_id, body, created_at) VALUES (?, ?, ?)')
    .run('app.a', 'seeded', 123);
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), ['seeded']);
});

test('deleteComposeHistoryForApp: the app + all its clones go, a sibling app stays', (t) => {
  freshCoreDb(t);
  addComposeEntry(context, 'app.a', 'bare', KEEP);
  addComposeEntry(context, 'app.a/main', 'main', KEEP);
  addComposeEntry(context, 'app.ab/main', 'other', KEEP);
  deleteComposeHistoryForApp(context, 'app.a');
  assert.deepEqual(listComposeHistory(context, 'app.a', KEEP), []);
  assert.deepEqual(listComposeHistory(context, 'app.a/main', KEEP), []);
  assert.deepEqual(listComposeHistory(context, 'app.ab/main', KEEP), ['other']);
});
