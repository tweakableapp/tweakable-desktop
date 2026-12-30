// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe-updates.ts - Vibe's release channel. Mistral publishes its builds as
// GitHub releases of mistralai/mistral-vibe, and GitHub's API lists them with
// what the other vendors' channels lack: a publish time per release, and per
// file its size, its upload time and its SHA-256 (`digest`, computed by GitHub
// at upload). Mistral often follows a release with a quick patch (3.2.5 to
// 3.2.7 came out the same day), so the rule is Codex's (codex-updates.ts,
// agent-updates.ts soakedRelease) rather than Grok's "a week on the pointer":
//
//   the NEWEST release out for at least VIBE_SOAK_MS (a week) that no later
//   patch of its own x.y line replaced (a quick follow-up patch means the
//   release had a problem: wait for the patch to age a week itself),
//
// counting only plain vX.Y.Z releases (no draft, no pre-release) that carry
// BOTH zips of this machine's build (releases before 3.2.5 have no
// standalone builds). A release's week counts from the LATER of its publish
// time and its two files' upload times: a file Mistral replaces (the
// releases are not immutable) starts the week again.
//
// The download's checksum is GitHub's SHA-256 of each file (no checksums file
// is published, and hashing a release ourselves would mean downloading it
// once more): as trustworthy as our own hash taken at first sight, since both
// come from GitHub at the time of the check. The pin keeps its own SHA-512.
//
// The check (at most once a day, agent-updates.ts CHECK_INTERVAL_MS; GitHub
// allows 60 unauthenticated requests an hour per address) records the
// channel's release with both downloads in <dataRoot>/tools/vibe/channel.json
// (agent-updates.ts CHANNEL_FILE), and the install of that version reads it
// back (vibeChannelDownloads). Nothing qualifying = the pin. The update
// machinery never goes back to an older version (agent-updates.ts
// updateTarget), so a channel version below the one in use changes nothing.
// Electron-free; terminal-agents.ts drives it.
//==============================================================================

import { isSha256Hex } from './agent-download';
import { CHANNEL_FILE, readChannelFile, soakedRelease, writeChannelFile } from './agent-updates';
import type { Translate } from './i18n';
import {
  VIBE_PIN,
  VIBE_VERSION,
  isVibeDownloadUrl,
  isVibeVersion,
  vibeDownloadUrl,
  vibePinnedDownloads,
  type VibeArchiveKind,
  type VibeBuildName,
  type VibeDownload,
  type VibePlatform,
} from './vibe';

/**
 * Mistral's releases, newest first. 30 = GitHub's default page: a week-old
 * release falls off it only after 30 newer ones (then nothing qualifies and
 * the channel stays at the pin until one has aged).
 */
export const VIBE_RELEASES_URL =
  'https://api.github.com/repos/mistralai/mistral-vibe/releases?per_page=30';

/**
 * How long a release must have been out before the core adopts it.
 */
export const VIBE_SOAK_MS = 7 * 24 * 60 * 60 * 1000;

export const VIBE_CHANNEL_FILE = CHANNEL_FILE;

/**
 * A page of releases is mostly their notes (10 releases = 336 KB, measured);
 * a far longer answer is not one.
 */
export const VIBE_RELEASES_MAX_CHARS = 8 * 1024 * 1024;

/**
 * One release of this machine's build, as the channel adopts it.
 */
export interface VibeRelease {
  version: string;
  /**
   * When its week started (ISO): the later of its publish time and its two
   * files' upload times.
   */
  out: string;
  /**
   * Both files, each with GitHub's SHA-256 and its size.
   */
  acp: VibeDownload;
  appServer: VibeDownload;
}

export interface VibeChannelRecord {
  /**
   * The build this record is about; a record of another build is not used.
   */
  build: VibeBuildName | null;
  /**
   * The channel's release at the last check; null = nothing qualified (the
   * pin is the channel's version).
   */
  soaked: VibeRelease | null;
}

export function emptyVibeChannel(build: VibeBuildName | null = null): VibeChannelRecord {
  return { build, soaked: null };
}

/**
 * A time GitHub gives (ISO), in ms; null when missing or unreadable.
 */
