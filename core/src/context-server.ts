// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// context-server.ts - the core-side Context: one object PASSED AS THE FIRST
// ARGUMENT to every core.db write (and the functions around it), carrying
//   - the language of the core's own messages (the assistant's language), for
//     `context.t(en, fr)`, and
//   - the transaction's connection while inside runInTransaction()
//     (db-utils.ts).
//
// Passing the context first is what lets a whole call tree share one
// transaction without threading a db handle through every signature:
// getDbClient(context) picks the transaction's connection up (db.ts).
//==============================================================================

import type BetterSqlite3 from 'better-sqlite3';
import { getDbClient } from './db';

export type Lang = 'en' | 'fr';

export class ContextServer {
  private readonly lang: Lang;
  /**
   * The connection while inside a transaction (on better-sqlite3, the one
   * shared connection); undefined outside one. Its presence is the "already in
   * a transaction" signal that avoids a nested BEGIN.
   */
  private readonly transactionalDbClient?: BetterSqlite3.Database;

  private constructor(lang: Lang, txClient?: BetterSqlite3.Database) {
    this.lang = lang;
    this.transactionalDbClient = txClient;
  }

  /**
   * A basic context (no transaction), in the assistant's language: the core's
   * messages appear in the assistant panel and the core's own dialogs.
   */
  public static createBasic(): ContextServer {
    return new ContextServer(storedAssistantLang());
  }

  /**
   * A basic context in an explicit language (e.g. the language a renderer
   * passed along).
   */
  public static createWithLang(lang: unknown): ContextServer {
    return new ContextServer(lang === 'fr' ? 'fr' : 'en');
  }

  /**
   * A basic context in the OS locale's language (Electron's app.getLocale()):
   * for the command-line modes and the installer's dialogs, which run outside a
   * configured core.
   */
  public static createForLocale(locale: string): ContextServer {
    return new ContextServer(locale.toLowerCase().startsWith('fr') ? 'fr' : 'en');
  }

  /**
   * A child context carrying a transactional db client - created by
   * runInTransaction() so everything run inside the block shares the
   * transaction's connection.
   */
  public static createTransactionalContext(
    context: ContextServer,
    txClient: BetterSqlite3.Database,
  ): ContextServer {
    return new ContextServer(context.lang, txClient);
  }

  public getTransactionalDbClient(): BetterSqlite3.Database | undefined {
    return this.transactionalDbClient;
  }

  public getCurrentLang(): Lang {
    return this.lang;
  }

  /**
   * Inline translation, English first then French.
   */
  public t(enLabel: string, frLabel: string): string {
    return this.lang === 'fr' ? frLabel : enLabel;
  }
}

/**
 * The assistant language from the stored settings (shell-config.ts
 * ShellConfig.assistantLang), read here directly so this module does not depend
 * on shell-config (which depends on it). 'en' when unset or the DB is not open
 * yet.
 */
function storedAssistantLang(): Lang {
  try {
    const row = getDbClient().prepare('SELECT data FROM core_config WHERE id = 1').get() as
      { data: string } | undefined;
    return row && (JSON.parse(row.data) as { assistantLang?: unknown }).assistantLang === 'fr'
      ? 'fr'
      : 'en';
  } catch {
    return 'en';
  }
}
