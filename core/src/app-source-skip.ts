// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// THE rule for what an app folder holds that is NOT app source: nothing it
// names leaves the machine. Shared by everything that copies an app for someone
// else - the release builders (tools/kit-packaging/app-source.mjs: the Kit's
// starter app, an App installer) and the core's Export (install-app.ts
// buildExportedAppPayload) - so they never ship different things from the same
// folder.
//
// An app folder also holds the developer's or the user's own local state: the
// database, the window geometry, the app's preferences (theme, zoom...), the
// linked folder's data dump. None of it may travel: an install starts from
// defaults and creates its own data (an Export "with my data" adds a consistent
// database snapshot itself).
//
// Skipped:
//   - generated / transient output (the receiving device rebuilds it) and
//     version-control metadata, at ANY depth;
//   - the database + its SQLite sidecars, at any depth;
//   - OS / editor clutter and `.env` secrets (secrets belong in the core's
//     vault; as linked-folder.ts isNeverSyncPath), at any depth;
//   - the local state the app's main process and the core write at the app's
//     TOP (agent-git.ts NEVER_TRACK, linked-folder.ts DATA_DUMP_FOLDER), at the
//     top only: an app file of that name deeper down is kept;
//   - a person's own tool settings at the app's top: Claude Code's
//     `.claude/settings.local.json`, which it writes in the folder it runs in
//     when someone picks "always allow" (their local grants, never app source;
//     the shared `.claude/settings.json` is kept);
//   - the `.github` folder at the app's top: the app repo's own GitHub
//     settings (issue forms, pull request template, workflows), which only
//     mean something in that repo, never in a user's copy of the app.
// Import-free, so the builder tools load it straight into node.
//==============================================================================

/**
 * Names never copied, at any depth: generated output, version-control metadata,
 * the database.
 */
export const APP_SOURCE_SKIP_ANYWHERE: ReadonlySet<string> = new Set([
  'node_modules',
  'build',
  '.svelte-kit',
  '.react-router',
  '.npm',
  'node-compile-cache',
  '.git',
  'test-results',
  'playwright-report',
  '.playwright',
  'data.db',
  'data.db-journal',
  'data.db-wal',
  'data.db-shm',
]);

/**
 * Names never copied from the app's TOP: the local state beside the source,
 * and the app repo's GitHub settings (lower case).
 */
export const APP_SOURCE_SKIP_TOP: ReadonlySet<string> = new Set([
  'window-state.json',
  'app-prefs.json',
  'tweakable-data',
  '.github',
]);

/**
 * Paths never copied, relative to the app's top (POSIX, lower case): a person's
 * own tool settings.
 */
export const APP_SOURCE_SKIP_TOP_PATHS: ReadonlySet<string> = new Set([
  '.claude/settings.local.json',
]);

const CLUTTER = new Set(['.ds_store', 'thumbs.db', 'ehthumbs.db', 'desktop.ini', '.directory']);
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);

/**
 * Whether the entry `name`, in the app folder's `dir` (relative, POSIX; '' =
 * the app's top), is left out of a copy for someone else.
 */
export function isSkippedAppEntry(name: string, dir: string): boolean {
  if (APP_SOURCE_SKIP_ANYWHERE.has(name)) return true;
  const lower = name.toLowerCase();
  if (dir === '' && APP_SOURCE_SKIP_TOP.has(lower)) return true;
  if (APP_SOURCE_SKIP_TOP_PATHS.has((dir ? `${dir}/${lower}` : lower).toLowerCase())) return true;
  if (CLUTTER.has(lower)) return true;
  return (lower === '.env' || lower.startsWith('.env.')) && !ENV_EXAMPLES.has(lower);
}
