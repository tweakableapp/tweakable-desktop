// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// history-meta.ts - mutable, user-owned metadata for change-history entries: a
// version's star (bookmark a known-good state) and an optional custom name.
// This CANNOT live in the git commit - commits are immutable, and
// starring/renaming must not rewrite history - so it is a small core-owned JSON
// side table keyed by the milestone commit oid, stored beside the app's history
// repo (outside the agent's cage, like the gitdir itself). Best-effort +
// fail-safe: a missing/corrupt file reads as "no metadata", so the history list
// still renders.
//==============================================================================

import fs from 'node:fs';
import { writeFileAtomic } from './atomic-file';

/**
 * Per-version metadata. All fields optional; an entry with none is dropped on
 * write. `starred`/`name` are USER-owned (a bookmark + a custom rename).
 * `aiTitle` is CORE-owned: the assistant's change-summary, filled in
 * ASYNCHRONOUSLY after an apply (the model call is kept off the apply critical
 * path, so the milestone commits with a cheap placeholder title and this
 * backfills the real one when it returns). Kept separate from `name` so the AI
 * title never masquerades as, or overwrites, a user rename.
 */
export interface VersionMeta {
  starred?: boolean;
  name?: string;
  aiTitle?: string;
}

export type HistoryMeta = Record<string, VersionMeta>;

/**
 * Read the whole table (oid -> meta). Any error (absent file, bad JSON) ->
 * empty table.
 */
export function readHistoryMeta(file: string): HistoryMeta {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? (raw as HistoryMeta) : {};
  } catch {
    return {};
  }
}

/**
 * Persist the table, pruning empty entries so the file stays small. Written
 * atomically (temp + rename) so a crash mid-write can't leave a truncated file
 * that would lose every star.
 */
export function writeHistoryMeta(file: string, meta: HistoryMeta): void {
  const pruned: HistoryMeta = {};
  for (const [oid, m] of Object.entries(meta)) {
    const clean: VersionMeta = {};
    if (m.starred) clean.starred = true;
    if (m.name && m.name.trim()) clean.name = m.name.trim().slice(0, 120);
    if (m.aiTitle && m.aiTitle.trim()) clean.aiTitle = m.aiTitle.trim().slice(0, 120);
    if (clean.starred || clean.name || clean.aiTitle) pruned[oid] = clean;
  }
  writeFileAtomic(file, JSON.stringify(pruned, null, 2));
}

/**
 * Merge one version's fields into the table and persist. Passing name:'' clears
 * the custom name; starred:false clears the star; aiTitle:'' clears the AI
 * title. Returns the updated table.
 */
export function setVersionMeta(file: string, oid: string, patch: VersionMeta): HistoryMeta {
  const meta = readHistoryMeta(file);
  const cur = meta[oid] ?? {};
  const next: VersionMeta = { ...cur };
  if (patch.starred !== undefined) next.starred = patch.starred;
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.aiTitle !== undefined) next.aiTitle = patch.aiTitle;
  meta[oid] = next;
  writeHistoryMeta(file, meta);
  return meta;
}
