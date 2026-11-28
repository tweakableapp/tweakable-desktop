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
      );
    case 'binary':
      return context.t(
        'You and the new version both changed this file (an image, a font...).',
        'Vous et la nouvelle version avez tous les deux changé ce fichier (une image, une police...).',
      );
    case 'deleted-by-you':
      return context.t(
        'You deleted this file; the new version changed it.',
        'Vous avez supprimé ce fichier ; la nouvelle version l’a modifié.',
      );
    case 'deleted-by-update':
      return context.t(
        'You changed this file; the new version deleted it.',
        'Vous avez modifié ce fichier ; la nouvelle version l’a supprimé.',
      );
    case 'lockfile':
      return context.t(
        "Your packages differ from the new version's. The package list (package.json) follows this choice.",
        'Vos paquets diffèrent de ceux de la nouvelle version. La liste des paquets (package.json) suit ce choix.',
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
        ? context.t('Keep it deleted', 'Le garder supprimé')
        : context.t('Keep mine', 'Garder le mien'),
    new:
      kind === 'deleted-by-update'
        ? context.t('Delete it, like the new version', 'Le supprimer, comme la nouvelle version')
        : context.t('Take the new version', 'Prendre la nouvelle version'),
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
      );
    case 'busy':
      return context.t(
        'Wait until the assistant has finished, then try again.',
        'Attendez que l’assistant ait terminé, puis réessayez.',
      );
    case 'stale':
      return context.t(
        "The app changed since: open the new version's file again to update.",
        'L’application a changé depuis : ouvrez à nouveau le fichier de la nouvelle version pour la mettre à jour.',
      );
    default:
      return context.t('The update failed: ', 'La mise à jour a échoué : ') + (res.error ?? '');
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
    );
  }
  if (n === 1) {
    return context.t(
      `Based on the official version ${v}, with 1 change of your own.`,
      `Basée sur la version officielle ${v}, avec 1 modification de votre part.`,
    );
  }
  return context.t(
    `Based on the official version ${v}, with ${n} changes of your own.`,
    `Basée sur la version officielle ${v}, avec ${n} modifications de votre part.`,
  );
}
