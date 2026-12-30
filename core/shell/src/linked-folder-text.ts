// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// linked-folder-text.ts - the wording about this app's LINKED FOLDER that
// Settings > Version control and the Git dialog share: why a folder can't be
// linked, an import's refusal or result, the size of the data in the folder,
// why the terminal didn't open. Pure (the panel's Context comes in), so it is
// unit-tested.
//==============================================================================

import type {
  IncomingData,
  LinkedDataView,
  LinkedFolderImportResult,
  LinkedFolderProblem,
  OpenTerminalResult,
} from '../../src/shell-bridge';
import { dateLocale, namesList, sentenceGap } from '../../src/i18n';
import type { Translate } from './context.svelte';

export function linkProblemText(context: Translate, pr: LinkedFolderProblem): string {
  if (pr.reason === 'missing') {
    return context.t(
      'This folder can’t be found (moved, deleted, or on a drive that isn’t connected).',
      'Ce dossier est introuvable (déplacé, supprimé, ou sur un disque non connecté).',
      'Dieser Ordner wurde nicht gefunden (verschoben, gelöscht oder auf einem nicht verbundenen Laufwerk).',
      'No se encuentra esta carpeta (se movió, se eliminó o está en una unidad que no está conectada).',
      'このフォルダーが見つかりません（移動または削除されたか、接続されていないドライブ上にあります）。',
    );
  }
  if (pr.reason === 'not-writable') {
    return context.t(
      'Tweakable can’t write in this folder - choose a folder you can write to.',
      'Tweakable ne peut pas écrire dans ce dossier - choisissez un dossier où vous pouvez écrire.',
      'Tweakable kann nicht in diesen Ordner schreiben - wähle einen Ordner, in den du schreiben kannst.',
      'Tweakable no puede escribir en esta carpeta - elige una carpeta en la que puedas escribir.',
      'Tweakableはこのフォルダーに書き込めません：書き込み可能なフォルダーを選んでください。',
    );
  }
  if (pr.reason === 'not-absolute') {
    return context.t(
      'Choose a full folder path.',
      'Choisissez un chemin de dossier complet.',
      'Wähle einen vollständigen Ordnerpfad.',
      'Elige una ruta de carpeta completa.',
      'フォルダーの完全なパスを選んでください。',
    );
  }
  if (pr.reason === 'whole-drive') {
    return context.t(
      'A whole drive can’t be linked - choose a specific folder.',
      'Un disque entier ne peut pas être lié - choisissez un dossier précis.',
      'Ein ganzes Laufwerk kann nicht verknüpft werden - wähle einen bestimmten Ordner.',
      'No se puede vincular una unidad entera - elige una carpeta concreta.',
      'ドライブ全体はリンクできません。特定のフォルダーを選んでください。',
    );
  }
  const what =
    pr.what === 'private-data'
      ? context.t(
          'Tweakable’s private data',
          'les données privées de Tweakable',
          'die privaten Daten von Tweakable',
          'Datos privados de Tweakable',
          'Tweakableの非公開データ',
        )
      : pr.what === 'installed-apps'
        ? context.t(
            'your installed apps',
            'vos applications installées',
            'deine installierten Apps',
            'tus apps instaladas',
            'インストール済みのアプリ',
          )
        : pr.what === 'this-app'
          ? context.t(
              'this app’s own folder',
              'le dossier de cette application',
              'der eigene Ordner dieser App',
              'la propia carpeta de esta app',
              'このアプリ自身のフォルダー',
            )
          : pr.what === 'core-install'
            ? context.t(
                'the Tweakable Kit itself',
                'le Kit Tweakable lui-même',
                'das Tweakable-Kit selbst',
                'el propio Kit de Tweakable',
                'Tweakable Kit自体',
              )
            : pr.what === 'shared-folder'
              ? context.t(
                  'a folder shared with an assistant (Containment > Extended)',
                  'un dossier partagé avec un assistant (Confinement > Étendu)',
                  'ein mit einem Assistenten freigegebener Ordner (Isolierung > Erweitert)',
                  'una carpeta compartida con un asistente (Aislamiento > Ampliado)',
                  'アシスタントと共有しているフォルダー（隔離 > 拡張）',
                )
              : context.t(
                  'the folder linked to another app',
                  'le dossier lié à une autre application',
                  'der mit einer anderen App verknüpfte Ordner',
                  'la carpeta vinculada a otra app',
                  '別のアプリにリンクされたフォルダー',
                );
  if (pr.reason === 'same') {
    return context.t(
      `This is ${what}, which can’t be linked - choose another folder.`,
      `Ce dossier est ${what}, qui ne peut pas être lié - choisissez un autre dossier.`,
      `Dieser Ordner kann nicht verknüpft werden (${what}) - wähle einen anderen Ordner.`,
      `Esto es ${what}, que no se puede vincular - elige otra carpeta.`,
      `これは${what}で、リンクできません：別のフォルダーを選んでください。`,
    );
  }
  return pr.reason === 'inside'
    ? context.t(
        `This folder is inside ${what}, which can’t be linked - choose another folder.`,
        `Ce dossier se trouve dans ${what}, qui ne peut pas être lié - choisissez un autre dossier.`,
        `Dieser Ordner liegt in einem Ordner, der nicht verknüpft werden kann (${what}) - wähle einen anderen Ordner.`,
        `Esta carpeta está dentro de ${what}, que no se puede vincular - elige otra carpeta.`,
        `このフォルダーは${what}の中にあり、リンクできません：別のフォルダーを選んでください。`,
      )
    : context.t(
        `This folder contains ${what}, which can’t be linked - choose a more specific folder.`,
        `Ce dossier contient ${what}, qui ne peut pas être lié - choisissez un dossier plus précis.`,
        `Dieser Ordner enthält einen Ordner, der nicht verknüpft werden kann (${what}) - wähle einen spezifischeren Ordner.`,
        `Esta carpeta contiene ${what}, que no se puede vincular - elige una carpeta más específica.`,
        `このフォルダーには${what}が含まれており、リンクできません：より限定したフォルダーを選んでください。`,
      );
}

