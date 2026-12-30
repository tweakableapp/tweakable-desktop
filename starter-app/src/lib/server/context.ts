//==============================================================================
// context.ts - the app backend's (server-side) Context: one object PASSED AS
// THE FIRST ARGUMENT to every db-touching function, carrying
//   - the request's language, so server-side messages localize via
//     `context.t(en, fr, de, es, ja)`, and
//   - the transaction's connection while inside runInTransaction()
//     (dbUtils.ts).
//
// Passing the context first is what lets a whole call tree share one
// transaction without threading a db handle through every signature:
// getDbClient(context) picks the transaction's connection up (db.ts).
//==============================================================================

import type { DatabaseSync } from 'node:sqlite';
import { type Lang, normalizeLang, translate } from '../common/i18n';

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
   * it from the request), English by default (or when the app does not have
   * that language).
   */
  static createBasic(lang?: string | null): ContextServer {
    return new ContextServer(normalizeLang(lang));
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
   * Inline translation, one text per language - the same `context.t(en, fr,
   * de, es, ja)` the client Context exposes, so server-thrown messages
   * localize too (common/i18n.ts).
   */
  t(enLabel: string, frLabel: string, deLabel: string, esLabel: string, jaLabel: string): string {
    return translate(this.#lang, enLabel, frLabel, deLabel, esLabel, jaLabel);
  }
}
