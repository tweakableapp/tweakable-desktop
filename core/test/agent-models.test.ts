// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The terminal agents' Model + Effort choices in Settings > AI
// (shell/src/agentModels.ts):
// Claude Code's family aliases, and the effort kept when a Codex model with
// fewer levels is picked.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLAUDE_CODE_MODEL_ALIASES,
  EFFORT_LEVELS,
  STANDARD_EFFORT_LEVELS,
  effortForModel,
  grokChoiceDefaults,
  isClaudeCodeModelAlias,
} from '../shell/src/agentModels.ts';
import { EFFORTS } from '../src/model-factory.ts';
import { CODEX_EFFORT_LEVELS } from '../src/codex.ts';

test("isClaudeCodeModelAlias: Claude Code's family aliases, any case; a full name is not one", () => {
  for (const a of CLAUDE_CODE_MODEL_ALIASES) assert.equal(isClaudeCodeModelAlias(a), true, a);
  assert.equal(isClaudeCodeModelAlias(' Opus '), true);
  assert.equal(isClaudeCodeModelAlias('claude-opus-5-5'), false);
  assert.equal(isClaudeCodeModelAlias(''), false);
});

test('the Effort scale is the same in the panel, the core and the Codex catalog parser', () => {
  assert.deepEqual([...EFFORT_LEVELS], [...EFFORTS]);
  assert.deepEqual([...EFFORT_LEVELS], [...CODEX_EFFORT_LEVELS]);
  assert.deepEqual([...STANDARD_EFFORT_LEVELS], EFFORT_LEVELS.slice(0, 5));
});

test('effortForModel: kept when supported, else the nearest level below, else the lowest', () => {
  const upToXhigh = ['low', 'medium', 'high', 'xhigh'] as const;
  assert.equal(effortForModel('high', upToXhigh), 'high');
  assert.equal(effortForModel('max', upToXhigh), 'xhigh');
  assert.equal(effortForModel('ultra', upToXhigh), 'xhigh');
  assert.equal(effortForModel('ultra', ['low', 'medium', 'high', 'xhigh', 'max']), 'max');
  // Nothing below it: the model's lowest level.
  assert.equal(effortForModel('low', ['medium', 'high']), 'medium');
  // Nothing known about the model's levels: unchanged.
  assert.equal(effortForModel('max', []), 'max');
});

test("grokChoiceDefaults: Grok's own default model, the effort within its plan's levels", () => {
  // Settings > AI and the "Connect an AI" screen save the same choice.
  assert.deepEqual(grokChoiceDefaults('medium'), { model: '', effort: 'medium' });
  assert.deepEqual(grokChoiceDefaults('max'), { model: '', effort: 'xhigh' });
  assert.deepEqual(grokChoiceDefaults('ultra'), { model: '', effort: 'xhigh' });
  // Nothing saved yet: the panel's default, high.
  assert.deepEqual(grokChoiceDefaults(undefined), { model: '', effort: 'high' });
});
