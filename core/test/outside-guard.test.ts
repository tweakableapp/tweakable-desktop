// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the outside-text guard (outside-guard.ts) - what an agent holds
// that it must not act on alone. One agent's guard: it only ever grows, and
// says so once per growth. A conversation's messages: the marks of the blocks
// in its stored tool results, a screenshot of the app among its attachments,
// nothing in an ordinary conversation. The stored values. And the panel's
// words (shell/src/outside-guard-text.ts), in both languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { screenshotFileName } from '../src/app-capture.ts';
import {
  createOutsideGuard,
  mergeRead,
  normalizeRead,
  outsideReadInMessages,
} from '../src/outside-guard.ts';
import { outsideBlock, TEXT_AND_DATA, type OutsideRead } from '../src/outside-text.ts';
import type { OutsideGuardState } from '../src/shell-bridge.ts';
import {
  changeGuardedText,
  changesGuardNote,
  guardHolds,
  guardTitle,
  hotHeldNowText,
  hotHeldText,
  hotWarningText,
  networkGuardNote,
} from '../shell/src/outside-guard-text.ts';

const NOTHING: OutsideRead = { text: false, data: false };
const TEXT: OutsideRead = { text: true, data: false };
const DATA: OutsideRead = { text: false, data: true };
const BOTH: OutsideRead = { text: true, data: true };

const rows = (hasText: boolean): string =>
  `Rows:\n${outsideBlock("rows of the app's data", '[1]', { guard: { data: true, text: hasText } })}`;
const page = outsideBlock('the web (example.com)', 'Docs', { guard: { text: true } });

test('mergeRead and normalizeRead: only a literal true counts', () => {
  assert.deepEqual(mergeRead(NOTHING, null), NOTHING);
  assert.deepEqual(mergeRead(TEXT, DATA), BOTH);
  assert.deepEqual(mergeRead(DATA, { text: false }), DATA);
  assert.deepEqual(normalizeRead(undefined), NOTHING);
  assert.deepEqual(normalizeRead('text'), NOTHING);
  assert.deepEqual(normalizeRead({ text: 1, data: 'yes' }), NOTHING);
  assert.deepEqual(normalizeRead({ text: true, data: true, more: 1 }), BOTH);
});

test("an agent's guard only grows, and says so once per growth", () => {
  const seen: OutsideRead[] = [];
  const guard = createOutsideGuard(undefined, (read) => seen.push(read));
  assert.deepEqual(guard.read, NOTHING);
  guard.noteText('Edited src/app.ts');
  guard.noteText(outsideBlock("the running app's log", 'a line'));
  assert.equal(seen.length, 0, 'the log and a copy with no data hold nothing for the guard');
  guard.noteText(rows(false));
  assert.deepEqual(guard.read, DATA);
  guard.noteText(rows(false));
  guard.noteText(page);
  assert.deepEqual(guard.read, BOTH);
  guard.noteText('nothing more');
  guard.note({ text: true });
  assert.deepEqual(seen, [DATA, BOTH]);
  // What it hands out is a copy.
  guard.read.text = false;
  assert.deepEqual(guard.read, BOTH);
  // A session resumed starts with what was kept for it.
  const resumed = createOutsideGuard(TEXT, (read) => seen.push(read));
  assert.deepEqual(resumed.read, TEXT);
  resumed.note(TEXT_AND_DATA);
  assert.deepEqual(seen.at(-1), BOTH);
});

/**
 * A conversation as the panel stores and sends it: the user's text, then the
 * assistant's tool calls with their stored outputs.
 */
function conversation(outputs: string[], userParts: unknown[] = []): unknown[] {
  return [
    {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: 'One of my notes shows a blank title.' }, ...userParts],
    },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Let me look.' },
        ...outputs.map((output, i) => ({
          type: 'tool-data_request',
          toolCallId: `t${i}`,
          state: 'output-available',
          input: { action: 'read' },
          output,
        })),
      ],
    },
  ];
}

test('a conversation: what its stored tool results say its agent holds', () => {
  assert.deepEqual(outsideReadInMessages([]), NOTHING);
  assert.deepEqual(outsideReadInMessages(conversation(['Edited 2 files.'])), NOTHING);
  assert.deepEqual(outsideReadInMessages(conversation([rows(false)])), DATA);
  assert.deepEqual(outsideReadInMessages(conversation([rows(true)])), BOTH);
  assert.deepEqual(outsideReadInMessages(conversation(['ok', page])), TEXT);
  assert.deepEqual(outsideReadInMessages(conversation([page, rows(false)])), BOTH);
  // A shape it does not know holds nothing; a loop does not hang it.
  assert.deepEqual(outsideReadInMessages('not messages'), NOTHING);
  assert.deepEqual(outsideReadInMessages(null), NOTHING);
  const loop: Record<string, unknown> = { role: 'user' };
  loop.self = loop;
  assert.deepEqual(outsideReadInMessages([loop]), NOTHING);
});

