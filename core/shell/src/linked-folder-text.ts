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
import type { Translate } from './context.svelte';

export function linkProblemText(context: Translate, pr: LinkedFolderProblem): string {
  if (pr.reason === 'missing') {
    return context.t(
      'This folder can’t be found (moved, deleted, or on a drive that isn’t connected).',
      'Ce dossier est introuvable (déplacé, supprimé, ou sur un disque non connecté).',
    );
  }
  if (pr.reason === 'not-writable') {
    return context.t(
      'Tweakable can’t write in this folder - choose a folder you can write to.',
      'Tweakable ne peut pas écrire dans ce dossier - choisissez un dossier où vous pouvez écrire.',
    );
  }
  if (pr.reason === 'not-absolute') {
    return context.t('Choose a full folder path.', 'Choisissez un chemin de dossier complet.');
  }
  if (pr.reason === 'whole-drive') {
    return context.t(
      'A whole drive can’t be linked - choose a specific folder.',
      'Un disque entier ne peut pas être lié - choisissez un dossier précis.',
    );
  }
  const what =
    pr.what === 'private-data'
      ? context.t('Tweakable’s private data', 'les données privées de Tweakable')
      : pr.what === 'installed-apps'
        ? context.t('your installed apps', 'vos applications installées')
        : pr.what === 'this-app'
          ? context.t('this app’s own folder', 'le dossier de cette application')
          : pr.what === 'core-install'
            ? context.t('the Tweakable Kit itself', 'le Kit Tweakable lui-même')
            : pr.what === 'shared-folder'
              ? context.t(
                  'a folder shared with an assistant (Containment > Extended)',
                  'un dossier partagé avec un assistant (Confinement > Étendu)',
                )
              : context.t(
                  'the folder linked to another app',
                  'le dossier lié à une autre application',
                );
  if (pr.reason === 'same') {
    return context.t(
      `This is ${what}, which can’t be linked - choose another folder.`,
      `Ce dossier est ${what}, qui ne peut pas être lié - choisissez un autre dossier.`,
    );
  }
  return pr.reason === 'inside'
    ? context.t(
        `This folder is inside ${what}, which can’t be linked - choose another folder.`,
        `Ce dossier se trouve dans ${what}, qui ne peut pas être lié - choisissez un autre dossier.`,
      )
    : context.t(
        `This folder contains ${what}, which can’t be linked - choose a more specific folder.`,
        `Ce dossier contient ${what}, qui ne peut pas être lié - choisissez un dossier plus précis.`,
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
      );
    case 'busy':
      return context.t(
        'The assistant or an apply is still running - try again when it is done.',
        'L’assistant ou une application de changements est en cours - réessayez quand c’est terminé.',
      );
    case 'blocked':
      return context.t(
        'This app’s approved version is unavailable (see the launch error), so nothing can be imported.',
        'La version approuvée de cette application est indisponible (voir l’erreur au lancement), rien ne peut être importé.',
      );
    case 'not-an-app':
      return context.t(
        'This folder holds no app (no tweakable.json at its top) - nothing was imported.',
        'Ce dossier ne contient pas d’application (pas de tweakable.json à sa racine) - rien n’a été importé.',
      );
    case 'too-many-files':
      return context.t(
        'This folder holds far too many files to be this app’s source - nothing was imported. Is the right folder linked?',
        'Ce dossier contient beaucoup trop de fichiers pour être le code de cette application - rien n’a été importé. Est-ce le bon dossier ?',
      );
    case 'other-app':
      return context.t(
        `This folder holds another app (${r.otherApp?.name ?? r.otherApp?.slug ?? '?'}), not this one - nothing was imported. Link a folder of this app, or an empty one.`,
        `Ce dossier contient une autre application (${r.otherApp?.name ?? r.otherApp?.slug ?? '?'}), pas celle-ci - rien n’a été importé. Liez un dossier de cette application, ou un dossier vide.`,
      );
    case 'vcs-busy':
      return context.t(
        `A ${r.operation ?? 'merge'} is in progress in the folder - finish or abort it with your Git tool, then import.`,
        `Une opération Git (${r.operation ?? 'merge'}) est en cours dans le dossier - terminez-la ou annulez-la avec votre outil Git, puis importez.`,
      );
    case 'conflict-markers':
      return context.t(
        `Some files in the folder still hold merge conflict markers (<<<<<<<, >>>>>>>): ${(r.files ?? []).slice(0, 5).join(', ')}${(r.files?.length ?? 0) > 5 ? ', ...' : ''}. Resolve them with your version control tool, then import.`,
        `Des fichiers du dossier contiennent encore des marqueurs de conflit de fusion (<<<<<<<, >>>>>>>) : ${(r.files ?? []).slice(0, 5).join(', ')}${(r.files?.length ?? 0) > 5 ? ', ...' : ''}. Résolvez-les avec votre outil de gestion de versions, puis importez.`,
      );
    case 'refused':
      return r.problem
        ? linkProblemText(context, r.problem)
        : context.t('This folder can’t be used.', 'Ce dossier ne peut pas être utilisé.');
    case 'not-linked':
      return context.t('No folder is linked.', 'Aucun dossier n’est lié.');
    case 'data-error':
      return context.t(
        `The folder’s data can’t be restored, so nothing was imported: ${r.error ?? ''} Choose “Keep my current data” to import the code alone.`,
        `Les données du dossier ne peuvent pas être restaurées, donc rien n’a été importé : ${r.error ?? ''} Choisissez « Garder mes données actuelles » pour importer le code seul.`,
      );
    default:
      return context.t(
        `The import failed: ${r.error || 'unknown error'}`,
        `L’importation a échoué : ${r.error || 'erreur inconnue'}`,
      );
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
  const data =
    r.data === 'staged'
      ? context.t(
          'The folder’s data goes in when you apply them - your current data is first saved as an export file.',
          'Les données du dossier sont mises en place quand vous les appliquez - vos données actuelles sont d’abord enregistrées dans un fichier d’export.',
        )
      : r.data === 'replaced'
        ? context.t(
            `This app’s data was replaced with the folder’s. Your previous data is saved in ${r.safetyExport ?? 'an export file'} - open that file to get it back.`,
            `Les données de cette application ont été remplacées par celles du dossier. Vos données précédentes sont enregistrées dans ${r.safetyExport ?? 'un fichier d’export'} - ouvrez ce fichier pour les récupérer.`,
          )
        : r.data === 'kept'
          ? context.t('Your current data is kept.', 'Vos données actuelles sont conservées.')
          : r.data === 'failed'
            ? context.t(
                'The folder’s data could not be put in - your current data is kept (the assistant’s log says why).',
                'Les données du dossier n’ont pas pu être mises en place - vos données actuelles sont conservées (le journal de l’assistant dit pourquoi).',
              )
            : '';
  return [files, data].filter(Boolean).join(' ');
}

