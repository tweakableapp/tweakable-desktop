// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// compose-history.ts - the composer's "sent message" history, in core.db.
//
// Terminal-style recall: every message the user SENDS to the assistant is
// remembered as plain text, so the composer's up arrow walks back through them.
// Core-owned (outside every app folder) and keyed PER APP COPY.
//
// Bounded per app by the "Remember sent messages" setting (0-1000, default 50):
// addComposeEntry prunes to `keep` on every write, and a `keep` of 0 turns
// recall off (the app's rows are cleared, nothing is stored).
// Consecutive duplicates are collapsed. Text only; attachments are not kept.
//==============================================================================

import type { ContextServer } from './context-server';
import { execute, getRow, getRows, runInTransaction } from './db-utils';

/**
 * One stored entry is at most this many characters: a pathological paste is
 * truncated.
 */
const MAX_BODY = 100_000;

/**
 * The app's remembered messages, NEWEST-FIRST, capped at `limit` (0 or less
 * returns nothing).
 */
export function listComposeHistory(context: ContextServer, appId: string, limit: number): string[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  return getRows<{ body: string }>(
    context,
    'SELECT body FROM compose_history WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
    [appId, Math.floor(limit)],
  ).map((r) => r.body);
}

/**
 * Record a just-sent message, then prune the app's history to the newest
 * `keep`, in one transaction. A `keep` of 0 (or less) clears the app's rows and
 * stores nothing. A message identical to the most recent one is skipped
 * (pruning still runs, so lowering the setting takes effect at once).
 */
export function addComposeEntry(
  context: ContextServer,
  appId: string,
  body: string,
  keep: number,
): void {
  const text = String(body ?? '').slice(0, MAX_BODY);
  if (!text) return;
  const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 0;
  runInTransaction(context, (ctx) => {
    if (limit <= 0) {
      execute(ctx, 'DELETE FROM compose_history WHERE app_id = ?', [appId]);
      return;
    }
    const newest = getRow<{ body: string }>(
      ctx,
      'SELECT body FROM compose_history WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      [appId],
    );
    if (newest?.body !== text) {
      execute(ctx, 'INSERT INTO compose_history (app_id, body, created_at) VALUES (?, ?, ?)', [
        appId,
        text,
        Date.now(),
      ]);
    }
    // Everything past the newest `keep`: LIMIT -1 = no limit, OFFSET skips the
    // kept ones.
    const stale = getRows<{ id: number }>(
      ctx,
      'SELECT id FROM compose_history WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?',
      [appId, limit],
    ).map((r) => r.id);
    if (stale.length) {
      execute(
        ctx,
        `DELETE FROM compose_history WHERE id IN (${stale.map(() => '?').join(',')})`,
        stale,
      );
    }
  });
}

/**
 * Forget the sent messages of an app AND all its copies - for `--remove-app`.
 */
export function deleteComposeHistoryForApp(context: ContextServer, appId: string): void {
  execute(
    context,
    "DELETE FROM compose_history WHERE app_id = ? OR substr(app_id, 1, length(?) + 1) = ? || '/'",
    [appId, appId, appId],
  );
}