test('a conversation: a screenshot of the app among the attachments', () => {
  const shot = { type: 'file', mediaType: 'image/png', filename: screenshotFileName(), url: '' };
  assert.deepEqual(outsideReadInMessages(conversation([], [shot])), BOTH);
  // Any other picture or file the user attached is theirs to send.
  for (const filename of ['screenshot.png', 'notes.txt', 'my-app-screenshot-1.png'])
    assert.deepEqual(
      outsideReadInMessages(conversation([], [{ ...shot, filename }])),
      NOTHING,
      filename,
    );
  assert.deepEqual(
    outsideReadInMessages(conversation([], [{ type: 'text', text: shot.filename }])),
    NOTHING,
    'its name in a text is not the picture',
  );
});

// ---------- the panel's words ----------

const en: { t: (e: string, f: string) => string } = { t: (e) => e };
const fr: typeof en = { t: (_e, f) => f };
const state = (over: Partial<OutsideGuardState> = {}): OutsideGuardState => ({
  assistant: NOTHING,
  terminal: NOTHING,
  hotHeld: false,
  changesHeld: false,
  networkHeld: false,
  ...over,
});

test('the titlebar mark shows only while something is held back', () => {
  assert.equal(guardHolds(null), false);
  // The agent holds outside text, and the settings are the default ones:
  // nothing changes, nothing to show.
  assert.equal(guardHolds(state({ assistant: BOTH, terminal: BOTH })), false);
  assert.equal(guardHolds(state({ hotHeld: true })), true);
  assert.equal(guardHolds(state({ changesHeld: true })), true);
  assert.equal(guardHolds(state({ networkHeld: true })), true);
});

test('the mark explains what waits, and until when - in both languages', () => {
  const all = state({ assistant: BOTH, hotHeld: true, changesHeld: true, networkHeld: true });
  const title = guardTitle(en, all).split('\n');
  assert.equal(title.length, 4);
  assert.match(title[0], /^The assistant has read text from outside \(your data, a web page or /);
  assert.match(title[1], /wait for your review \(until you apply or discard them\);$/);
  assert.match(title[2], /asks you before it changes your data \(until a new conversation\);$/);
  assert.match(
    title[3],
    /"Allow all network requests" is paused: .*\(until a new conversation\)\.$/,
  );
  const french = guardTitle(fr, all).split('\n');
  assert.equal(french.length, 4);
  assert.match(french[0], /^L'assistant a lu du texte venu de l'extérieur \(vos données, /);
  assert.match(french[2], /\(jusqu'à une nouvelle conversation\) ;$/);
  // Only what is held is listed; a terminal agent's ends with its restart.
  const terminal = guardTitle(en, state({ terminal: TEXT, changesHeld: true })).split('\n');
  assert.equal(terminal.length, 2);
  assert.match(terminal[1], /\(until the terminal assistant is restarted\);$/);
  assert.match(
    guardTitle(fr, state({ terminal: DATA, assistant: DATA, networkHeld: true })),
    /\(jusqu'à une nouvelle conversation, et jusqu'au redémarrage de l'assistant du terminal\)\.$/,
  );
});

test('the other words exist in both languages, and name the same sources', () => {
  const texts = [
    (c: typeof en) => hotHeldText(c).title,
    (c: typeof en) => hotHeldText(c).body,
    changeGuardedText,
    hotWarningText,
    hotHeldNowText,
    changesGuardNote,
    (c: typeof en) => networkGuardNote(c, false),
    (c: typeof en) => networkGuardNote(c, true),
  ];
  for (const text of texts) {
    assert.ok(text(en).length > 20);
    assert.ok(text(fr).length > 20);
    assert.notEqual(text(en), text(fr));
  }
  assert.match(changeGuardedText(en), /your data, a web page or a screenshot of the app/);
  assert.match(changeGuardedText(fr), /vos données, une page web ou une capture de l'application/);
  assert.match(networkGuardNote(en, true), /^Paused right now\. /);
  assert.match(networkGuardNote(fr, true), /^Suspendu en ce moment\. /);
  assert.doesNotMatch(networkGuardNote(en, false), /Paused right now/);
});
