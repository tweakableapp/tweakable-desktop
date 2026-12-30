// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-code-updates.ts - Claude Code's release channel: Anthropic's npm
// `stable` dist-tag (about a week old, skipping bad releases). The update
// machinery itself (state, which version to use / test next, pruning) is shared
// with the other terminal agents: agent-updates.ts; terminal-agents.ts drives
// it.
//==============================================================================

import { CLAUDE_CODE_PACKAGE } from './claude-code';
import { isVersion, type AgentUpdateState } from './agent-updates';
import type { Translate } from './i18n';
import { compareVersions } from './version-compare';

/**
 * npm's dist-tags endpoint for the package.
 */
export const DIST_TAGS_URL = `https://registry.npmjs.org/-/package/${CLAUDE_CODE_PACKAGE}/dist-tags`;

/**
 * Anthropic's current `stable` version from the npm registry; a failure
 * throws a text for Settings > AI, worded by `tr`.
 */
export async function fetchStableVersion(
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<string> {
  const res = await fetchImpl(DIST_TAGS_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(npmRegistryAnswered(tr, res.status));
  const tags = (await res.json()) as { stable?: unknown };
  if (!isVersion(tags.stable)) {
    throw new Error(
      tr.t(
        'the npm registry has no valid "stable" version',
        'le registre npm n’a pas de version « stable » valide',
        'die npm-Registry hat keine gültige „stable“-Version',
        'el registro de npm no tiene una versión “stable” válida',
        'npmレジストリに有効な「stable」バージョンがありません',
      ),
    );
  }
  return tags.stable;
}

/**
 * "the npm registry answered <status>" (an update check's failure, also
 * codex-updates.ts's).
 */
export function npmRegistryAnswered(tr: Translate, status: number): string {
  return tr.t(
    `the npm registry answered ${status}`,
    `le registre npm a répondu ${status}`,
    `die npm-Registry hat mit ${status} geantwortet`,
    `el registro de npm respondió ${status}`,
    `npmレジストリが${status}を返しました`,
  );
}

/**
 * What core 1.6.1 and older recorded when a Claude Code version failed their
 * Windows check of the realpath preload (loaded through Bun's BUN_OPTIONS, a
 * stop-gap for anthropics/claude-code#100831). Claude Code ignores BUN_OPTIONS
 * since 2.1.339, so that check refused every version from it on Windows; the
 * preload and its check are gone (fixed upstream in 2.1.333).
 */
export const RETIRED_PRELOAD_FAILURE =
  "the Windows realpath fallback did not load (Bun's BUN_OPTIONS)";

/**
 * The first Claude Code version that ignores BUN_OPTIONS.
 */
const FIRST_WITHOUT_BUN_OPTIONS = '2.1.339';

/**
 * The state with the skips that retired check caused forgotten, so those
 * versions are tested again: while the last test on record is its failure,
 * every skipped version from 2.1.339 on leaves the list (none of them ever
 * passed on Windows, so none was rolled back from); an older skip (a real
 * failure, a rollback) stays. Happens once: the next test replaces lastTest.
 * The same object when there is nothing to forget.
 */
export function forgetRetiredPreloadSkips(state: AgentUpdateState): AgentUpdateState {
  const t = state.lastTest;
  if (!t || t.ok || t.detail !== RETIRED_PRELOAD_FAILURE) return state;
  return {
    ...state,
    lastTest: null,
    skipped: state.skipped.filter((v) => compareVersions(v, FIRST_WITHOUT_BUN_OPTIONS) < 0),
  };
}
