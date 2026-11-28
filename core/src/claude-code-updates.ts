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
import { isVersion } from './agent-updates';

/**
 * npm's dist-tags endpoint for the package.
 */
export const DIST_TAGS_URL = `https://registry.npmjs.org/-/package/${CLAUDE_CODE_PACKAGE}/dist-tags`;

/**
 * Anthropic's current `stable` version from the npm registry.
 */
export async function fetchStableVersion(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<string> {
  const res = await fetchImpl(DIST_TAGS_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`the npm registry answered ${res.status}`);
  const tags = (await res.json()) as { stable?: unknown };
  if (!isVersion(tags.stable)) throw new Error('the npm registry has no valid "stable" version');
  return tags.stable;
}
