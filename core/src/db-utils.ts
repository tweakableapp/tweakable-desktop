// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// db-utils.ts - the transactional-context helper + query helpers for core.db.
//
// runInTransaction(context, codeToRun) is the pattern for any set of writes
// that must be all-or-nothing.
// Everything run directly or indirectly inside `codeToRun` shares ONE
// transaction: the block gets a child context carrying the transaction's
// connection, and getDbClient(context) picks it up (db.ts). A nested call (its
// context already carries the transaction) runs inside the same transaction,
// and an error reaching the outermost call rolls the whole chain back.
//
// The block is SYNCHRONOUS. better-sqlite3 is a synchronous driver on one
// connection: an `await` inside an open transaction would let any other code
// (an IPC handler) run statements inside it. A sync block runs in one go, so
// nothing can interleave. Do the async work (files, network) first, then the
// writes.
//
// The transaction is IMMEDIATE (takes the write lock up front): every open app
// runs its own core on the same core.db, and two deferred transactions that
// both read then write get "database is locked" at once instead of waiting
// (SQLite's deadlock avoidance); an IMMEDIATE one waits its turn (the busy
// timeout, db.ts).
//==============================================================================

import { ContextServer } from './context-server';
import { getDbClient } from './db';

/**
 * Run `codeToRun` inside a single database transaction (see the header).
 * Returns what the block returns; throws (after a rollback) what it throws.
 */
export function runInTransaction<T>(
  context: ContextServer,
  codeToRun: (context: ContextServer) => T,
): T {
  if (context.getTransactionalDbClient()) return codeToRun(context);
  const db = getDbClient(context);
  return db
    .transaction((): T => {
      const result = codeToRun(ContextServer.createTransactionalContext(context, db));
      if (result instanceof Promise) {
        result.catch(() => {}); // the caller gets the error below, not an unhandled rejection
        throw new Error('runInTransaction: the block must be synchronous (see db-utils.ts).');
      }
      return result;
    })
    .immediate();
}

/**
 * Query helpers. Context first, always - they resolve their connection from it,
 * so a query run inside runInTransaction() automatically uses the transaction's
 * connection.
 */
export function getRows<T = unknown>(
  context: ContextServer,
  sql: string,
  params: unknown[] = [],
): T[] {
  return getDbClient(context)
    .prepare(sql)
    .all(...params) as T[];
}

export function getRow<T = unknown>(
  context: ContextServer,
  sql: string,
  params: unknown[] = [],
): T | null {
  return (
    (getDbClient(context)
      .prepare(sql)
      .get(...params) as T | undefined) ?? null
  );
}

export function execute(context: ContextServer, sql: string, params: unknown[] = []): void {
  getDbClient(context)
    .prepare(sql)
    .run(...params);
}
