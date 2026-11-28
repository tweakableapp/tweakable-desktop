// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant-requests.ts - the requests the panel hands the assistant on the
// user's behalf: fix the type-check / lint problems, fix the build that made an
// Apply fail, "Clean up the code", fix the failing unit tests, "Undo just
// this" change, and finish combining a new official version with the user's
// changes. Each gives the message text and the short title naming the
// change it leads to (the history entry of a Claude Code terminal hand-off).
// Pure (the panel's Context comes in), so it is unit-tested.
//==============================================================================

import type { HistoryVersion, OfficialUpdateBrief } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import { versionLabel } from './history-text';

export type AssistantRequest = { text: string; title: string };

/**
 * A check / test result the core ran for the assistant (window.shell.checkApp /
 * testApp).
 */
export type RunResult = { ran: boolean; ok: boolean; output: string };

/**
 * The captured output as a fenced block between paragraphs.
 */
const fenced = (output: string): string => '\n\n```\n' + output.trim() + '\n```\n\n';

/**
 * The type-check / lint found problems (the check pill, or Automatic mode's
 * auto-fix).
 */
export function typeCheckFixRequest(context: Translate, output: string): AssistantRequest {
  const errors = fenced(output);
  return {
    text: context.t(
      'The type-check / lint found these problems - please fix them:' +
        errors +
        'Fix only these problems; keep the changes minimal and do not change the app version.',
      'La vérification de types / le lint a trouvé ces problèmes - merci de les corriger :' +
        errors +
        'Corrige uniquement ces problèmes ; garde les changements minimaux et ne change pas la version de l’application.',
    ),
    title: context.t('Fix type-check problems', 'Corriger les problèmes de vérification'),
  };
}

/**
 * An Apply failed to build: hand the build output back so the assistant repairs
 * the code.
 */
export function applyFixRequest(context: Translate, detail: string): AssistantRequest {
  return {
    text: context.t(
      "The change you just made couldn't be applied - the app failed to build, so it's still " +
        'running the previous version. Please find and fix what broke the build, then tell me when ' +
        "it's ready to apply again.\n\nThe build failed with:\n\n" +
        detail,
      "Le changement que tu viens de faire n'a pas pu être appliqué - l'application n'a pas pu se compiler, " +
        'elle utilise donc toujours la version précédente. Trouve et corrige ce qui casse la ' +
        "compilation, puis dis-moi quand c'est prêt à appliquer.\n\nÉchec de la compilation :\n\n" +
        detail,
    ),
    title: context.t('Fix the build error', 'Corriger l’erreur de compilation'),
  };
}

/**
 * "Clean up the code": the tidy pass, with what the type-check + lint the core
 * ran reported (null = the check could not run: a plain tidy pass; a check that
 * did not run or gave no output adds nothing either).
 */
export function cleanupRequest(context: Translate, check: RunResult | null): AssistantRequest {
  let checkBlock_en = '';
  let checkBlock_fr = '';
  if (check?.ran && !check.ok && check.output.trim()) {
    const errors = fenced(check.output);
    checkBlock_en =
      'I ran the type-check and lint for you; here is what they reported - fix these:' + errors;
    checkBlock_fr =
      'J’ai lancé la vérification de types et le lint pour toi ; voici ce qu’ils ont signalé - ' +
      'corrige ceci :' +
      errors;
  } else if (check?.ran && check.ok) {
    checkBlock_en =
      'I ran the type-check and lint for you and they passed - no type or lint errors to fix.\n\n';
    checkBlock_fr =
      'J’ai lancé la vérification de types et le lint pour toi et ils passent - aucune erreur de ' +
      'type ou de lint à corriger.\n\n';
  }
  return {
    text: context.t(
      "Please tidy up this app's code without changing what it does.\n\n" +
        checkBlock_en +
        'Then remove code you are confident is dead and unreachable - but only FLAG (do not delete) ' +
        'anything that looks like exported API or unfinished scaffolding the app might still need, and ' +
        'read a file to confirm a symbol is truly unused before deleting it.\n\n' +
        'You do NOT need to run `npm run check` or `npm run lint` yourself - they were already run for ' +
        'you (your sandbox cannot run them). Do NOT change the app version. Keep every change minimal ' +
        'and behavior-preserving, and give me a short summary of what you changed when you are done.',
      "Merci de nettoyer le code de cette application sans changer ce qu'elle fait.\n\n" +
        checkBlock_fr +
        'Ensuite, supprime le code dont tu es certain qu’il est mort et inatteignable - mais contente-toi ' +
        'de SIGNALER (sans supprimer) tout ce qui ressemble à une API exportée ou à une ébauche inachevée ' +
        'dont l’application pourrait encore avoir besoin, et lis le fichier pour confirmer qu’un symbole est ' +
        'vraiment inutilisé avant de le supprimer.\n\n' +
        'Tu n’as PAS besoin de lancer `npm run check` ou `npm run lint` toi-même - ils ont déjà été lancés ' +
        'pour toi (ton bac à sable ne peut pas les exécuter). Ne change PAS la version de l’application. Garde ' +
        'chaque changement minimal et sans effet sur le comportement, et donne-moi un bref résumé de ce ' +
        'que tu as changé une fois terminé.',
    ),
    title: context.t('Clean up the code', 'Nettoyer le code'),
  };
}

