// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// conversations.ts - the assistant's chat history, in core.db.
//
// Core-owned: it lives OUTSIDE every app folder, so the agent can neither read
// nor rewrite the user's past conversations. Keyed PER APP COPY (app_id = the
// copy's store key): you only see the conversations of the app you are in.
//
// One row per conversation, the messages as JSON. The panel strips attachment
// BYTES before saving (the files live on disk under uploads/<conversationId>/,
// governed by the "Keep uploaded files" setting).
// Deleting a conversation (by hand or by auto-prune) removes its row here; the
// CALLER deletes the matching upload folder (this module stays pure DB and
// returns the ids it removed).
//==============================================================================

import type { ContextServer } from './context-server';
import { execute, getRow, getRows, runInTransaction } from './db-utils';

/**
 * Auto-prune: keep at most this many conversations per app, dropping the oldest
 * (by updated_at) beyond it.
 */
export const KEEP_CONVERSATIONS = 50;

export interface ConversationMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}
export interface Conversation extends ConversationMeta {
  appId: string;
  messages: unknown[];
}

interface Row {
  id: string;
  app_id: string;
  title: string;
  created_at: number;
  updated_at: number;
  messages: string;
}

/**
 * The `app_id` of an app AND every copy of it (the bare `<appId>` + each
 * `<appId>/<slug>` store key).
 */
const APP_AND_COPIES = "app_id = ? OR substr(app_id, 1, length(?) + 1) = ? || '/'";

/**
 * An app's conversations, newest-first, WITHOUT the (potentially large)
 * messages - this feeds the history list. getConversation loads one's messages
 * on open.
 */
export function listConversations(context: ContextServer, appId: string): ConversationMeta[] {
  return getRows<Omit<Row, 'app_id' | 'messages'>>(
    context,
    'SELECT id, title, created_at, updated_at FROM conversations WHERE app_id = ? ORDER BY updated_at DESC',
    [appId],
  ).map((r) => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at }));
}

export function getConversation(context: ContextServer, id: string): Conversation | null {
  const row = getRow<Row>(
    context,
    'SELECT id, app_id, title, created_at, updated_at, messages FROM conversations WHERE id = ?',
    [id],
  );
  if (!row) return null;
  let messages: unknown[] = [];
  try {
    const parsed = JSON.parse(row.messages);
    if (Array.isArray(parsed)) messages = parsed;
  } catch {
    messages = [];
  }
  return {
    id: row.id,
    appId: row.app_id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages,
  };
}

/**
 * Insert or update a conversation, then auto-prune the app's oldest beyond
 * KEEP_CONVERSATIONS, in one transaction. Returns the pruned ids so the caller
 * can delete their upload folders. created_at is set once (on insert);
 * updated_at moves to now on every save.
 */
export function saveConversation(
  context: ContextServer,
  input: { id: string; appId: string; title: string; messages: unknown[] },
): { pruned: string[] } {
  const messages = JSON.stringify(Array.isArray(input.messages) ? input.messages : []);
  return runInTransaction(context, (ctx) => {
    // Strictly newer than every other conversation of the app, so two saves in
    // the same millisecond still list + prune in save order instead of an
    // arbitrary tie.
    const newest = getRow<{ t: number | null }>(
      ctx,
      'SELECT MAX(updated_at) AS t FROM conversations WHERE app_id = ?',
      [input.appId],
    );
    const now = Math.max(Date.now(), (newest?.t ?? 0) + 1);
    if (getRow(ctx, 'SELECT id FROM conversations WHERE id = ?', [input.id])) {
      execute(
        ctx,
        'UPDATE conversations SET title = ?, messages = ?, updated_at = ? WHERE id = ?',
        [input.title, messages, now, input.id],
      );
    } else {
      execute(
        ctx,
        'INSERT INTO conversations (id, app_id, title, created_at, updated_at, messages) VALUES (?, ?, ?, ?, ?, ?)',
        [input.id, input.appId, input.title, now, now, messages],
      );
    }
    // Everything past the newest KEEP (by recency): LIMIT -1 = no limit, OFFSET
    // skips the kept ones.
    const pruned = getRows<{ id: string }>(
      ctx,
      'SELECT id FROM conversations WHERE app_id = ? ORDER BY updated_at DESC LIMIT -1 OFFSET ?',
      [input.appId, KEEP_CONVERSATIONS],
    ).map((r) => r.id);
    if (pruned.length) {
      execute(
        ctx,
        `DELETE FROM conversations WHERE id IN (${pruned.map(() => '?').join(',')})`,
        pruned,
      );
    }
    return { pruned };
  });
}

export function renameConversation(context: ContextServer, id: string, title: string): void {
  execute(context, 'UPDATE conversations SET title = ? WHERE id = ?', [title, id]);
}

export function deleteConversation(context: ContextServer, id: string): void {
  execute(context, 'DELETE FROM conversations WHERE id = ?', [id]);
}

/**
 * Delete every conversation of an app copy; returns their ids (for the upload
 * folders).
 */
export function deleteAllConversations(context: ContextServer, appId: string): string[] {
  return runInTransaction(context, (ctx) => {
    const ids = getRows<{ id: string }>(ctx, 'SELECT id FROM conversations WHERE app_id = ?', [
      appId,
    ]).map((r) => r.id);
    execute(ctx, 'DELETE FROM conversations WHERE app_id = ?', [appId]);
    return ids;
  });
}

/**
 * Delete every conversation of an app AND all its copies - for `--remove-app`,
 * which deletes the app for good. Returns the ids (for the upload folders).
 */
export function deleteConversationsForApp(context: ContextServer, appId: string): string[] {
  return runInTransaction(context, (ctx) => {
    const params = [appId, appId, appId];
    const ids = getRows<{ id: string }>(
      ctx,
      `SELECT id FROM conversations WHERE ${APP_AND_COPIES}`,
      params,
    ).map((r) => r.id);
    execute(ctx, `DELETE FROM conversations WHERE ${APP_AND_COPIES}`, params);
    return ids;
  });
}
