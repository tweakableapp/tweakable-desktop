//==============================================================================
// context.ts - the app backend's (server-side) Context: one object PASSED AS
// THE FIRST ARGUMENT to every db-touching function, carrying
//   - the request's language, so server-side messages localize via
//     `context.t(en, fr)`, and
//   - the transaction's connection while inside runInTransaction()
//     (dbUtils.ts).
//
// Passing the context first is what lets a whole call tree share one
// transaction without threading a db handle through every signature:
// getDbClient(context) picks the transaction's connection up (db.ts).
//==============================================================================

import type { DatabaseSync } from 'node:sqlite';

export type Lang = 'en' | 'fr';

export class ContextServer {
  #lang: Lang;
  /**
   * The connection while inside a transaction (on node:sqlite, the one shared
   * connection); undefined outside one. Its presence is the "already in a
   * transaction" signal.
   */
  #transactionalDbClient: DatabaseSync | undefined;

  private constructor(lang: Lang, txClient?: DatabaseSync) {
    this.#lang = lang;
    this.#transactionalDbClient = txClient;
  }

  /**
   * A basic context (no transaction) in the given language (the endpoint reads
   * it from the request), English by default.
   */
  static createBasic(lang?: string | null): ContextServer {
    return new ContextServer(lang === 'fr' ? 'fr' : 'en');
  }

  /**
   * A child context carrying a transactional db client - created by
   * runInTransaction() so everything run inside the block shares the
   * transaction's connection.
   */
  static createTransactionalContext(context: ContextServer, txClient: DatabaseSync): ContextServer {
    return new ContextServer(context.getCurrentLang(), txClient);
  }

  getTransactionalDbClient(): DatabaseSync | undefined {
    return this.#transactionalDbClient;
  }

  getCurrentLang(): Lang {
    return this.#lang;
  }

  /**
   * Inline translation, English first then French - the same `context.t(en,
   * fr)` the client Context exposes, so server-thrown messages localize too.
   */
  t(enLabel: string, frLabel: string): string {
    return this.#lang === 'fr' ? frLabel : enLabel;
  }
}
