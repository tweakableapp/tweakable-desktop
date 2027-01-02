// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// model-factory.ts unit tests: the pure provider/model resolution + the
// createModel factory that every assistant.ts call site goes through.
// Electron-free, so it runs here under node --test - the reason the factory is
// a module of its own, apart from assistant.ts.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dropBlankBaseUrlEnv,
  resolveProviderModel,
  resolveEndpoint,
  evaluateAiReadiness,
  isAiBilling,
  effectiveBilling,
  aiChoiceMade,
  GEMINI_DEFAULT_MODEL,
  probeModel,
  probeErrorText,
  readinessSettingsMessage,
  filterOpenAiChatModels,
  filterGeminiChatModels,
  discoverGoogleModels,
  discoverOpenAICompatibleModels,
  discoverAnthropicModels,
  claudeFamilyAlias,
  newestClaudeOfFamily,
  CLAUDE_FAMILY_FALLBACK,
  unknownModelText,
  refineDiscoveredModels,
  isEffort,
  effortUpToMax,
  isProviderId,
  isLocalProvider,
  createModel,
  anthropicHasPreservedThinking,
  mapEffortToOpenAI,
  mapEffortToGeminiThinkingLevel,
  geminiSupportsThinkingLevel,
  mapEffortToXaiReasoningEffort,
  xaiSupportsReasoningEffort,
  ProviderNotAvailableError,
  PROVIDER_PRESETS,
  aiProRequiredReason,
} from '../src/model-factory.ts';
import { translator } from '../src/i18n.ts';

/**
 * The English texts these tests check.
 */
const en = translator('en');

/**
 * The Anthropic model id from the stored aiModel (no provider stored =
 * Anthropic).
 */
const anthropicModel = (aiModel: string | undefined) => resolveProviderModel({ aiModel });

test('the Anthropic model falls back to the default Claude model for empty / bare aliases', () => {
  for (const sel of ['', '   ', undefined, 'claude', 'Anthropic', ' CLAUDE ']) {
    assert.deepEqual(anthropicModel(sel), { provider: 'anthropic', model: 'claude-opus-5-6' });
  }
});

test('the Anthropic model passes a concrete claude-* id through, lowercased and trimmed', () => {
  assert.deepEqual(anthropicModel('claude-sonnet-5'), {
    provider: 'anthropic',
    model: 'claude-sonnet-5',
  });
  assert.deepEqual(anthropicModel('  Claude-Opus-5  '), {
    provider: 'anthropic',
    model: 'claude-opus-5',
  });
});

test('the Anthropic model strips a trailing [..] variant marker (the harness context-window tag)', () => {
  // "[1m]" is a harness tag, not part of the API model id - sending it 404s.
  assert.deepEqual(anthropicModel('claude-opus-4-8[1m]'), {
    provider: 'anthropic',
    model: 'claude-opus-4-8',
  });
});

