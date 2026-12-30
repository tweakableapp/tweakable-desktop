// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity-updates.ts - Antigravity's release channel. Google publishes one
// small manifest per build (antigravity.ts antigravityManifestUrl): the
// version, the download URL and the SHA-512 of the NEWEST release only, with
// no publish date. So the core keeps its own record: when it FIRST saw the
// manifest name a release. That release becomes the channel's version (the
// update target, agent-updates.ts updateTarget) once the manifest has named it
// for ANTIGRAVITY_SOAK_MS - a week, as Claude Code's `stable`, Codex's channel
// and Grok Build's. While a newer release soaks, the last soaked one stays the
// channel's. The week counts from the core's first check that saw it: a core
// that seldom checks adopts later, never earlier.
//
// What differs from Grok's channel (grok-updates.ts): the record keeps each
// release's URL + SHA-512 as the manifest gave them at first sight. Google's
// storage bucket cannot be listed and the manifest forgets a release as soon
// as a newer one is out, so the record is then the only place that still
// knows where the soaked release is and what its file must hash to
// (antigravityChannelDownload hands that to the install).
//
// Three things drop or restart a release:
//   - the manifest goes BACK to an older version than the soaked one (Google
//     withdrew it): the soaked release is dropped;
//   - the manifest names ANOTHER FILE (URL or SHA-512) for the version it
//     named before: its week starts again, and when that version was the
//     soaked one, it is dropped (Google replaced the file we recorded);
//   - the record was written for another build (the machine's C library
//     changed, or the data folder came from another kind of machine): it
//     starts empty.
//
// The record lives beside the shared update state, in
// <dataRoot>/tools/antigravity/channel.json (agent-updates.ts CHANNEL_FILE).
// Electron-free; terminal-agents.ts drives it.
//==============================================================================

import { CHANNEL_FILE, readChannelFile, writeChannelFile } from './agent-updates';
import type { Translate } from './i18n';
import { compareVersions } from './version-compare';
import {
  ANTIGRAVITY_PIN,
  ANTIGRAVITY_VERSION,
  antigravityManifestUrl,
  antigravityPinnedDownload,
  asAntigravityManifest,
  parseAntigravityManifest,
  type AntigravityDownload,
  type AntigravityManifest,
  type AntigravityManifestName,
  type AntigravityPlatform,
} from './antigravity';

/**
 * How long the manifest must have named a release before the core adopts it.
 */
export const ANTIGRAVITY_SOAK_MS = 7 * 24 * 60 * 60 * 1000;

export const ANTIGRAVITY_CHANNEL_FILE = CHANNEL_FILE;

/**
 * A manifest is a few hundred bytes; a longer answer is not one.
 */
export const ANTIGRAVITY_MANIFEST_MAX_CHARS = 16 * 1024;

export interface AntigravityChannelRecord {
  /**
   * The build this record is about (Google's manifest name); a record of
   * another build is not used.
   */
  build: AntigravityManifestName | null;
  /**
   * The release the manifest named at the last check, and since when (ISO, the
   * first check that saw it).
   */
  seen: AntigravityManifest | null;
  since: string | null;
  /**
   * The newest release the manifest named for ANTIGRAVITY_SOAK_MS, with the
   * download it had then.
   */
  soaked: AntigravityManifest | null;
}

export function emptyAntigravityChannel(
  build: AntigravityManifestName | null = null,
): AntigravityChannelRecord {
  return { build, seen: null, since: null, soaked: null };
}

/**
 * Whether two releases are the same file of the same version.
 */
function sameRelease(a: AntigravityManifest, b: AntigravityManifest): boolean {
  return a.version === b.version && a.url === b.url && a.sha512 === b.sha512;
}

/**
 * Fold one reading of `build`'s manifest into the record (pure): a new release
 * starts its week; the same one, a week on, becomes `soaked`; a manifest older
 * than `soaked`, or naming another file for its version, drops it.
 */
