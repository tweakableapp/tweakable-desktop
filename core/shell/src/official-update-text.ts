// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// official-update-text.ts - the words of a new official version waiting for
// the user's decision (Banners.svelte + UpdateChoices.svelte): what happened
// to each conflicted file, the two choices for it, and why a decision could
// not go on; and the line at the top of Settings > Changes history naming the
// official version the app is based on. Pure (the panel's Context comes in),
// so it is unit-tested.
//==============================================================================

import type { OfficialConflictKind, OfficialUpdateResult } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';

/**
 * What happened to a conflicted file, in one sentence.
 */
export function conflictKindText(context: Translate, kind: OfficialConflictKind): string {
  switch (kind) {
    case 'text':
      return context.t(
        'You and the new version changed the same lines.',
        'Vous et la nouvelle version avez changé les mêmes lignes.',
        'Du und die neue Version habt dieselben Zeilen geändert.',
        'Tanto tú como la nueva versión cambiaron las mismas líneas.',
        'あなたと新しいバージョンが同じ行を変更しました。',
      );
    case 'binary':
      return context.t(
        'You and the new version both changed this file (an image, a font...).',
        'Vous et la nouvelle version avez tous les deux changé ce fichier (une image, une police...).',
        'Du und die neue Version habt beide diese Datei geändert (ein Bild, eine Schriftart...).',
        'Tanto tú como la nueva versión cambiaron este archivo (una imagen, una fuente...).',
        'このファイル（画像、フォント...）は、あなたと新しいバージョンの両方が変更しました。',
      );
    case 'deleted-by-you':
      return context.t(
        'You deleted this file; the new version changed it.',
        'Vous avez supprimé ce fichier ; la nouvelle version l’a modifié.',
        'Du hast diese Datei gelöscht; die neue Version hat sie geändert.',
        'Eliminaste este archivo; la nueva versión lo cambió.',
        'このファイルはあなたが削除し、新しいバージョンでは変更されました。',
      );
    case 'deleted-by-update':
      return context.t(
        'You changed this file; the new version deleted it.',
        'Vous avez modifié ce fichier ; la nouvelle version l’a supprimé.',
        'Du hast diese Datei geändert; die neue Version hat sie gelöscht.',
        'Cambiaste este archivo; la nueva versión lo eliminó.',
        'このファイルはあなたが変更し、新しいバージョンでは削除されました。',
      );
    case 'lockfile':
      return context.t(
        "Your packages differ from the new version's. The package list (package.json) follows this choice.",
        'Vos paquets diffèrent de ceux de la nouvelle version. La liste des paquets (package.json) suit ce choix.',
        'Deine Pakete unterscheiden sich von denen der neuen Version. Die Paketliste (package.json) folgt dieser Wahl.',
        'Tus paquetes difieren de los de la nueva versión. La lista de paquetes (package.json) sigue esta elección.',
        'パッケージが新しいバージョンのものと異なります。パッケージ一覧（package.json）はこの選択に従います。',
      );
  }
}

/**
 * The two choices for a conflicted file: keep the user's version, or take the
 * new version's (which may be no file at all).
 */
export function choiceLabels(
  context: Translate,
  kind: OfficialConflictKind,
): { mine: string; new: string } {
  return {
    mine:
      kind === 'deleted-by-you'
        ? context.t(
            'Keep it deleted',
            'Le garder supprimé',
            'Gelöscht lassen',
            'Mantenerlo eliminado',
            '削除したままにする',
          )
        : context.t(
            'Keep mine',
            'Garder le mien',
            'Meine behalten',
            'Conservar la mía',
            '自分のものを残す',
          ),
    new:
      kind === 'deleted-by-update'
        ? context.t(
            'Delete it, like the new version',
            'Le supprimer, comme la nouvelle version',
            'Löschen, wie in der neuen Version',
            'Eliminarlo, como la nueva versión',
            '新しいバージョンと同様に削除',
          )
        : context.t(
            'Take the new version',
            'Prendre la nouvelle version',
            'Neue Version verwenden',
            'Tomar la nueva versión',
            '新しいバージョンを採用',
          ),
  };
}

/**
 * Why a decision on the update could not go on ('' when it did).
 */
export function updateFailureText(context: Translate, res: OfficialUpdateResult): string {
  if (res.ok) return '';
  switch (res.reason) {
    case 'pending-edits':
      return context.t(
        'Apply or discard the changes waiting for review first.',
        'Appliquez ou abandonnez d’abord les modifications en attente.',
        'Übernimm oder verwirf zuerst die Änderungen, die auf deine Prüfung warten.',
        'Primero aplica o descarta los cambios que esperan revisión.',
        '先に確認待ちの変更を適用または破棄してください。',
      );
    case 'busy':
      return context.t(
        'Wait until the assistant has finished, then try again.',
        'Attendez que l’assistant ait terminé, puis réessayez.',
        'Warte, bis der Assistent fertig ist, und versuche es dann erneut.',
        'Espera a que el asistente termine y vuelve a intentarlo.',
        'アシスタントが終了するまで待ってから、もう一度お試しください。',
      );
    case 'stale':
      return context.t(
        "The app changed since: open the new version's file again to update.",
        'L’application a changé depuis : ouvrez à nouveau le fichier de la nouvelle version pour la mettre à jour.',
        'Die App hat sich seitdem geändert: Öffne die Datei der neuen Version erneut, um zu aktualisieren.',
        'La app cambió desde entonces: vuelve a abrir el archivo de la nueva versión para actualizar.',
        'その後アプリが変更されました：更新するには、新しいバージョンのファイルをもう一度開いてください。',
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
        `The update failed: ${error}`,
        `La mise à jour a échoué : ${error}`,
        `Das Update ist fehlgeschlagen: ${error}`,
        `La actualización falló: ${error}`,
        `更新に失敗しました：${error}`,
      );
    }
  }
}

/**
 * The line at the top of Settings > Changes history: the official version the
 * app is based on and how many changes of the user's own it carries.
 */
export function officialBasisText(
  context: Translate,
  official: { version: string; changes: number },
): string {
  const v = official.version;
  const n = official.changes;
  if (n <= 0) {
    return context.t(
      `Based on the official version ${v}, with no changes of your own.`,
      `Basée sur la version officielle ${v}, sans modification de votre part.`,
      `Basiert auf der offiziellen Version ${v}, ohne eigene Änderungen.`,
      `Basada en la versión oficial ${v}, sin cambios tuyos.`,
      `公式バージョン${v}をベースにしています。独自の変更はありません。`,
    );
  }
  if (n === 1) {
    return context.t(
      `Based on the official version ${v}, with 1 change of your own.`,
      `Basée sur la version officielle ${v}, avec 1 modification de votre part.`,
      `Basiert auf der offiziellen Version ${v}, mit einer eigenen Änderung.`,
      `Basada en la versión oficial ${v}, con 1 cambio tuyo.`,
      `公式バージョン${v}をベースにしており、独自の変更が1件あります。`,
    );
  }
  return context.t(
    `Based on the official version ${v}, with ${n} changes of your own.`,
    `Basée sur la version officielle ${v}, avec ${n} modifications de votre part.`,
    `Basiert auf der offiziellen Version ${v}, mit ${n} eigenen Änderungen.`,
    `Basada en la versión oficial ${v}, con ${n} cambios tuyos.`,
    `公式バージョン${v}をベースにしており、独自の変更が${n}件あります。`,
  );
}
