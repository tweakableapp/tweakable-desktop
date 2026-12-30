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
  DataRequestPending,
  DataTableEffect,
} from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import { dateTimeText } from './format';

/**
 * Who asks: a terminal agent by its name, the built-in assistant ('') by ours.
 */
export function requesterName(context: Translate, agent: string): string {
  return (
    agent ||
    context.t('The assistant', "L'assistant", 'Der Assistent', 'El asistente', 'アシスタント')
  );
}

/**
 * The same inside a sentence ("at the request of the assistant").
 */
export function requesterInSentence(context: Translate, agent: string): string {
  return (
    agent ||
    context.t('the assistant', "l'assistant", 'der Assistent', 'el asistente', 'アシスタント')
  );
}

/**
 * A waiting request's headline (its banner, its dialog's title): who asks to
 * see or to change the data.
 */
export function requestHeadline(
  context: Translate,
  request: Pick<DataRequestPending, 'kind' | 'agent'>,
): string {
  const who = requesterName(context, request.agent);
  return request.kind === 'read'
    ? context.t(
        `${who} asks to see some of your data`,
        `${who} demande à voir une partie de vos données`,
        `${who} möchte einen Teil deiner Daten sehen`,
        `${who} pide ver algunos de tus datos`,
        `${who}がデータの一部の閲覧を求めています`,
      )
    : context.t(
        `${who} asks to change your data`,
        `${who} demande à modifier vos données`,
        `${who} möchte deine Daten ändern`,
        `${who} pide cambiar tus datos`,
        `${who}がデータの変更を求めています`,
      );
}

/**
 * "2 added, 1 changed" - the rows of one table (the words agree with "rows").
 */
export function tableEffectText(context: Translate, e: DataTableEffect): string {
  const parts = [
    e.added
      ? e.added > 1
        ? context.t(
            `${e.added} added`,
            `${e.added} ajoutées`,
            `${e.added} hinzugefügt`,
            `${e.added} añadidas`,
            `${e.added}件追加`,
          )
        : context.t(
            `${e.added} added`,
            `${e.added} ajoutée`,
            `${e.added} hinzugefügt`,
            `${e.added} añadida`,
            `${e.added}件追加`,
          )
      : '',
    e.changed
      ? e.changed > 1
        ? context.t(
            `${e.changed} changed`,
            `${e.changed} modifiées`,
            `${e.changed} geändert`,
            `${e.changed} modificadas`,
            `${e.changed}件変更`,
          )
        : context.t(
            `${e.changed} changed`,
            `${e.changed} modifiée`,
            `${e.changed} geändert`,
            `${e.changed} modificada`,
            `${e.changed}件変更`,
          )
      : '',
    e.deleted
      ? e.deleted > 1
        ? context.t(
            `${e.deleted} deleted`,
            `${e.deleted} supprimées`,
            `${e.deleted} gelöscht`,
            `${e.deleted} eliminadas`,
            `${e.deleted}件削除`,
          )
        : context.t(
            `${e.deleted} deleted`,
            `${e.deleted} supprimée`,
            `${e.deleted} gelöscht`,
            `${e.deleted} eliminada`,
            `${e.deleted}件削除`,
          )
      : '',
  ].filter(Boolean);
  return parts.join(context.t(', ', ', ', ', ', ', ', '、'));
}

/**
 * One table's line: "notes: 2 added, 1 changed".
 */
export function tableEffectLine(context: Translate, e: DataTableEffect): string {
  const effect = tableEffectText(context, e);
  return context.t(
    `${e.table}: ${effect}`,
    `${e.table} : ${effect}`,
    `${e.table}: ${effect}`,
    `${e.table}: ${effect}`,
    `${e.table}：${effect}`,
  );
}

/**
 * Everything a request did, with no final period: "notes: 2 added; tags: 1
 * deleted" (Japanese: the tables apart with ／, their rows with 、).
 */
