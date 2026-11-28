// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// rate-limit-wait.ts unit tests: reading how long a 429 asks to wait (headers,
// Google's RetryInfo in the body, "retry in 44s" text), and the wait-and-retry
// loop around one model call (waits, gives up with a plain message on a daily /
// too-long / repeated limit, leaves other errors to the AI SDK, stops at once
// on Stop).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APICallError } from 'ai';
import {
  callWithRateLimitWait,
  parseDurationMs,
  rateLimitInfo,
  RateLimitStopError,
  abortableSleep,
} from '../src/rate-limit-wait.ts';
import { ContextServer } from '../src/context-server.ts';

/**
 * The real shape of the free-tier Gemini 429: the wait only in the BODY.
 */
const GOOGLE_429_BODY = JSON.stringify({
  error: {
    code: 429,
    message:
      'You exceeded your current quota, please check your plan and billing details. * Quota exceeded ' +
      'for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, ' +
      'limit: 250000, model: gemini-3.5-flash-lite\nPlease retry in 44.20573s.',
    status: 'RESOURCE_EXHAUSTED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [
          {
            quotaMetric:
              'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count',
            quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier',
          },
        ],
      },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '44s' },
    ],
  },
});

/**
 * A REAL APICallError (the AI SDK only retries those - a look-alike would hide
 * its retry).
 */
function apiError(fields: {
  message?: string;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
}) {
  return new APICallError({
    message: fields.message ?? 'Too Many Requests',
    url: 'https://example.com/v1/models/x:streamGenerateContent',
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: fields.responseHeaders,
    responseBody: fields.responseBody,
    isRetryable: true,
  });
}

test('parseDurationMs reads the forms services use', () => {
  assert.equal(parseDurationMs('44s'), 44_000);
  assert.equal(parseDurationMs('44.5s'), 44_500);
  assert.equal(parseDurationMs('1m30s'), 90_000);
  assert.equal(parseDurationMs('6ms'), 6);
  assert.equal(parseDurationMs('2 minutes'), 120_000);
  assert.equal(parseDurationMs('1h'), 3_600_000);
  assert.equal(parseDurationMs('soon'), null);
});

test("rateLimitInfo reads Google's RetryInfo from the body", () => {
  const info = rateLimitInfo(apiError({ responseBody: GOOGLE_429_BODY }));
  assert.deepEqual(info, { delayMs: 44_000, daily: false });
});

test('rateLimitInfo prefers the Retry-After headers', () => {
  assert.equal(
    rateLimitInfo(apiError({ responseHeaders: { 'retry-after-ms': '1500' } })).delayMs,
    1500,
  );
  assert.equal(
    rateLimitInfo(apiError({ responseHeaders: { 'Retry-After': '20' } })).delayMs,
    20_000,
  );
  const now = Date.parse('2026-10-31T12:00:00Z');
  const date = new Date(now + 30_000).toUTCString();
  assert.equal(
    rateLimitInfo(apiError({ responseHeaders: { 'retry-after': date } }), now).delayMs,
    30_000,
  );
});

test('rateLimitInfo falls back to "try again in" text (OpenAI style)', () => {
  const err = apiError({
    message:
      'Rate limit reached for gpt-x on tokens per min. Please try again in 1m30s. Visit the docs.',
  });
  assert.equal(rateLimitInfo(err).delayMs, 90_000);
});

test('rateLimitInfo flags a per-day quota', () => {
  const body = GOOGLE_429_BODY.replace(
    'GenerateContentInputTokensPerModelPerMinute-FreeTier',
    'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
  );
  assert.equal(rateLimitInfo(apiError({ responseBody: body })).daily, true);
});

test('rateLimitInfo returns null when no wait is given', () => {
  assert.deepEqual(rateLimitInfo(apiError({})), { delayMs: null, daily: false });
});

test('callWithRateLimitWait waits the asked time (+1 s) and retries', async () => {
  const waits: number[] = [];
  const slept: number[] = [];
  let calls = 0;
  const out = await callWithRateLimitWait(
    async () => {
      calls++;
      if (calls === 1) throw apiError({ responseBody: GOOGLE_429_BODY });
      return 'ok';
    },
    { onWait: (s) => waits.push(s), sleep: async (ms) => void slept.push(ms) },
  );
  assert.equal(out, 'ok');
  assert.equal(calls, 2);
  assert.deepEqual(slept, [45_000]);
  assert.deepEqual(waits, [45, 0]); // the countdown, then "resumed"
});