export function importFailText(
  context: Translate,
  r: Extract<LinkedFolderImportResult, { ok: false }>,
): string {
  switch (r.reason) {
    case 'pending':
      return context.t(
        'This app has changes waiting for review. Apply or discard them first, then import.',
        'Cette application a des changements en attente de revue. Appliquez-les ou abandonnez-les d’abord, puis importez.',
        'Diese App hat Änderungen, die auf Prüfung warten. Übernimm oder verwirf sie zuerst und importiere dann.',
        'Esta app tiene cambios esperando revisión. Aplícalos o descártalos primero y luego importa.',
        'このアプリには確認待ちの変更があります。先に適用するか破棄してから、インポートしてください。',
      );
    case 'busy':
      return context.t(
        'The assistant or an apply is still running - try again when it is done.',
        'L’assistant ou une application de changements est en cours - réessayez quand c’est terminé.',
        'Der Assistent arbeitet noch oder Änderungen werden gerade übernommen - versuche es erneut, wenn das abgeschlossen ist.',
        'El asistente sigue trabajando o se están aplicando cambios - vuelve a intentarlo cuando termine.',
        'アシスタントまたは適用がまだ実行中です：完了してからもう一度お試しください。',
      );
    case 'blocked':
      return context.t(
        'This app’s approved version is unavailable (see the launch error), so nothing can be imported.',
        'La version approuvée de cette application est indisponible (voir l’erreur au lancement), rien ne peut être importé.',
        'Die genehmigte Version dieser App ist nicht verfügbar (siehe den Startfehler), daher kann nichts importiert werden.',
        'La versión aprobada de esta app no está disponible (consulta el error de inicio), así que no se puede importar nada.',
        'このアプリの承認済みバージョンが利用できないため（起動エラーを参照）、何もインポートできません。',
      );
    case 'not-an-app':
      return context.t(
        'This folder holds no app (no tweakable.json at its top) - nothing was imported.',
        'Ce dossier ne contient pas d’application (pas de tweakable.json à sa racine) - rien n’a été importé.',
        'Dieser Ordner enthält keine App (keine tweakable.json auf oberster Ebene) - es wurde nichts importiert.',
        'Esta carpeta no contiene ninguna app (no hay tweakable.json en su nivel superior) - no se importó nada.',
        'このフォルダーにはアプリがありません（最上位にtweakable.jsonがありません）：何もインポートされませんでした。',
      );
    case 'too-many-files':
      return context.t(
        'This folder holds far too many files to be this app’s source - nothing was imported. Is the right folder linked?',
        'Ce dossier contient beaucoup trop de fichiers pour être le code de cette application - rien n’a été importé. Est-ce le bon dossier ?',
        'Dieser Ordner enthält viel zu viele Dateien, um der Quellcode dieser App zu sein - es wurde nichts importiert. Ist der richtige Ordner verknüpft?',
        'Esta carpeta contiene demasiados archivos para ser el código fuente de esta app - no se importó nada. ¿Está vinculada la carpeta correcta?',
        'このフォルダーはファイルが多すぎて、このアプリのソースとは考えられません：何もインポートされませんでした。正しいフォルダーがリンクされていますか？',
      );
    case 'other-app': {
      const other = r.otherApp?.name ?? r.otherApp?.slug ?? '?';
      return context.t(
        `This folder holds another app (${other}), not this one - nothing was imported. Link a folder of this app, or an empty one.`,
        `Ce dossier contient une autre application (${other}), pas celle-ci - rien n’a été importé. Liez un dossier de cette application, ou un dossier vide.`,
        `Dieser Ordner enthält eine andere App (${other}), nicht diese - es wurde nichts importiert. Verknüpfe einen Ordner dieser App oder einen leeren.`,
        `Esta carpeta contiene otra app (${other}), no esta - no se importó nada. Vincula una carpeta de esta app, o una vacía.`,
        `このフォルダーにはこのアプリではなく別のアプリ（${other}）が入っています：何もインポートされませんでした。このアプリのフォルダーか、空のフォルダーをリンクしてください。`,
      );
    }
    case 'vcs-busy':
      return context.t(
        `A ${r.operation ?? 'merge'} is in progress in the folder - finish or abort it with your Git tool, then import.`,
        `Une opération Git (${r.operation ?? 'merge'}) est en cours dans le dossier - terminez-la ou annulez-la avec votre outil Git, puis importez.`,
        `Im Ordner läuft gerade eine Git-Operation (${r.operation ?? 'merge'}) - schließe sie mit deinem Git-Werkzeug ab oder brich sie ab und importiere dann.`,
        `Hay una operación en curso en la carpeta (${r.operation ?? 'merge'}) - termínala o cancélala con tu herramienta de Git y luego importa.`,
        `フォルダーで${r.operation ?? 'merge'}が進行中です。Gitツールで完了または中止してから、インポートしてください。`,
      );
    case 'conflict-markers': {
      // The first files as each language lists them (Japanese with 、).
      const shown = (r.files ?? []).slice(0, 5);
      const more = (r.files?.length ?? 0) > 5;
      const files = {
        comma: shown.join(', ') + (more ? ', ...' : ''),
        ja: shown.join('、') + (more ? '、...' : ''),
      };
      return context.t(
        `Some files in the folder still hold merge conflict markers (<<<<<<<, >>>>>>>): ${files.comma}. Resolve them with your version control tool, then import.`,
        `Des fichiers du dossier contiennent encore des marqueurs de conflit de fusion (<<<<<<<, >>>>>>>) : ${files.comma}. Résolvez-les avec votre outil de gestion de versions, puis importez.`,
        `Einige Dateien im Ordner enthalten noch Merge-Konfliktmarker (<<<<<<<, >>>>>>>): ${files.comma}. Löse sie mit deinem Werkzeug für die Versionsverwaltung und importiere dann.`,
        `Algunos archivos de la carpeta aún contienen marcadores de conflicto de fusión (<<<<<<<, >>>>>>>): ${files.comma}. Resuélvelos con tu herramienta de control de versiones y luego importa.`,
        `フォルダー内の一部のファイルにまだコンフリクトマーカー（<<<<<<<、>>>>>>>）が残っています：${files.ja}。バージョン管理ツールで解決してから、インポートしてください。`,
      );
    }
    case 'refused':
      return r.problem
        ? linkProblemText(context, r.problem)
        : context.t(
            'This folder can’t be used.',
            'Ce dossier ne peut pas être utilisé.',
            'Dieser Ordner kann nicht verwendet werden.',
            'No se puede usar esta carpeta.',
            'このフォルダーは使用できません。',
          );
    case 'not-linked':
      return context.t(
        'No folder is linked.',
        'Aucun dossier n’est lié.',
        'Kein Ordner verknüpft.',
        'No hay ninguna carpeta vinculada.',
        'リンクされたフォルダーがありません。',
      );
    case 'data-error':
      return context.t(
        `The folder’s data can’t be restored, so nothing was imported: ${r.error ?? ''} Choose “Keep my current data” to import the code alone.`,
        `Les données du dossier ne peuvent pas être restaurées, donc rien n’a été importé : ${r.error ?? ''} Choisissez « Garder mes données actuelles » pour importer le code seul.`,
        `Die Daten des Ordners können nicht wiederhergestellt werden, daher wurde nichts importiert: ${r.error ?? ''} Wähle „Meine aktuellen Daten behalten“, um nur den Code zu importieren.`,
        `Los datos de la carpeta no se pueden restaurar, así que no se importó nada: ${r.error ?? ''} Elige “Conservar mis datos actuales” para importar solo el código.`,
        `フォルダーのデータを復元できないため、何もインポートされませんでした：${r.error ?? ''}コードだけをインポートするには「現在のデータを残す」を選んでください。`,
      );
    default: {
      const error =
        r.error ||
        context.t(
          'unknown error',
          'erreur inconnue',
          'unbekannter Fehler',
          'error desconocido',
          '不明なエラー',
        );
      return context.t(
        `The import failed: ${error}`,
        `L’importation a échoué : ${error}`,
        `Der Import ist fehlgeschlagen: ${error}`,
        `La importación falló: ${error}`,
        `インポートに失敗しました：${error}`,
      );
    }
  }
}

