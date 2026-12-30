// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// codex-updates.ts - Codex's release channel: the newest release out for a week
// that no later patch of its x.y line replaced, never a deprecated /
// pre-release / past-`latest` one; and reading it from npm's package document.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CODEX_PACKUMENT_URL,
  CODEX_SOAK_MS,
  codexChannelVersion,
  fetchCodexChannelVersion,
  type CodexPackument,
} from '../src/codex-updates.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-11T12:00:00Z');
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

/**
 * A package document: `[version, days ago, deprecated?]`, plus `latest`.
 */
function doc(latest: string, releases: [string, number, boolean?][]): CodexPackument {
  const time: Record<string, string> = { created: ago(900), modified: ago(0) };
  const versions: Record<string, { deprecated?: string }> = {};
  for (const [v, days, deprecated] of releases) {
    time[v] = ago(days);
    versions[v] = deprecated ? { deprecated: 'broken' } : {};
  }
  return { 'dist-tags': { latest }, time, versions };
}

test('the soak is a week', () => {
  assert.equal(CODEX_SOAK_MS, 7 * DAY);
});

test('the newest release out for a week (a real release train)', () => {
  // Measured from the registry: OpenAI publishes every one to four days.
  const d = doc('0.162.1', [
    ['0.158.0', 13.3],
    ['0.159.0', 12.2],
    ['0.159.1', 11.6],
    ['0.159.2', 11.5],
    ['0.159.3', 10.5],
    ['0.160.0', 9.7],
    ['0.160.1', 5.7],
    ['0.161.0', 3.8],
    ['0.162.0', 2.7],
    ['0.162.1', 1.7],
  ]);
  // 0.160.0 is old enough but its line got a patch (0.160.1, not a week old
  // yet) -> 0.159.3.
  assert.equal(codexChannelVersion(d, NOW), '0.159.3');
  // Two days later 0.160.1 has aged a week.
  assert.equal(codexChannelVersion(d, NOW + 2 * DAY), '0.160.1');
});

test('latest itself, once it is a week old', () => {
  assert.equal(
    codexChannelVersion(
      doc('1.2.0', [
        ['1.1.0', 30],
        ['1.2.0', 8],
      ]),
      NOW,
    ),
    '1.2.0',
  );
  assert.equal(
    codexChannelVersion(
      doc('1.2.0', [
        ['1.1.0', 30],
        ['1.2.0', 6.9],
      ]),
      NOW,
    ),
    '1.1.0',
  );
});

test('never a deprecated release, a pre-release / platform build, or one past latest', () => {
  const d = doc('2.0.0', [
    ['1.9.0', 20],
    ['2.0.0', 15, true],
    ['2.1.0', 10], // published, but `latest` still points at 2.0.0
  ]);
  (d.time as Record<string, string>)['2.0.1-alpha.1'] = ago(9);
  d.versions!['2.0.1-alpha.1'] = {};
  (d.time as Record<string, string>)['2.0.0-linux-x64'] = ago(15);
  d.versions!['2.0.0-linux-x64'] = {};
  assert.equal(codexChannelVersion(d, NOW), '1.9.0');
  // A deprecated patch does not count as replacing its line.
  const e = doc('3.0.1', [
    ['3.0.0', 10],
    ['3.0.1', 2, true],
  ]);
  assert.equal(codexChannelVersion(e, NOW), '3.0.0');
});

test('nothing qualifies: no latest, nothing a week old, junk times', () => {
  assert.equal(codexChannelVersion({}, NOW), null);
  assert.equal(codexChannelVersion(doc('1.0.0', [['1.0.0', 3]]), NOW), null);
  const d = doc('1.0.0', [['1.0.0', 30]]);
  (d.time as Record<string, unknown>)['1.0.0'] = 'not a date';
  assert.equal(codexChannelVersion(d, NOW), null);
  assert.equal(codexChannelVersion({ ...doc('1.0.0', [['1.0.0', 30]]), versions: {} }, NOW), null);
});

test('fetchCodexChannelVersion reads the package document', async () => {
  let asked = '';
  const fake = (async (url: string) => {
    asked = url;
    return new Response(
      JSON.stringify(
        doc('1.2.0', [
          ['1.1.0', 30],
          ['1.2.0', 2],
        ]),
      ),
      {
        status: 200,
      },
    );
  }) as unknown as typeof fetch;
  assert.equal(await fetchCodexChannelVersion(en, fake, NOW), '1.1.0');
  assert.equal(asked, CODEX_PACKUMENT_URL);
  assert.equal(CODEX_PACKUMENT_URL, 'https://registry.npmjs.org/@openai/codex');
  const status = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(fetchCodexChannelVersion(en, status, NOW), /answered 503/);
  const none = (async () =>
    new Response(JSON.stringify(doc('1.0.0', [['1.0.0', 1]])))) as unknown as typeof fetch;
  await assert.rejects(fetchCodexChannelVersion(en, none, NOW), /no Codex release out for a week/);
});