test('callWithRateLimitWait leaves other errors to the AI SDK untouched', async () => {
  const boom = Object.assign(new Error('server error'), { statusCode: 500 });
  await assert.rejects(
    callWithRateLimitWait(async () => {
      throw boom;
    }),
    (e) => e === boom,
  );
  // A 429 that names no wait: the SDK's own backoff handles it.
  const bare = apiError({});
  await assert.rejects(
    callWithRateLimitWait(async () => {
      throw bare;
    }),
    (e) => e === bare,
  );
});

test('callWithRateLimitWait gives up with a plain message on a daily quota', async () => {
  const body = GOOGLE_429_BODY.replace('PerMinute', 'PerDay');
  await assert.rejects(
    callWithRateLimitWait(
      async () => {
        throw apiError({ responseBody: body });
      },
      { sleep: async () => assert.fail('must not wait on a daily quota') },
    ),
    (e) =>
      e instanceof RateLimitStopError &&
      /daily limit/.test(e.message) &&
      e.message.includes('**Settings** > **AI**'),
  );
});

test('callWithRateLimitWait does not sit through a long wait', async () => {
  await assert.rejects(
    callWithRateLimitWait(
      async () => {
        throw apiError({ responseHeaders: { 'retry-after': '600' } });
      },
      {
        sleep: async () => assert.fail('must not wait 10 minutes'),
        context: ContextServer.createWithLang('fr'),
      },
    ),
    (e) => e instanceof RateLimitStopError && /environ 10 minutes/.test(e.message),
  );
});

test('callWithRateLimitWait stops after a few waits in a row', async () => {
  let calls = 0;
  await assert.rejects(
    callWithRateLimitWait(
      async () => {
        calls++;
        throw apiError({ responseBody: GOOGLE_429_BODY });
      },
      { sleep: async () => {}, maxWaits: 2 },
    ),
    (e) => e instanceof RateLimitStopError && /still reached/.test(e.message),
  );
  assert.equal(calls, 3);
});

test('a Stop during the wait ends it at once with an AbortError', async () => {
  const ctl = new AbortController();
  const waits: number[] = [];
  const started = Date.now();
  const p = callWithRateLimitWait(
    async () => {
      throw apiError({ responseHeaders: { 'retry-after': '60' } });
    },
    { signal: ctl.signal, onWait: (s) => waits.push(s) },
  );
  setTimeout(() => ctl.abort(), 20);
  await assert.rejects(p, (e) => (e as Error).name === 'AbortError');
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(waits, [61, 0]);
});

test('abortableSleep resolves after the delay', async () => {
  await abortableSleep(5);
});

/**
 * A minimal LanguageModelV2 (ai/test's mock needs msw, which the core does not
 * install).
 */
function mockModel(impl: { doStream: () => Promise<unknown> }) {
  return {
    specificationVersion: 'v2' as const,
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('not used');
    },
    doStream: impl.doStream,
  } as unknown as Parameters<typeof import('ai').wrapLanguageModel>[0]['model'];
}

// Through the real AI SDK: the middleware sits INSIDE streamText's own retry,
// so a waited-out 429 costs exactly one extra model call, and a 429 we stop on
// is not retried 3 times by the SDK.
test('streamText + the middleware: one wait, one retry, the answer streams', async () => {
  const { streamText, wrapLanguageModel, simulateReadableStream } = await import('ai');
  const { rateLimitWaitMiddleware } = await import('../src/rate-limit-wait.ts');
  let calls = 0;
  const base = mockModel({
    doStream: async () => {
      calls++;
      if (calls === 1) throw apiError({ responseBody: GOOGLE_429_BODY });
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          ],
        }),
      };
    },
  });
  const waits: number[] = [];
  const model = wrapLanguageModel({
    model: base,
    middleware: rateLimitWaitMiddleware({ onWait: (s) => waits.push(s), sleep: async () => {} }),
  });
  const result = streamText({ model, prompt: 'hi' });
  assert.equal(await result.text, 'done');
  assert.equal(calls, 2);
  assert.deepEqual(waits, [45, 0]);
});

test('streamText + the middleware: a daily quota fails once, with our message', async () => {
  const { streamText, wrapLanguageModel } = await import('ai');
  const { rateLimitWaitMiddleware } = await import('../src/rate-limit-wait.ts');
  let calls = 0;
  const base = mockModel({
    doStream: async () => {
      calls++;
      throw apiError({ responseBody: GOOGLE_429_BODY.replace('PerMinute', 'PerDay') });
    },
  });
  const model = wrapLanguageModel({ model: base, middleware: rateLimitWaitMiddleware() });
  let seen: unknown;
  const result = streamText({ model, prompt: 'hi', onError: ({ error }) => void (seen = error) });
  await result.consumeStream();
  assert.equal(calls, 1); // no "Failed after 3 attempts"
  assert.ok(seen instanceof RateLimitStopError, String(seen));
});
