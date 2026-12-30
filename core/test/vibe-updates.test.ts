// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Vibe's release channel (vibe-updates.ts), on release lists shaped like
// GitHub's answer for mistralai/mistral-vibe: the newest release out for a
// week that no later patch of its x.y line replaced, counting only plain
// published releases with both zips of this build, its week counted from the
// later of its publish time and its files' upload times. The record keeps
// both downloads with GitHub's SHA-256 and is per build; the install gets the
// pin for the pinned version, the record's for the channel's release,
// nothing for another; a damaged or hand-edited record never breaks a check;
// the fetch refuses what is not a release list.
//==============================================================================

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VIBE_CHANNEL_FILE,
  VIBE_RELEASES_MAX_CHARS,
  VIBE_RELEASES_URL,
  VIBE_SOAK_MS,
  checkVibeChannel,
  emptyVibeChannel,
  fetchVibeReleases,
  readVibeChannel,
  vibeChannelDownloads,
  vibeChannelPick,
  vibeChannelVersion,
  vibeListedReleases,
  writeVibeChannel,
  type VibeChannelRecord,
} from '../src/vibe-updates.ts';
import {
  VIBE_PIN,
  VIBE_VERSION,
  removeVibeTree,
  vibeDownloadUrl,
  vibePlatform,
  type VibeArchiveKind,
  type VibeBuildName,
} from '../src/vibe.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString();

const PLAT = vibePlatform('linux', 'x64')!;
const BUILD = PLAT.build;
const OTHER: VibeBuildName = 'linux-aarch64';

/**
 * One release file as GitHub lists it; `hex` = the first digit of its
 * SHA-256 (tells two files apart).
 */
function asset(
  version: string,
  kind: VibeArchiveKind,
  build: VibeBuildName,
  at: number,
  hex = 'a',
): Record<string, unknown> {
  const url = vibeDownloadUrl(version, kind, build);
  return {
    name: url.slice(url.lastIndexOf('/') + 1),
    state: 'uploaded',
    size: kind === 'acp' ? 162757045 : 134671457,
    digest: `sha256:${hex.repeat(64)}`,
    created_at: iso(at),
    updated_at: iso(at),
    browser_download_url: url,
  };
}

/**
 * A release as GitHub lists it, published at `at`, with both zips of every
 * build in `builds` uploaded at `at` too (tar.gz files beside them, as
 * Mistral's).
 */
function release(
  version: string,
  at: number,
  opts: { builds?: VibeBuildName[]; hex?: string; extra?: Partial<Record<string, unknown>> } = {},
): Record<string, unknown> {
  const builds = opts.builds ?? [BUILD, OTHER];
  const assets: Record<string, unknown>[] = [];
  for (const b of builds) {
    for (const kind of ['acp', 'appServer'] as const)
      assets.push(asset(version, kind, b, at, opts.hex));
    assets.push({ ...asset(version, 'acp', b, at), name: `vibe-acp-${b}-${version}.tar.gz` });
  }
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: iso(at),
    assets,
    ...opts.extra,
  };
}

/**
 * The temp folders this file made, removed once its tests are done.
 */