export function nextAntigravityChannel(
  record: AntigravityChannelRecord,
  build: AntigravityManifestName,
  manifest: AntigravityManifest,
  now: number,
): AntigravityChannelRecord {
  const next: AntigravityChannelRecord =
    record.build === build ? { ...record } : emptyAntigravityChannel(build);
  const release: AntigravityManifest = {
    version: manifest.version,
    url: manifest.url,
    sha512: manifest.sha512,
  };
  if (next.soaked) {
    const order = compareVersions(release.version, next.soaked.version);
    if (order < 0 || (order === 0 && !sameRelease(release, next.soaked))) next.soaked = null;
  }
  const since = next.since ? Date.parse(next.since) : NaN;
  if (!next.seen || !sameRelease(next.seen, release) || !Number.isFinite(since)) {
    next.seen = release;
    next.since = new Date(now).toISOString();
    return next;
  }
  if (
    now - since >= ANTIGRAVITY_SOAK_MS &&
    (!next.soaked || compareVersions(release.version, next.soaked.version) > 0)
  ) {
    next.soaked = release;
  }
  return next;
}

/**
 * The channel's version for the update machinery: the soaked one, else the
 * core's pin (nothing newer to adopt yet).
 */
export function antigravityChannelVersion(
  record: AntigravityChannelRecord,
  pinned: string = ANTIGRAVITY_VERSION,
): string {
  return record.soaked?.version ?? pinned;
}

/**
 * Where the install gets `version` for `plat`: the core's own pin for the
 * pinned version (it ships with the core and wins over the record), the
 * recorded download for the soaked release of this build; null for any other
 * version (no download is known, the install then refuses).
 */
export function antigravityChannelDownload(
  record: AntigravityChannelRecord,
  version: string,
  plat: AntigravityPlatform,
): AntigravityDownload | null {
  const pinned = antigravityPinnedDownload(version, plat);
  if (pinned) return pinned;
  const soaked = record.build === plat.manifest ? record.soaked : null;
  return soaked?.version === version ? { url: soaked.url, sha512: soaked.sha512 } : null;
}

/**
 * Read the record, keeping only well-formed fields (a release = a version we
 * can install, a download in Google's bucket, a SHA-512).
 */
export function readAntigravityChannel(toolsDir: string): AntigravityChannelRecord {
  const r = emptyAntigravityChannel();
  const file = readChannelFile(toolsDir, ANTIGRAVITY_PIN);
  if (!file) return r;
  const { raw } = file;
  r.build = file.build;
  r.soaked = asAntigravityManifest(raw.soaked);
  const seen = asAntigravityManifest(raw.seen);
  if (seen && typeof raw.since === 'string' && Number.isFinite(Date.parse(raw.since))) {
    r.seen = seen;
    r.since = raw.since;
  }
  return r;
}

export function writeAntigravityChannel(toolsDir: string, record: AntigravityChannelRecord): void {
  writeChannelFile(toolsDir, record);
}

/**
 * The newest release of `plat`'s build, as Google's manifest names it; a
 * failure throws a text for Settings > AI, worded by `tr`.
 */
export async function fetchAntigravityManifest(
  plat: AntigravityPlatform,
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<AntigravityManifest> {
  const res = await fetchImpl(antigravityManifestUrl(plat), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(
      tr.t(
        `Google's release manifest answered ${res.status}`,
        `le manifeste des versions de Google a répondu ${res.status}`,
        `Googles Release-Manifest hat mit ${res.status} geantwortet`,
        `el manifiesto de versiones de Google respondió ${res.status}`,
        `Googleのリリースマニフェストが${res.status}を返しました`,
      ),
    );
  }
  const text = await res.text();
  const manifest =
    text.length <= ANTIGRAVITY_MANIFEST_MAX_CHARS ? parseAntigravityManifest(text) : null;
  if (!manifest) {
    throw new Error(
      tr.t(
        "Google's release manifest does not name a release",
        'le manifeste des versions de Google n’indique aucune version',
        'Googles Release-Manifest nennt kein Release',
        'el manifiesto de versiones de Google no indica ninguna versión',
        'Googleのリリースマニフェストにリリースが示されていません',
      ),
    );
  }
  return manifest;
}

/**
 * One channel check (the update run holds the update lock): read the manifest,
 * fold it into the record, return the channel's version (a failure: a text
 * worded by `tr`).
 */
export async function checkAntigravityChannel(
  toolsDir: string,
  plat: AntigravityPlatform,
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<string> {
  const manifest = await fetchAntigravityManifest(plat, tr, fetchImpl);
  const record = nextAntigravityChannel(
    readAntigravityChannel(toolsDir),
    plat.manifest,
    manifest,
    now,
  );
  writeAntigravityChannel(toolsDir, record);
  return antigravityChannelVersion(record);
}
