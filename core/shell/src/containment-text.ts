// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// containment-text.ts - Settings > Containment's wording: the agent's
// confinement levels' names and why a folder can't be shared. Pure (the panel's
// Context comes in), so it is unit-tested.
//==============================================================================

import type {
  ContainmentLevelId,
  EgressInfo,
  EnforcementInfo,
  SharedFolderProblem,
} from '../../src/shell-bridge';
import type { Translate } from './context.svelte';

export function levelTitle(context: Translate, id: ContainmentLevelId): string {
  if (id === 'confined') return context.t('Confined', 'Confiné');
  if (id === 'extended') return context.t('Extended', 'Étendu');
  return context.t('Unconfined', 'Non confiné');
}

export function levelShort(context: Translate, id: ContainmentLevelId): string {
  if (id === 'confined')
    return context.t('this app folder only', 'ce dossier d’application seulement');
  if (id === 'extended') {
    return context.t(
      'app folder + read-only folders you share',
      'dossier d’application + dossiers partagés en lecture seule',
    );
  }
  return context.t('full machine access', 'accès complet à la machine');
}

/**
 * The "Now enforced" status line: what the cage does on this machine, in the
 * assistant language.
 */
export function enforcementText(context: Translate, e: EnforcementInfo): string {
  const m = e.mechanism;
  if (e.state === 'unconfined') {
    return context.t(
      'No sandbox - the assistant would have full access to this machine.',
      'Aucun bac à sable - l’assistant aurait un accès complet à cette machine.',
    );
  }
  if (e.state === 'files-only') {
    const abi = e.abi ?? '?';
    const net = e.netAbi ?? '?';
    return context.t(
      `${m} confines files on this kernel but cannot confine network (needs ABI ${net} / Linux 6.7+; this kernel is ABI ${abi}). See Network below for how the assistant’s Run tool reaches the network here.`,
      `${m} confine les fichiers sur ce noyau mais ne peut pas confiner le réseau (il faut l’ABI ${net} / Linux 6.7+ ; ce noyau est en ABI ${abi}). Voir Réseau ci-dessous pour savoir comment l’outil Run de l’assistant accède au réseau ici.`,
    );
  }
  if (e.state === 'ok') {
    return context.t(
      `The ${m} cage is available on this machine. It confines the assistant’s Run tool, the terminal agents and the app copies the assistant runs.`,
      `La cage ${m} est disponible sur cette machine. Elle confine l’outil Run de l’assistant, les agents du terminal et les copies de l’application que l’assistant lance.`,
    );
  }
  return context.t(
    `Cage not available - ${cageProblemText(context, e)} The assistant’s edit tools run path-gated in-process, so nothing runs unconfined.`,
    `Cage non disponible - ${cageProblemText(context, e)} Les outils de modification de l’assistant restent limités aux chemins autorisés, donc rien ne s’exécute sans confinement.`,
  );
}

/**
 * The line after the egress proxy's status (Settings > Containment > Network).
 */
export function egressNote(context: Translate, e: EgressInfo): string {
  if (!e.running) {
    return context.t('The egress proxy is not running.', 'Le proxy de sortie ne fonctionne pas.');
  }
  return e.unconfined
    ? context.t(
        'Unconfined: the sandboxed tools do not go through it - they have full network access.',
        'Non confiné : les outils confinés ne passent pas par lui - ils ont un accès complet au réseau.',
      )
    : context.t(
        'It is the only way to the web for the assistant’s sandboxed tools.',
        'C’est le seul accès au web des outils confinés de l’assistant.',
      );
}

/**
 * Why there is no cage on this machine (the 'unavailable' status).
 */
