// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The terminal agents' Model + Effort choices in Settings > AI
// (shell/src/agentModels.ts):
// Claude Code's family aliases, the effort kept when a Codex model with fewer
// levels is picked, and Antigravity's list grouped into models + levels.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VIBE_THINKING_LEVELS } from '../src/vibe.ts';
import {
  CLAUDE_CODE_MODEL_ALIASES,
  EFFORT_LEVELS,
  STANDARD_EFFORT_LEVELS,
  TERMINAL_CHOICE_DEFAULTS,
  antigravityDefaultEfforts,
  antigravityModelChoices,
  effortForModel,
  grokChoiceDefaults,
  isClaudeCodeModelAlias,
  runsPlanModels,
  standardChoiceDefaults,
  terminalChoiceDefaults,
} from '../shell/src/agentModels.ts';
import { EFFORTS } from '../src/model-factory.ts';
import { CODEX_EFFORT_LEVELS } from '../src/codex.ts';
import {
  ANTIGRAVITY_EFFORT_LEVELS,
  antigravityLaunchArgs,
  parseAntigravityModels,
} from '../src/antigravity.ts';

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

test("antigravityModelChoices: Google's one row per level becomes one model with its levels", () => {
  // `agy models` signed in with the free account (measured 1.5.25), through
  // the core's own parser.
  const rows = parseAntigravityModels(
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n' +
      'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\n' +
      'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n' +
      'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n',
  );
  assert.ok(rows);
  assert.deepEqual(antigravityModelChoices(rows), [
    {
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen',
      efforts: ['low', 'medium', 'high', 'xhigh'],
    },
  ]);
});

test('antigravityModelChoices: several models keep the list order; a row with no level stays whole', () => {
  const choices = antigravityModelChoices([
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-3.1-pro-low', label: 'Gemini 3.1 Pro (Low)' },
    { id: 'gemini-4-neon-max', label: 'Gemini 4 Neon (Max)' },
    { id: 'some-model', label: 'Some Model (Preview)' },
    { id: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  ]);
  assert.deepEqual(choices, [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['high', 'max'] },
    { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', efforts: ['low', 'high'] },
    // Its "(Preview)" is not a level: the name is Google's, whole.
    { id: 'some-model', name: 'Some Model (Preview)', efforts: [] },
  ]);
  assert.deepEqual(antigravityModelChoices([]), []);
});

test('antigravityDefaultEfforts: the levels the listed models have, else all five', () => {
  const hydrogen = {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    efforts: ['low', 'high'] as const,
  };
  const neon = { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['medium', 'max'] as const };
  assert.deepEqual(
    antigravityDefaultEfforts([
      { ...hydrogen, efforts: [...hydrogen.efforts] },
      { ...neon, efforts: [...neon.efforts] },
    ]),
    ['low', 'medium', 'high', 'max'],
  );
  assert.deepEqual(antigravityDefaultEfforts([]), [...STANDARD_EFFORT_LEVELS]);
  assert.deepEqual(
    antigravityDefaultEfforts([{ id: 'some-model', name: 'Some Model', efforts: [] }]),
    [...STANDARD_EFFORT_LEVELS],
  );
});

test("standardChoiceDefaults: the agent's own model, the effort within the standard five levels", () => {
  assert.deepEqual(standardChoiceDefaults('medium'), { model: '', effort: 'medium' });
  assert.deepEqual(standardChoiceDefaults('max'), { model: '', effort: 'max' });
  assert.deepEqual(standardChoiceDefaults('ultra'), { model: '', effort: 'max' });
  assert.deepEqual(standardChoiceDefaults(undefined), { model: '', effort: 'high' });

  // The panel's five levels are Vibe's own --thinking words (vibe.ts).
  for (const level of STANDARD_EFFORT_LEVELS)
    assert.ok(VIBE_THINKING_LEVELS.includes(level), level);

  // The panel's five levels are Antigravity's own.
  assert.deepEqual([...STANDARD_EFFORT_LEVELS], [...ANTIGRAVITY_EFFORT_LEVELS]);
});

test('terminalChoiceDefaults: what each choice saves besides itself (Settings > AI, the "Connect an AI" screen)', () => {
  // Grok Build, Antigravity and Mistral Vibe start on their plan's own model.
  assert.deepEqual(Object.keys(TERMINAL_CHOICE_DEFAULTS).sort(), [
    'antigravity',
    'grok-build',
    'vibe',
  ]);
  for (const effort of [...EFFORT_LEVELS, undefined]) {
    assert.deepEqual(terminalChoiceDefaults('grok-build', effort), grokChoiceDefaults(effort));
    assert.deepEqual(terminalChoiceDefaults('antigravity', effort), standardChoiceDefaults(effort));
    assert.deepEqual(terminalChoiceDefaults('vibe', effort), standardChoiceDefaults(effort));
  }

  // The API key, Claude Code and Codex keep the saved model and effort.
  for (const billing of ['key', 'claude-code', 'codex', undefined] as const) {
    assert.equal(terminalChoiceDefaults(billing, 'max'), undefined, String(billing));
    assert.equal(runsPlanModels(billing), false, String(billing));
  }
  for (const billing of ['grok-build', 'antigravity', 'vibe'] as const)
    assert.equal(runsPlanModels(billing), true, billing);
});

test('a model the panel saves starts Antigravity with that model AND the chosen effort', () => {
  const [choice] = antigravityModelChoices([
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  ]);
  const args = antigravityLaunchArgs({
    appDir: '/app',
    model: choice.id,
    effort: 'low',
    version: '1.5.25',
  });
  assert.deepEqual(args.slice(-4), ['--model', 'gemini-4-hydrogen', '--effort', 'low']);
});
