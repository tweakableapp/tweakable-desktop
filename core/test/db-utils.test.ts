// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// db-utils.ts - the core's transactional context (runInTransaction + the
// context-first query helpers), over the shimmed core.db (core-db-fixture.ts).
//==============================================================================

import assert from 'node:assert/strict';
import { freshCoreDb, test } from './core-db-fixture.ts';
import { ContextServer } from '../src/context-server.ts';
import { execute, getRow, getRows, runInTransaction } from '../src/db-utils.ts';

const count = (context: ContextServer): number =>
  getRow<{ n: number }>(context, 'SELECT COUNT(*) AS n FROM compose_history')!.n;

function addEntry(context: ContextServer, body: string): void {
  execute(context, 'INSERT INTO compose_history (app_id, body, created_at) VALUES (?, ?, ?)', [
    'app',
    body,
    Date.now(),
  ]);
}

test('runInTransaction commits the block and returns its result', (t) => {
  freshCoreDb(t);
  const context = ContextServer.createBasic();
  const result = runInTransaction(context, (ctx) => {
    assert.ok(ctx.getTransactionalDbClient(), 'the block gets a transactional context');
    addEntry(ctx, 'one');
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(count(context), 1);
  assert.equal(context.getTransactionalDbClient(), undefined, 'the outer context is untouched');
});

test('a nested call joins the outer transaction, and an error anywhere rolls the whole chain back', (t) => {
  freshCoreDb(t);
  const context = ContextServer.createBasic();
  // serviceA -> serviceB (which declares its own transaction, not knowing it is
  // inside one).
  const serviceB = (ctx: ContextServer, fail: boolean): void =>
    runInTransaction(ctx, (inner) => {
      assert.equal(inner, ctx, 'the nested call reuses the context it was given');
      addEntry(inner, 'from B');
      if (fail) throw new Error('B failed');
    });
  assert.throws(
    () =>
      runInTransaction(context, (ctx) => {
        addEntry(ctx, 'from A');
        serviceB(ctx, true);
      }),
    /B failed/,
  );
  assert.equal(count(context), 0, "A's write is rolled back with B's");

  runInTransaction(context, (ctx) => {
    addEntry(ctx, 'from A');
    serviceB(ctx, false);
  });
  assert.deepEqual(
    getRows<{ body: string }>(context, 'SELECT body FROM compose_history ORDER BY id').map(
      (r) => r.body,
    ),
    ['from A', 'from B'],
  );
});

test('an asynchronous block is refused and its synchronous writes are rolled back', (t) => {
  freshCoreDb(t);
  const context = ContextServer.createBasic();
  assert.throws(
    () =>
      runInTransaction(context, async (ctx) => {
        addEntry(ctx, 'before the await');
        await Promise.resolve();
      }),
    /must be synchronous/,
  );
  assert.equal(count(context), 0);
});

test('getRow returns null when nothing matches', (t) => {
  freshCoreDb(t);
  const context = ContextServer.createBasic();
  assert.equal(getRow(context, 'SELECT id FROM conversations WHERE id = ?', ['none']), null);
});

test("createBasic speaks the assistant's language; createWithLang defaults to English", (t) => {
  freshCoreDb(t);
  assert.equal(
    ContextServer.createBasic().t('Hello', 'Bonjour', 'Hallo', 'Hola', 'こんにちは'),
    'Hello',
  );
  execute(ContextServer.createBasic(), 'UPDATE core_config SET data = ? WHERE id = 1', [
    JSON.stringify({ assistantLang: 'fr' }),
  ]);
  assert.equal(
    ContextServer.createBasic().t('Hello', 'Bonjour', 'Hallo', 'Hola', 'こんにちは'),
    'Bonjour',
  );
  assert.equal(ContextServer.createWithLang('fr').getCurrentLang(), 'fr');
  assert.equal(ContextServer.createWithLang('de').getCurrentLang(), 'de');
  assert.equal(ContextServer.createWithLang('it').getCurrentLang(), 'en', 'not offered');
});
