// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Antigravity's release channel (antigravity-updates.ts): Google's manifest
// names only the newest release and has no dates, so a release becomes the
// channel's once the core has seen the manifest name it for a week - and the
// record keeps its URL + SHA-512 from that first sight, the only copy left
// once a newer release is out. A newer release restarts the week while the
// last soaked one stays; a manifest going back, or naming another file for
// the same version, drops it; nothing soaked = the pin. The install gets the
// pin's download for the pinned version, the recorded one for the soaked
// release, nothing for any other version. The record is per build, survives
// in its own file, and a hand-edited one never breaks a check.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_CHANNEL_FILE,
  ANTIGRAVITY_MANIFEST_MAX_CHARS,
  ANTIGRAVITY_SOAK_MS,
  antigravityChannelDownload,
  antigravityChannelVersion,
  checkAntigravityChannel,
  emptyAntigravityChannel,
  fetchAntigravityManifest,
  nextAntigravityChannel,
  readAntigravityChannel,
  writeAntigravityChannel,
  type AntigravityChannelRecord,
} from '../src/antigravity-updates.ts';
import {
  ANTIGRAVITY_DOWNLOAD_PREFIX,
  ANTIGRAVITY_PIN,
  ANTIGRAVITY_VERSION,
  antigravityManifestUrl,
  antigravityPlatform,
  type AntigravityManifest,
} from '../src/antigravity.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString();

const GLIBC = antigravityPlatform('linux', 'x64', 'glibc')!;
const MUSL = antigravityPlatform('linux', 'x64', 'musl')!;
const BUILD = GLIBC.manifest;

/**
 * A release as the manifest would name it; `file` tells two files of one
 * version apart (its URL's build id and its checksum).
 */
function release(version: string, file = 'a'): AntigravityManifest {
  return {
    version,
    url: `${ANTIGRAVITY_DOWNLOAD_PREFIX}${version}-${file}1/linux-x64/cli_linux_x64.tar.gz`,
    sha512: file.repeat(128),
  };
}

const R26 = release('1.5.26');
const R27 = release('1.5.27');

test('the channel: a week, its own file', () => {
  assert.equal(ANTIGRAVITY_SOAK_MS, 7 * DAY);
  assert.equal(ANTIGRAVITY_CHANNEL_FILE, 'channel.json');
});

test('a release becomes the channel version after a week of being named, not before', () => {
  let r = nextAntigravityChannel(emptyAntigravityChannel(), BUILD, R26, T0);
  assert.deepEqual(r, { build: BUILD, seen: R26, since: iso(T0), soaked: null });
  assert.equal(antigravityChannelVersion(r), ANTIGRAVITY_VERSION, 'nothing soaked: the pin');
  r = nextAntigravityChannel(r, BUILD, R26, T0 + 7 * DAY - 1);
  assert.equal(r.soaked, null);
  r = nextAntigravityChannel(r, BUILD, R26, T0 + 7 * DAY);
  assert.deepEqual(r.soaked, R26);
  assert.equal(r.since, iso(T0), 'the first sighting stays');
  assert.equal(antigravityChannelVersion(r), '1.5.26');
});

test('only the three fields of a manifest are recorded', () => {
  const noisy = { ...R26, extra: 'x' } as AntigravityManifest;
  const r = nextAntigravityChannel(emptyAntigravityChannel(), BUILD, noisy, T0);
  assert.deepEqual(r.seen, R26);
});

test('a newer release restarts the week; the soaked one stays, with ITS download', () => {
  let r: AntigravityChannelRecord = { build: BUILD, seen: R26, since: iso(T0), soaked: R26 };
  r = nextAntigravityChannel(r, BUILD, R27, T0 + 9 * DAY);
  assert.deepEqual(r, { build: BUILD, seen: R27, since: iso(T0 + 9 * DAY), soaked: R26 });
  assert.equal(antigravityChannelVersion(r), '1.5.26');
  assert.deepEqual(
    antigravityChannelDownload(r, '1.5.26', GLIBC),
    { url: R26.url, sha512: R26.sha512 },
    'the manifest no longer names 1.5.26: the record does',
  );
  assert.equal(antigravityChannelDownload(r, '1.5.27', GLIBC), null, 'still soaking: no install');
  r = nextAntigravityChannel(r, BUILD, R27, T0 + 16 * DAY);
  assert.equal(antigravityChannelVersion(r), '1.5.27');
  assert.deepEqual(antigravityChannelDownload(r, '1.5.27', GLIBC), {
    url: R27.url,
    sha512: R27.sha512,
  });
  assert.equal(antigravityChannelDownload(r, '1.5.26', GLIBC), null, 'replaced by 1.5.27');
});

