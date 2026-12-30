// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the words of a new official version waiting for the user's
// decision (shell/src/official-update-text.ts) - each conflict kind's
// sentence, its two choices, why a decision could not go on, and the
// Changes history's "Based on the official version" line, in both languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  choiceLabels,
  conflictKindText,
  officialBasisText,
  updateFailureText,
} from '../shell/src/official-update-text.ts';
import { translator } from '../src/i18n';

const en = translator('en');
const fr = translator('fr');
const KINDS = ['text', 'binary', 'deleted-by-you', 'deleted-by-update', 'lockfile'] as const;

test('conflictKindText: a sentence per kind, in both languages', () => {
  for (const kind of KINDS) {
    assert.ok(conflictKindText(en, kind).endsWith('.'), kind);
    assert.notEqual(conflictKindText(fr, kind), conflictKindText(en, kind), kind);
  }
  assert.match(conflictKindText(en, 'lockfile'), /package\.json/);
});

test('choiceLabels: the deleted kinds say what each choice means for the file', () => {
  assert.deepEqual(choiceLabels(en, 'text'), { mine: 'Keep mine', new: 'Take the new version' });
  assert.equal(choiceLabels(en, 'deleted-by-you').mine, 'Keep it deleted');
  assert.equal(choiceLabels(en, 'deleted-by-update').new, 'Delete it, like the new version');
  assert.deepEqual(choiceLabels(fr, 'text'), {
    mine: 'Garder le mien',
    new: 'Prendre la nouvelle version',
  });
});

test('updateFailureText: nothing on success, a reason per refusal, the error detail', () => {
  assert.equal(updateFailureText(en, { ok: true }), '');
  assert.match(updateFailureText(en, { ok: false, reason: 'pending-edits' }), /Apply or discard/);
  assert.match(updateFailureText(en, { ok: false, reason: 'busy' }), /assistant has finished/);
  assert.match(updateFailureText(en, { ok: false, reason: 'stale' }), /open the new version/);
  assert.equal(
    updateFailureText(en, { ok: false, reason: 'error', error: 'boom' }),
    'The update failed: boom',
  );
  assert.equal(
    updateFailureText(fr, { ok: false, reason: 'error' }),
    'La mise à jour a échoué : erreur inconnue',
  );
});

test('officialBasisText: the version and the count, singular / plural / none', () => {
  assert.equal(
    officialBasisText(en, { version: '1.0.2', changes: 3 }),
    'Based on the official version 1.0.2, with 3 changes of your own.',
  );
  assert.equal(
    officialBasisText(en, { version: '1.0.2', changes: 1 }),
    'Based on the official version 1.0.2, with 1 change of your own.',
  );
  assert.equal(
    officialBasisText(en, { version: '1.0.2', changes: 0 }),
    'Based on the official version 1.0.2, with no changes of your own.',
  );
  assert.equal(
    officialBasisText(fr, { version: '2.0.0', changes: 2 }),
    'Basée sur la version officielle 2.0.0, avec 2 modifications de votre part.',
  );
  assert.equal(
    officialBasisText(fr, { version: '2.0.0', changes: 0 }),
    'Basée sur la version officielle 2.0.0, sans modification de votre part.',
  );
});
