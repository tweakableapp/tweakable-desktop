// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: what the chat shows of a conversation (shell/src/chat-render.ts):
// the Markdown subset, the render items of a message's parts (and the plain
// wording of the non-technical level), the error line, the plain-text copy, and
// the save / load helpers.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UIMessage } from 'ai';
import {
  conversationToText,
  displayError,
  lastExchangeIndex,
  partsOf,
  renderMarkdown,
  stripAttachments,
  titleFrom,
  toolIcon,
  toolLabel,
  toolRunning,
  withUniqueMessageIds,
} from '../shell/src/chat-render.ts';
import { translator } from '../src/i18n';

const en = translator('en');
const fr = translator('fr');
const ja = translator('ja');

const msg = (m: Partial<UIMessage> & Pick<UIMessage, 'id' | 'role' | 'parts'>): UIMessage =>
  m as UIMessage;

test('renderMarkdown: escapes HTML first, keeps code verbatim, then the inline subset', () => {
  assert.equal(renderMarkdown('<b>x</b> & y'), '&lt;b&gt;x&lt;/b&gt; &amp; y');
  assert.equal(
    renderMarkdown('use `a<b` and **bold** then *it*'),
    'use <code class="a-md-code">a&lt;b</code> and <strong>bold</strong> then <em>it</em>',
  );
  assert.equal(
    renderMarkdown('```js\nconst a = **1** < 2;\n```'),
    '<pre class="a-md-pre"><code>const a = **1** &lt; 2;</code></pre>',
    'a fenced block is not formatted',
  );
  assert.equal(renderMarkdown('## Title\n- one\n* two'), '<strong>Title</strong>\n• one\n• two');
  assert.equal(
    renderMarkdown('**What I can do:'),
    '<strong>What I can do:</strong>',
    'an unclosed bold at the start of a line',
  );
});

test('displayError: the message, or a fallback for an empty / unpacked one', () => {
  assert.equal(displayError(en, new Error('  No key  ')), 'No key');
  assert.equal(displayError(en, new Error('')), 'The request failed. Please try again.');
  assert.equal(
    displayError(fr, new Error('[object Object]')),
    'La requête a échoué. Veuillez réessayer.',
  );
});

test('toolLabel / toolIcon / toolRunning: what a tool chip reads', () => {
  assert.equal(
    toolLabel(en, 'run', { command: 'grep', args: ['-rn', 'TODO', 'src'] }),
    'Run: grep -rn TODO src',
  );
  assert.equal(toolLabel(en, 'run', {}), 'Run');
  assert.equal(toolLabel(en, 'search', { pattern: 'Globe' }), 'Searching: Globe');
  assert.equal(toolLabel(en, 'app_repro', { action: 'click' }), 'Trying a copy of the app: click');
  assert.equal(toolLabel(en, 'list_files', { path: '.' }), 'Listing files');
  assert.equal(toolLabel(fr, 'read_file', { path: 'src/a.ts' }), 'Lecture src/a.ts');
  assert.equal(toolLabel(en, 'custom_tool', {}), 'custom_tool');
  // Each language's own separator: a French space before the colon, a Japanese
  // full-width colon with no space.
  assert.equal(toolLabel(fr, 'search', { pattern: 'Globe' }), 'Recherche : Globe');
  assert.equal(toolLabel(ja, 'search', { pattern: 'Globe' }), '検索しています：Globe');
  assert.equal(toolLabel(ja, 'edit_file', { path: 'src/a.ts' }), '編集しています：src/a.ts');
  assert.equal(toolLabel(ja, 'read_file', {}), '読んでいます');
  assert.equal(toolIcon('output-available'), '✓');
  assert.equal(toolIcon('output-error'), '✕');
  assert.equal(toolIcon('input-streaming'), '↻');
  assert.equal(toolRunning('input-available'), true);
  assert.equal(toolRunning('output-error'), false);
});

const toolMessage = msg({
  id: 'm1',
  role: 'assistant',
  parts: [
    { type: 'text', text: 'Looking.' },
    {
      type: 'tool-read_file',
      toolCallId: 'c1',
      state: 'output-available',
      input: { path: 'a.ts' },
      output: 'A',
    },
    { type: 'tool-list_files', toolCallId: 'c2', state: 'input-available', input: { path: 'src' } },
    {
      type: 'dynamic-tool',
      toolName: 'write_file',
      toolCallId: 'c3',
      state: 'output-error',
      input: { path: 'b.ts' },
      errorText: 'denied',
    },
  ] as UIMessage['parts'],
});

