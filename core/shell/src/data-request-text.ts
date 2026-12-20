// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-request-text.ts - the words of a data request (Banners.svelte,
// DataRequest.svelte, Settings > Containment "Your data"): who asks, what a
// request does to each table, how many rows a read request found, and why an
// action on it could not go on. Pure (the panel's Context comes in), so it is
// unit-tested.
//==============================================================================

import type {
  DataChangeDone,
  DataReadResult,
  DataRequestActionResult,
  DataTableEffect,
} from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import { dateTimeText } from './format';

/**
 * Who asks: a terminal agent by its name, the built-in assistant ('') by ours.
 */
export function requesterName(context: Translate, agent: string): string {
  return agent || context.t('The assistant', "L'assistant");
}

/**
 * The same inside a sentence ("at the request of the assistant").
 */
export function requesterInSentence(context: Translate, agent: string): string {
  return agent || context.t('the assistant', "l'assistant");
}

/**
 * "2 added, 1 changed" - the rows of one table (the words agree with "rows").
 */
export function tableEffectText(context: Translate, e: DataTableEffect): string {
  const parts = [
    e.added ? context.t(`${e.added} added`, `${e.added} ajoutée${e.added > 1 ? 's' : ''}`) : '',
    e.changed
      ? context.t(`${e.changed} changed`, `${e.changed} modifiée${e.changed > 1 ? 's' : ''}`)
      : '',
    e.deleted
      ? context.t(`${e.deleted} deleted`, `${e.deleted} supprimée${e.deleted > 1 ? 's' : ''}`)
      : '',
  ].filter(Boolean);
  return parts.join(', ');
}

/**
 * Everything a request did, with no final period: "notes: 2 added; tags: 1
 * deleted".
 */
export function effectSummary(context: Translate, tables: DataTableEffect[]): string {
  if (tables.length === 0) return context.t('No row was changed', "Aucune ligne n'a été modifiée");
  return tables
    .map((e) =>
      context.t(
        `${e.table}: ${tableEffectText(context, e)}`,
        `${e.table} : ${tableEffectText(context, e)}`,
      ),
    )
    .join(context.t('; ', ' ; '));
}

/**
 * The headline of the last change that ran: by the user's own Run, or without
 * asking them (one request, or several in a row).
 */
export function doneHeadline(
  context: Translate,
  done: Pick<DataChangeDone, 'auto' | 'count' | 'agent'>,
): string {
  if (!done.auto) return context.t('Your data was changed', 'Vos données ont été modifiées');
  if (done.count > 1)
    return context.t(
      `Your data was changed ${done.count} times without asking`,
      `Vos données ont été modifiées ${done.count} fois sans demander`,
    );
  const who = requesterName(context, done.agent);
  return context.t(
    `${who} changed your data without asking`,
    `${who} a modifié vos données sans demander`,
  );
}

/**
 * The request's title under that headline: alone, or as the last of several.
 */
export function doneTitleLine(
  context: Translate,
  done: Pick<DataChangeDone, 'count' | 'title'>,
): string {
  return done.count > 1
    ? context.t(`The last change: "${done.title}"`, `La dernière modification : « ${done.title} »`)
    : context.t(`"${done.title}"`, `« ${done.title} »`);
}

/**
 * What an Undo takes back when several changes ran in a row ('' for one).
 */
export function seriesUndoNote(
  context: Translate,
  done: Pick<DataChangeDone, 'count' | 'firstRanAt'>,
): string {
  if (done.count <= 1) return '';
  const first = dateTimeText(context, done.firstRanAt);
  return context.t(
    `Undo takes all ${done.count} back: your data as it was before the first one (${first}).`,
    `L'annulation les défait toutes les ${done.count} : vos données comme elles étaient avant la première (${first}).`,
  );
}

/**
 * Hidden characters were removed from a read request's rows (core
 * outside-text.ts): what was removed, and why it matters to the user.
 */
export function hiddenText(context: Translate, hidden: number): string {
  return hidden > 1
    ? context.t(
        `${hidden} hidden characters were removed from these rows: text you cannot see, but that an AI reads - a known way to slip it instructions. The AI would get the rows as shown here.`,
        `${hidden} caractères cachés ont été retirés de ces lignes : du texte que vous ne voyez pas, mais qu'une IA lit - un moyen connu de lui glisser des instructions. L'IA recevrait les lignes telles qu'affichées ici.`,
      )
    : context.t(
        'A hidden character was removed from these rows: text you cannot see, but that an AI reads - a known way to slip it instructions. The AI would get the rows as shown here.',
        "Un caractère caché a été retiré de ces lignes : du texte que vous ne voyez pas, mais qu'une IA lit - un moyen connu de lui glisser des instructions. L'IA recevrait les lignes telles qu'affichées ici.",
      );
}

/**
 * Past the rows it keeps, the core counts a read request's rows up to this
 * many (core data-read.ts READ_COUNT_UP_TO; the test checks they agree).
 */
export const READ_COUNT_UP_TO = 100_000;

/**
 * What a read request's query found, as one sentence: how many rows, and how
 * many of them are shown (and would be shared).
 */
export function readCountText(
  context: Translate,
  result: Extract<DataReadResult, { ok: true }>,
): string {
  const n = result.rows.length;
  if (!result.cut) {
    if (n === 0) return context.t('The query found no row.', "La requête n'a trouvé aucune ligne.");
    return context.t(
      `${n} row${n > 1 ? 's' : ''} found.`,
      `${n} ligne${n > 1 ? 's' : ''} trouvée${n > 1 ? 's' : ''}.`,
    );
  }
  const found =
    result.total === null
      ? context.t(`More than ${READ_COUNT_UP_TO}`, `Plus de ${READ_COUNT_UP_TO}`)
      : String(result.total);
  return n === 0
    ? context.t(
        `${found} rows found, too large to show: none would be shared.`,
        `${found} lignes trouvées, trop volumineuses pour être affichées : aucune ne serait partagée.`,
      )
    : context.t(
        `${found} rows found: only the first ${n} are shown, and only they would be shared.`,
        `${found} lignes trouvées : seules les ${n} premières sont affichées, et seules elles seraient partagées.`,
      );
}

/**
 * Why Try, Run, Share, Don't run or Undo could not go on.
 */
export function actionFailureText(
  context: Translate,
  res: Extract<DataRequestActionResult, { ok: false }>,
): string {
  switch (res.reason) {
    case 'gone':
      return context.t(
        'This request is no longer waiting: it was replaced or already decided.',
        "Cette demande n'est plus en attente : elle a été remplacée ou déjà décidée.",
      );
    case 'busy':
      return context.t(
        'Tweakable is busy with this app (a change is being applied, or another action on this request is in progress). Try again in a moment.',
        'Tweakable est occupé avec cette application (une modification est en cours d’application, ou une autre action sur cette demande est en cours). Réessayez dans un instant.',
      );
    default:
      return context.t(
        `It failed, and nothing was changed: ${res.error ?? 'unknown error'}`,
        `Échec, et rien n'a été modifié : ${res.error ?? 'erreur inconnue'}`,
      );
  }
}
