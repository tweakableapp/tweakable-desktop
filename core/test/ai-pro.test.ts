// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Which AI choices need Tweakable Pro (ai-pro.ts, the `ai` + `claudeCode` Pro
// features). Without Pro: OpenAI (an API key or the Codex terminal), Claude
// with an API key, Google Gemini, and the Claude Code terminal while its free
// trial runs. Everything else needs Pro. The core gates the chat + the Claude
// Code terminal on this rule and Settings draws its Pro pills from it, so the
// whole table is pinned here.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aiChoiceNeedsPro,
  aiChoiceProFeature,
  aiChoiceUsable,
  aiProviderNeedsPro,
  type AiAccess,
} from '../src/ai-pro.ts';
import { BUILDABLE_PROVIDERS, readinessSettingsMessage } from '../src/model-factory.ts';
import { translator } from '../src/i18n.ts';
import { PRO_FEATURES } from '../src/pro-features.ts';

test('free without Pro: OpenAI (key or Codex), Claude with an API key, Google Gemini, the Grok Build terminal', () => {
  assert.equal(aiChoiceNeedsPro('xai', 'grok-build'), false);
  assert.equal(aiChoiceProFeature('xai', 'grok-build'), null);
  // xAI's API key stays Pro; 'grok-build' frees only xAI.
  assert.equal(aiChoiceProFeature('xai', 'key'), 'ai');
  assert.equal(aiChoiceProFeature('ollama', 'grok-build'), 'ai');
  assert.equal(aiChoiceNeedsPro('openai', 'key'), false);
  assert.equal(aiChoiceNeedsPro('openai', 'codex'), false);
  assert.equal(aiChoiceNeedsPro('anthropic', 'key'), false);
  assert.equal(aiChoiceNeedsPro('google', 'key'), false);
  // The Antigravity terminal (a Google account) is free, like Codex's.
  assert.equal(aiChoiceNeedsPro('google', 'antigravity'), false);
  assert.equal(aiChoiceProFeature('google', 'antigravity'), null);
  // The Vibe terminal (a Mistral account) is free; Mistral's API key stays
  // Pro, and 'vibe' frees only Mistral.
  assert.equal(aiChoiceNeedsPro('mistral', 'vibe'), false);
  assert.equal(aiChoiceProFeature('mistral', 'vibe'), null);
  assert.equal(aiChoiceProFeature('mistral', 'key'), 'ai');
  assert.equal(aiChoiceProFeature('ollama', 'vibe'), 'ai');
});

test('Pro: the Claude Code terminal, as its own feature (`claudeCode`, the one with a trial)', () => {
  assert.equal(aiChoiceNeedsPro('anthropic', 'claude-code'), true);
  assert.equal(aiChoiceProFeature('anthropic', 'claude-code'), 'claudeCode');
  assert.equal(aiChoiceProFeature('anthropic', 'key'), null);
  assert.equal(aiChoiceProFeature('openai', 'codex'), null);
  assert.equal(aiChoiceProFeature('google', 'key'), null);
  assert.equal(aiChoiceProFeature('ollama', 'key'), 'ai');
});

test('usable: free always; `ai` with Pro only; the Claude Code terminal with Pro or while its trial runs', () => {
  const access = (ai: boolean, claudeCode: AiAccess['claudeCode']): AiAccess => ({
    ai,
    claudeCode,
  });
  const trial = { state: 'trial', daysLeft: 14, started: false } as const;
  const over = { state: 'expired' } as const;
  // Free choices, whatever the license.
  for (const [p, b] of [
    ['openai', 'key'],
    ['openai', 'codex'],
    ['anthropic', 'key'],
    ['google', 'key'],
    ['xai', 'grok-build'],
    ['google', 'antigravity'],
    ['mistral', 'vibe'],
  ]) {
    assert.equal(aiChoiceUsable(p, b, access(false, over)), true, `${p}/${b}`);
  }
  // The Claude Code terminal: its trial, or Pro - never the `ai` feature.
  assert.equal(aiChoiceUsable('anthropic', 'claude-code', access(false, trial)), true);
  assert.equal(aiChoiceUsable('anthropic', 'claude-code', access(false, over)), false);
  assert.equal(aiChoiceUsable('anthropic', 'claude-code', access(true, over)), false);
  assert.equal(aiChoiceUsable('anthropic', 'claude-code', access(false, { state: 'pro' })), true);
  // Every other Pro provider: Pro only (no trial).
  assert.equal(aiChoiceUsable('ollama', 'key', access(false, trial)), false);
  assert.equal(aiChoiceUsable('ollama', 'key', access(true, over)), true);
});

test('Pro: every other provider, whatever the billing', () => {
  const free = new Set(['openai', 'anthropic', 'google']);
  const others = BUILDABLE_PROVIDERS.filter((p) => !free.has(p));
  // The list the Settings dropdown marks (a new provider is Pro unless added to
  // the free list on purpose).
  assert.deepEqual(others, [
    'xai',
    'deepseek',
    'mistral',
    'ollama',
    'ollama-cloud',
    'lmstudio',
    'openrouter',
    'zai',
    'qwen',
    'moonshot',
    'opencode',
    'openai-compatible',
  ]);
  for (const p of others) {
    assert.equal(aiProviderNeedsPro(p), true, p);
    assert.equal(aiChoiceNeedsPro(p, 'key'), true, p);
  }
  // An unknown provider is never free.
  assert.equal(aiChoiceNeedsPro('something-new', 'key'), true);
});

test('the provider pill: Anthropic is not marked (its API key is free), its Pro billings are', () => {
  assert.equal(aiProviderNeedsPro('anthropic'), false);
  assert.equal(aiProviderNeedsPro('openai'), false);
  assert.equal(aiProviderNeedsPro('google'), false);
});

test('the `ai` Pro feature exists, and the settings message names the free options', () => {
  assert.equal(PRO_FEATURES.ai, '2026-10-24');
  assert.equal(PRO_FEATURES.sharedFolders, '2026-10-24');
  const msg = readinessSettingsMessage(translator('en'), 'pro-required');
  assert.match(msg, /Tweakable Pro/);
  assert.match(msg, /OpenAI/);
  assert.match(msg, /Gemini/);
  assert.match(msg, /Mistral Vibe terminal/);
});