test("isEffort accepts the effort levels (Codex's ultra included) and rejects anything else", () => {
  for (const v of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    assert.equal(isEffort(v), true, v);
  for (const v of ['none', 'HIGH', '', 3, null, undefined])
    assert.equal(isEffort(v), false, String(v));
});

test('PROVIDER_PRESETS encodes Ollama local (no key), Ollama Cloud + OpenRouter (key required)', () => {
  // The two ways Ollama is offered + OpenRouter.
  assert.deepEqual(PROVIDER_PRESETS.openai, {
    id: 'openai',
    baseURL: 'https://api.openai.com/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.google, {
    id: 'google',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.xai, {
    id: 'xai',
    baseURL: 'https://api.x.ai/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.deepseek, {
    id: 'deepseek',
    baseURL: 'https://api.deepseek.com/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.mistral, {
    id: 'mistral',
    baseURL: 'https://api.mistral.ai/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.ollama, {
    id: 'ollama',
    baseURL: 'http://localhost:11434/v1',
    keyRequired: false,
  });
  assert.deepEqual(PROVIDER_PRESETS['ollama-cloud'], {
    id: 'ollama-cloud',
    baseURL: 'https://ollama.com/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.openrouter, {
    id: 'openrouter',
    baseURL: 'https://openrouter.ai/api/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.lmstudio, {
    id: 'lmstudio',
    baseURL: 'http://localhost:1234/v1',
    keyRequired: false,
  });
  assert.deepEqual(PROVIDER_PRESETS.zai, {
    id: 'zai',
    baseURL: 'https://api.z.ai/api/paas/v4',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.qwen, {
    id: 'qwen',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.moonshot, {
    id: 'moonshot',
    baseURL: 'https://api.moonshot.ai/v1',
    keyRequired: true,
  });
  assert.deepEqual(PROVIDER_PRESETS.opencode, {
    id: 'opencode',
    baseURL: 'https://opencode.ai/zen/v1',
    keyRequired: true,
  });
});

test('createModel builds the Anthropic model and defaults effort to high', async () => {
  const built = await createModel(en, {
    provider: 'anthropic',
    model: 'claude-opus-5',
    baseURL: 'https://api.anthropic.com/v1',
    apiKey: 'sk-test',
  });
  assert.ok(built.model, 'a LanguageModel is returned');
  assert.deepEqual(built.providerOptions, { anthropic: { effort: 'high' } });
});

test('createModel passes the requested effort through for Anthropic', async () => {
  const built = await createModel(en, {
    provider: 'anthropic',
    model: 'claude-opus-5',
    effort: 'low',
    baseURL: 'https://api.anthropic.com/v1',
    apiKey: 'sk-test',
  });
  assert.deepEqual(built.providerOptions, { anthropic: { effort: 'low' } });
});

test('anthropicHasPreservedThinking: Opus / Sonnet / Haiku 5.5+, Fable 5.1+, Mythos; dated ids too', () => {
  for (const id of [
    'claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-sonnet-5-6-20261221',
    'claude-haiku-5-5',
    'claude-fable-5-1',
    'claude-fable-5-2',
    'claude-mythos-5-1',
    'claude-mythos-preview',
    'claude-opus-6-0',
    'claude-opus-6',
  ]) {
    assert.ok(anthropicHasPreservedThinking(id), id);
  }
  for (const id of [
    'claude-opus-5',
    'claude-opus-5-20261201',
    'claude-opus-5-4',
    'claude-sonnet-4-5',
    'claude-haiku-4-5-20251001',
    'claude-3-7-sonnet-latest',
    'fable',
    '',
  ]) {
    assert.ok(!anthropicHasPreservedThinking(id), id);
  }
});

test('createModel: a model with preserved thinking asks Anthropic to drop a thinking block that no longer matches', async () => {
  const built = await createModel(en, {
    provider: 'anthropic',
    model: 'claude-sonnet-5-6',
    baseURL: 'https://api.anthropic.com/v1',
    apiKey: 'sk-test',
  });
  assert.deepEqual(built.providerOptions, {
    anthropic: {
      effort: 'high',
      thinking: { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } },
    },
  });
});

test("createModel: Codex's ultra effort (one shared setting) reaches Anthropic as max", async () => {
  assert.equal(effortUpToMax('ultra'), 'max');
  assert.equal(effortUpToMax('xhigh'), 'xhigh');
  const built = await createModel(en, {
    provider: 'anthropic',
    model: 'claude-opus-5',
    effort: 'ultra',
    baseURL: 'https://api.anthropic.com/v1',
    apiKey: 'sk-test',
  });
  assert.deepEqual(built.providerOptions, { anthropic: { effort: 'max' } });
  // The others' mappings already top out below it.
  assert.equal(mapEffortToOpenAI('ultra'), 'high');
  assert.equal(mapEffortToGeminiThinkingLevel('ultra'), 'high');
  assert.equal(mapEffortToXaiReasoningEffort('ultra'), 'high');
});

test('createModel builds each openai-compatible provider with no providerOptions', async () => {
  for (const provider of [
    'ollama',
    'ollama-cloud',
    'lmstudio',
    'openrouter',
    'zai',
    'qwen',
    'moonshot',
    'opencode',
    'openai-compatible',
  ]) {
    const built = await createModel(en, {
      provider,
      model: 'some-model',
      baseURL: 'http://localhost:11434/v1',
      apiKey: '', // local ollama has none; the factory supplies a placeholder
    });
    assert.ok(built.model, `${provider} builds a model`);
    assert.deepEqual(built.providerOptions, {}, `${provider} has no effort knob`);
  }
});

test('createModel builds native DeepSeek and Mistral with no effort knob', async () => {
  // Both are first-class native providers (@ai-sdk/deepseek, @ai-sdk/mistral) -
  // built via their own branch, NOT the openai-compatible path - but neither
  // exposes a cross-provider reasoning-effort knob (DeepSeek R1 reasons
  // always-on; Mistral has none), so both send empty providerOptions.
  for (const [provider, baseURL, model] of [
    ['deepseek', 'https://api.deepseek.com/v1', 'deepseek-reasoner'],
    ['mistral', 'https://api.mistral.ai/v1', 'mistral-large-latest'],
  ] as const) {
    const built = await createModel(en, {
      provider,
      model,
      effort: 'max',
      baseURL,
      apiKey: `${provider}-test`,
    });
    assert.ok(built.model, `${provider} builds a model`);
    assert.deepEqual(built.providerOptions, {}, `${provider} sends no providerOptions`);
  }
});

test('createModel builds native OpenAI and maps effort to reasoningEffort', async () => {
  const built = await createModel(en, {
    provider: 'openai',
    model: 'gpt-5.1',
    effort: 'high',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
  });
  assert.ok(built.model, 'a LanguageModel is returned');
  assert.deepEqual(built.providerOptions, { openai: { reasoningEffort: 'high' } });
});

test('mapEffortToOpenAI collapses the extra-high tiers onto OpenAI-supported high', () => {
  assert.equal(mapEffortToOpenAI('low'), 'low');
  assert.equal(mapEffortToOpenAI('medium'), 'medium');
  assert.equal(mapEffortToOpenAI('high'), 'high');
  assert.equal(mapEffortToOpenAI('xhigh'), 'high', 'no finer OpenAI tier - collapse to high');
  assert.equal(mapEffortToOpenAI('max'), 'high', 'no finer OpenAI tier - collapse to high');
  assert.equal(mapEffortToOpenAI(undefined), 'high', 'the default effort maps to high');
});

test('createModel builds native Gemini with a thinkingLevel on a Gemini 3 model', async () => {
  const built = await createModel(en, {
    provider: 'google',
    model: 'gemini-3-pro-preview',
    effort: 'high',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'k-test',
  });
  assert.ok(built.model, 'a LanguageModel is returned');
  assert.deepEqual(built.providerOptions, {
    google: { thinkingConfig: { thinkingLevel: 'high' } },
  });
});

test('createModel omits thinkingLevel for a Gemini model that does not support it', async () => {
  // gemini-2.5 uses a numeric thinkingBudget, not thinkingLevel - sending the
  // level would 400, so the factory sends no google providerOptions and lets
  // the model run at its default thinking.
  const built = await createModel(en, {
    provider: 'google',
    model: 'gemini-2.5-pro',
    effort: 'high',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'k-test',
  });
  assert.ok(built.model);
  assert.deepEqual(built.providerOptions, {});
});

test('mapEffortToGeminiThinkingLevel collapses the extra-high tiers onto Gemini high', () => {
  assert.equal(mapEffortToGeminiThinkingLevel('low'), 'low');
  assert.equal(mapEffortToGeminiThinkingLevel('medium'), 'medium');
  assert.equal(mapEffortToGeminiThinkingLevel('high'), 'high');
  assert.equal(mapEffortToGeminiThinkingLevel('xhigh'), 'high');
  assert.equal(mapEffortToGeminiThinkingLevel('max'), 'high');
  assert.equal(mapEffortToGeminiThinkingLevel(undefined), 'high');
});

test('geminiSupportsThinkingLevel flags only the Gemini 3 line', () => {
  for (const id of [
    'gemini-3-pro-preview',
    'gemini-3-flash-preview',
    'gemini-3.5-flash',
    'models/gemini-3-pro-preview',
  ]) {
    assert.equal(geminiSupportsThinkingLevel(id), true, id);
  }
  for (const id of [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-1.5-pro',
    'gemma-3-27b-it',
    '',
  ]) {
    assert.equal(geminiSupportsThinkingLevel(id), false, id);
  }
});

test('createModel builds native Grok with a reasoningEffort on grok-3-mini', async () => {
  const built = await createModel(en, {
    provider: 'xai',
    model: 'grok-3-mini',
    effort: 'high',
    baseURL: 'https://api.x.ai/v1',
    apiKey: 'xai-test',
  });
  assert.ok(built.model, 'a LanguageModel is returned');
  assert.deepEqual(built.providerOptions, { xai: { reasoningEffort: 'high' } });
});

test('createModel omits reasoningEffort for a Grok model that does not support it', async () => {
  // grok-4 reasons always-on and rejects reasoning_effort, so the factory sends
  // no xai providerOptions.
  const built = await createModel(en, {
    provider: 'xai',
    model: 'grok-4',
    effort: 'high',
    baseURL: 'https://api.x.ai/v1',
    apiKey: 'xai-test',
  });
  assert.ok(built.model);
  assert.deepEqual(built.providerOptions, {});
});

test('mapEffortToXaiReasoningEffort collapses our 5-step scale onto grok-3-mini low/high', () => {
  assert.equal(mapEffortToXaiReasoningEffort('low'), 'low');
  assert.equal(mapEffortToXaiReasoningEffort('medium'), 'low');
  assert.equal(mapEffortToXaiReasoningEffort('high'), 'high');
  assert.equal(mapEffortToXaiReasoningEffort('xhigh'), 'high');
  assert.equal(mapEffortToXaiReasoningEffort('max'), 'high');
  assert.equal(mapEffortToXaiReasoningEffort(undefined), 'high');
});

test('xaiSupportsReasoningEffort flags only the grok-3-mini line', () => {
  for (const id of ['grok-3-mini', 'grok-3-mini-fast', 'grok-3-mini-latest']) {
    assert.equal(xaiSupportsReasoningEffort(id), true, id);
  }
  for (const id of [
    'grok-4',
    'grok-4-fast-reasoning',
    'grok-3',
    'grok-2',
    'grok-code-fast-1',
    '',
  ]) {
    assert.equal(xaiSupportsReasoningEffort(id), false, id);
  }
});

test('createModel still rejects a provider it does not build', async () => {
  await assert.rejects(
    () => createModel(en, { provider: 'cohere', model: 'command-r', baseURL: '' }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderNotAvailableError);
      assert.equal((err as ProviderNotAvailableError).provider, 'cohere');
      return true;
    },
  );
});

test('resolveProviderModel uses the explicit provider + its per-provider model slot', () => {
  assert.deepEqual(
    resolveProviderModel({ aiProvider: 'ollama', aiModels: { ollama: 'llama3.1' } }),
    {
      provider: 'ollama',
      model: 'llama3.1',
    },
  );
  // Non-Anthropic ids keep their case + slashes; the harness variant tag is
  // stripped.
  assert.deepEqual(
    resolveProviderModel({
      aiProvider: 'openrouter',
      aiModels: { openrouter: 'OpenAI/GPT-4o [x]' },
    }),
    { provider: 'openrouter', model: 'OpenAI/GPT-4o' },
  );
  // A provider with no model saved yet resolves to an empty model (the caller
  // then prompts).
  assert.deepEqual(resolveProviderModel({ aiProvider: 'openrouter' }), {
    provider: 'openrouter',
    model: '',
  });
});

test('resolveProviderModel applies the Claude default and falls back to legacy resolution', () => {
  // Explicit Anthropic with no model -> the default; a concrete one passes
  // through.
  assert.deepEqual(resolveProviderModel({ aiProvider: 'anthropic' }), {
    provider: 'anthropic',
    model: 'claude-opus-5-6',
  });
  assert.deepEqual(resolveProviderModel({ aiProvider: 'anthropic', aiModel: 'claude-sonnet-5' }), {
    provider: 'anthropic',
    model: 'claude-sonnet-5',
  });
  // No provider stored -> Anthropic.
  assert.deepEqual(resolveProviderModel({ aiModel: 'claude-opus-5' }), {
    provider: 'anthropic',
    model: 'claude-opus-5',
  });
  assert.deepEqual(resolveProviderModel({}), { provider: 'anthropic', model: 'claude-opus-5-6' });
});

test('resolveEndpoint returns preset endpoints and requires a URL for the custom provider', () => {
  assert.deepEqual(resolveEndpoint('openai'), {
    baseURL: 'https://api.openai.com/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('google'), {
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('xai'), {
    baseURL: 'https://api.x.ai/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('ollama'), {
    baseURL: 'http://localhost:11434/v1',
    keyRequired: false,
  });
  assert.deepEqual(resolveEndpoint('ollama-cloud'), {
    baseURL: 'https://ollama.com/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('openrouter'), {
    baseURL: 'https://openrouter.ai/api/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('zai'), {
    baseURL: 'https://api.z.ai/api/paas/v4',
    keyRequired: true,
  });
  // The native DeepSeek + Mistral providers and the Qwen + Moonshot presets
  // also resolve here (the endpoint ROUTING is shared - only createModel
  // branches on native vs openai-compatible).
  assert.deepEqual(resolveEndpoint('deepseek'), {
    baseURL: 'https://api.deepseek.com/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('mistral'), {
    baseURL: 'https://api.mistral.ai/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('qwen'), {
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('moonshot'), {
    baseURL: 'https://api.moonshot.ai/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('opencode'), {
    baseURL: 'https://opencode.ai/zen/v1',
    keyRequired: true,
  });
  assert.deepEqual(resolveEndpoint('openai-compatible', 'https://my.host/v1'), {
    baseURL: 'https://my.host/v1',
    keyRequired: false,
  });
  assert.equal(resolveEndpoint('openai-compatible', '   '), null, 'custom needs a base URL');
  assert.equal(resolveEndpoint('cohere'), null, 'an unknown provider has no endpoint');
});

test('evaluateAiReadiness (Anthropic): the Claude Code terminal turns the built-in assistant off', () => {
  const base = { provider: 'anthropic', model: 'claude-opus-5', endpoint: null };
  // Never ready, whatever key exists: in this mode our assistant makes no model
  // call at all.
  for (const hasKey of [false, true]) {
    const r = evaluateAiReadiness(en, { ...base, billing: 'claude-code', hasKey });
    assert.equal(r.ready, false);
    assert.equal(r.code, 'agent-cli');
    assert.match(r.reason, /Claude Code/);
  }
  assert.match(readinessSettingsMessage(en, 'agent-cli'), /coding agent runs in the terminal/);
  assert.equal(isAiBilling('claude-code'), true);
  assert.equal(isAiBilling('codex'), true);
  assert.equal(isAiBilling('grok-build'), true);
  assert.equal(isAiBilling('antigravity'), true);
  assert.equal(isAiBilling('vibe'), true);
  assert.equal(isAiBilling('key'), true);
  assert.equal(isAiBilling('terminal'), false);
  assert.equal(isAiBilling('subscription'), false);
  assert.equal(isAiBilling(undefined), false);
});

test('effectiveBilling: as stored, key when unset or unknown; a terminal only with its provider', () => {
  assert.equal(effectiveBilling(undefined, 'anthropic'), 'key');
  assert.equal(effectiveBilling('key', 'anthropic'), 'key');
  assert.equal(effectiveBilling('claude-code', 'anthropic'), 'claude-code');
  assert.equal(effectiveBilling('claude-code', 'openai'), 'key');
  // Garbage (including 'subscription', not a billing mode) = unset.
  assert.equal(effectiveBilling('terminal', 'anthropic'), 'key');
  assert.equal(effectiveBilling('subscription', 'anthropic'), 'key');
  assert.equal(effectiveBilling('codex', 'openai'), 'codex');
  assert.equal(effectiveBilling('codex', 'anthropic'), 'key');
  assert.equal(effectiveBilling('grok-build', 'xai'), 'grok-build');
  assert.equal(effectiveBilling('grok-build', 'openai'), 'key');
  assert.equal(effectiveBilling('antigravity', 'google'), 'antigravity');
  assert.equal(effectiveBilling('antigravity', 'openai'), 'key');
  assert.equal(effectiveBilling('vibe', 'mistral'), 'vibe');
  assert.equal(effectiveBilling('vibe', 'google'), 'key');
});

test('Vibe billing: the Mistral provider runs Mistral Vibe in the terminal, its API key untouched', () => {
  for (const hasKey of [false, true]) {
    const r = evaluateAiReadiness(en, {
      provider: 'mistral',
      billing: 'vibe',
      model: '',
      hasKey,
      endpoint: resolveEndpoint('mistral'),
    });
    assert.equal(r.ready, false);
    assert.equal(r.code, 'agent-cli');
    assert.match(r.reason, /\*\*Mistral Vibe\*\* in its terminal/);
  }
  const keyed = evaluateAiReadiness(en, {
    provider: 'mistral',
    billing: 'key',
    model: 'mistral-large-latest',
    hasKey: true,
    endpoint: resolveEndpoint('mistral'),
  });
  assert.equal(keyed.ready, true);
});

test('Antigravity billing: the Google provider runs Antigravity in the terminal, other providers ignore it', () => {
  for (const hasKey of [false, true]) {
    const r = evaluateAiReadiness(en, {
      provider: 'google',
      billing: 'antigravity',
      model: '',
      hasKey,
      endpoint: resolveEndpoint('google'),
    });
    assert.equal(r.ready, false);
    assert.equal(r.code, 'agent-cli');
    assert.match(r.reason, /\*\*Antigravity\*\* in its terminal/);
  }
  // The Gemini API key is untouched by it.
  const keyed = evaluateAiReadiness(en, {
    provider: 'google',
    billing: 'key',
    model: 'gemini-2.5-pro',
    hasKey: true,
    endpoint: resolveEndpoint('google'),
  });
  assert.equal(keyed.ready, true);
  const elsewhere = evaluateAiReadiness(en, {
    provider: 'openai',
    billing: effectiveBilling('antigravity', 'openai'),
    model: 'gpt-5',
    hasKey: true,
    endpoint: resolveEndpoint('openai'),
  });
  assert.equal(elsewhere.ready, true);
});

test('Grok Build billing: the xAI provider runs Grok Build in the terminal, other providers ignore it', () => {
  for (const hasKey of [false, true]) {
    const r = evaluateAiReadiness(en, {
      provider: 'xai',
      billing: 'grok-build',
      model: '',
      hasKey,
      endpoint: resolveEndpoint('xai'),
    });
    assert.equal(r.ready, false);
    assert.equal(r.code, 'agent-cli');
    assert.match(r.reason, /Grok Build/);
  }
  const keyed = evaluateAiReadiness(en, {
    provider: 'xai',
    billing: 'key',
    model: 'grok-4',
    hasKey: true,
    endpoint: resolveEndpoint('xai'),
  });
  assert.equal(keyed.ready, true);
});

test('evaluateAiReadiness (Anthropic): key billing needs a saved key', () => {
  const base = { provider: 'anthropic', model: 'claude-opus-5', endpoint: null };
  assert.equal(evaluateAiReadiness(en, { ...base, billing: 'key', hasKey: false }).ready, false);
  assert.match(
    evaluateAiReadiness(en, { ...base, billing: 'key', hasKey: false }).reason,
    /No API key saved/i,
  );
  assert.deepEqual(evaluateAiReadiness(en, { ...base, billing: 'key', hasKey: true }), {
    ready: true,
    reason: '',
    code: 'ok',
  });
});

test('evaluateAiReadiness (openai-compatible): endpoint, then key-if-required, then a model', () => {
  // No endpoint yet: the custom provider needs a base URL; any other unbuilt
  // provider is "not available".
  assert.match(
    evaluateAiReadiness(en, {
      provider: 'openai-compatible',
      billing: 'key',
      model: 'x',
      hasKey: false,
      endpoint: null,
    }).reason,
    /No server URL set/i,
  );
  assert.match(
    evaluateAiReadiness(en, {
      provider: 'mistral',
      billing: 'key',
      model: 'x',
      hasKey: false,
      endpoint: null,
    }).reason,
    /not available yet/i,
  );

  // Key-required endpoint (e.g. Ollama Cloud) with no key -> not ready; with a
  // key + model -> ready.
  const cloud = { baseURL: 'https://ollama.com/v1', keyRequired: true };
  assert.match(
    evaluateAiReadiness(en, {
      provider: 'ollama-cloud',
      billing: 'key',
      model: 'gpt-oss',
      hasKey: false,
      endpoint: cloud,
    }).reason,
    /add an API key for this provider/i,
  );
  assert.deepEqual(
    evaluateAiReadiness(en, {
      provider: 'ollama-cloud',
      billing: 'key',
      model: 'gpt-oss',
      hasKey: true,
      endpoint: cloud,
    }),
    { ready: true, reason: '', code: 'ok' },
  );

  // Local endpoint (no key required) is ready once a model is chosen, and NOT
  // before.
  const local = { baseURL: 'http://localhost:11434/v1', keyRequired: false };
  assert.match(
    evaluateAiReadiness(en, {
      provider: 'ollama',
      billing: 'key',
      model: '',
      hasKey: false,
      endpoint: local,
    }).reason,
    /No model selected/i,
  );
  assert.deepEqual(
    evaluateAiReadiness(en, {
      provider: 'ollama',
      billing: 'key',
      model: 'llama3',
      hasKey: false,
      endpoint: local,
    }),
    { ready: true, reason: '', code: 'ok' },
  );
});

test('evaluateAiReadiness tags each not-ready state with a machine code', () => {
  const cloud = { baseURL: 'https://ollama.com/v1', keyRequired: true };
  const base = { billing: 'key' } as const;
  assert.equal(
    evaluateAiReadiness(en, {
      ...base,
      provider: 'anthropic',
      model: 'x',
      hasKey: false,
      endpoint: null,
    }).code,
    'no-key',
  );
  assert.equal(
    evaluateAiReadiness(en, {
      ...base,
      provider: 'openai-compatible',
      model: 'x',
      hasKey: false,
      endpoint: null,
    }).code,
    'no-url',
  );
  assert.equal(
    evaluateAiReadiness(en, {
      ...base,
      provider: 'mistral',
      model: 'x',
      hasKey: false,
      endpoint: null,
    }).code,
    'provider-unavailable',
  );
  assert.equal(
    evaluateAiReadiness(en, {
      ...base,
      provider: 'openai',
      model: 'x',
      hasKey: false,
      endpoint: cloud,
    }).code,
    'no-key',
  );
  assert.equal(
    evaluateAiReadiness(en, {
      ...base,
      provider: 'ollama',
      model: '',
      hasKey: true,
      endpoint: cloud,
    }).code,
    'no-model',
  );
});

test('readinessSettingsMessage phrases each code for the Settings > AI page (no "open settings")', () => {
  // The whole point: shown INSIDE Settings > AI, so it must not tell the user
  // to open Settings > AI.
  for (const code of ['no-key', 'no-model', 'no-url', 'provider-unavailable'] as const) {
    const msg = readinessSettingsMessage(en, code);
    assert.ok(msg.length > 0, `${code} has a message`);
    assert.doesNotMatch(msg, /open .*settings/i, `${code} does not say "open Settings"`);
  }
  assert.equal(readinessSettingsMessage(en, 'ok'), '', 'ready -> no message');
  assert.match(readinessSettingsMessage(en, 'no-key'), /key/i);
  assert.match(readinessSettingsMessage(en, 'no-model'), /model/i);
});

test('isProviderId accepts only the providers createModel builds', () => {
  for (const p of [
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
  ]) {
    assert.equal(isProviderId(p), true, p);
  }
  for (const p of ['cohere', 'gpt-5', '', null, 42])
    assert.equal(isProviderId(p), false, String(p));
});

test('isLocalProvider flags the loopback, no-key providers (Ollama + LM Studio)', () => {
  for (const p of ['ollama', 'lmstudio']) assert.equal(isLocalProvider(p), true, p);
  // Native openai / google / xai + the keyed cloud providers (z.ai etc.) are
  // not loopback ones.
  for (const p of [
    'openai',
    'google',
    'xai',
    'ollama-cloud',
    'openrouter',
    'zai',
    'openai-compatible',
    'anthropic',
  ]) {
    assert.equal(isLocalProvider(p), false, p);
  }
});

test('discoverOpenAICompatibleModels parses, dedupes, sorts, and sends the key as a Bearer', async () => {
  const calls: Array<{ url: string; auth?: string }> = [];
  const fake = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, auth: init?.headers?.authorization });
    return {
      ok: true,
      json: async () => ({ data: [{ id: 'zed' }, { id: 'abe' }, { id: 'abe' }, { id: 42 }] }),
    };
  }) as unknown as typeof fetch;
  const models = await discoverOpenAICompatibleModels('https://ollama.com/v1/', 'sk-1', fake);
  assert.deepEqual(models, ['abe', 'zed'], 'ids sorted + deduped, non-string ids dropped');
  assert.equal(
    calls[0].url,
    'https://ollama.com/v1/models',
    'trailing slash collapsed, /models added',
  );
  assert.equal(calls[0].auth, 'Bearer sk-1');
});

