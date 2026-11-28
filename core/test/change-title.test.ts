// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// change-title.ts unit tests: normalizing the model's raw change-title output
// for the history list.
// Pure string logic, no Electron / network - kept apart from assistant.ts so it
// tests here.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanChangeTitle } from '../src/change-title.ts';

test('cleanChangeTitle keeps a legitimate inner closing quote', () => {
  // The model returns an inner-quoted value; a naive /^["']|["']$/g regex would
  // chop the trailing ".
  assert.equal(
    cleanChangeTitle('Update greeting to "Hello Tweakable"'),
    'Update greeting to "Hello Tweakable"',
    'a trailing inner quote must survive',
  );
});

test('cleanChangeTitle unwraps only a matching surrounding quote pair', () => {
  assert.equal(cleanChangeTitle('"Add a dark-mode toggle"'), 'Add a dark-mode toggle', 'double');
  assert.equal(cleanChangeTitle("'Make the header sticky'"), 'Make the header sticky', 'single');
  // A wrapped title that ALSO contains inner quotes: outer pair removed, inner
  // kept (greedy .*).
  assert.equal(
    cleanChangeTitle('"Update greeting to "Hi""'),
    'Update greeting to "Hi"',
    'unwrap outer, keep inner',
  );
});

test('cleanChangeTitle does not strip a lone leading or trailing quote', () => {
  assert.equal(
    cleanChangeTitle('Rename to "Home'),
    'Rename to "Home',
    'lone inner open quote kept',
  );
  assert.equal(cleanChangeTitle('Set label to Done"'), 'Set label to Done"', 'lone end quote kept');
});

test('cleanChangeTitle takes the first line only and trims', () => {
  assert.equal(cleanChangeTitle('  Add a toggle  \nand more prose'), 'Add a toggle');
});

test('cleanChangeTitle returns null for empty / whitespace input', () => {
  assert.equal(cleanChangeTitle(''), null);
  assert.equal(cleanChangeTitle('   \n  '), null);
  // @ts-expect-error - defensive: a non-string never crashes the title path.
  assert.equal(cleanChangeTitle(null), null);
});

test('cleanChangeTitle caps the title length at 80 chars', () => {
  const long = 'x'.repeat(200);
  assert.equal(cleanChangeTitle(long)?.length, 80, 'capped at 80');
});