export function effectSummary(context: Translate, tables: DataTableEffect[]): string {
  if (tables.length === 0)
    return context.t(
      'No row was changed',
      "Aucune ligne n'a été modifiée",
      'Keine Zeile wurde geändert',
      'No se cambió ninguna fila',
      '変更された行はありません',
    );
  return tables
    .map((e) => tableEffectLine(context, e))
    .join(context.t('; ', ' ; ', '; ', '; ', '／'));
}

/**
 * The headline of the last change that ran: by the user's own Run, or without
 * asking them (one request, or several in a row).
 */
export function doneHeadline(
  context: Translate,
  done: Pick<DataChangeDone, 'auto' | 'count' | 'agent'>,
): string {
  if (!done.auto)
    return context.t(
      'Your data was changed',
      'Vos données ont été modifiées',
      'Deine Daten wurden geändert',
      'Tus datos se cambiaron',
      'データが変更されました',
    );
  if (done.count > 1)
    return context.t(
      `Your data was changed ${done.count} times without asking`,
      `Vos données ont été modifiées ${done.count} fois sans demander`,
      `Deine Daten wurden ${done.count}-mal ohne Nachfrage geändert`,
      `Tus datos se cambiaron ${done.count} veces sin preguntar`,
      `データが確認なしで${done.count}回変更されました`,
    );
  const who = requesterName(context, done.agent);
  return context.t(
    `${who} changed your data without asking`,
    `${who} a modifié vos données sans demander`,
    `${who} hat deine Daten ohne Nachfrage geändert`,
    `${who} cambió tus datos sin preguntar`,
    `${who}が確認なしでデータを変更しました`,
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
    ? context.t(
        `The last change: "${done.title}"`,
        `La dernière modification : « ${done.title} »`,
        `Die letzte Änderung: „${done.title}“`,
        `El último cambio: “${done.title}”`,
        `直前の変更：「${done.title}」`,
      )
    : context.t(
        `"${done.title}"`,
        `« ${done.title} »`,
        `„${done.title}“`,
        `“${done.title}”`,
        `「${done.title}」`,
      );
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
    `„Rückgängig machen“ nimmt alle ${done.count} Änderungen zurück: Deine Daten werden wieder so, wie sie vor der ersten waren (${first}).`,
    `Deshacer revierte los ${done.count}: tus datos vuelven a como estaban antes del primero (${first}).`,
    `元に戻すと${done.count}件すべてが取り消されます：データは最初の変更（${first}）の前の状態に戻ります。`,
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
        `${hidden} versteckte Zeichen wurden aus diesen Zeilen entfernt: Text, den du nicht siehst, den eine KI aber liest - ein bekannter Weg, ihr Anweisungen unterzuschieben. Die KI würde die Zeilen so erhalten, wie sie hier angezeigt werden.`,
        `Se quitaron ${hidden} caracteres ocultos de estas filas: texto que no ves, pero que una IA lee - una forma conocida de colarle instrucciones. La IA recibiría las filas tal como se muestran aquí.`,
        `これらの行から${hidden}個の隠し文字が削除されました：目には見えないもののAIは読み取るテキストで、AIに指示を紛れ込ませる既知の手口です。AIはここに表示されているとおりの行を受け取ります。`,
      )
    : context.t(
        'A hidden character was removed from these rows: text you cannot see, but that an AI reads - a known way to slip it instructions. The AI would get the rows as shown here.',
        "Un caractère caché a été retiré de ces lignes : du texte que vous ne voyez pas, mais qu'une IA lit - un moyen connu de lui glisser des instructions. L'IA recevrait les lignes telles qu'affichées ici.",
        'Aus diesen Zeilen wurde ein verstecktes Zeichen entfernt: Text, den du nicht siehst, den eine KI aber liest - ein bekannter Weg, ihr Anweisungen unterzuschieben. Die KI würde die Zeilen so erhalten, wie sie hier angezeigt werden.',
        'Se quitó un carácter oculto de estas filas: texto que no ves, pero que una IA lee - una forma conocida de colarle instrucciones. La IA recibiría las filas tal como se muestran aquí.',
        'これらの行から隠し文字を削除しました。目には見えなくてもAIには読める文字で、AIに指示を紛れ込ませる既知の手口です。AIにはここに表示されているとおりの行が渡されます。',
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
    if (n === 0)
      return context.t(
        'The query found no row.',
        "La requête n'a trouvé aucune ligne.",
        'Die Abfrage hat keine Zeile gefunden.',
        'La consulta no encontró ninguna fila.',
        'クエリに該当する行はありませんでした。',
      );
    return n > 1
      ? context.t(
          `${n} rows found.`,
          `${n} lignes trouvées.`,
          `${n} Zeilen gefunden.`,
          `${n} filas encontradas.`,
          `${n}行見つかりました。`,
        )
      : context.t(
          `${n} row found.`,
          `${n} ligne trouvée.`,
          `${n} Zeile gefunden.`,
          `${n} fila encontrada.`,
          `${n}行見つかりました。`,
        );
  }
  const found =
    result.total === null
      ? context.t(
          `More than ${READ_COUNT_UP_TO}`,
          `Plus de ${READ_COUNT_UP_TO}`,
          `Mehr als ${READ_COUNT_UP_TO}`,
          `Más de ${READ_COUNT_UP_TO}`,
          `${READ_COUNT_UP_TO}件超`,
        )
      : String(result.total);
  return n === 0
    ? context.t(
        `${found} rows found, too large to show: none would be shared.`,
        `${found} lignes trouvées, trop volumineuses pour être affichées : aucune ne serait partagée.`,
        `${found} Zeilen gefunden, zu groß zum Anzeigen: Keine würde geteilt.`,
        `${found} filas encontradas, demasiadas para mostrarlas: no se compartiría ninguna.`,
        `${found}行見つかりましたが、大きすぎて表示できません：何も共有されません。`,
      )
    : context.t(
        `${found} rows found: only the first ${n} are shown, and only they would be shared.`,
        `${found} lignes trouvées : seules les ${n} premières sont affichées, et seules elles seraient partagées.`,
        `${found} Zeilen gefunden: Nur die ersten ${n} werden angezeigt, und nur sie würden geteilt.`,
        `${found} filas encontradas: solo se muestran las ${n} primeras, y solo esas se compartirían.`,
        `${found}行見つかりました：最初の${n}行だけが表示され、それらだけが共有されます。`,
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
        'Diese Anfrage wartet nicht mehr: Sie wurde ersetzt oder bereits entschieden.',
        'Esta solicitud ya no está en espera: se reemplazó o ya se decidió.',
        'このリクエストはもう待機していません：置き換えられたか、すでに決定済みです。',
      );
    case 'busy':
      return context.t(
        'Tweakable is busy with this app (a change is being applied, or another action on this request is in progress). Try again in a moment.',
        'Tweakable est occupé avec cette application (une modification est en cours d’application, ou une autre action sur cette demande est en cours). Réessayez dans un instant.',
        'Tweakable ist gerade mit dieser App beschäftigt (eine Änderung wird übernommen oder eine andere Aktion zu dieser Anfrage läuft). Versuche es gleich noch einmal.',
        'Tweakable está ocupado con esta app (se está aplicando un cambio, o hay otra acción en curso sobre esta solicitud). Inténtalo de nuevo en un momento.',
        'Tweakableはこのアプリの処理中です（変更の適用中か、このリクエストに対する別の操作が進行中です）。しばらくしてからもう一度お試しください。',
      );
    default: {
      const error =
        res.error ??
        context.t(
          'unknown error',
          'erreur inconnue',
          'unbekannter Fehler',
          'error desconocido',
          '不明なエラー',
        );
      return context.t(
        `It failed, and nothing was changed: ${error}`,
        `Échec, et rien n'a été modifié : ${error}`,
        `Fehlgeschlagen, und nichts wurde geändert: ${error}`,
        `Falló y no se cambió nada: ${error}`,
        `失敗しました。何も変更されていません：${error}`,
      );
    }
  }
}