/**
 * "Run tests" found failures: hand the `npm test` output over to fix.
 */
export function failingTestsRequest(context: Translate, output: string): AssistantRequest {
  const errors = fenced(output);
  return {
    text: context.t(
      "I ran this app's unit tests (`npm test`) for you and some FAILED - here is the output:" +
        errors +
        'Please look at the failures and fix them: usually the app code is wrong, but if a test is ' +
        'genuinely out of date for an intended change, update the test instead. You do NOT run ' +
        '`npm test` yourself (your sandbox cannot) - it was run for you. Do NOT change the app ' +
        'version. Keep changes minimal, and give me a short summary when you are done.',
      'J’ai lancé les tests unitaires de cette application (`npm test`) pour toi et certains ont ÉCHOUÉ - ' +
        'voici la sortie :' +
        errors +
        'Regarde les échecs et corrige-les : en général c’est le code de l’application qui est en cause, mais ' +
        'si un test est réellement dépassé pour un changement voulu, mets plutôt le test à jour. Tu ne ' +
        'lances PAS `npm test` toi-même (ton bac à sable ne peut pas) - il a été lancé pour toi. Ne ' +
        'change PAS la version de l’application. Garde les changements minimaux, et donne-moi un bref résumé ' +
        'une fois terminé.',
    ),
    title: context.t('Fix the failing tests', 'Corriger les tests en échec'),
  };
}

/**
 * "Undo just this change" (Settings > Changes history): reverse only that one
 * change, keep everything since.
 */
export function undoJustThisRequest(
  context: Translate,
  entry: Pick<HistoryVersion, 'name' | 'base' | 'title'>,
): AssistantRequest {
  const label = versionLabel(context, entry);
  return {
    text: context.t(
      `Please undo just this one change - "${label}" - and keep every change I've made since then.`,
      `Peux-tu annuler uniquement ce changement - "${label}" - en gardant tous les changements faits depuis ?`,
    ),
    title: context.t('Undo: ', 'Annulation : ') + label,
  };
}

/**
 * What the Assistant finds in each conflicted file, and what to do with it
 * (official-update.ts placeForAssistant), one line per file.
 */
function conflictLine(context: Translate, c: OfficialUpdateBrief['conflicts'][number]): string {
  const p = '`' + c.path + '`';
  switch (c.kind) {
    case 'text':
      return context.t(
        `${p}: we both changed the same lines - the file holds conflict markers (<<<<<<< yours, ||||||| original, =======, >>>>>>> new version) around each such block.`,
        `${p} : nous avons changé les mêmes lignes - le fichier contient des marqueurs de conflit (<<<<<<< yours, ||||||| original, =======, >>>>>>> new version) autour de chacun de ces blocs.`,
      );
    case 'deleted-by-you':
      return context.t(
        `${p}: I had deleted this file and the new version changed it - the new version's file is back; delete it again unless the rest of the new version needs it.`,
        `${p} : j'avais supprimé ce fichier et la nouvelle version l'a modifié - le fichier de la nouvelle version est revenu ; supprime-le à nouveau, sauf si le reste de la nouvelle version en a besoin.`,
      );
    case 'deleted-by-update':
      return context.t(
        `${p}: the new version deleted this file, which I had changed - my version is still there; remove it if the new version replaced it, else make it work with the new version.`,
        `${p} : la nouvelle version a supprimé ce fichier, que j'avais modifié - ma version est toujours là ; supprime-le si la nouvelle version l'a remplacé, sinon fais-le fonctionner avec la nouvelle version.`,
      );
    case 'binary':
      return context.t(
        `${p}: a binary file (an image, a font...) we both changed - my version is kept.`,
        `${p} : un fichier binaire (une image, une police...) que nous avons tous les deux changé - ma version est gardée.`,
      );
    case 'lockfile':
      return context.t(
        `${p}: my packages differ from the new version's - once package.json holds both, run npm install so this lockfile matches it.`,
        `${p} : mes paquets diffèrent de ceux de la nouvelle version - une fois que package.json contient les deux, lance npm install pour que ce fichier de verrouillage lui corresponde.`,
      );
  }
}