test('discoverOpenAICompatibleModels omits the auth header when there is no key', async () => {
  let sentAuth: string | undefined = 'sentinel';
  const fake = (async (_url: string, init?: { headers?: Record<string, string> }) => {
    sentAuth = init?.headers?.authorization;
    return { ok: true, json: async () => ({ data: [] }) };
  }) as unknown as typeof fetch;
  const models = await discoverOpenAICompatibleModels('http://localhost:11434/v1', '', fake);
  assert.deepEqual(models, []);
  assert.equal(sentAuth, undefined, 'no Authorization header for a keyless local server');
});

test('refineDiscoveredModels maps Ollama Cloud ids to their <base>:cloud routing alias', () => {
  // /v1/models reports cloud models under assorted default tags; the cloud runs
  // "<base>:cloud".
  const raw = ['gpt-oss:120b', 'gpt-oss:20b', 'glm-5.2', 'glm-5.2:cloud', 'deepseek-v4-flash:0731'];
  assert.deepEqual(refineDiscoveredModels('ollama-cloud', raw), [
    'deepseek-v4-flash:cloud',
    'glm-5.2:cloud',
    'gpt-oss:cloud',
  ]);
  // Every other provider serves exactly what it lists (no rewrite).
  const other = ['llama3.1', 'qwen2.5-coder'];
  assert.deepEqual(refineDiscoveredModels('ollama', other), other);
  assert.deepEqual(refineDiscoveredModels('openrouter', other), other);
  assert.deepEqual(refineDiscoveredModels('openai-compatible', other), other);
});

