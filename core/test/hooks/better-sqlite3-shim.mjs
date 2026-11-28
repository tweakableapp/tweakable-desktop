// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// A faithful, better-sqlite3-compatible stand-in backed by Node's built-in
// `node:sqlite`, for the headless unit tests ONLY. The core opens its `core.db`
// on better-sqlite3, a native module; with this shim the unit tests need no
// native module at all. The test loader (loader.mjs) redirects the
// `better-sqlite3` import specifier to THIS module, so the core's own db.ts /
// shell-config.ts / conversations.ts run unchanged over the same SQLite,
// headlessly.
//
// It is a test aid, never shipped and never on the app's path. It implements
// ONLY the surface the core calls, matching better-sqlite3's behaviour for
// those calls (positional `?` params, `undefined` on no row, a `transaction()`
// that returns a callable running BEGIN/COMMIT with ROLLBACK on throw - plus
// its `.deferred` / `.immediate` / `.exclusive` variants - and better-sqlite3's
// default 5 s busy timeout, so two connections on one file lock like the real
// thing). The SQL semantics are SQLite either way, so the pure-SQL logic under
// test (prune, per-app keying, migrations) behaves identically; the REAL native
// load is covered separately by the end-to-end core-launch.spec.ts (which
// asserts core.db opens on better-sqlite3).
//==============================================================================

import { DatabaseSync } from 'node:sqlite';

export default class Database {
  constructor(file, options = {}) {
    this._d = new DatabaseSync(file ?? ':memory:', { timeout: options.timeout ?? 5000 });
  }
  prepare(sql) {
    return this._d.prepare(sql);
  }
  exec(sql) {
    this._d.exec(sql);
    return this;
  }
  pragma(source) {
    // better-sqlite3's db.pragma('foreign_keys = ON'); node:sqlite has no
    // pragma() helper.
    this._d.exec(`PRAGMA ${source}`);
  }
  transaction(fn) {
    const run =
      (begin) =>
      (...args) => {
        this._d.exec(begin);
        try {
          const result = fn(...args);
          this._d.exec('COMMIT');
          return result;
        } catch (err) {
          try {
            this._d.exec('ROLLBACK');
          } catch {
            /* nothing to roll back */
          }
          throw err;
        }
      };
    const tx = run('BEGIN');
    tx.deferred = tx;
    tx.immediate = run('BEGIN IMMEDIATE');
    tx.exclusive = run('BEGIN EXCLUSIVE');
    return tx;
  }
  close() {
    this._d.close();
  }
}
