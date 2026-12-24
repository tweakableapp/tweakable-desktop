// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nearest-level.ts - the level a model gets when it lacks the wanted one: the
// wanted one, else the nearest below, else the lowest; null when it offers
// none of the scale's.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nearestLevel } from '../src/nearest-level.ts';

const ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

test('nearestLevel: the wanted level when offered', () => {
  assert.equal(nearestLevel('high', ['low', 'high', 'max'], ORDER), 'high');
  assert.equal(nearestLevel('low', ORDER, ORDER), 'low');
});

test('nearestLevel: else the nearest offered level below it', () => {
  assert.equal(nearestLevel('max', ['low', 'medium', 'high', 'xhigh'], ORDER), 'xhigh');
  assert.equal(nearestLevel('xhigh', ['low', 'medium'], ORDER), 'medium');
  // The offered list's own order does not matter: the scale's does.
  assert.equal(nearestLevel('max', ['high', 'low', 'medium'], ORDER), 'high');
});

test('nearestLevel: else the lowest offered level above it', () => {
  assert.equal(nearestLevel('low', ['high', 'medium'], ORDER), 'medium');
  // A level off the scale has nothing below it.
  assert.equal(nearestLevel('turbo', ['max', 'high'], ORDER), 'high');
});

test('nearestLevel: null when nothing offered is on the scale', () => {
  assert.equal(nearestLevel('high', [], ORDER), null);
  assert.equal(nearestLevel('high', ['none', 'off'], ORDER), null);
});
