// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the panel's dates and times (shell/src/format.ts), in its own
// language.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dateTimeText, timeAgo } from '../shell/src/format.ts';
import { translator } from '../src/i18n';

const en = translator('en');
const fr = translator('fr');

test('timeAgo: just now, minutes, hours, days, then the date after a week', () => {
  const now = Date.UTC(2026, 10, 5, 15, 0, 0);
  const ago = (s: number) => now - s * 1000;
  assert.equal(timeAgo(en, ago(59), false, now), 'just now');
  assert.equal(timeAgo(fr, ago(59), false, now), "à l'instant");
  assert.equal(timeAgo(en, ago(5 * 60), false, now), '5 min ago');
  assert.equal(timeAgo(fr, ago(5 * 60), false, now), 'il y a 5 min');
  assert.equal(timeAgo(en, ago(3 * 3600), false, now), '3 h ago');
  assert.equal(timeAgo(en, ago(2 * 86400), false, now), '2 d ago');
  assert.equal(timeAgo(fr, ago(2 * 86400), false, now), 'il y a 2 j');
  assert.equal(timeAgo(en, ago(-30), false, now), 'just now', 'a time in the future reads as now');
  const old = ago(8 * 86400);
  assert.equal(
    timeAgo(en, old, false, now),
    new Date(old).toLocaleDateString('en-CA', { dateStyle: 'medium' }),
  );
});

test('timeAgo compact: 5m, 3h, 2d (5 min, 3 h, 2 j in French; 5分 in Japanese)', () => {
  const now = Date.UTC(2026, 10, 5, 15, 0, 0);
  assert.equal(timeAgo(en, now - 5 * 60_000, true, now), '5m');
  assert.equal(timeAgo(en, now - 3 * 3_600_000, true, now), '3h');
  assert.equal(timeAgo(en, now - 2 * 86_400_000, true, now), '2d');
  assert.equal(timeAgo(fr, now - 2 * 86_400_000, true, now), '2 j');
  assert.equal(timeAgo(fr, now - 5 * 60_000, true, now), '5 min');
  assert.equal(timeAgo(fr, now - 3 * 3_600_000, true, now), '3 h');
  const ja = translator('ja');
  assert.equal(timeAgo(ja, now - 5 * 60_000, true, now), '5分');
  assert.equal(timeAgo(ja, now - 3 * 3_600_000, true, now), '3時間');
});

test('dateTimeText: a date + time in the panel language; empty when missing or invalid', () => {
  const iso = '2026-10-31T14:05:00Z';
  assert.equal(
    dateTimeText(en, iso),
    new Date(iso).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }),
  );
  assert.equal(
    dateTimeText(fr, Date.parse(iso)),
    new Date(iso).toLocaleString('fr-CA', { dateStyle: 'medium', timeStyle: 'short' }),
  );
  assert.equal(dateTimeText(en, null), '');
  assert.equal(dateTimeText(en, ''), '');
  assert.equal(dateTimeText(en, 'not a date'), '');
});