test('filterOpenAiChatModels keeps chat + reasoning families and drops the noise', () => {
  const raw = [
    // Kept: the gpt-* chat line, the o-series reasoning models, a dated
    // snapshot, chatgpt-* alias.
    'gpt-5.1',
    'gpt-5.6',
    'gpt-4.1-2025-04-14',
    'gpt-4o',
    'gpt-4o-mini',
    'o3',
    'o4-mini',
    'chatgpt-4o-latest',
    // Dropped: embeddings, audio, image, moderation, realtime, search, legacy,
    // and non-family ids.
    'text-embedding-3-large',
    'whisper-1',
    'tts-1',
    'gpt-4o-audio-preview',
    'gpt-4o-mini-transcribe',
    'gpt-4o-realtime-preview',
    'gpt-4o-search-preview',
    'dall-e-3',
    'gpt-image-1',
    'omni-moderation-latest',
    'gpt-3.5-turbo-instruct',
    'davinci-002',
    'codex-mini-latest',
    'text-moderation-latest',
    // Dropped since late 2026: the voice line and the decision (classifier)
    // models.
    'gpt-live-1.5',
    'gpt-6-luna-decision',
  ];
  assert.deepEqual(filterOpenAiChatModels([...raw, 'gpt-6.2-sol-delivery']), [
    'gpt-5.1',
    'gpt-5.6',
    'gpt-4.1-2025-04-14',
    'gpt-4o',
    'gpt-4o-mini',
    'o3',
    'o4-mini',
    'chatgpt-4o-latest',
    // "live" is a whole name part only: a name merely containing it stays.
    'gpt-6.2-sol-delivery',
  ]);
});

