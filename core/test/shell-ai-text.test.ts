// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: Settings > AI's wording and per-provider facts
// (shell/src/ai-text.ts), in the panel's two languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentLabel,
  billingLabel,
  billingPhrase,
  claudeAliasLabel,
  effortLabel,
  isLocalNoKey,
  modelPlaceholder,
  presetEndpoint,
  providerLabel,
} from '../shell/src/ai-text.ts';

const en = { t: (enLabel: string) => enLabel };
const fr = { t: (_enLabel: string, frLabel: string) => frLabel };

/**
 * Every provider the Provider menu offers (core model-factory.ts).
 */
const PROVIDERS = [
  'anthropic',
  'openai',
  'google',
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
];

test('providerLabel: every provider has its own name; an unknown one is shown as is', () => {
  const names = PROVIDERS.map((p) => providerLabel(en, p));
  assert.equal(new Set(names).size, PROVIDERS.length);
  PROVIDERS.forEach((p, i) => assert.notEqual(names[i], p, `${p} shows its id`));
  assert.equal(providerLabel(en, 'anthropic'), 'Claude (Anthropic)');
  assert.equal(
    providerLabel(fr, 'openai-compatible'),
    'Point de terminaison personnalisé (compatible OpenAI)',
  );
  assert.equal(providerLabel(en, 'someday'), 'someday');
  assert.equal(providerLabel(en, undefined), '');
});

test('presetEndpoint: the preset providers have a fixed one; Anthropic and the custom endpoint none', () => {
  for (const p of PROVIDERS) {
    const url = presetEndpoint(p);
    if (p === 'anthropic' || p === 'openai-compatible') assert.equal(url, '', p);
    else assert.match(url, /^https?:\/\/[^\s]+$/, p);
  }
  assert.equal(presetEndpoint('ollama'), 'http://localhost:11434/v1');
  assert.equal(presetEndpoint(undefined), '');
});

test('isLocalNoKey: only Ollama (local) and LM Studio need no key', () => {
  assert.deepEqual(
    PROVIDERS.filter((p) => isLocalNoKey(p)),
    ['ollama', 'lmstudio'],
  );
  assert.equal(isLocalNoKey('ollama-cloud'), false);
});

test('modelPlaceholder: a model id for every provider, Claude by default', () => {
  for (const p of PROVIDERS) assert.ok(modelPlaceholder(p), p);
  assert.equal(modelPlaceholder('openai-compatible'), 'model-id');
  assert.equal(modelPlaceholder(undefined), 'claude-opus-5-5');
});

test('billingLabel / billingPhrase: the name, and the words inside "The assistant now uses ..."', () => {
  assert.equal(billingLabel(en, 'claude-code'), 'The Claude Code terminal');
  assert.equal(billingLabel(en, 'codex'), 'The Codex terminal');
  assert.equal(billingLabel(fr, 'key'), 'Votre propre clé API');
  assert.equal(billingPhrase(en, 'codex'), 'the Codex terminal');
  assert.equal(billingLabel(en, 'grok-build'), 'The Grok Build terminal');
  assert.equal(billingPhrase(fr, 'grok-build'), 'le terminal Grok Build');
  assert.equal(billingPhrase(en, 'key'), 'your own API key');
  assert.equal(billingPhrase(fr, 'claude-code'), 'le terminal Claude Code');
});

test('effortLabel, claudeAliasLabel, agentLabel', () => {
  assert.deepEqual(
    (['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const).map((l) => effortLabel(en, l)),
    ['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra'],
  );
  assert.equal(effortLabel(fr, 'xhigh'), 'Très élevé');
  assert.equal(claudeAliasLabel(en, 'opus'), 'Opus - the newest Opus');
  assert.equal(claudeAliasLabel(fr, 'fable'), 'Fable - le plus récent Fable');
  assert.equal(claudeAliasLabel(en, 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(agentLabel('codex'), 'Codex');
  assert.equal(agentLabel('grok-build'), 'Grok Build');
  assert.equal(agentLabel('claude-code'), 'Claude Code');
});