test('a manifest that flips back and forth never soaks; one that goes back drops the soaked one', () => {
  let r = nextAntigravityChannel(emptyAntigravityChannel(), BUILD, R26, T0);
  r = nextAntigravityChannel(r, BUILD, R27, T0 + 3 * DAY);
  r = nextAntigravityChannel(r, BUILD, R26, T0 + 6 * DAY);
  r = nextAntigravityChannel(r, BUILD, R26, T0 + 10 * DAY);
  assert.equal(r.soaked, null, 'only 4 days since it came back');
  const soaked: AntigravityChannelRecord = {
    build: BUILD,
    seen: R27,
    since: iso(T0),
    soaked: R27,
  };
  const back = nextAntigravityChannel(soaked, BUILD, R26, T0 + 20 * DAY);
  assert.equal(back.soaked, null, 'Google withdrew 1.5.27: not a target any more');
  assert.equal(antigravityChannelVersion(back, '1.5.25'), '1.5.25');
  assert.equal(antigravityChannelDownload(back, '1.5.27', GLIBC), null);
});

test('another file for the same version: its week starts again, a soaked one is dropped', () => {
  const again = release('1.5.26', 'b');
  for (const changed of [
    again,
    { ...R26, url: again.url },
    { ...R26, sha512: again.sha512 },
  ] as AntigravityManifest[]) {
    // While it soaks: the week restarts from the new file's first sight.
    let r = nextAntigravityChannel(emptyAntigravityChannel(), BUILD, R26, T0);
    r = nextAntigravityChannel(r, BUILD, changed, T0 + 6 * DAY);
    assert.deepEqual(r, { build: BUILD, seen: changed, since: iso(T0 + 6 * DAY), soaked: null });
    r = nextAntigravityChannel(r, BUILD, changed, T0 + 8 * DAY);
    assert.equal(r.soaked, null, 'only 2 days for this file');
    r = nextAntigravityChannel(r, BUILD, changed, T0 + 13 * DAY);
    assert.deepEqual(r.soaked, changed);

    // Once soaked: the file we recorded was replaced, so it is no target.
    const was: AntigravityChannelRecord = { build: BUILD, seen: R26, since: iso(T0), soaked: R26 };
    let s = nextAntigravityChannel(was, BUILD, changed, T0 + 9 * DAY);
    assert.equal(s.soaked, null);
    assert.equal(antigravityChannelVersion(s), ANTIGRAVITY_VERSION);
    assert.equal(antigravityChannelDownload(s, '1.5.26', GLIBC), null);
    s = nextAntigravityChannel(s, BUILD, changed, T0 + 16 * DAY);
    assert.deepEqual(s.soaked, changed, 'the new file, after its own week');
  }
});

test('a record of another build is not used: it starts empty for this one', () => {
  const glibc: AntigravityChannelRecord = { build: BUILD, seen: R26, since: iso(T0), soaked: R26 };
  assert.equal(antigravityChannelDownload(glibc, '1.5.26', MUSL), null, 'not this build file');
  const musl = release('1.5.26', 'c');
  const r = nextAntigravityChannel(glibc, MUSL.manifest, musl, T0 + 30 * DAY);
  assert.deepEqual(r, {
    build: 'linux_amd64_musl',
    seen: musl,
    since: iso(T0 + 30 * DAY),
    soaked: null,
  });
});

test('the install download: the pin for the pinned version, whatever the record says', () => {
  const pin = ANTIGRAVITY_PIN[BUILD];
  assert.deepEqual(
    antigravityChannelDownload(emptyAntigravityChannel(), ANTIGRAVITY_VERSION, GLIBC),
    pin,
  );
  const other = release(ANTIGRAVITY_VERSION, 'd');
  const r: AntigravityChannelRecord = { build: BUILD, seen: other, since: iso(T0), soaked: other };
  assert.deepEqual(antigravityChannelDownload(r, ANTIGRAVITY_VERSION, GLIBC), pin);
  assert.deepEqual(
    antigravityChannelDownload(r, ANTIGRAVITY_VERSION, MUSL),
    ANTIGRAVITY_PIN.linux_amd64_musl,
  );
  assert.equal(antigravityChannelDownload(emptyAntigravityChannel(), '1.5.26', GLIBC), null);
});

