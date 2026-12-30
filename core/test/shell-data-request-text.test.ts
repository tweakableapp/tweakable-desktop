// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the words of a data request in the assistant panel
// (shell/src/data-request-text.ts) - who asks, the rows per table in both
// languages (the French words agree with "lignes"), and why an action on a
// request could not go on, and how a change that ran without asking - one, or
// several in a row - is told to the user.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actionFailureText,
  doneHeadline,
  doneTitleLine,
  effectSummary,
  requesterInSentence,
  requesterName,
  seriesUndoNote,
  tableEffectText,
} from '../shell/src/data-request-text.ts';
import type { DataTableEffect } from '../src/shell-bridge.ts';
import { translator } from '../src/i18n';

const en = translator('en');
const fr = translator('fr');
const ja = translator('ja');

const effect = (
  table: string,
  added: number,
  changed: number,
  deleted: number,
): DataTableEffect => ({
  table,
  added,
  changed,
  deleted,
  exact: true,
  columns: [],
  samples: [],
});

test('who asks: a terminal agent by its name, the built-in assistant by ours', () => {
  assert.equal(requesterName(en, 'Claude Code'), 'Claude Code');
  assert.equal(requesterName(en, ''), 'The assistant');
  assert.equal(requesterName(fr, ''), "L'assistant");
  assert.equal(requesterInSentence(en, ''), 'the assistant');
  assert.equal(requesterInSentence(fr, ''), "l'assistant");
  assert.equal(requesterInSentence(fr, 'Codex'), 'Codex');
});

test('the rows of a table: only what happened, the French agreeing with "lignes"', () => {
  assert.equal(tableEffectText(en, effect('notes', 2, 1, 0)), '2 added, 1 changed');
  assert.equal(tableEffectText(fr, effect('notes', 2, 1, 0)), '2 ajoutées, 1 modifiée');
  assert.equal(tableEffectText(en, effect('notes', 0, 0, 1)), '1 deleted');
  assert.equal(tableEffectText(fr, effect('notes', 0, 0, 3)), '3 supprimées');
  assert.equal(tableEffectText(ja, effect('notes', 2, 1, 0)), '2件追加、1件変更');
});

test('everything a request did, in one line', () => {
  const tables = [effect('notes', 0, 0, 2), effect('tags', 1, 0, 0)];
  assert.equal(effectSummary(en, tables), 'notes: 2 deleted; tags: 1 added');
  assert.equal(effectSummary(fr, tables), 'notes : 2 supprimées ; tags : 1 ajoutée');
  assert.equal(
    effectSummary(ja, [effect('notes', 2, 1, 0), effect('tags', 1, 0, 0)]),
    'notes：2件追加、1件変更／tags：1件追加',
  );
  assert.equal(effectSummary(en, []), 'No row was changed');
  assert.equal(effectSummary(fr, []), "Aucune ligne n'a été modifiée");
});

test('why an action could not go on', () => {
  assert.match(actionFailureText(en, { ok: false, reason: 'gone' }), /no longer waiting/);
  assert.match(actionFailureText(fr, { ok: false, reason: 'gone' }), /n'est plus en attente/);
  assert.match(actionFailureText(en, { ok: false, reason: 'busy' }), /Try again in a moment/);
  assert.equal(
    actionFailureText(en, {
      ok: false,
      reason: 'failed',
      error: 'statement 1 failed: no such table: x',
    }),
    'It failed, and nothing was changed: statement 1 failed: no such table: x',
  );
  assert.match(actionFailureText(fr, { ok: false, reason: 'failed' }), /erreur inconnue/);
});

test('the last change: run by the user, run without asking, or several in a row', () => {
  const asked = { auto: false, count: 1, agent: 'Claude Code', title: 'Fix the dates' };
  assert.equal(doneHeadline(en, asked), 'Your data was changed');
  assert.equal(doneHeadline(fr, asked), 'Vos données ont été modifiées');
  assert.equal(doneTitleLine(en, asked), '"Fix the dates"');
  assert.equal(doneTitleLine(fr, asked), '« Fix the dates »');

  const auto = { ...asked, auto: true };
  assert.equal(doneHeadline(en, auto), 'Claude Code changed your data without asking');
  assert.equal(doneHeadline(fr, auto), 'Claude Code a modifié vos données sans demander');
  assert.equal(
    doneHeadline(fr, { ...auto, agent: '' }),
    "L'assistant a modifié vos données sans demander",
  );

  const series = { ...auto, count: 3 };
  assert.equal(doneHeadline(en, series), 'Your data was changed 3 times without asking');
  assert.equal(doneHeadline(fr, series), 'Vos données ont été modifiées 3 fois sans demander');
  assert.equal(doneTitleLine(en, series), 'The last change: "Fix the dates"');
  assert.equal(doneTitleLine(fr, series), 'La dernière modification : « Fix the dates »');
});

test('what an Undo takes back: nothing to add for one change, all of a series', () => {
  const when = Date.UTC(2026, 11, 18, 14, 30, 0);
  assert.equal(seriesUndoNote(en, { count: 1, firstRanAt: when }), '');
  const note = seriesUndoNote(en, { count: 3, firstRanAt: when });
  assert.match(
    note,
    /^Undo takes all 3 back: your data as it was before the first one \(.*2026.*\)\.$/,
  );
  assert.match(
    seriesUndoNote(fr, { count: 3, firstRanAt: when }),
    /^L'annulation les défait toutes les 3 : vos données comme elles étaient avant la première \(.+\)\.$/,
  );
});