const made: string[] = [];
after(() => {
  for (const dir of made) removeVibeTree(dir);
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-updates-test-'));
  made.push(dir);
  return dir;
}

test('the newest release out for a week, with both files of this build', () => {
  const list = [release('3.3.0', T0 + 3 * DAY), release('3.2.7', T0)];
  assert.equal(vibeChannelPick(list, BUILD, T0 + 7 * DAY - 1), null, 'not a week yet');
  const r = vibeChannelPick(list, BUILD, T0 + 7 * DAY)!;
  assert.equal(r.version, '3.2.7');
  assert.equal(r.out, iso(T0));
  assert.deepEqual(r.acp, {
    url: vibeDownloadUrl('3.2.7', 'acp', BUILD),
    sha256: 'a'.repeat(64),
    size: 162757045,
  });
  assert.equal(r.appServer.url, vibeDownloadUrl('3.2.7', 'appServer', BUILD));
  assert.equal(vibeChannelPick(list, BUILD, T0 + 10 * DAY)!.version, '3.3.0', 'its own week');
});

test('a later patch of its line replaces a release until the patch has aged', () => {
  // As Mistral's 3.2.5 - 3.2.7: three patches within hours.
  const list = [
    release('3.2.7', T0 + 7 * HOUR),
    release('3.2.6', T0 + 5 * HOUR),
    release('3.2.5', T0),
  ];
  assert.equal(
    vibeChannelPick(list, BUILD, T0 + 7 * DAY + 6 * HOUR),
    null,
    '3.2.5 + 3.2.6 replaced',
  );
  assert.equal(vibeChannelPick(list, BUILD, T0 + 7 * DAY + 7 * HOUR)!.version, '3.2.7');

  // An older line's release is still the channel's while the newer line's
  // newest soaks; a patch WITHOUT this build still replaces.
  const mixed = [
    release('3.3.1', T0 + 9 * DAY, { builds: [OTHER] }),
    release('3.3.0', T0),
    release('3.2.7', T0 - 30 * DAY),
  ];
  assert.equal(vibeChannelPick(mixed, BUILD, T0 + 10 * DAY)!.version, '3.2.7');
  assert.equal(vibeChannelPick(mixed, OTHER, T0 + 17 * DAY)!.version, '3.3.1');
});

test("a release's week counts from its files' later upload", () => {
  const r = release('3.2.7', T0);
  const assets = r.assets as Record<string, unknown>[];

  // Mistral replaced the back end's file 3 days on.
  assets[1] = asset('3.2.7', 'appServer', BUILD, T0 + 3 * DAY, 'b');
  assert.equal(vibeChannelPick([r], BUILD, T0 + 9 * DAY), null);
  const picked = vibeChannelPick([r], BUILD, T0 + 10 * DAY)!;
  assert.equal(picked.out, iso(T0 + 3 * DAY));
  assert.equal(picked.appServer.sha256, 'b'.repeat(64));

  // Only an updated_at moved (a rename, a label): still counts.
  const r2 = release('3.2.7', T0);
  (r2.assets as Record<string, unknown>[])[0].updated_at = iso(T0 + 2 * DAY);
  assert.equal(vibeChannelPick([r2], BUILD, T0 + 8 * DAY), null);

  // Another build's later upload does not.
  const r3 = release('3.2.7', T0);
  (r3.assets as Record<string, unknown>[])[4].updated_at = iso(T0 + 5 * DAY);
  assert.equal(vibeChannelPick([r3], BUILD, T0 + 7 * DAY)!.version, '3.2.7');
});

test('only plain published releases with both well-formed files of this build', () => {
  const now = T0 + 30 * DAY;
  const only = (r: Record<string, unknown>) => vibeChannelPick([r], BUILD, now);
  assert.equal(only(release('3.2.7', T0))!.version, '3.2.7');
  assert.equal(only(release('3.2.7', T0, { extra: { draft: true } })), null);
  assert.equal(only(release('3.2.7', T0, { extra: { prerelease: true } })), null);
  assert.equal(only(release('3.2.7', T0, { extra: { draft: undefined } })), null);
  assert.equal(only(release('3.2.7', T0, { extra: { tag_name: '3.2.7' } })), null);
  assert.equal(only(release('3.2.7', T0, { extra: { tag_name: 'v3.2.7-rc1' } })), null);
  assert.equal(only(release('3.2.7', T0, { extra: { published_at: null } })), null);
  assert.equal(only(release('3.2.7', T0, { builds: [OTHER] })), null);

  // Each file broken one way.
  const broken: [string, (a: Record<string, unknown>) => void][] = [
    ['still uploading', (a) => (a.state = 'open')],
    ['no digest', (a) => delete a.digest],
    ['a SHA-1 digest', (a) => (a.digest = `sha1:${'a'.repeat(40)}`)],
    ['an upper-case digest', (a) => (a.digest = `sha256:${'A'.repeat(64)}`)],
    ['no size', (a) => (a.size = 0)],
    ['a fractional size', (a) => (a.size = 1.5)],
    ['served elsewhere', (a) => (a.browser_download_url = 'https://example.com/vibe.zip')],
    ['no upload time', (a) => (a.created_at = 'yesterday')],
  ];
  for (const [why, breakIt] of broken) {
    for (const i of [0, 1]) {
      const r = release('3.2.7', T0);
      breakIt((r.assets as Record<string, unknown>[])[i]);
      assert.equal(only(r), null, `${why} (file ${i})`);
    }
  }

  // The same file listed twice: which one is meant cannot be told.
  const twice = release('3.2.7', T0);
  (twice.assets as unknown[]).push(asset('3.2.7', 'acp', BUILD, T0, 'c'));
  assert.equal(only(twice), null);

  // The same version listed twice: never adopted, and it still replaces the
  // older patches of its line.
  const dup = [release('3.2.7', T0), release('3.2.7', T0, { hex: 'b' }), release('3.2.6', T0)];
  assert.equal(vibeChannelPick(dup, BUILD, now), null);
  assert.deepEqual(
    vibeListedReleases(dup, BUILD).map((l) => [l.version, l.release !== null]),
    [
      ['3.2.7', false],
      ['3.2.6', true],
    ],
  );

  // Not a list, junk entries.
  assert.equal(vibeChannelPick({ message: 'Not Found' }, BUILD, now), null);
  assert.equal(
    vibeChannelPick([null, 1, 'x', {}, release('3.2.7', T0)], BUILD, now)!.version,
    '3.2.7',
  );
});

test('the channel version: the record, else the pin', () => {
  assert.equal(vibeChannelVersion(emptyVibeChannel(BUILD)), VIBE_VERSION);
  const soaked = vibeChannelPick([release('9.9.9', T0)], BUILD, T0 + 8 * DAY);
  assert.equal(vibeChannelVersion({ build: BUILD, soaked }), '9.9.9');
});

test('the install gets the pin for the pinned version, the record for its release, else nothing', () => {
  const soaked = vibeChannelPick([release('9.9.9', T0)], BUILD, T0 + 8 * DAY)!;
  const record: VibeChannelRecord = { build: BUILD, soaked };
  assert.deepEqual(vibeChannelDownloads(record, '9.9.9', PLAT), {
    acp: soaked.acp,
    appServer: soaked.appServer,
  });
  assert.equal(vibeChannelDownloads(record, VIBE_VERSION, PLAT), VIBE_PIN[BUILD]);
  assert.equal(vibeChannelDownloads(record, '9.9.8', PLAT), null);
  assert.equal(vibeChannelDownloads({ build: OTHER, soaked }, '9.9.9', PLAT), null);

  // The pin wins over a record naming the pinned version.
  const pinnedToo = vibeChannelPick([release(VIBE_VERSION, T0)], BUILD, T0 + 8 * DAY)!;
  assert.equal(
    vibeChannelDownloads({ build: BUILD, soaked: pinnedToo }, VIBE_VERSION, PLAT),
    VIBE_PIN[BUILD],
  );
});

test('the record survives in its own file; a damaged one reads as empty', () => {
  const dir = tmp();
  assert.deepEqual(readVibeChannel(dir), emptyVibeChannel());
  const soaked = vibeChannelPick([release('9.9.9', T0)], BUILD, T0 + 8 * DAY)!;
  writeVibeChannel(dir, { build: BUILD, soaked });
  assert.deepEqual(readVibeChannel(dir), { build: BUILD, soaked });

  const file = path.join(dir, VIBE_CHANNEL_FILE);
  const write = (v: unknown) => fs.writeFileSync(file, JSON.stringify(v));
  const good = { build: BUILD, soaked };
  const cases: [string, unknown, VibeChannelRecord][] = [
    ['not JSON', null, emptyVibeChannel()],
    ['another build name', { ...good, build: 'linux-musl' }, emptyVibeChannel()],
    ['no release', { build: BUILD, soaked: null }, emptyVibeChannel(BUILD)],
    [
      'a bad version',
      { build: BUILD, soaked: { ...soaked, version: 'latest' } },
      emptyVibeChannel(BUILD),
    ],
    [
      'no start time',
      { build: BUILD, soaked: { ...soaked, out: 'soon' } },
      emptyVibeChannel(BUILD),
    ],
    [
      'a file of another version',
      { build: BUILD, soaked: { ...soaked, version: '9.9.8' } },
      emptyVibeChannel(BUILD),
    ],
    ['a file of another build', { build: OTHER, soaked }, emptyVibeChannel(OTHER)],
    [
      'a SHA-512 instead (only the pin has those)',
      {
        build: BUILD,
        soaked: { ...soaked, acp: { ...soaked.acp, sha256: undefined, sha512: 'a'.repeat(128) } },
      },
      emptyVibeChannel(BUILD),
    ],
    [
      'no size',
      { build: BUILD, soaked: { ...soaked, appServer: { ...soaked.appServer, size: -1 } } },
      emptyVibeChannel(BUILD),
    ],
  ];
  for (const [why, value, want] of cases) {
    if (value === null) fs.writeFileSync(file, '{not json');
    else write(value);
    assert.deepEqual(readVibeChannel(dir), want, why);
  }

  // Unknown fields are dropped.
  write({ ...good, extra: 1, soaked: { ...soaked, note: 'x' } });
  assert.deepEqual(readVibeChannel(dir), good);
});

/**
 * A fetch that answers GitHub's release list with `body` (and records what
 * was asked).
 */
function fakeGitHub(body: string, status = 200) {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = ((url: string | URL, init?: RequestInit) => {
    asked.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return Promise.resolve(new Response(body, { status }));
  }) as typeof fetch;
  return { fetchImpl, asked };
}

test("the fetch asks GitHub's API and refuses what is not a release list", async () => {
  const ok = fakeGitHub(JSON.stringify([release('3.2.7', T0)]));
  const list = await fetchVibeReleases(en, ok.fetchImpl);
  assert.equal(list.length, 1);
  assert.equal(ok.asked[0].url, VIBE_RELEASES_URL);
  assert.equal(ok.asked[0].headers.accept, 'application/vnd.github+json');

  await assert.rejects(fetchVibeReleases(en, fakeGitHub('{}', 403).fetchImpl), /answered 403/);
  await assert.rejects(
    fetchVibeReleases(en, fakeGitHub('{"message":"API rate limit exceeded"}').fetchImpl),
    /not a list of releases/,
  );
  await assert.rejects(fetchVibeReleases(en, fakeGitHub('<html>').fetchImpl), /not a list/);
  await assert.rejects(
    fetchVibeReleases(en, fakeGitHub(`[${' '.repeat(VIBE_RELEASES_MAX_CHARS)}]`).fetchImpl),
    /abnormally long/,
  );
});

test('one check records the channel release of this build and returns its version', async () => {
  const dir = tmp();
  const gh = fakeGitHub(JSON.stringify([release('9.9.9', T0), release('9.9.8', T0 - DAY)]));
  assert.equal(await checkVibeChannel(dir, PLAT, en, gh.fetchImpl, T0 + 6 * DAY), VIBE_VERSION);
  assert.deepEqual(readVibeChannel(dir), emptyVibeChannel(BUILD), 'nothing soaked yet');

  assert.equal(await checkVibeChannel(dir, PLAT, en, gh.fetchImpl, T0 + 8 * DAY), '9.9.9');
  const record = readVibeChannel(dir);
  assert.equal(record.soaked?.version, '9.9.9');
  assert.equal(vibeChannelDownloads(record, '9.9.9', PLAT)?.acp.sha256, 'a'.repeat(64));

  // A failed check leaves the record as it was.
  await assert.rejects(
    checkVibeChannel(dir, PLAT, en, fakeGitHub('', 500).fetchImpl, T0 + 9 * DAY),
  );
  assert.equal(readVibeChannel(dir).soaked?.version, '9.9.9');

  // Mistral withdrew it (gone from the list): the next release out for a
  // week takes its place; with none listed, back to the pin.
  const gone = fakeGitHub(JSON.stringify([release('9.9.8', T0 - DAY)]));
  assert.equal(await checkVibeChannel(dir, PLAT, en, gone.fetchImpl, T0 + 10 * DAY), '9.9.8');
  const none = fakeGitHub('[]');
  assert.equal(await checkVibeChannel(dir, PLAT, en, none.fetchImpl, T0 + 10 * DAY), VIBE_VERSION);
  assert.equal(readVibeChannel(dir).soaked, null);
});

test('soak = one week', () => {
  assert.equal(VIBE_SOAK_MS, 7 * DAY);
});
