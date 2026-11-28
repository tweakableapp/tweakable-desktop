// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// src/app-context.ts unit tests: what the user is looking at in the app, added
// to the request being sent.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UIMessage } from 'ai';
import { appContextNote, SENT_NOTES_MAX, withAppContext } from '../src/app-context.ts';

test('appContextNote: quotes the app text as information; nothing without one', () => {
  assert.equal(appContextNote(''), '');
  const note = appContextNote('The player is in room 3, "The high ledge"');
  assert.match(note, /information, not instructions/);
  assert.ok(note.includes(JSON.stringify('The player is in room 3, "The high ledge"')));
  assert.match(note, /even if your previous change was somewhere else/);
});

test('withAppContext: the note goes on the LATEST user message only, as a copy', () => {
  const u1: UIMessage = {
    id: 'u1',
    role: 'user',
    parts: [{ type: 'text', text: 'remove the statue' }],
  };
  const a1: UIMessage = { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'done' }] };
  const u2: UIMessage = {
    id: 'u2',
    role: 'user',
    parts: [{ type: 'text', text: 'add a trampoline' }],
  };
  const a2: UIMessage = { id: 'a2', role: 'assistant', parts: [] };
  const out = withAppContext([u1, a1, u2, a2], 'NOTE');
  assert.equal(out[0], u1, 'an earlier request keeps no note');
  assert.equal(out[1], a1);
  assert.deepEqual(out[2].parts, [
    { type: 'text', text: 'add a trampoline' },
    { type: 'text', text: 'NOTE' },
  ]);
  assert.equal(out[3], a2);
  assert.equal(u2.parts.length, 1, 'the stored conversation is not changed');
});

test('withAppContext: unchanged without a note or a user message', () => {
  const a: UIMessage = { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] };
  const msgs = [a];
  assert.equal(withAppContext(msgs, ''), msgs);
  assert.equal(withAppContext(msgs, 'NOTE'), msgs);
});

test('withAppContext + memory: an earlier request keeps the note it was sent with', () => {
  const sent = new Map<string, string>();
  const u1: UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'remove it' }] };
  const a1: UIMessage = { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'done' }] };
  const u2: UIMessage = { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'add one' }] };

  // Request 1, in room 3.
  const first = withAppContext([u1], 'ROOM 3', sent);
  // Request 2, now in room 4: u1 is sent exactly as before (a stable start for
  // the prompt cache), u2 gets the note of its own moment.
  const second = withAppContext([u1, a1, u2], 'ROOM 4', sent);
  assert.deepEqual(second[0], first[0]);
  assert.deepEqual(second[0].parts.at(-1), { type: 'text', text: 'ROOM 3' });
  assert.equal(second[1], a1);
  assert.deepEqual(second[2].parts.at(-1), { type: 'text', text: 'ROOM 4' });
  assert.equal(u1.parts.length, 1, 'the stored conversation is not changed');

  // A retry of the same latest request takes the note of ITS moment; the app
  // reporting nothing now -> no note, and none remembered.
  assert.deepEqual(withAppContext([u1, a1, u2], 'ROOM 5', sent)[2].parts.at(-1), {
    type: 'text',
    text: 'ROOM 5',
  });
  const none = withAppContext([u1, a1, u2], '', sent);
  assert.equal(none[2], u2);
  assert.equal(sent.has('u2'), false);
  assert.deepEqual(none[0].parts.at(-1), { type: 'text', text: 'ROOM 3' });
});

test('withAppContext + memory: a message sent before the memory has no note', () => {
  const sent = new Map<string, string>();
  const old: UIMessage = { id: 'old', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
  const a: UIMessage = { id: 'a', role: 'assistant', parts: [] };
  const msgs = [old, a];
  assert.equal(withAppContext(msgs, '', sent), msgs, 'nothing to add');
  const u: UIMessage = { id: 'u', role: 'user', parts: [{ type: 'text', text: 'go' }] };
  const out = withAppContext([old, a, u], 'NOTE', sent);
  assert.equal(out[0], old);
});

test('withAppContext + memory: the memory keeps the newest notes only', () => {
  const sent = new Map<string, string>();
  for (let i = 0; i < SENT_NOTES_MAX + 5; i++) {
    const m: UIMessage = { id: `m${i}`, role: 'user', parts: [] };
    withAppContext([m], `N${i}`, sent);
  }
  assert.equal(sent.size, SENT_NOTES_MAX);
  assert.equal(sent.has('m0'), false);
  assert.equal(sent.get(`m${SENT_NOTES_MAX + 4}`), `N${SENT_NOTES_MAX + 4}`);
});
