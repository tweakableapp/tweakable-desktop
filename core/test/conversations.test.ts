// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The assistant's chat history (conversations.ts) in core.db. Shell-owned,
// keyed PER APP so you only ever see the conversations for the app you're in,
// and auto-pruned to KEEP the newest N. The invariants under test: round-trip +
// newest-first listing, per-app isolation (one app's history never leaks into
// or is pruned by another's), insert-vs-update (a re-save updates in place, not
// a duplicate), and the prune keeps exactly the newest KEEP and returns the
// pruned ids (the caller uses them to delete the matching upload folders).
//
// Runs headless via the node:sqlite-backed core.db (see core-db-fixture.ts).
//==============================================================================

import assert from 'node:assert/strict';
import { freshCoreDb, test } from './core-db-fixture.ts';
import {
  KEEP_CONVERSATIONS,
  listConversations,
  getConversation,
  saveConversation,
  renameConversation,
  deleteConversation,
  deleteAllConversations,
  deleteConversationsForApp,
} from '../src/conversations.ts';
import { getDbClient } from '../src/db.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

/**
 * Insert a conversation row directly with a CONTROLLED updated_at, bypassing
 * saveConversation's internal Date.now(). Real saves are seconds apart
 * (user-driven); the tests run in microseconds, so - exactly like the "racy
 * git" mtime stamping in helpers.ts - we set explicit, ordered timestamps to
 * make recency deterministic instead of relying on same-millisecond ties.
 */