test('discoverOpenAICompatibleModels throws on a non-OK response', async () => {
  const fake = (async () => ({
    ok: false,
    status: 502,
    json: async () => ({}),
  })) as unknown as typeof fetch;
  await assert.rejects(() => discoverOpenAICompatibleModels('http://x/v1', undefined, fake), /502/);
});

test('discoverAnthropicModels preserves API order, dedupes, and sends x-api-key + version', async () => {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fake = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: init?.headers });
    return {
      ok: true,
      // Anthropic returns newest-first with rich objects; we keep that order
      // (no alphabetizing).
      json: async () => ({
        data: [
          { id: 'claude-opus-5' },
          { id: 'claude-sonnet-5' },
          { id: 'claude-opus-5' }, // dup
          { id: 'claude-opus-4-5-20251101' },
          { id: 7 }, // non-string dropped
        ],
      }),
    };
  }) as unknown as typeof fetch;
  const models = await discoverAnthropicModels('https://api.anthropic.com/v1/', 'sk-ant-1', fake);
  assert.deepEqual(
    models,
    ['claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-5-20251101'],
    'newest-first order preserved (NOT sorted), deduped, non-strings dropped',
  );
  assert.equal(
    calls[0].url,
    'https://api.anthropic.com/v1/models?limit=1000',
    'trailing slash collapsed, /models + limit added',
  );
  assert.equal(
    calls[0].headers?.['x-api-key'],
    'sk-ant-1',
    'the key rides x-api-key, not a Bearer',
  );
  assert.equal(calls[0].headers?.['anthropic-version'], '2023-06-01', 'version header is set');
});

