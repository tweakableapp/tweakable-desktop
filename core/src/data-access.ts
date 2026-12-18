// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-access.ts - how much of an app's data the assistant gets WITHOUT asking
// the user, per app (shell-config.ts readDataAccess / writeDataAccess). The
// assistant never opens the data itself (app-data-dir.ts): it asks with a data
// request (data-request-flow.ts), and this setting says which requests are
// answered at once:
//
//   'ask'  - none (the default): the user sees each read and each change, and
//            decides.
//   'read' - a read request gets its rows at once; a change still waits for
//            the user.
//   'all'  - a read gets its rows and a change RUNS at once (rows added,
//            changed and deleted). The data is still saved first, and the user
//            is told afterwards, with an Undo.
//
// Only the user sets it, in the Assistant window's Settings, and a wider level
// is confirmed in a native box (main.ts): no agent can grant itself any of it.
//==============================================================================

export type DataAccessMode = 'ask' | 'read' | 'all';

/**
 * A stored or received value as a mode: anything unknown is 'ask'.
 */
export function normalizeDataAccess(value: unknown): DataAccessMode {
  return value === 'read' || value === 'all' ? value : 'ask';
}

/**
 * Does `next` let the assistant do more without asking than `current`?
 */
export function widensDataAccess(current: DataAccessMode, next: DataAccessMode): boolean {
  const rank: Record<DataAccessMode, number> = { ask: 0, read: 1, all: 2 };
  return rank[next] > rank[current];
}
