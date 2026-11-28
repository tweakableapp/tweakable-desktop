// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the user's technical level (Settings > Assistant), which shapes
// how the assistant talks to them through a system-prompt block. Pure, no
// Electron. The invariants: an unknown/corrupt stored value falls back to the
// default level, and EVERY level keeps the "same work, only the wording
// changes" rule - a level must never be read as permission to lower the quality
// or drop a warning.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_TECH_LEVEL,
  TECH_LEVELS,
  isTechLevel,
  normalizeTechLevel,
  summaryStyle,
  techLevelPrompt,
} from '../src/tech-level.ts';

test('the four levels, standard by default', () => {
  assert.deepEqual(TECH_LEVELS, ['beginner', 'standard', 'developer', 'developer-details']);
  assert.equal(DEFAULT_TECH_LEVEL, 'standard');
});

test('isTechLevel / normalizeTechLevel accept only the four levels', () => {
  for (const l of TECH_LEVELS) {
    assert.equal(isTechLevel(l), true);
    assert.equal(normalizeTechLevel(l), l);
  }
  for (const bad of ['', 'Beginner', 'expert', 'developer-detail', null, undefined, 0, {}, []]) {
    assert.equal(isTechLevel(bad), false, `"${String(bad)}" is not a level`);
    assert.equal(normalizeTechLevel(bad), 'standard');
  }
});

test('each level gets its own audience block', () => {
  assert.match(techLevelPrompt('beginner'), /\*\*Non-technical\*\*/);
  assert.match(techLevelPrompt('standard'), /\*\*Standard\*\*/);
  assert.match(techLevelPrompt('developer'), /\*\*Developer\*\*/);
  assert.match(techLevelPrompt('developer-details'), /\*\*Developer \(\+ technical details\)\*\*/);
  // An unknown value gets the default level's block.
  assert.equal(techLevelPrompt('nope'), techLevelPrompt('standard'));
  assert.equal(techLevelPrompt(undefined), techLevelPrompt('standard'));
});

test('the non-technical block hides code and asks for click-by-click steps', () => {
  const p = techLevelPrompt('beginner');
  assert.match(p, /Do not show code, file names/);
  assert.match(p, /numbered steps/);
});

test('Developer skips the exact code; Developer + details shows it', () => {
  assert.match(techLevelPrompt('developer'), /Do not show the code you wrote/);
  assert.match(techLevelPrompt('developer-details'), /show short code excerpts or diffs/);
});

test('every level points at the setting, once, and never claims to change it', () => {
  for (const l of TECH_LEVELS) {
    const p = techLevelPrompt(l);
    assert.match(p, /Settings > Assistant > Technical level/);
    assert.match(p, /mention ONCE/);
    assert.match(p, /you cannot change it yourself/);
  }
});

test('the review summary style follows the level', () => {
  assert.match(summaryStyle('beginner'), /no technical terms/);
  assert.match(summaryStyle('developer'), /no code/);
  assert.notEqual(summaryStyle('standard'), summaryStyle('developer-details'));
  assert.equal(summaryStyle('nope'), summaryStyle('standard'));
});

test('every level keeps the work and the warnings the same', () => {
  for (const l of TECH_LEVELS) {
    const p = techLevelPrompt(l);
    assert.match(p, /^# Who you are talking to/);
    assert.match(p, /code you write, its quality,/);
    assert.match(p, /every important warning/);
  }
});
