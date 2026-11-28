// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// prompt-caching.ts - prompt caching for the Assistant's turns. Every step of a
// turn re-sends the tools, the system prompt and the whole conversation; with
// caching the provider keeps that already-sent start for a few minutes and
// bills it again at a fraction of the input price (Anthropic: a read = 0.1x,
// 0.05x on the newest models; the first write = 1.25x, 5-minute lifetime,
// refreshed by every read). Anthropic needs markers, so it gets two:
//  - one on the system prompt: the tools + system prompt (the large part every
//    request shares) stay cached even when something later in the
//    conversation changes;
//  - the request's automatic one (a top-level cache_control): the API places it
//    on the last block and moves it forward at every step, so each step reads
//    the previous step's prefix and only writes what is new.
// OpenAI, Gemini, DeepSeek and xAI cache a stable prefix on their own (no
// markers); every provider needs the conversation's start to stay byte-for-
// byte the same from one request to the next (app-context.ts keeps it so).
// Electron-free (unit-tested under node --test).
//==============================================================================

import type { LanguageModelUsage, SystemModelMessage } from 'ai';
import type { ProviderOptions } from '@ai-sdk/provider-utils';

/**
 * Anthropic's cache marker: the default 5-minute lifetime. The steps of a turn
 * are seconds apart, so every read keeps it warm; a 1-hour lifetime would
 * double the write price for the gaps between the user's messages only.
 */
const ANTHROPIC_CACHE = { cacheControl: { type: 'ephemeral' as const } };

/**
 * A turn's instructions + provider options with prompt caching on: for
 * Anthropic, the marker on the system prompt and the request's automatic one;
 * any other provider gets both back unchanged (it caches by itself, or not at
 * all). Never changes the options object it is given.
 */
export function withPromptCaching(
  provider: string,
  instructions: string,
  providerOptions: ProviderOptions,
): { instructions: string | SystemModelMessage; providerOptions: ProviderOptions } {
  if (provider !== 'anthropic') return { instructions, providerOptions };
  return {
    instructions: {
      role: 'system',
      content: instructions,
      providerOptions: { anthropic: ANTHROPIC_CACHE },
    },
    providerOptions: {
      ...providerOptions,
      anthropic: { ...providerOptions.anthropic, ...ANTHROPIC_CACHE },
    },
  };
}

/**
 * One log line for a finished turn: its steps and tokens, with the cache reads
 * and writes when the provider reports them - the way to check caching works
 * (reads above 0 from the second step on). Counts only, never content.
 */
export function turnUsageLine(steps: number, usage: LanguageModelUsage): string {
  const n = (v: number | undefined): string => (v === undefined ? '?' : String(v));
  const read = usage.inputTokenDetails?.cacheReadTokens;
  const write = usage.inputTokenDetails?.cacheWriteTokens;
  const cache =
    read === undefined && write === undefined
      ? ''
      : ` (cache read ${n(read)}, cache write ${n(write)}, uncached ` +
        `${n(usage.inputTokenDetails?.noCacheTokens)})`;
  return (
    `[assistant] turn done: ${steps} step${steps === 1 ? '' : 's'}, input tokens ` +
    `${n(usage.inputTokens)}${cache}, output tokens ${n(usage.outputTokens)}`
  );
}