function timeOf(raw: unknown): number | null {
  const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A file size in bytes: a positive integer.
 */
function isSize(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

/**
 * One of the release's files for `build` (pure): the exact name Mistral gives
 * it, fully uploaded, at the URL the install accepts, with a size and
 * GitHub's SHA-256. Null when the release has no such file (or a malformed
 * one), else the download + its upload time.
 */
function releaseFile(
  assets: unknown[],
  version: string,
  kind: VibeArchiveKind,
  build: VibeBuildName,
): { download: VibeDownload; at: number } | null {
  const url = vibeDownloadUrl(version, kind, build);
  const name = url.slice(url.lastIndexOf('/') + 1);
  const found = assets.filter(
    (a): a is Record<string, unknown> =>
      !!a && typeof a === 'object' && (a as Record<string, unknown>).name === name,
  );
  if (found.length !== 1) return null;
  const a = found[0];
  if (a.state !== 'uploaded' || a.browser_download_url !== url || !isVibeDownloadUrl(url)) {
    return null;
  }
  if (!isSize(a.size)) return null;
  const prefix = 'sha256:';
  const sha256 =
    typeof a.digest === 'string' && a.digest.startsWith(prefix)
      ? a.digest.slice(prefix.length)
      : '';
  const created = timeOf(a.created_at);
  const updated = timeOf(a.updated_at);
  if (!isSha256Hex(sha256) || created === null || updated === null) return null;
  return { download: { url, sha256, size: a.size }, at: Math.max(created, updated) };
}

/**
 * A published release: its version, and for one build the adoptable release,
 * or null when it lacks either file of that build.
 */
export interface ListedRelease {
  version: string;
  release: VibeRelease | null;
}

/**
 * The published plain releases of a GitHub answer (pure): drafts,
 * pre-releases, other tags and malformed entries are left out; a version
 * listed twice is kept with no adoptable release (which one is Mistral's
 * cannot be told), so it still replaces the older patches of its line.
 */
export function vibeListedReleases(list: unknown, build: VibeBuildName): ListedRelease[] {
  if (!Array.isArray(list)) return [];
  const byVersion = new Map<string, ListedRelease>();
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (o.draft !== false || o.prerelease !== false) continue;
    const tag = typeof o.tag_name === 'string' ? o.tag_name : '';
    const version = tag.slice(1);
    if (tag !== `v${version}` || !isVibeVersion(version)) continue;
    const published = timeOf(o.published_at);
    if (published === null) continue;
    if (byVersion.has(version)) {
      byVersion.set(version, { version, release: null });
      continue;
    }
    const assets = Array.isArray(o.assets) ? (o.assets as unknown[]) : [];
    const acp = releaseFile(assets, version, 'acp', build);
    const appServer = releaseFile(assets, version, 'appServer', build);
    const release: VibeRelease | null =
      acp && appServer
        ? {
            version,
            out: new Date(Math.max(published, acp.at, appServer.at)).toISOString(),
            acp: acp.download,
            appServer: appServer.download,
          }
        : null;
    byVersion.set(version, { version, release });
  }
  return [...byVersion.values()];
}

/**
 * The channel's release for `build` at `now` (pure; the rule in the header),
 * or null when none qualifies.
 */
export function vibeChannelPick(
  list: unknown,
  build: VibeBuildName,
  now: number,
): VibeRelease | null {
  // A version without this build is never adopted, but any later patch of a
  // line replaces its release, with this build or not: it says the release
  // had a problem.
  const items = vibeListedReleases(list, build).map(({ version, release }) => ({
    version,
    at: release ? Date.parse(release.out) : null,
    release,
  }));
  return soakedRelease(items, now, VIBE_SOAK_MS)?.release ?? null;
}

/**
 * The channel's version for the update machinery: the recorded release, else
 * the core's pin (nothing qualified).
 */
export function vibeChannelVersion(
  record: VibeChannelRecord,
  pinned: string = VIBE_VERSION,
): string {
  return record.soaked?.version ?? pinned;
}

/**
 * Where the install gets `version` for `plat`: the core's own pin for the
 * pinned version (it ships with the core and wins over the record), the
 * recorded downloads for the channel's release of this build; null for any
 * other version (no download is known, the install then refuses).
 */
export function vibeChannelDownloads(
  record: VibeChannelRecord,
  version: string,
  plat: VibePlatform,
): Readonly<Record<VibeArchiveKind, VibeDownload>> | null {
  if (version === VIBE_VERSION) return vibePinnedDownloads(plat);
  const soaked = record.build === plat.build ? record.soaked : null;
  return soaked?.version === version ? { acp: soaked.acp, appServer: soaked.appServer } : null;
}

/**
 * A recorded download, kept only as the check writes one: the exact URL of
 * that version's file of that build, GitHub's SHA-256, a size.
 */
function asChannelDownload(
  raw: unknown,
  version: string,
  kind: VibeArchiveKind,
  build: VibeBuildName,
): VibeDownload | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (d.url !== vibeDownloadUrl(version, kind, build) || !isVibeDownloadUrl(d.url)) return null;
  if (typeof d.sha256 !== 'string' || !isSha256Hex(d.sha256)) return null;
  if (!isSize(d.size)) return null;
  return { url: d.url, sha256: d.sha256, size: d.size };
}

