//==============================================================================
// dbUtils.ts - the transactional-context helper + the query helpers.
//
// runInTransaction(context, codeToRun) is the pattern for any set of writes
// that must be all-or-nothing.
// Everything run directly or indirectly inside `codeToRun` shares ONE
// transaction: the block gets a child context carrying the transaction's
// connection, and getDbClient(context) picks it up (db.ts). A service that
// declares its own transaction does not need to know whether it was called
// inside one: with the transaction's context, its runInTransaction simply runs
// inside the open transaction. An error reaching the outermost runInTransaction
// rolls the whole chain back. The block may `await` (other services, files).
//
// THE CONNECTION IS TAKEN IN TURNS. SQLite has one connection per process here,
// and a transaction lives on the connection, not on the context: while a
// transaction awaits something, any other code (another HTTP request) running a
// statement on the connection would land INSIDE that transaction. So the
// connection is reserved: the outermost runInTransaction waits for its turn and
// holds it until COMMIT / ROLLBACK, and the query helpers called with a
// non-transactional context wait for their turn too (they are async). Nothing
// interleaves, and nobody reads another request's uncommitted rows. The cost:
// every other database access waits while a transaction runs - so do slow work
// (a network call) BEFORE the transaction, not inside it.
//
// Inside a transaction, ALWAYS pass the transaction's context (the `ctx` the
// block receives): a call with the outer context would wait for a turn its own
// transaction holds. That mistake throws a clear error instead of hanging.
//
// BEGIN IMMEDIATE takes the database's write lock up front, so another process
// writing the same file waits its turn (the busy timeout) instead of failing
// with "database is locked".
//
// Moving the app to another database (e.g. Postgres with a pool) means
// rewriting this file + db.ts: a transaction then checks a dedicated connection
// out of the pool instead of taking a turn. The services and repositories stay
// as they are.
//==============================================================================

import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { ContextServer } from './context';
import { getDbClient } from './db';

/**
 * The turn queue: each user of the connection waits for the previous one to
 * release it.
 */
let lastTurn: Promise<void> = Promise.resolve();

async function takeTurn(): Promise<() => void> {
  let release!: () => void;
  const previous = lastTurn;
  lastTurn = new Promise<void>((resolve) => (release = resolve));
  await previous;
  return release;
}

/**
 * Set for the code a transaction runs (it follows the awaits); `open` turns
 * false at COMMIT / ROLLBACK, so work the block started and that outlives the
 * transaction is not mistaken for being inside it.
 */
const transactionScope = new AsyncLocalStorage<{ open: boolean }>();

function refuseOuterContextInsideTransaction(): void {
  if (transactionScope.getStore()?.open) {
    throw new Error(
      "A database call inside a transaction used a context without the transaction: pass the transaction's " +
        'context (the one runInTransaction gives the block) to every call made inside it.',
    );
  }
}

/**
 * Run `codeToRun` inside a single database transaction (see the header).
 *
 * - Already inside a transaction (the context carries the transactional
 *   client): the block runs in it.
 * - Otherwise: wait for the turn, BEGIN IMMEDIATE, run the block with a child
 *   context bound to the transaction, COMMIT; anything thrown ROLLBACKs and is
 *   re-thrown.
 * - `skipTransaction` runs the block with no transaction at all - handy for
 *   keeping code uniform where a transaction is sometimes not wanted.
 */
export async function runInTransaction<T>(
  context: ContextServer,
  codeToRun: (ctx: ContextServer) => T | Promise<T>,
  skipTransaction = false,
): Promise<T> {
  if (skipTransaction || context.getTransactionalDbClient()) return await codeToRun(context);
  refuseOuterContextInsideTransaction();
  const release = await takeTurn();
  const scope = { open: true };
  try {
    const db = getDbClient(context);
    db.exec('BEGIN IMMEDIATE');
    try {
      const ctx = ContextServer.createTransactionalContext(context, db);
      const result = await transactionScope.run(scope, () => codeToRun(ctx));
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Nothing to roll back - surface the original error.
      }
      throw err;
    }
  } finally {
    scope.open = false;
    release();
  }
}

/**
 * Run one statement on the right connection: the transaction's (inside one),
 * else the shared one once it is our turn.
 */
async function onConnection<T>(context: ContextServer, run: (db: DatabaseSync) => T): Promise<T> {
  if (context.getTransactionalDbClient()) return run(getDbClient(context));
  refuseOuterContextInsideTransaction();
  const release = await takeTurn();
  try {
    return run(getDbClient(context));
  } finally {
    release();
  }
}

/**
 * Query helpers. Context first, always - they resolve their connection from it,
 * so a query run inside runInTransaction() uses the transaction's connection.
 */
export function getRows<T = Record<string, unknown>>(
  context: ContextServer,
  sql: string,
  params: SQLInputValue[] = [],
): Promise<T[]> {
  return onConnection(context, (db) => db.prepare(sql).all(...params) as T[]);
}

export function getRow<T = Record<string, unknown>>(
  context: ContextServer,
  sql: string,
  params: SQLInputValue[] = [],
): Promise<T | null> {
  return onConnection(context, (db) => (db.prepare(sql).get(...params) as T | undefined) ?? null);
}

export async function execute(
  context: ContextServer,
  sql: string,
  params: SQLInputValue[] = [],
): Promise<void> {
  await onConnection(context, (db) => db.prepare(sql).run(...params));
}