test('discoverAnthropicModels omits x-api-key when there is no key', async () => {
  // An empty key must not become a bogus x-api-key header.
  let sentKey: string | undefined = 'sentinel';
  const fake = (async (_url: string, init?: { headers?: Record<string, string> }) => {
    sentKey = init?.headers?.['x-api-key'];
    return { ok: true, json: async () => ({ data: [] }) };
  }) as unknown as typeof fetch;
  await discoverAnthropicModels('https://api.anthropic.com/v1', '', fake);
  assert.equal(sentKey, undefined, 'no x-api-key header when the key is empty');
});

test('discoverAnthropicModels throws on a non-OK response (so the caller can fall back)', async () => {
  const fake = (async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
  })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverAnthropicModels('https://api.anthropic.com/v1', 'bad', fake),
    /401/,
  );
});

test('discoverGoogleModels filters to generateContent, strips models/, and sends x-goog-api-key', async () => {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fake = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: init?.headers });
    return {
      ok: true,
      json: async () => ({
        models: [
          {
            name: 'models/gemini-3-pro-preview',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          },
          { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          // Embedding model: no generateContent -> dropped.
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
          // No methods field -> kept (unexpected shape should not hide a
          // model), prefix stripped.
          { name: 'models/gemini-x' },
          { name: 'models/gemini-2.5-pro' }, // dup -> deduped
        ],
      }),
    };
  }) as unknown as typeof fetch;
  const models = await discoverGoogleModels(
    'https://generativelanguage.googleapis.com/v1beta',
    'g-key-1',
    fake,
  );
  assert.deepEqual(
    models,
    ['gemini-3-pro-preview', 'gemini-2.5-pro', 'gemini-x'],
    'generateContent-only, models/ prefix stripped, order preserved, deduped',
  );
  assert.equal(
    calls[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    '/models + pageSize appended',
  );
  assert.equal(calls[0].headers?.['x-goog-api-key'], 'g-key-1', 'the key rides x-goog-api-key');
  assert.equal(calls[0].headers?.['authorization'], undefined, 'no Bearer header for Google');
});

