// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// src/chat-parts.ts unit tests: a provider's `custom` metadata part (AI SDK 7)
// never reaches the model again.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UIMessage } from 'ai';
import { withoutCustomParts } from '../src/chat-parts.ts';

test('withoutCustomParts drops the custom parts and leaves everything else as is', () => {
  const user: UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
  const assistant = {
    id: 'a1',
    role: 'assistant',
    parts: [
      {
        type: 'custom',
        kind: 'anthropic.message_start',
        providerMetadata: { anthropic: { id: 'm' } },
      },
      { type: 'text', text: 'hello' },
    ],
  } as unknown as UIMessage;
  const out = withoutCustomParts([user, assistant]);
  assert.equal(out[0], user, 'a message without one is the same object');
  assert.deepEqual(out[1], {
    id: 'a1',
    role: 'assistant',
    parts: [{ type: 'text', text: 'hello' }],
  });
  assert.equal(assistant.parts.length, 2, 'the input is not mutated');
});
