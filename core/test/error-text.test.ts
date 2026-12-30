// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// error-text.ts unit tests: pulling a readable one-line message out of the
// various error shapes the AI SDK / providers throw, and NEVER surfacing the
// bare "[object Object]" (e.g. when OpenAI is out of quota).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorText } from '../src/error-text.ts';
import { translator } from '../src/i18n.ts';

test('errorText returns a plain Error message', () => {
  assert.equal(errorText(new Error('boom')), 'boom');
});

test('errorText passes a string through, trimmed', () => {
  assert.equal(errorText('  rate limited  '), 'rate limited');
});

test('errorText never returns the bare "[object Object]"', () => {
  // A plain object (not an Error) would stringify to "[object Object]".
  assert.notEqual(errorText({}), '[object Object]');
  // An Error whose message is itself the useless placeholder (something did
  // `new Error(obj)` upstream).
  assert.notEqual(errorText(new Error('[object Object]')), '[object Object]');
});

test('errorText digs the message out of a nested provider-error object', () => {
  // The OpenAI / OpenAI-compatible error shape.
  const err = {
    error: {
      message: 'You exceeded your current quota, please check your plan and billing details.',
      type: 'insufficient_quota',
      code: 'insufficient_quota',
    },
  };
  assert.match(errorText(err), /exceeded your current quota/);
});

test('errorText parses an APICallError-style responseBody for the real message', () => {
  // The AI SDK's APICallError: .message is unhelpful, the JSON body carries the
  // real text.
  const err = {
    name: 'AI_APICallError',
    message: '[object Object]',
    statusCode: 429,
    responseBody: JSON.stringify({ error: { message: 'Insufficient credits.', type: 'billing' } }),
  };
  assert.equal(errorText(err), 'Insufficient credits.');
});

test('errorText follows the cause chain', () => {
  const err = new Error('[object Object]');
  (err as unknown as { cause: unknown }).cause = { message: 'network unreachable' };
  assert.equal(errorText(err), 'network unreachable');
});

test('errorText falls back to a generic line when there is nothing usable', () => {
  assert.match(errorText({}), /no error details/i);
  assert.match(errorText(null), /no error details/i);
});

test("errorText: an error with no text gets a fallback, in the caller's language when given", () => {
  assert.equal(errorText(undefined), 'The request failed (no error details were returned).');
  assert.equal(
    errorText({}, translator('es')),
    'La solicitud falló (no se devolvieron detalles del error).',
  );
  // A real message is never translated.
  assert.equal(errorText(new Error('boom'), translator('es')), 'boom');
});