test('discoverGoogleModels throws on a non-OK response (so the caller can surface it)', async () => {
  const fake = (async () => ({
    ok: false,
    status: 403,
    json: async () => ({}),
  })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverGoogleModels('https://generativelanguage.googleapis.com/v1beta', 'bad', fake),
    /403/,
  );
});

test('Codex billing: the OpenAI provider runs Codex in the terminal, other providers ignore it', () => {
  // With OpenAI: never ready, whatever key exists - our assistant makes no
  // model call in this mode.
  for (const hasKey of [false, true]) {
    const r = evaluateAiReadiness(en, {
      provider: 'openai',
      billing: 'codex',
      model: '',
      hasKey,
      endpoint: resolveEndpoint('openai'),
    });
    assert.equal(r.ready, false);
    assert.equal(r.code, 'agent-cli');
    assert.match(r.reason, /Codex/);
  }
  // OpenAI with key billing: the normal key + model checks.
  const keyed = evaluateAiReadiness(en, {
    provider: 'openai',
    billing: 'key',
    model: 'gpt-x',
    hasKey: true,
    endpoint: resolveEndpoint('openai'),
  });
  assert.equal(keyed.ready, true);
  // 'codex' belongs to OpenAI: under another provider it reads as unset.
  assert.equal(effectiveBilling('codex', 'openai'), 'codex');
  assert.equal(effectiveBilling('codex', 'anthropic'), 'key');
});

test('aiChoiceMade: only an install where nothing AI was ever stored or set up counts as fresh', () => {
  const none = { hasAnthropicSetup: false };
  assert.equal(aiChoiceMade({}, none), false);
  assert.equal(aiChoiceMade({ aiProvider: '', aiModel: '  ' }, none), false);
  // Anything chosen or set up: the user made a choice (the panel shows no
  // "Connect an AI" screen).
  assert.equal(aiChoiceMade({ aiProvider: 'google' }, none), true);
  assert.equal(aiChoiceMade({ aiModel: 'claude-opus-4-5' }, none), true);
  assert.equal(aiChoiceMade({ aiBilling: 'codex' }, none), true);
  assert.equal(aiChoiceMade({}, { hasAnthropicSetup: true }), true);
});

test('resolveProviderModel: Google Gemini with no model picked uses the free Flash-Lite default', () => {
  assert.equal(GEMINI_DEFAULT_MODEL, 'gemini-3.5-flash-lite');
  assert.deepEqual(resolveProviderModel({ aiProvider: 'google' }), {
    provider: 'google',
    model: GEMINI_DEFAULT_MODEL,
  });
  assert.deepEqual(resolveProviderModel({ aiProvider: 'google', aiModels: { google: ' ' } }), {
    provider: 'google',
    model: GEMINI_DEFAULT_MODEL,
  });
  // A picked model wins; other providers keep "no model" (the user picks one).
  assert.deepEqual(
    resolveProviderModel({ aiProvider: 'google', aiModels: { google: 'gemini-3.8-flash' } }),
    { provider: 'google', model: 'gemini-3.8-flash' },
  );
  // The Antigravity terminal: an empty model stays empty (Antigravity's own
  // default - the Gemini API's model name is not one it knows); a billing of
  // another provider left in the config reads as the key, with its default.
  assert.deepEqual(resolveProviderModel({ aiProvider: 'google', aiBilling: 'antigravity' }), {
    provider: 'google',
    model: '',
  });
  assert.deepEqual(
    resolveProviderModel({
      aiProvider: 'google',
      aiBilling: 'antigravity',
      aiModels: { google: 'gemini-4-hydrogen' },
    }),
    { provider: 'google', model: 'gemini-4-hydrogen' },
  );
  for (const aiBilling of ['key', 'codex', 'grok-build', undefined]) {
    assert.deepEqual(resolveProviderModel({ aiProvider: 'google', aiBilling }), {
      provider: 'google',
      model: GEMINI_DEFAULT_MODEL,
    });
  }
  assert.deepEqual(resolveProviderModel({ aiProvider: 'openai' }), {
    provider: 'openai',
    model: '',
  });
});

test('probeModel: a model that never answers fails after the time limit, with a plain message', async () => {
  // A fetch that only ends when the probe's own time limit aborts it.
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  const started = Date.now();
  const res = await probeModel(
    en,
    {
      provider: 'google',
      model: GEMINI_DEFAULT_MODEL,
      baseURL: 'http://127.0.0.1:9/v1beta',
      apiKey: 'k',
      fetch: hanging,
    },
    300,
  );
  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /did not answer within/);
  assert.ok(Date.now() - started < 10_000, 'the probe gives up instead of waiting forever');
});

test('probeErrorText: a refused key and a timeout read as actions; anything else keeps its text', () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  });
  assert.match(probeErrorText(en, timeout, 60_000), /did not answer within 60 seconds/);
  // The AI SDK's RetryError keeps the real error in lastError.
  assert.match(
    probeErrorText(
      en,
      { name: 'AI_RetryError', message: 'Failed after 3 attempts', lastError: timeout },
      60_000,
    ),
    /did not answer/,
  );
  const unauthorized = Object.assign(new Error('invalid x-api-key'), { statusCode: 401 });
  assert.match(
    probeErrorText(en, unauthorized, 60_000),
    /^The AI service refused this key\..*\(invalid x-api-key\)$/,
  );
  // Google answers a bad key with a 400 and its own words.
  const googleBadKey = Object.assign(new Error('API key not valid. Please pass a valid API key.'), {
    statusCode: 400,
  });
  assert.match(probeErrorText(en, googleBadKey, 60_000), /refused this key/);
  assert.equal(
    probeErrorText(en, new Error('You exceeded your current quota'), 60_000),
    'You exceeded your current quota',
  );
});

