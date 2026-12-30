// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// grok-updates.ts - Grok Build's release channel. xAI publishes a one-line
// pointer per channel (https://x.ai/cli/stable = "1.0.97", "weekly releases")
// and no publish dates (a build's Last-Modified is its upload, days before it
// becomes `stable`). So the core keeps its own record: when it FIRST saw the
// pointer name a version. That version becomes the channel's version (the
// update target, agent-updates.ts updateTarget) once it has stayed the pointer
// for GROK_SOAK_MS - a week, as Claude Code's `stable` and Codex's channel.
// While a newer pointer soaks, the last soaked version stays the channel's; a
// pointer that goes BACK (xAI withdrew a release) drops it. The week counts
// from the core's first check that saw it: a core that seldom checks adopts
// later, never earlier.
//
// The record lives beside the shared update state, in
// <dataRoot>/tools/grok/channel.json - its own file, so an older core that
// rewrites state.json (keeping only the fields it knows) never drops it.
// Electron-free; terminal-agents.ts drives it.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file';
import { compareVersions } from './version-compare';
import { GROK_VERSION, isGrokVersion } from './grok';
import type { Translate } from './i18n';

export const GROK_STABLE_URL = 'https://x.ai/cli/stable';

/**
 * How long a version must have been the `stable` pointer before the core
 * adopts it.
 */
export const GROK_SOAK_MS = 7 * 24 * 60 * 60 * 1000;

export const GROK_CHANNEL_FILE = 'channel.json';

export interface GrokChannelRecord {
  /**
   * The version the pointer named at the last check, and since when (ISO, the
   * first check that saw it).
   */
  seen: string | null;
  since: string | null;
  /**
   * The newest version that stayed the pointer for GROK_SOAK_MS.
   */
  soaked: string | null;
}

export function emptyGrokChannel(): GrokChannelRecord {
  return { seen: null, since: null, soaked: null };
}

/**
 * Fold one reading of the pointer into the record (pure): a new version starts
 * its week; the same one, a week on, becomes `soaked`; a pointer older than
 * `soaked` drops it.
 */
export function nextGrokChannel(
  record: GrokChannelRecord,
  pointer: string,
  now: number,
): GrokChannelRecord {
  const next: GrokChannelRecord = { ...record };
  if (next.soaked && compareVersions(pointer, next.soaked) < 0) next.soaked = null;
  const since = next.since ? Date.parse(next.since) : NaN;
  if (next.seen !== pointer || !Number.isFinite(since)) {
    next.seen = pointer;
    next.since = new Date(now).toISOString();
    return next;
  }
  if (now - since >= GROK_SOAK_MS && (!next.soaked || compareVersions(pointer, next.soaked) > 0)) {
    next.soaked = pointer;
  }
  return next;
}

/**
 * The channel's version for the update machinery: the soaked one, else the
 * core's pin (nothing newer to adopt yet).
 */
export function grokChannelVersion(
  record: GrokChannelRecord,
  pinned: string = GROK_VERSION,
): string {
  return record.soaked ?? pinned;
}

/**
 * Read the record, keeping only well-formed fields.
 */
export function readGrokChannel(toolsDir: string): GrokChannelRecord {
  const r = emptyGrokChannel();
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(toolsDir, GROK_CHANNEL_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return r;
  }
  if (!raw || typeof raw !== 'object') return r;
  if (isGrokVersion(raw.seen)) r.seen = raw.seen;
  if (typeof raw.since === 'string' && Number.isFinite(Date.parse(raw.since))) r.since = raw.since;
  if (isGrokVersion(raw.soaked)) r.soaked = raw.soaked;
  return r;
}

export function writeGrokChannel(toolsDir: string, record: GrokChannelRecord): void {
  fs.mkdirSync(toolsDir, { recursive: true });
  writeFileAtomic(path.join(toolsDir, GROK_CHANNEL_FILE), JSON.stringify(record, null, 2));
}

/**
 * The `stable` pointer as xAI serves it (one line, "1.0.97"); a failure
 * throws a text for Settings > AI, worded by `tr`.
 */
export async function fetchGrokPointer(
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<string> {
  const res = await fetchImpl(GROK_STABLE_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(
      tr.t(
        `x.ai answered ${res.status}`,
        `x.ai a répondu ${res.status}`,
        `x.ai hat mit ${res.status} geantwortet`,
        `x.ai respondió ${res.status}`,
        `x.aiが${res.status}を返しました`,
      ),
    );
  }
  const text = (await res.text()).trim();
  if (!isGrokVersion(text)) {
    throw new Error(
      tr.t(
        'x.ai/cli/stable does not name a version',
        'x.ai/cli/stable n’indique aucune version',
        'x.ai/cli/stable nennt keine Version',
        'x.ai/cli/stable no indica ninguna versión',
        'x.ai/cli/stableにバージョンが示されていません',
      ),
    );
  }
  return text;
}

/**
 * One channel check (the update run holds the update lock): read the pointer,
 * fold it into the record, return the channel's version (a failure: a text
 * worded by `tr`).
 */
export async function checkGrokChannel(
  toolsDir: string,
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<string> {
  const pointer = await fetchGrokPointer(tr, fetchImpl);
  const record = nextGrokChannel(readGrokChannel(toolsDir), pointer, now);
  writeGrokChannel(toolsDir, record);
  return grokChannelVersion(record);
}