/**
 * Read the record, keeping only a well-formed release of a known build (a
 * hand-edited or damaged file = no release: the pin).
 */
export function readVibeChannel(toolsDir: string): VibeChannelRecord {
  const file = readChannelFile(toolsDir, VIBE_PIN);
  if (!file) return emptyVibeChannel();
  const { build, raw } = file;
  const record = emptyVibeChannel(build);
  const s = raw.soaked as Record<string, unknown> | null;
  if (!s || typeof s !== 'object' || !isVibeVersion(s.version) || timeOf(s.out) === null) {
    return record;
  }
  const acp = asChannelDownload(s.acp, s.version, 'acp', build);
  const appServer = asChannelDownload(s.appServer, s.version, 'appServer', build);
  if (acp && appServer) {
    record.soaked = { version: s.version, out: s.out as string, acp, appServer };
  }
  return record;
}

export function writeVibeChannel(toolsDir: string, record: VibeChannelRecord): void {
  writeChannelFile(toolsDir, record);
}

/**
 * Mistral's releases as GitHub's API lists them (newest first); a failure
 * throws a text for Settings > AI, worded by `tr`.
 */
export async function fetchVibeReleases(
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000,
): Promise<unknown[]> {
  const res = await fetchImpl(VIBE_RELEASES_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!res.ok) {
    throw new Error(
      tr.t(
        `GitHub's release list answered ${res.status}`,
        `la liste des versions de GitHub a répondu ${res.status}`,
        `GitHubs Release-Liste hat mit ${res.status} geantwortet`,
        `la lista de versiones de GitHub respondió ${res.status}`,
        `GitHubのリリース一覧が${res.status}を返しました`,
      ),
    );
  }
  const text = await res.text();
  if (text.length > VIBE_RELEASES_MAX_CHARS) {
    throw new Error(
      tr.t(
        "GitHub's release list is abnormally long",
        'la liste des versions de GitHub est anormalement longue',
        'GitHubs Release-Liste ist ungewöhnlich lang',
        'la lista de versiones de GitHub es anormalmente larga',
        'GitHubのリリース一覧が異常に長いです',
      ),
    );
  }
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) {
    throw new Error(
      tr.t(
        "GitHub's release list is not a list of releases",
        'la liste des versions de GitHub n’est pas une liste de versions',
        'GitHubs Release-Liste ist keine Liste von Releases',
        'la lista de versiones de GitHub no es una lista de versiones',
        'GitHubのリリース一覧がリリースの一覧になっていません',
      ),
    );
  }
  return list;
}

/**
 * One channel check (the update run holds the update lock): read the release
 * list, record the channel's release for `plat`, return the channel's
 * version (a failure: a text worded by `tr`).
 */
export async function checkVibeChannel(
  toolsDir: string,
  plat: VibePlatform,
  tr: Translate,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<string> {
  const list = await fetchVibeReleases(tr, fetchImpl);
  const record: VibeChannelRecord = {
    build: plat.build,
    soaked: vibeChannelPick(list, plat.build, now),
  };
  writeVibeChannel(toolsDir, record);
  return vibeChannelVersion(record);
}