test('filterGeminiChatModels keeps the gemini-* chat line and drops tts / image / music / robotics ...', () => {
  const raw = [
    // Kept, in the API's order: chat models, previews, -latest aliases, an
    // experimental id.
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3-pro-preview',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-2.0-flash-thinking-exp',
    // Dropped: speech, image generation, audio / live, robotics, computer use,
    // embeddings, music, video, other families (Gemma, LearnLM, nano-banana,
    // imagen, lyria), research agents.
    'gemini-3.5-flash-preview-tts',
    'gemini-3-pro-image-preview',
    'gemini-2.0-flash-exp-image-generation',
    'gemini-3.5-flash-native-audio-dialog',
    'gemini-live-3.5-flash',
    'gemini-robotics-er-1.5-preview',
    'gemini-2.5-computer-use-preview-10-2025',
    'gemini-embedding-001',
    'lyria-realtime-exp',
    'veo-3.1-generate-preview',
    'imagen-4.0-generate-001',
    'gemma-3-27b-it',
    'learnlm-2.0-flash-experimental',
    'nano-banana-pro-preview',
    'gemini-nano-banana-2.1',
    'gemini-3.5-transcribe',
    'deep-research-pro-preview',
    'aqa',
    // A decision (classifier) model, no chat.
    'gemini-4-neon-decision',
  ];
  assert.deepEqual(filterGeminiChatModels(raw), [
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3-pro-preview',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-2.0-flash-thinking-exp',
  ]);
  // The default model the "Connect an AI" screen saves always survives the
  // filter.
  assert.deepEqual(filterGeminiChatModels([GEMINI_DEFAULT_MODEL]), [GEMINI_DEFAULT_MODEL]);
});

test('dropBlankBaseUrlEnv drops a blank Anthropic / OpenAI base URL (AI SDK 7 throws on import) and keeps a real one', () => {
  const env: NodeJS.ProcessEnv = {
    ANTHROPIC_BASE_URL: '',
    OPENAI_BASE_URL: '  ',
    OTHER_BASE_URL: '',
  };
  dropBlankBaseUrlEnv(env);
  assert.deepEqual(env, { OTHER_BASE_URL: '' });
  const kept: NodeJS.ProcessEnv = { ANTHROPIC_BASE_URL: 'https://proxy.example.com' };
  dropBlankBaseUrlEnv(kept);
  assert.equal(kept.ANTHROPIC_BASE_URL, 'https://proxy.example.com');
});

// A Claude Code family alias saved as the Anthropic model ("opus") is not an
// API model id: our own assistant turns it into the newest id of that family
// (assistant.ts claudeModelFor).
test('claudeFamilyAlias: the four Claude Code aliases, nothing else', () => {
  assert.equal(claudeFamilyAlias('opus'), 'opus');
  assert.equal(claudeFamilyAlias(' Sonnet '), 'sonnet');
  assert.equal(claudeFamilyAlias('haiku'), 'haiku');
  assert.equal(claudeFamilyAlias('fable'), 'fable');
  assert.equal(claudeFamilyAlias('claude-opus-5-5'), null);
  assert.equal(claudeFamilyAlias('opus-5'), null);
  assert.equal(claudeFamilyAlias(''), null);
});

test('newestClaudeOfFamily: the first id of the family in a newest-first list', () => {
  const ids = [
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-haiku-5-5',
    'claude-opus-4-1-20250805',
  ];
  assert.equal(newestClaudeOfFamily('opus', ids), 'claude-opus-5-5');
  assert.equal(newestClaudeOfFamily('sonnet', ids), 'claude-sonnet-5-5');
  assert.equal(newestClaudeOfFamily('fable', ids), null, 'none in the list');
  // Every alias has a pinned fallback, and it is of its own family.
  for (const family of ['opus', 'sonnet', 'haiku', 'fable']) {
    assert.ok(CLAUDE_FAMILY_FALLBACK[family]?.startsWith(`claude-${family}-`), family);
  }
});

test('unknownModelText: a 404 about the model reads as a sentence; other errors are left alone', () => {
  const notFound = Object.assign(new Error('model: opus'), { statusCode: 404 });
  assert.equal(
    unknownModelText(en, notFound),
    'The AI service does not know the model "opus". Pick another model in Settings > AI. (model: opus)',
  );
  // Wrapped (the AI SDK's RetryError keeps the real error in lastError).
  assert.match(
    unknownModelText(en, Object.assign(new Error('retry'), { lastError: notFound })) ?? '',
    /does not know the model "opus"/,
  );
  assert.equal(
    unknownModelText(en, Object.assign(new Error('model: opus'), { statusCode: 400 })),
    null,
  );
  assert.equal(
    unknownModelText(en, Object.assign(new Error('not found'), { statusCode: 404 })),
    null,
  );
  assert.match(probeErrorText(en, notFound, 60_000), /does not know the model "opus"/);
});

test('the readiness reasons and the probe texts follow the language (the chat bolds the Settings path)', () => {
  const ja = translator('ja');
  const r = evaluateAiReadiness(ja, {
    provider: 'anthropic',
    billing: 'key',
    model: 'claude-opus-5',
    hasKey: false,
    endpoint: null,
  });
  assert.match(r.reason, /\*\*設定\*\* > \*\*AI\*\*/);
  assert.match(aiProRequiredReason(translator('fr')), /\*\*Paramètres\*\* > \*\*IA\*\*/);
  assert.match(readinessSettingsMessage(translator('es'), 'no-model'), /“Modelo”/);
  const notFound = Object.assign(new Error('model: opus'), { statusCode: 404 });
  assert.equal(
    unknownModelText(translator('de'), notFound),
    'Der KI-Dienst kennt das Modell „opus“ nicht. Wähle unter Einstellungen > KI ein anderes Modell. (model: opus)',
  );
});