function cageProblemText(context: Translate, e: EnforcementInfo): string {
  switch (e.problem) {
    case 'no-cage-os':
      return context.t(
        'there is no cage for this operating system.',
        'il n’y a pas de cage pour ce système d’exploitation.',
      );
    case 'no-prebuilt-arch':
      return context.t(
        'there is no sandbox helper for this processor architecture.',
        'il n’y a pas d’outil de bac à sable pour cette architecture de processeur.',
      );
    case 'helper-not-built':
      return context.t(
        `the ${e.mechanism} helper is missing from this installation.`,
        `l’outil ${e.mechanism} est absent de cette installation.`,
      );
    case 'kernel-unsupported':
      return context.t(
        'Landlock is not available in this kernel.',
        'Landlock n’est pas disponible dans ce noyau.',
      );
    case 'sandbox-exec-missing':
      return context.t(
        'macOS sandbox-exec is missing.',
        'l’outil sandbox-exec de macOS est absent.',
      );
    case 'appcontainer-failed':
      return context.t(
        'AppContainer could not be created on this system.',
        'AppContainer n’a pas pu être créé sur ce système.',
      );
    default:
      return '';
  }
}

/**
 * Why a folder can't be shared (Extended's read-only shared folders), in the
 * assistant language.
 */
export function folderProblemText(context: Translate, pr: SharedFolderProblem): string {
  if (pr.reason === 'missing') {
    return context.t(
      'This folder can’t be found right now (moved, deleted, or on a drive that isn’t connected) - it is skipped until it is back.',
      'Ce dossier est introuvable pour le moment (déplacé, supprimé, ou sur un disque non connecté) - il est ignoré jusqu’à son retour.',
    );
  }
  if (pr.reason === 'not-absolute') {
    return context.t('Choose a full folder path.', 'Choisissez un chemin de dossier complet.');
  }
  if (pr.reason === 'data-dump') {
    return context.t(
      'This folder holds a copy of an app’s data (a tweakable-data folder, written by “Commit the data too”). It can’t be shared: the assistant has no access to your data, and could read it there - choose another folder.',
      'Ce dossier contient une copie des données d’une application (un dossier tweakable-data, écrit par « Valider aussi les données »). Il ne peut pas être partagé : l’assistant n’a pas accès à vos données, et pourrait les y lire - choisissez un autre dossier.',
    );
  }
  if (pr.reason === 'whole-drive') {
    return context.t(
      'A whole drive can’t be shared - choose a specific folder.',
      'Un disque entier ne peut pas être partagé - choisissez un dossier précis.',
    );
  }
  if (pr.reason === 'same') {
    return pr.what === 'private-data'
      ? context.t(
          'This is Tweakable’s private data folder, which can’t be shared - choose another folder.',
          'Ce dossier est celui des données privées de Tweakable, qui ne peut pas être partagé - choisissez un autre dossier.',
        )
      : pr.what === 'installed-apps'
        ? context.t(
            'This is the folder of your installed apps, which can’t be shared - choose another folder.',
            'Ce dossier est celui de vos applications installées, qui ne peut pas être partagé - choisissez un autre dossier.',
          )
        : pr.what === 'linked-folder'
          ? context.t(
              'This is an app’s version control folder (Settings > Version control). It can’t be shared: the assistant could read your version control credentials there.',
              'Ce dossier est le dossier de gestion de versions d’une application (Paramètres > Gestion de versions). Il ne peut pas être partagé : l’assistant pourrait y lire vos identifiants de gestion de versions.',
            )
          : context.t(
              'This is this app’s own folder - the assistant already works in it. Choose another folder.',
              'Ce dossier est celui de cette application - l’assistant y travaille déjà. Choisissez un autre dossier.',
            );
  }
  const what =
    pr.what === 'private-data'
      ? context.t('Tweakable’s private data', 'les données privées de Tweakable')
      : pr.what === 'installed-apps'
        ? context.t('your installed apps', 'vos applications installées')
        : pr.what === 'linked-folder'
          ? context.t(
              'an app’s version control folder',
              'le dossier de gestion de versions d’une application',
            )
          : context.t('this app', 'cette application');
  return pr.reason === 'inside'
    ? context.t(
        `This folder is inside ${what}, which can’t be shared - choose another folder.`,
        `Ce dossier se trouve dans ${what}, qui ne peut pas être partagé - choisissez un autre dossier.`,
      )
    : context.t(
        `This folder contains ${what}, which can’t be shared - choose a more specific folder.`,
        `Ce dossier contient ${what}, qui ne peut pas être partagé - choisissez un dossier plus précis.`,
      );
}