/**
 * The folder's data can be offered (no problem, not newer than this app's
 * code).
 */
export const dataUsable = (d: IncomingData | null | undefined): d is IncomingData =>
  !!d && !d.problem && !d.newer;

/**
 * An import's result: the files, then what became of the folder's data. `hot` =
 * automatic apply is on (the imported changes apply at once).
 */
export function importResultText(
  context: Translate,
  r: Extract<LinkedFolderImportResult, { ok: true }>,
  hot: boolean,
): string {
  const n = r.written + r.deleted;
  const files = n === 0 && r.data ? '' : importDoneText(context, n, hot);
  const data = importDataText(context, r);
  return [files, data].filter(Boolean).join(sentenceGap(context));
}

/**
 * What became of the folder's data in an import ('' when it brought none).
 */
function importDataText(
  context: Translate,
  r: Extract<LinkedFolderImportResult, { ok: true }>,
): string {
  switch (r.data) {
    case 'staged':
      return context.t(
        'The folder’s data goes in when you apply them - your current data is first saved as an export file.',
        'Les données du dossier sont mises en place quand vous les appliquez - vos données actuelles sont d’abord enregistrées dans un fichier d’export.',
        'Die Daten des Ordners werden eingespielt, wenn du sie übernimmst - deine aktuellen Daten werden zuerst als Exportdatei gespeichert.',
        'Los datos de la carpeta se incorporan cuando apliques los cambios - tus datos actuales se guardan antes como archivo de exportación.',
        'フォルダーのデータは、変更を適用するときに取り込まれます：現在のデータは先にエクスポートファイルとして保存されます。',
      );
    case 'replaced': {
      const saved =
        r.safetyExport ??
        context.t(
          'an export file',
          'un fichier d’export',
          'einer Exportdatei',
          'un archivo de exportación',
          'エクスポートファイル',
        );
      return context.t(
        `This app’s data was replaced with the folder’s. Your previous data is saved in ${saved} - open that file to get it back.`,
        `Les données de cette application ont été remplacées par celles du dossier. Vos données précédentes sont enregistrées dans ${saved} - ouvrez ce fichier pour les récupérer.`,
        `Die Daten dieser App wurden durch die des Ordners ersetzt. Deine vorherigen Daten sind in ${saved} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
        `Los datos de esta app se reemplazaron por los de la carpeta. Tus datos anteriores se guardaron en ${saved} - abre ese archivo para recuperarlos.`,
        `このアプリのデータをフォルダーのデータに置き換えました。以前のデータは${saved}に保存されています：元に戻すにはそのファイルを開いてください。`,
      );
    }
    case 'kept':
      return context.t(
        'Your current data is kept.',
        'Vos données actuelles sont conservées.',
        'Deine aktuellen Daten bleiben erhalten.',
        'Tus datos actuales se conservan.',
        '現在のデータは保持されます。',
      );
    case 'failed':
      return context.t(
        'The folder’s data could not be put in - your current data is kept (the assistant’s log says why).',
        'Les données du dossier n’ont pas pu être mises en place - vos données actuelles sont conservées (le journal de l’assistant dit pourquoi).',
        'Die Daten des Ordners konnten nicht eingespielt werden - deine aktuellen Daten bleiben erhalten (das Protokoll des Assistenten nennt den Grund).',
        'Los datos de la carpeta no se pudieron incorporar - tus datos actuales se conservan (el registro del asistente indica por qué).',
        'フォルダーのデータを取り込めませんでした：現在のデータは保持されます（理由はアシスタントのログにあります）。',
      );
    default:
      return '';
  }
}

function importDoneText(context: Translate, n: number, hot: boolean): string {
  return n === 0
    ? context.t(
        'Nothing to import - the folder matches this app.',
        'Rien à importer - le dossier correspond à cette application.',
        'Nichts zu importieren - der Ordner stimmt mit dieser App überein.',
        'No hay nada que importar - la carpeta coincide con esta app.',
        'インポートするものはありません：フォルダーはこのアプリと一致しています。',
      )
    : n === 1
      ? hot
        ? context.t(
            'Imported 1 file change - applying it now (automatic apply is on).',
            '1 changement de fichier importé - application en cours (application automatique activée).',
            '1 Dateiänderung importiert - sie wird jetzt übernommen (automatisches Übernehmen ist an).',
            'Se importó 1 cambio de archivo; se aplica ahora (la aplicación automática está activada).',
            '1件のファイル変更をインポートしました。今から適用します（自動適用がオンです）。',
          )
        : context.t(
            'Imported 1 file change. Review it, then apply - nothing runs before that.',
            '1 changement de fichier importé. Examinez-le, puis appliquez - rien ne s’exécute avant.',
            '1 Dateiänderung importiert. Prüfe sie und übernimm sie dann - vorher läuft nichts.',
            'Se importó 1 cambio de archivo. Revísalo y luego aplícalo: nada se ejecuta antes.',
            '1件のファイル変更をインポートしました。確認してから適用してください。それまでは何も実行されません。',
          )
      : hot
        ? context.t(
            `Imported ${n} file changes - applying them now (automatic apply is on).`,
            `${n} changements de fichier importés - application en cours (application automatique activée).`,
            `${n} Dateiänderungen importiert - sie werden jetzt übernommen (automatisches Übernehmen ist an).`,
            `Se importaron ${n} cambios de archivo; se aplican ahora (la aplicación automática está activada).`,
            `${n}件のファイル変更をインポートしました。今から適用します（自動適用がオンです）。`,
          )
        : context.t(
            `Imported ${n} file changes. Review them, then apply - nothing runs before that.`,
            `${n} changements de fichier importés. Examinez-les, puis appliquez - rien ne s’exécute avant.`,
            `${n} Dateiänderungen importiert. Prüfe sie und übernimm sie dann - vorher läuft nichts.`,
            `Se importaron ${n} cambios de archivo. Revísalos y luego aplícalos: nada se ejecuta antes.`,
            `${n}件のファイル変更をインポートしました。確認してから適用してください。それまでは何も実行されません。`,
          );
}

/**
 * "1.4 MB" / "1,4 Mo" - the size of the data in the folder.
 */
export function dataSizeText(context: Translate, bytes: number): string {
  if (bytes < 1024 * 1024) {
    const kb = Math.max(1, Math.round(bytes / 1024));
    return context.t(`${kb} KB`, `${kb} Ko`, `${kb} KB`, `${kb} KB`, `${kb} KB`);
  }
  const mb = (bytes / (1024 * 1024)).toLocaleString(dateLocale(context.getCurrentLang()), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return context.t(`${mb} MB`, `${mb} Mo`, `${mb} MB`, `${mb} MB`, `${mb} MB`);
}

/**
 * The size guard's warning (the data over 10 MB in total, or a file over 50
 * MB): '' when there is none.
 */
export function dataSizeWarning(context: Translate, d: LinkedDataView | null | undefined): string {
  if (!d || d.verdict !== 'warn') return '';
  if (d.limit === 'total' && d.total !== null) {
    const total = dataSizeText(context, d.total);
    return context.t(
      `That is a lot of data for a repository: every data commit can add up to ${total} to its history, which keeps it for good, and Git hosts limit a repository's space.`,
      `C'est beaucoup de données pour un dépôt : chaque validation des données peut ajouter jusqu'à ${total} à son historique, qui le garde pour de bon, et les hébergeurs Git limitent l'espace d'un dépôt.`,
      `Das sind viele Daten für ein Repository: Jeder Daten-Commit kann bis zu ${total} zu seinem Verlauf hinzufügen, der sie dauerhaft behält, und Git-Hosts begrenzen den Speicherplatz eines Repositorys.`,
      `Son muchos datos para un repositorio: cada commit de datos puede añadir hasta ${total} a su historial, que los guarda para siempre, y los servicios de Git limitan el espacio de un repositorio.`,
      `リポジトリにとっては大量のデータです：データのコミットごとに履歴へ最大${total}が加わる可能性があり、履歴はそれを永久に保持します。また、Gitホストはリポジトリの容量を制限しています。`,
    );
  }
  if (!d.largest) return '';
  const size = dataSizeText(context, d.largest.bytes);
  return context.t(
    `The data file tweakable-data/${d.largest.file} is ${size}: Git hosts refuse a file over 100 MB.`,
    `Le fichier de données tweakable-data/${d.largest.file} fait ${size} : les hébergeurs Git refusent un fichier de plus de 100 Mo.`,
    `Die Datendatei tweakable-data/${d.largest.file} ist ${size} groß: Git-Hosts lehnen Dateien über 100 MB ab.`,
    `El archivo de datos tweakable-data/${d.largest.file} ocupa ${size}: los servicios de Git rechazan un archivo de más de 100 MB.`,
    `データファイルtweakable-data/${d.largest.file}は${size}です：Gitホストは100 MBを超えるファイルを拒否します。`,
  );
}

/**
 * The tables "Commit the data too" leaves out (the app's tweakable.json
 * dataDump.skipTables): '' when none.
 */
export function dataSkippedText(context: Translate, tables: string[] | null | undefined): string {
  if (!tables?.length) return '';
  const list = namesList(tables);
  return context.t(
    `Left out, as this app gets them back by itself (a restore brings them back empty): ${list.comma}.`,
    `Laissées de côté, car l’application les récupère elle-même (une restauration les ramène vides) : ${list.comma}.`,
    `Ausgelassen, da diese App sie selbst zurückholt (eine Wiederherstellung bringt sie leer zurück): ${list.comma}.`,
    `Se dejan fuera, ya que esta app los recupera por sí sola (una restauración los trae vacíos): ${list.comma}.`,
    `このアプリが自動的に作り直すため除外しました（復元すると空の状態で戻ります）：${list.ja}。`,
  );
}

/**
 * The size guard's refusal, said before the Commit (the data over 100 MB in
 * total, or a file over 100 MB): '' when there is none.
 */
export function dataSizeRefusal(context: Translate, d: LinkedDataView | null | undefined): string {
  if (!d || d.verdict !== 'refuse') return '';
  if (d.limit === 'total')
    return context.t(
      'That is over the 100 MB committed at once: the commit will be refused. Turn off “Commit the data too”, or keep less data in the app.',
      'C’est plus que les 100 Mo validés en une fois : la validation sera refusée. Désactivez « Valider aussi les données », ou gardez moins de données dans l’application.',
      'Das ist mehr als die 100 MB, die auf einmal committet werden können: Der Commit wird abgelehnt. Schalte „Auch die Daten committen“ aus oder behalte weniger Daten in der App.',
      'Eso supera los 100 MB en un solo commit: el commit será rechazado. Desactiva “Hacer commit también de los datos”, o guarda menos datos en la app.',
      '一度にコミットできる100 MBを超えています：コミットは拒否されます。「データもコミット」をオフにするか、アプリ内のデータを減らしてください。',
    );
  if (!d.largest) return '';
  const size = dataSizeText(context, d.largest.bytes);
  return context.t(
    `tweakable-data/${d.largest.file} is ${size}, over the 100 MB a Git host accepts per file: the commit will be refused.`,
    `tweakable-data/${d.largest.file} fait ${size}, plus que les 100 Mo qu’un hébergeur Git accepte par fichier : la validation sera refusée.`,
    `tweakable-data/${d.largest.file} ist ${size} groß, mehr als die 100 MB, die ein Git-Host pro Datei annimmt: Der Commit wird abgelehnt.`,
    `tweakable-data/${d.largest.file} ocupa ${size}, más de los 100 MB por archivo que acepta un servicio de Git: el commit será rechazado.`,
    `tweakable-data/${d.largest.file}は${size}で、Gitホストが1ファイルあたりに受け付ける100 MBを超えています：コミットは拒否されます。`,
  );
}

/**
 * Why "Open in terminal" (src/open-terminal.ts) could not open the user's
 * terminal in the linked folder.
 */
export function terminalFailText(
  context: Translate,
  r: Extract<OpenTerminalResult, { ok: false }>,
): string {
  if (r.reason === 'missing') {
    return context.t(
      'The folder can’t be found (moved, deleted, or on a drive that isn’t connected).',
      'Le dossier est introuvable (déplacé, supprimé, ou sur un disque non connecté).',
      'Der Ordner wurde nicht gefunden (verschoben, gelöscht oder auf einem nicht verbundenen Laufwerk).',
      'No se encuentra la carpeta (movida, eliminada o en una unidad que no está conectada).',
      'フォルダーが見つかりません（移動または削除されたか、接続されていないドライブ上にあります）。',
    );
  }
  if (r.reason === 'no-terminal') {
    return context.t(
      'No terminal was found on this computer - enter the command that opens yours in Settings > Version control > Terminal.',
      'Aucun terminal n’a été trouvé sur cet ordinateur - indiquez la commande qui ouvre le vôtre dans Paramètres > Gestion de versions > Terminal.',
      'Auf diesem Computer wurde kein Terminal gefunden - gib den Befehl, der deines öffnet, unter Einstellungen > Versionsverwaltung > Terminal ein.',
      'No se encontró ninguna terminal en este equipo - escribe el comando que abre la tuya en Ajustes > Control de versiones > Terminal.',
      'このコンピューターでターミナルが見つかりませんでした。「設定 > バージョン管理 > ターミナル」で、使うターミナルを開くコマンドを入力してください。',
    );
  }
  if (r.reason === 'invalid') {
    return context.t(
      'The terminal command (Settings > Version control > Terminal) has a quote that isn’t closed.',
      'La commande du terminal (Paramètres > Gestion de versions > Terminal) contient un guillemet non fermé.',
      'Der Terminal-Befehl (Einstellungen > Versionsverwaltung > Terminal) enthält ein nicht geschlossenes Anführungszeichen.',
      'El comando de la terminal (Ajustes > Control de versiones > Terminal) tiene una comilla sin cerrar.',
      'ターミナルコマンド（設定 > バージョン管理 > ターミナル）に閉じられていない引用符があります。',
    );
  }
  if (r.reason === 'not-found') {
    return context.t(
      `“${r.program}” was not found on this computer - check the terminal command in Settings > Version control > Terminal.`,
      `« ${r.program} » est introuvable sur cet ordinateur - vérifiez la commande du terminal dans Paramètres > Gestion de versions > Terminal.`,
      `„${r.program}“ wurde auf diesem Computer nicht gefunden - prüfe den Terminal-Befehl unter Einstellungen > Versionsverwaltung > Terminal.`,
      `No se encontró “${r.program}” en este equipo - comprueba el comando de la terminal en Ajustes > Control de versiones > Terminal.`,
      `「${r.program}」がこのコンピューターに見つかりません：「設定 > バージョン管理 > ターミナル」でターミナルコマンドを確認してください。`,
    );
  }
  return context.t(
    `${r.name} could not be started: ${r.error}`,
    `${r.name} n’a pas pu être lancé : ${r.error}`,
    `${r.name} konnte nicht gestartet werden: ${r.error}`,
    `No se pudo iniciar ${r.name}: ${r.error}`,
    `${r.name}を起動できませんでした：${r.error}`,
  );
}
