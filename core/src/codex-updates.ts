// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// codex-updates.ts - Codex's release channel. npm's @openai/codex has only
// `latest` (no `stable` like Claude Code), and OpenAI publishes a new one every
// few days, so "a week on `latest`" never happens. The channel is the same idea
// as Anthropic's `stable` instead: the NEWEST RELEASE PUBLISHED AT LEAST A WEEK
// AGO that no later patch of its own x.y line replaced (a quick follow-up patch
// means the release had a problem: wait for the patch to age a week itself) -
// plain x.y.z only (no alpha / platform builds), never a deprecated one, never
// newer than `latest`. The update machinery (state, testing before use,
// rollback) is shared: agent-updates.ts; terminal-agents.ts drives it.
//
// The publish times are only in the package's full registry document (megabytes
// of JSON - fetched at most once a day, and only by a Codex user).
//==============================================================================

import { CODEX_PACKAGE } from './codex';
import { isVersion, soakedRelease } from './agent-updates';
import { npmRegistryAnswered } from './claude-code-updates';
import type { Translate } from './i18n';
import { compareVersions } from './version-compare';

export const CODEX_PACKUMENT_URL = `https://registry.npmjs.org/${CODEX_PACKAGE}`;
/**
 * How long a release must have been out before the core adopts it.
 */
export const CODEX_SOAK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The parts of npm's package document this reads.
 */
export interface CodexPackument {
  'dist-tags'?: { latest?: unknown };
  time?: Record<string, unknown>;
  versions?: Record<string, { deprecated?: unknown } | undefined>;
}

/**
 * The channel's version at `now` (see the header), or null when no release
 * qualifies.
 */
export function codexChannelVersion(doc: CodexPackument, now: number): string | null {
  const latest = doc['dist-tags']?.latest;
  if (!isVersion(latest)) return null;
  const time = doc.time ?? {};
  const versions = doc.versions ?? {};
  const published = (v: string): number | null => {
    const t = time[v];
    const ms = typeof t === 'string' ? Date.parse(t) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  // Every usable release: plain x.y.z, really published, not deprecated, not
  // past `latest`.
  const releases = Object.keys(versions).filter(
    (v) =>
      isVersion(v) &&
      published(v) !== null &&
      !versions[v]?.deprecated &&
      compareVersions(v, latest) <= 0,
  );
  const items = releases.map((version) => ({ version, at: published(version) }));
  return soakedRelease(items, now, CODEX_SOAK_MS)?.version ?? null;
}

/**
 * The channel's current version from the npm registry; a failure throws a
 * text for Settings > AI, worded by `tr`.
 */
export async function fetchCodexChannelVersion(
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
  timeoutMs = 60_000,
): Promise<string> {
  const res = await fetchImpl(CODEX_PACKUMENT_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(npmRegistryAnswered(tr, res.status));
  const version = codexChannelVersion((await res.json()) as CodexPackument, now);
  if (!version) {
    throw new Error(
      tr.t(
        'the npm registry has no Codex release out for a week',
        'le registre npm n’a aucune version de Codex publiée il y a au moins une semaine',
        'die npm-Registry hat kein Codex-Release, das schon mindestens eine Woche verfügbar ist',
        'el registro de npm no tiene ninguna versión de Codex publicada hace al menos una semana',
        'npmレジストリに、公開から1週間以上たったCodexのリリースがありません',
      ),
    );
  }
  return version;
}