test('partsOf: text, tool chips with their result; the non-technical level merges same-reading chips', () => {
  assert.deepEqual(partsOf(en, toolMessage, 'developer'), [
    { kind: 'text', text: 'Looking.' },
    {
      kind: 'tool',
      id: 'c1',
      name: 'read_file',
      state: 'output-available',
      label: 'Reading a.ts',
      detail: 'A',
    },
    {
      kind: 'tool',
      id: 'c2',
      name: 'list_files',
      state: 'input-available',
      label: 'Listing files src',
      detail: '',
    },
    {
      kind: 'tool',
      id: 'c3',
      name: 'write_file',
      state: 'output-error',
      label: 'Writing b.ts',
      detail: 'denied',
    },
  ]);
  assert.deepEqual(partsOf(en, toolMessage, 'beginner'), [
    { kind: 'text', text: 'Looking.' },
    // read_file + list_files both read "Looking at the app": one chip, the
    // latest call's state, no detail.
    {
      kind: 'tool',
      id: 'c1',
      name: 'read_file',
      state: 'input-available',
      label: 'Looking at the app',
      detail: '',
    },
    {
      kind: 'tool',
      id: 'c3',
      name: 'write_file',
      state: 'output-error',
      label: 'Making a change',
      detail: '',
    },
  ]);
});

test('partsOf: an attached image previews, another file is a named chip', () => {
  const m = msg({
    id: 'u1',
    role: 'user',
    parts: [
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,AA',
        filename: 'shot.png',
      },
      { type: 'file', mediaType: 'application/pdf', url: 'data:x', filename: '' },
    ] as UIMessage['parts'],
  });
  assert.deepEqual(partsOf(fr, m, 'standard'), [
    { kind: 'image', url: 'data:image/png;base64,AA', name: 'shot.png' },
    { kind: 'file', name: 'fichier joint' },
  ]);
});

test('conversationToText + lastExchangeIndex: the transcript as on screen (a notice as its line only); notices are not typed input', () => {
  const messages = [
    msg({
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: ' Make it green ' }] as UIMessage['parts'],
    }),
    toolMessage,
    msg({
      id: 'e1',
      role: 'user',
      metadata: { appEvent: 'applied', restarted: 'code' },
      parts: [],
    }),
    msg({ id: 'e2', role: 'user', metadata: { appEvent: 'restored', title: 'First' }, parts: [] }),
    msg({ id: 'e3', role: 'user', metadata: { appEvent: 'stopped' }, parts: [] }),
  ].map((m) =>
    // Like the real notices, each carries the "[System] ..." text the assistant
    // reads: never copied.
    m.metadata
      ? { ...m, parts: [{ type: 'text', text: '[System] for the model' }] as UIMessage['parts'] }
      : m,
  );
  assert.equal(
    conversationToText(en, messages, 'developer'),
    [
      'You:\nMake it green',
      'Assistant:\nLooking.\n[Reading a.ts]\n[Listing files src]\n[Writing b.ts]',
      'You applied the pending changes - the app restarted to load them',
      'You restored an earlier version: First',
      'You stopped the assistant',
    ].join('\n\n'),
  );
  assert.equal(lastExchangeIndex(messages), 0);
  assert.equal(lastExchangeIndex(messages.slice(2)), -1);
});

test('conversationToText: the role and notice colons follow the language', () => {
  const messages = [
    msg({ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Vert' }] as UIMessage['parts'] }),
    msg({ id: 'e1', role: 'user', metadata: { appEvent: 'restored', title: 'Un' }, parts: [] }),
  ];
  assert.equal(
    conversationToText(fr, messages, 'developer'),
    'Vous :\nVert\n\nVous avez restauré une version antérieure : Un',
  );
  assert.equal(
    conversationToText(ja, messages, 'developer'),
    'あなた：\nVert\n\n以前のバージョンを復元しました：Un',
  );
});

test('titleFrom / stripAttachments / withUniqueMessageIds: the save and load helpers', () => {
  assert.equal(titleFrom('  a   b\nc '), 'a b c');
  assert.equal(titleFrom('x'.repeat(60)), `${'x'.repeat(48)}…`);
  assert.deepEqual(
    stripAttachments([
      {
        id: 'a',
        parts: [
          { type: 'file', url: 'data:image/png;base64,AA', filename: 'f' },
          { type: 'text', text: 't' },
        ],
      },
      { id: 'b' },
    ]),
    [
      {
        id: 'a',
        parts: [
          { type: 'file', url: '', filename: 'f' },
          { type: 'text', text: 't' },
        ],
      },
      { id: 'b' },
    ],
  );
  assert.deepEqual(
    withUniqueMessageIds([{ id: 'a' }, { id: 'a' }, { id: 'b' }, { id: 'a' }, { x: 1 }]),
    [{ id: 'a' }, { id: 'a-2' }, { id: 'b' }, { id: 'a-3' }, { x: 1 }],
  );
});