test('the record: its own file, malformed fields dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-channel-'));
  const file = path.join(dir, ANTIGRAVITY_CHANNEL_FILE);
  const put = (o: unknown) => fs.writeFileSync(file, JSON.stringify(o));
  try {
    assert.deepEqual(readAntigravityChannel(dir), emptyAntigravityChannel(), 'none yet');
    const r: AntigravityChannelRecord = { build: BUILD, seen: R27, since: iso(T0), soaked: R26 };
    writeAntigravityChannel(path.join(dir, 'new'), r);
    assert.deepEqual(readAntigravityChannel(path.join(dir, 'new')), r, 'the folder is created');
    writeAntigravityChannel(dir, r);
    assert.deepEqual(readAntigravityChannel(dir), r);

    // An unknown build: nothing of the record is used.
    for (const build of ['linux_riscv', 'constructor', 7, null]) {
      put({ ...r, build });
      assert.deepEqual(readAntigravityChannel(dir), emptyAntigravityChannel());
    }
    // A release that is not one: dropped, the rest kept.
    for (const bad of [
      { ...R26, version: '1.5.26-beta' },
      { ...R26, url: 'https://example.com/antigravity-cli/1.5.26/cli.tar.gz' },
      { ...R26, url: `${ANTIGRAVITY_DOWNLOAD_PREFIX}../other/cli.tar.gz` },
      { ...R26, sha512: 'abc' },
      'a string',
      null,
    ]) {
      put({ ...r, soaked: bad });
      assert.deepEqual(readAntigravityChannel(dir), { ...r, soaked: null });
      put({ ...r, seen: bad });
      assert.deepEqual(readAntigravityChannel(dir), { ...r, seen: null, since: null });
    }
    // A sighting without its date is no sighting.
    put({ ...r, since: 'yesterday' });
    assert.deepEqual(readAntigravityChannel(dir), { ...r, seen: null, since: null });
    put({ ...r, extra: true, soaked: { ...R26, extra: 1 } });
    assert.deepEqual(readAntigravityChannel(dir), r, 'unknown fields are not kept');
    for (const text of ['{', '[]', '"x"', 'null']) {
      fs.writeFileSync(file, text);
      assert.deepEqual(readAntigravityChannel(dir), emptyAntigravityChannel());
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A fetch that answers every request the same way, noting the URLs asked.
 */
function answering(status: number, body: string, asked: string[] = []): typeof fetch {
  return (async (url: string) => {
    asked.push(String(url));
    return new Response(body, { status });
  }) as unknown as typeof fetch;
}

test("fetchAntigravityManifest: this build's manifest, a well-formed release or an error", async () => {
  const asked: string[] = [];
  const got = await fetchAntigravityManifest(MUSL, en, answering(200, JSON.stringify(R26), asked));
  assert.deepEqual(got, R26);
  assert.deepEqual(asked, [antigravityManifestUrl(MUSL)]);
  assert.match(asked[0], /\/manifests\/linux_amd64_musl\.json$/);
  await assert.rejects(
    fetchAntigravityManifest(GLIBC, en, answering(404, '')),
    /release manifest answered 404/,
  );
  const elsewhere = { ...R26, url: 'https://example.com/cli_linux_x64.tar.gz' };
  const padded = JSON.stringify({ ...R26, pad: 'x'.repeat(ANTIGRAVITY_MANIFEST_MAX_CHARS) });
  for (const body of ['<html>', '{}', JSON.stringify(elsewhere), padded]) {
    await assert.rejects(
      fetchAntigravityManifest(GLIBC, en, answering(200, body)),
      /does not name a release/,
    );
  }
});

test('checkAntigravityChannel: reads the manifest, records it, answers the soaked version or the pin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-channel-'));
  const says = (r: AntigravityManifest) => answering(200, JSON.stringify(r));
  try {
    assert.equal(await checkAntigravityChannel(dir, GLIBC, en, says(R26), T0), ANTIGRAVITY_VERSION);
    assert.deepEqual(readAntigravityChannel(dir).seen, R26);
    assert.equal(await checkAntigravityChannel(dir, GLIBC, en, says(R26), T0 + 8 * DAY), '1.5.26');
    await assert.rejects(checkAntigravityChannel(dir, GLIBC, en, answering(500, ''), T0 + 9 * DAY));
    assert.deepEqual(readAntigravityChannel(dir).soaked, R26, 'a failed read changes nothing');

    // The next release is out: 1.5.26 stays the target, installable from the
    // record alone.
    assert.equal(await checkAntigravityChannel(dir, GLIBC, en, says(R27), T0 + 10 * DAY), '1.5.26');
    assert.deepEqual(antigravityChannelDownload(readAntigravityChannel(dir), '1.5.26', GLIBC), {
      url: R26.url,
      sha512: R26.sha512,
    });
    assert.equal(await checkAntigravityChannel(dir, GLIBC, en, says(R27), T0 + 17 * DAY), '1.5.27');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
