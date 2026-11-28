// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Change-history titles from the terminal agent's prompts (agent-prompts.ts). A
// prompt names the next Apply only when its turn changed the app (HEAD moved);
// several prompts give "first (+N more)"; a mid-turn Apply (hot mode) takes the
// running prompt, which then names a later Apply only after new edits; Discard
// / Restore forget them; a pasted hand-off is titled by its short title.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  composeTitle,
  createPromptLog,
  MAX_FORWARDED_PROMPT,
  MAX_TITLE,
  promptTitle,
} from '../src/agent-prompts.ts';

test('promptTitle: first non-empty line, cleaned and capped; slash commands and blanks give none', () => {
  assert.equal(promptTitle('Make the Add button green'), 'Make the Add button green');
  assert.equal(promptTitle('\n\n  make it   green \nand bigger'), 'make it green');
  assert.equal(promptTitle('\x1b[31mred\x1b[0m\ttext\x07'), 'red text');
  assert.equal(promptTitle('line one\r\nline two'), 'line one');
  assert.equal(promptTitle('/model opus'), null);
  assert.equal(promptTitle('  /clear'), null);
  assert.equal(promptTitle(''), null);
  assert.equal(promptTitle(' \n \x1b[0m '), null);
  const long = promptTitle('word '.repeat(40)) as string;
  assert.equal(long.length, MAX_TITLE);
  assert.ok(long.endsWith('...'));
  assert.ok(MAX_FORWARDED_PROMPT >= 200);
});

test('composeTitle: the first title, plus how many followed, within the cap', () => {
  assert.equal(composeTitle([]), null);
  assert.equal(composeTitle(['A']), 'A');
  assert.equal(composeTitle(['A', 'B', 'C']), 'A (+2 more)');
  const t = composeTitle(['x'.repeat(MAX_TITLE), 'B']) as string;
  assert.equal(t.length, MAX_TITLE);
  assert.ok(t.endsWith('... (+1 more)'));
});

test('a prompt names the Apply only when its turn changed the app', () => {
  const log = createPromptLog();
  log.submitted('What does this button do?', 'h1');
  log.turnEnded('h1'); // a question: nothing changed
  log.submitted('Make the Add button green', 'h1');
  log.turnEnded('h2');
  assert.equal(log.title('h2'), 'Make the Add button green');
  log.applied('m1');
  // Used up: the next Apply (nothing new asked) falls back.
  assert.equal(log.title('m1'), null);
});

test('several prompts before one Apply; slash commands never count', () => {
  const log = createPromptLog();
  log.submitted('Add a dark mode', 'h1');
  log.turnEnded('h2');
  log.submitted('/model opus', 'h2');
  log.turnEnded('h3');
  log.submitted('Also make the title bigger', 'h3');
  log.turnEnded('h4');
  assert.equal(log.title('h4'), 'Add a dark mode (+1 more)');
  // title() alone does not consume (a failed Apply keeps them).
  assert.equal(log.title('h4'), 'Add a dark mode (+1 more)');
  log.applied('m1');
  assert.equal(log.title('m1'), null);
});

test('hot mode: an Apply mid-turn takes the running prompt; it names a later Apply only after new edits', () => {
  const log = createPromptLog();
  log.submitted('Rework the list', 'h1');
  // The first edit is applied while the turn runs.
  assert.equal(log.title('h2'), 'Rework the list');
  log.applied('m1');
  // More edits in the same turn, applied at its end.
  log.turnEnded('h3');
  assert.equal(log.title('h3'), 'Rework the list');
  log.applied('m2');
  // A turn that edited nothing after the mid-turn Apply leaves nothing behind.
  log.submitted('Rename it', 'm2');
  assert.equal(log.title('h4'), 'Rename it');
  log.applied('m3');
  log.turnEnded('m3');
  assert.equal(log.title('m3'), null);
  // Before the running turn edits anything, it does not name an Apply.
  log.submitted('Next thing', 'm3');
  assert.equal(log.title('m3'), null);
});

test('a turn whose end was never heard of still counts at the next prompt', () => {
  const log = createPromptLog();
  log.submitted('First', 'h1');
  log.submitted('Second', 'h2');
  log.turnEnded('h3');
  assert.equal(log.title('h3'), 'First (+1 more)');
});

test('Discard (and Restore) forget the prompts; a running turn counts from the new HEAD', () => {
  const log = createPromptLog();
  log.submitted('Make it blue', 'h1');
  log.turnEnded('h2');
  log.submitted('Make it bold', 'h2');
  log.discarded('h1');
  assert.equal(log.title('h1'), null);
  log.turnEnded('h3');
  assert.equal(log.title('h3'), 'Make it bold');
});

test('a pasted hand-off is titled by its short title, once, even with text typed around it', () => {
  const log = createPromptLog();
  const handoff =
    "The change you just made couldn't be applied - the app failed to build, so it's still " +
    'running the previous version.\n\nThe build failed with:\n\nerror TS2304';
  log.handoff(handoff, 'Fix the build error', 1000);
  log.submitted(`please:\n${handoff.replace('\n\n', '\n')}`, 'h1', 2000);
  log.turnEnded('h2');
  assert.equal(log.title('h2'), 'Fix the build error');
  log.applied('m1');
  // Matched once: the same text again is titled from its first line.
  log.submitted(handoff, 'm1', 3000);
  log.turnEnded('h3');
  assert.equal(log.title('h3'), promptTitle(handoff));
});

test('an old hand-off expires; at most a few are remembered', () => {
  const log = createPromptLog();
  log.handoff('Fix the failing tests: here is the output of the run', 'Fix the failing tests', 0);
  log.submitted('Fix the failing tests: here is the output of the run', 'h1', 2 * 60 * 60 * 1000);
  log.turnEnded('h2');
  assert.equal(log.title('h2'), 'Fix the failing tests: here is the output of the run');
  log.applied('m1');
  for (let i = 0; i < 10; i++) log.handoff(`hand-off number ${i} with enough text`, `T${i}`, 10);
  log.submitted('hand-off number 0 with enough text', 'm1', 20);
  log.turnEnded('h3');
  assert.equal(log.title('h3'), 'hand-off number 0 with enough text');
  log.applied('m2');
  log.submitted('hand-off number 9 with enough text', 'm2', 20);
  log.turnEnded('h4');
  assert.equal(log.title('h4'), 'T9');
});