/**
 * The most files named for one change in the brief: past it, "and N more".
 */
const CHANGE_FILES_SHOWN = 12;

/**
 * One of the user's changes in the brief: its title, then the files it
 * touched.
 */
function changeLine(context: Translate, c: OfficialUpdateBrief['changes'][number]): string {
  if (!c.files.length) return c.title;
  const shown = c.files.slice(0, CHANGE_FILES_SHOWN).map((f) => '`' + f + '`');
  const more = c.files.length - shown.length;
  const list =
    shown.join(', ') + (more > 0 ? context.t(` and ${more} more`, ` et ${more} autres`) : '');
  return `${c.title} (${context.t('files: ', 'fichiers : ')}${list})`;
}

/**
 * A new official version of the app could not be combined with the user's
 * changes on its own: the Assistant finishes it (Banners.svelte, "Let the
 * Assistant combine them"). Everything else is already combined in the files.
 */
export function officialUpdateRequest(
  context: Translate,
  brief: OfficialUpdateBrief,
): AssistantRequest {
  const v = brief.version ?? '?';
  const files = brief.conflicts.map((c) => `- ${conflictLine(context, c)}`).join('\n');
  const changes = brief.changes.length
    ? context.t(
        'The changes I made to the app, newest first, with the files each one touched:\n',
        "Les changements que j'ai faits à l'application, du plus récent au plus ancien, avec les fichiers que chacun a touchés :\n",
      ) +
      brief.changes.map((c) => `- ${changeLine(context, c)}`).join('\n') +
      '\n\n'
    : '';

  // A dropped change goes with all its parts, also those combined cleanly.
  const parts = brief.changes.length
    ? context.t(
        ' A change of mine that you drop goes with all its parts: also undo it in the other files it touched (listed with it above), even where they combined on their own, so that nothing still depends on it - and tell me in which files you undid it.',
        " Un de mes changements que tu abandonnes part avec toutes ses parties : annule-le aussi dans les autres fichiers qu'il a touchés (listés avec lui ci-dessus), même là où ils se sont combinés tout seuls, pour que plus rien n'en dépende - et dis-moi dans quels fichiers tu l'as annulé.",
      )
    : '';
  return {
    text: context.t(
      `A new official version of this app (${v}) is being combined with the changes I made to it. Most files are already combined; these ones are not:\n\n` +
        files +
        '\n\n' +
        changes +
        "Finish combining them: keep BOTH the new version's changes and mine, and remove every conflict marker. When the two truly cannot both be kept, keep the new version's and tell me which of my changes I need to ask for again." +
        parts +
        ' Do not change the app version. Give me a short summary when you are done.',
      `Une nouvelle version officielle de cette application (${v}) est en train d'être combinée avec les changements que j'y ai faits. La plupart des fichiers sont déjà combinés ; ceux-ci ne le sont pas :\n\n` +
        files +
        '\n\n' +
        changes +
        'Termine de les combiner : garde À LA FOIS les changements de la nouvelle version et les miens, et retire tous les marqueurs de conflit. Quand les deux ne peuvent vraiment pas être gardés, garde ceux de la nouvelle version et dis-moi lesquels de mes changements je dois redemander.' +
        parts +
        " Ne change pas la version de l'application. Donne-moi un bref résumé une fois terminé.",
    ),
    title: context.t(
      `Update to version ${v} (your changes kept)`,
      `Mise à jour vers la version ${v} (vos modifications gardées)`,
    ),
  };
}