function importDoneText(context: Translate, n: number, hot: boolean): string {
  return n === 0
    ? context.t(
        'Nothing to import - the folder matches this app.',
        'Rien à importer - le dossier correspond à cette application.',
      )
    : hot
      ? context.t(
          `Imported ${n} file change(s) - applying them now (automatic apply is on).`,
          `${n} changement(s) de fichier importé(s) - application en cours (application automatique activée).`,
        )
      : context.t(
          `Imported ${n} file change(s). Review them, then apply - nothing runs before that.`,
          `${n} changement(s) de fichier importé(s). Examinez-les, puis appliquez - rien ne s’exécute avant.`,
        );
}

/**
 * "1.4 MB" / "1,4 Mo" - the size of the data in the folder.
 */
export function dataSizeText(context: Translate, bytes: number): string {
  if (bytes < 1024 * 1024) {
    const kb = Math.max(1, Math.round(bytes / 1024));
    return context.t(`${kb} KB`, `${kb} Ko`);
  }
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  return context.t(`${mb} MB`, `${mb.replace('.', ',')} Mo`);
}

/**
 * The size guard's warning (the data over 10 MB in total, or a file over 50
 * MB): '' when there is none.
 */
export function dataSizeWarning(context: Translate, d: LinkedDataView | null | undefined): string {
  if (!d || d.verdict !== 'warn') return '';
  if (d.limit === 'total' && d.total !== null)
    return context.t(
      `That is a lot of data for a repository: every data commit can add up to ${dataSizeText(context, d.total)} to its history, which keeps it for good, and Git hosts limit a repository's space.`,
      `C'est beaucoup de données pour un dépôt : chaque validation des données peut ajouter jusqu'à ${dataSizeText(context, d.total)} à son historique, qui le garde pour de bon, et les hébergeurs Git limitent l'espace d'un dépôt.`,
    );
  if (!d.largest) return '';
  return context.t(
    `The data file tweakable-data/${d.largest.file} is ${dataSizeText(context, d.largest.bytes)}: Git hosts refuse a file over 100 MB.`,
    `Le fichier de données tweakable-data/${d.largest.file} fait ${dataSizeText(context, d.largest.bytes)} : les hébergeurs Git refusent un fichier de plus de 100 Mo.`,
  );
}

/**
 * The tables "Commit the data too" leaves out (the app's tweakable.json
 * dataDump.skipTables): '' when none.
 */
export function dataSkippedText(context: Translate, tables: string[] | null | undefined): string {
  if (!tables?.length) return '';
  const list = tables.join(', ');
  return context.t(
    `Left out, as this app gets them back by itself (a restore brings them back empty): ${list}.`,
    `Laissées de côté, car l’application les récupère elle-même (une restauration les ramène vides) : ${list}.`,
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
    );
  if (!d.largest) return '';
  return context.t(
    `tweakable-data/${d.largest.file} is ${dataSizeText(context, d.largest.bytes)}, over the 100 MB a Git host accepts per file: the commit will be refused.`,
    `tweakable-data/${d.largest.file} fait ${dataSizeText(context, d.largest.bytes)}, plus que les 100 Mo qu’un hébergeur Git accepte par fichier : la validation sera refusée.`,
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
    );
  }
  if (r.reason === 'no-terminal') {
    return context.t(
      'No terminal was found on this computer - enter the command that opens yours in Settings > Version control > Terminal.',
      'Aucun terminal n’a été trouvé sur cet ordinateur - indiquez la commande qui ouvre le vôtre dans Paramètres > Gestion de versions > Terminal.',
    );
  }
  if (r.reason === 'invalid') {
    return context.t(
      'The terminal command (Settings > Version control > Terminal) has a quote that isn’t closed.',
      'La commande du terminal (Paramètres > Gestion de versions > Terminal) contient un guillemet non fermé.',
    );
  }
  if (r.reason === 'not-found') {
    return context.t(
      `“${r.program}” was not found on this computer - check the terminal command in Settings > Version control > Terminal.`,
      `« ${r.program} » est introuvable sur cet ordinateur - vérifiez la commande du terminal dans Paramètres > Gestion de versions > Terminal.`,
    );
  }
  return context.t(
    `${r.name} could not be started: ${r.error}`,
    `${r.name} n’a pas pu être lancé : ${r.error}`,
  );
}
