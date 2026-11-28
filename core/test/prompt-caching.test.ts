// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// prompt-caching.ts unit tests: the cache markers for Anthropic (checked in the
// request body the real @ai-sdk/anthropic provider sends, through a fake
// fetch), other providers left alone, and the per-turn usage log line.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateText, type LanguageModelUsage } from 'ai';
import { dropBlankBaseUrlEnv } from '../src/model-factory.ts';
import { turnUsageLine, withPromptCaching } from '../src/prompt-caching.ts';

test('withPromptCaching: Anthropic gets a marker on the system prompt + the automatic one', () => {
  const options = { anthropic: { effort: 'high' } };
  const out = withPromptCaching('anthropic', 'SYSTEM', options);
  assert.deepEqual(out.instructions, {
    role: 'system',
    content: 'SYSTEM',
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
  });
  assert.deepEqual(out.providerOptions, {
    anthropic: { effort: 'high', cacheControl: { type: 'ephemeral' } },
  });
  assert.deepEqual(options, { anthropic: { effort: 'high' } }, 'the given options are not changed');
});

test('withPromptCaching: any other provider gets both back unchanged', () => {
  for (const provider of ['openai', 'google', 'xai', 'deepseek', 'mistral', 'openrouter']) {
    const options = { openai: { reasoningEffort: 'high' } };
    const out = withPromptCaching(provider, 'SYSTEM', options);
    assert.equal(out.instructions, 'SYSTEM', provider);
    assert.equal(out.providerOptions, options, provider);
  }
});

test('withPromptCaching: the Anthropic request carries both cache_control markers', async () => {
  // As the core does (model-factory.ts createModel): the package builds a
  // default provider at import, which a blank ANTHROPIC_BASE_URL would fail.
  dropBlankBaseUrlEnv();
  const { createAnthropic } = await import('@ai-sdk/anthropic');
  const bodies: Record<string, unknown>[] = [];
  const anthropic = createAnthropic({
    baseURL: 'https://api.anthropic.com/v1',
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            cache_read_input_tokens: 4000,
            cache_creation_input_tokens: 500,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const cached = withPromptCaching('anthropic', 'SYSTEM PROMPT', {
    anthropic: { effort: 'high' },
  });
  const result = await generateText({
    model: anthropic('claude-opus-5-5'),
    instructions: cached.instructions,
    messages: [{ role: 'user', content: 'make the title bigger' }],
    providerOptions: cached.providerOptions,
  });

  assert.equal(bodies.length, 1);
  const body = bodies[0];
  assert.deepEqual(body.cache_control, { type: 'ephemeral' }, 'the automatic (top-level) marker');
  assert.deepEqual(body.system, [
    { type: 'text', text: 'SYSTEM PROMPT', cache_control: { type: 'ephemeral' } },
  ]);
  assert.deepEqual(body.output_config, { effort: 'high' }, 'the effort still goes out');
  assert.equal(result.usage.inputTokenDetails.cacheReadTokens, 4000);
  assert.equal(result.usage.inputTokenDetails.cacheWriteTokens, 500);
  assert.match(turnUsageLine(1, result.totalUsage), /cache read 4000, cache write 500/);
});

test('turnUsageLine: steps + tokens, cache counts only when reported', () => {
  const usage = (details: Partial<LanguageModelUsage['inputTokenDetails']>): LanguageModelUsage =>
    ({
      inputTokens: 52000,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        ...details,
      },
      outputTokens: 1800,
    }) as LanguageModelUsage;

  assert.equal(
    turnUsageLine(12, usage({ noCacheTokens: 40, cacheReadTokens: 50000, cacheWriteTokens: 1960 })),
    '[assistant] turn done: 12 steps, input tokens 52000 (cache read 50000, cache write 1960, ' +
      'uncached 40), output tokens 1800',
  );
  assert.equal(
    turnUsageLine(1, usage({})),
    '[assistant] turn done: 1 step, input tokens 52000, output tokens 1800',
  );
  assert.match(
    turnUsageLine(3, { ...usage({}), inputTokens: undefined, outputTokens: undefined }),
    /input tokens \?, output tokens \?$/,
  );
});