function seedRow(id: string, appId: string, updatedAt: number): void {
  getDbClient()
    .prepare(
      'INSERT INTO conversations (id, app_id, title, created_at, updated_at, messages) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, appId, `t-${id}`, updatedAt, updatedAt, '[]');
}

test('save + get round-trips the messages; list returns meta newest-first', (t) => {
  freshCoreDb(t);
  saveConversation(context, {
    id: 'c1',
    appId: 'app.a',
    title: 'First',
    messages: [{ role: 'user' }],
  });
  const got = getConversation(context, 'c1');
  assert.equal(got?.title, 'First');
  assert.equal(got?.appId, 'app.a');
  assert.deepEqual(got?.messages, [{ role: 'user' }]);

  // c2 saved after c1 -> newer -> listed first.
  saveConversation(context, { id: 'c2', appId: 'app.a', title: 'Second', messages: [] });
  const list = listConversations(context, 'app.a');
  assert.deepEqual(
    list.map((m) => m.id),
    ['c2', 'c1'],
  );
  // The list carries meta only (no messages field).
  assert.ok(!('messages' in list[0]));
});

test('saves in the SAME millisecond still list + prune in save order (no arbitrary tie)', (t) => {
  freshCoreDb(t);
  t.mock.method(Date, 'now', () => 5000); // a frozen clock = every save in one millisecond
  saveConversation(context, { id: 'c1', appId: 'app.a', title: 'One', messages: [] });
  saveConversation(context, { id: 'c2', appId: 'app.a', title: 'Two', messages: [] });
  saveConversation(context, { id: 'c1', appId: 'app.a', title: 'One again', messages: [] });
  assert.deepEqual(
    listConversations(context, 'app.a').map((m) => m.id),
    ['c1', 'c2'],
  );
  // Filling past KEEP prunes the OLDEST save (c2), never the just-saved one.
  for (let i = 0; i < KEEP_CONVERSATIONS - 1; i++) {
    saveConversation(context, { id: `n${i}`, appId: 'app.a', title: 'n', messages: [] });
  }
  const ids = listConversations(context, 'app.a').map((m) => m.id);
  assert.equal(ids.length, KEEP_CONVERSATIONS);
  assert.ok(!ids.includes('c2'));
  assert.ok(ids.includes('c1'));
});

test('ISOLATION: an app only sees its OWN conversations', (t) => {
  freshCoreDb(t);
  seedRow('a1', 'app.a', 1000);
  seedRow('a2', 'app.a', 1001);
  seedRow('b1', 'app.b', 1002);
  assert.deepEqual(
    listConversations(context, 'app.a')
      .map((m) => m.id)
      .sort(),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    listConversations(context, 'app.b').map((m) => m.id),
    ['b1'],
  );
});

test('re-saving an id UPDATES in place (keeps created_at, bumps updated_at) - no duplicate', (t) => {
  freshCoreDb(t);
  saveConversation(context, { id: 'c1', appId: 'app.a', title: 'Orig', messages: [] });
  const created = getConversation(context, 'c1')!.createdAt;
  saveConversation(context, {
    id: 'c1',
    appId: 'app.a',
    title: 'Renamed via save',
    messages: [{ x: 1 }],
  });
  assert.equal(listConversations(context, 'app.a').length, 1, 'must not duplicate the row');
  const after = getConversation(context, 'c1')!;
  assert.equal(after.title, 'Renamed via save');
  assert.deepEqual(after.messages, [{ x: 1 }]);
  assert.equal(after.createdAt, created, 'created_at is set once and preserved');
  assert.ok(after.updatedAt >= created, 'updated_at moves forward');
});

test('prune keeps exactly the newest KEEP per app and returns the pruned ids', (t) => {
  freshCoreDb(t);
  // Seed KEEP oldest rows for app.a with increasing timestamps, plus noise for
  // app.b.
  for (let i = 0; i < KEEP_CONVERSATIONS; i++) seedRow(`old${i}`, 'app.a', 1000 + i);
  seedRow('b-keep', 'app.b', 1); // a sibling app's row, far older than everything

  // One more save for app.a (Date.now() >> the seeded timestamps) trips the
  // prune: it is now the newest, so the single OLDEST row (old0, ts 1000) falls
  // off the tail.
  const { pruned } = saveConversation(context, {
    id: 'newest',
    appId: 'app.a',
    title: 'N',
    messages: [],
  });
  assert.deepEqual(pruned, ['old0'], 'exactly the oldest app.a row is pruned');
  assert.equal(getConversation(context, 'old0'), null);
  assert.equal(listConversations(context, 'app.a').length, KEEP_CONVERSATIONS);
  // The prune is PER APP: app.b's ancient row is untouched even though it is
  // the oldest overall.
  assert.equal(getConversation(context, 'b-keep')?.id, 'b-keep');
});

test('rename / delete / deleteAll behave and hand back ids for upload cleanup', (t) => {
  freshCoreDb(t);
  seedRow('c1', 'app.a', 1000);
  seedRow('c2', 'app.a', 1001);
  seedRow('c3', 'app.a', 1002);

  renameConversation(context, 'c1', 'New name');
  assert.equal(getConversation(context, 'c1')?.title, 'New name');

  deleteConversation(context, 'c2');
  assert.equal(getConversation(context, 'c2'), null);

  // deleteAll returns every remaining id (so the caller can remove each upload
  // folder) and clears.
  const removed = deleteAllConversations(context, 'app.a').sort();
  assert.deepEqual(removed, ['c1', 'c3']);
  assert.equal(listConversations(context, 'app.a').length, 0);
});

test('deleteConversationsForApp: the app + all its clones go, a sibling app stays', (t) => {
  freshCoreDb(t);
  seedRow('c1', 'app.a', 1000);
  seedRow('c2', 'app.a/main', 1001);
  seedRow('c3', 'app.a/copy-2', 1002);
  seedRow('c4', 'app.ab/main', 1003);
  seedRow('c5', 'app.b/main', 1004);
  assert.deepEqual(deleteConversationsForApp(context, 'app.a').sort(), ['c1', 'c2', 'c3']);
  assert.equal(listConversations(context, 'app.a/main').length, 0);
  assert.equal(listConversations(context, 'app.ab/main').length, 1);
  assert.equal(listConversations(context, 'app.b/main').length, 1);
});

test('getConversation: null for a missing id; corrupt messages degrade to an empty array', (t) => {
  freshCoreDb(t);
  assert.equal(getConversation(context, 'nope'), null);
  // A row whose messages blob is not valid JSON must not crash the reader.
  getDbClient()
    .prepare(
      'INSERT INTO conversations (id, app_id, title, created_at, updated_at, messages) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('bad', 'app.a', 'Bad', 1, 1, 'not-json{');
  assert.deepEqual(getConversation(context, 'bad')?.messages, []);
});
