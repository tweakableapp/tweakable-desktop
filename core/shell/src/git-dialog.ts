// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// git-dialog.ts - what the Git dialog (GitDialog.svelte) decides and says, as
// pure functions of its state: what the folder's repository needs, the steps
// left in their fixed order, the strip of the three copies, and every result /
// error line. The panel's Context comes in, so all of it is unit-tested.
//
// The Git dialog: the optional built-in extra for a linked folder that is a Git
// repository. A strip on top shows where the three copies stand (this app, the
// linked folder, the remote); ONE "Next step" card below does the next thing to
// do, always in the same order (blockers, update the folder, Pull, Import,
// Commit, Push), then the dialog refreshes and shows the following step - it
// stays open until the user closes it.
// Pull, commit and push run the user's OWN git (their sign-in, hooks,
// identity), never forced; their own tool keeps working alongside.
//==============================================================================

import type { LinkedGitInfo, LinkedGitResult, LinkedGitView } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import { dataUsable } from './linked-folder-text';

/**
 * Where the dialog was opened: its last result goes back there on close (the
 * chat link, the terminal-mode toolbar button, or the Git button in Settings >
 * Version control).
 */
export type GitOrigin = 'settings' | 'chat' | 'bar';

export type GitDialogMode = 'commit' | 'commit-push' | 'push' | 'pull';

export type GitStep =
  | 'not-linked'
  | 'missing'
  | 'export-error'
  | 'no-repo'
  | 'in-progress'
  | 'detached'
  | 'exporting'
  | 'conflict'
  | 'update'
  | 'pull'
  | 'review'
  | 'import'
  | 'commit'
  | 'push';

export type GitDlg = {
  view: LinkedGitView | null;
  message: string;
  /**
   * the drafted message last shown: a refresh replaces the message only while
   * it is untouched
   */
  draft: string;
  name: string;
  email: string;
  busy: GitDialogMode | 'import' | 'update' | 'overwrite' | 'check' | '';
  error: string;
  /**
   * the step the error belongs to: shown above that step's buttons only
   */
  errorStep: GitStep | null;
  /**
   * the last action's result
   */
  notice: string;
  /**
   * ...only partly done (committed, but the push was refused): amber, no check
   */
  noticeWarn: boolean;
  /**
   * An https remote git couldn't sign in to: the username + token to send with
   * the next pull / push (for that run only; remembered in the Core's secret
   * vault when `remember`).
   */
  signIn: { origin: string; username: string; token: string; remember: boolean } | null;
  /**
   * a push refused as 'behind': offer Pull even if the last fetch didn't say so
   */
  pushBehind: boolean;
  /**
   * a pull refused for uncommitted edits it would overwrite: commit them first
   */
  commitFirst: boolean;
  /**
   * imported from here: the review step comes next (manual apply mode)
   */
  imported: boolean;
  /**
   * the conflict's "Overwrite the folder…" asks first
   */
  overwriteConfirm: boolean;
  /**
   * the file lists shown in full ("Show all N")
   */
  unfolded: string[];
  /**
   * The answer about the folder's data at Import (null = not asked yet:
   * preselected from the core's plan).
   */
  dataChoice: 'replace' | 'keep' | null;
};

export const hostOf = (origin: string) => origin.replace(/^https:\/\//, '');

export const baseName = (p: string) =>
  p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || p;

export const shortOid = (oid: string) => oid.slice(0, 7);

/**
 * What the folder's repository needs, read from the view (shared by the plan
 * and the strip).
 */
export function gitNeeds(d: GitDlg) {
  const v = d.view?.ok ? d.view : null;
  const g = v?.git.ok ? v.git : null;
  const st = g?.status ?? null;
  const remote = g?.remote ?? null;
  const files = st?.files.length ?? 0;
  const behind = !!remote && !!st?.branch && ((st.behind ?? 0) > 0 || d.pushBehind);
  const unpushed =
    !!remote && !!st?.branch && ((st.ahead ?? 0) > 0 || (st.upstream === null && !st.initial));
  // The folder's data counts as something to import.
  const incoming = v?.incoming?.refused
    ? 0
    : (v?.incoming?.files.length ?? 0) + (dataUsable(v?.incoming?.data) ? 1 : 0);
  return {
    v,
    g,
    st,
    remote,
    files,
    behind,
    unpushed,
    incoming,
    // The commit step pushes too, unless the remote has commits to pull first
    // (the push would be refused).
    commitPushes: !!remote && !behind,
  };
}

/**
 * The steps left, in their fixed order; [0] is the "Next step" card, the rest
 * the "After that" list. A blocker comes alone: nothing else can run until it
 * is fixed. [] = everything is in sync.
 */
export function gitPlan(d: GitDlg): GitStep[] {
  const n = gitNeeds(d);
  const v = n.v;
  if (!v) return ['not-linked'];
  const L = v.linked;
  if (L.folderMissing) return ['missing'];
  if (L.status === 'error') return ['export-error'];
  if (!n.g) return n.incoming > 0 ? ['no-repo', 'import'] : ['no-repo'];
  if (n.g.inProgress) return ['in-progress'];
  if (n.st?.branch === null) return ['detached'];
  const steps: GitStep[] = [];
  // The conflict's "Import the folder's version" done from here: its review is
  // the next step, not the conflict card again (its Import is now disabled by
  // the pending change). The apply's export then clears the conflict.
  const conflictImported = L.status === 'conflict' && v.pending && d.imported;
  if (L.status === 'exporting') steps.push('exporting');
  else if (L.status === 'conflict' && !conflictImported) steps.push('conflict');
  else if (!L.upToDate) steps.push('update');
  if (d.commitFirst && n.files > 0) steps.push('commit');
  if (n.behind) steps.push('pull');
  if (v.pending && (d.imported || n.incoming > 0)) steps.push('review');
  else if (L.status !== 'conflict' && (n.incoming > 0 || v.incoming?.refused)) steps.push('import');
  if (!d.commitFirst && n.files > 0) steps.push('commit');
  if (n.remote && (n.unpushed || n.files > 0) && !(n.files > 0 && n.commitPushes))
    steps.push('push');
  return steps;
}

/**
 * The strip: each copy's state (ok = up to date, behind = needs an update, bad
 * = needs your attention, none = there is none) and what moves between two
 * copies (dir = the arrow points at the copy behind; no dir = a check (ok), a
 * "!" (bad) or a plain bar).
 */
export type GitTileState = 'ok' | 'behind' | 'bad' | 'none';

export type GitLink = { cls: 'ok' | 'todo' | 'bad' | 'none'; text: string; dir?: 'left' | 'right' };

export function gitStrip(context: Translate, d: GitDlg) {
  const n = gitNeeds(d);
  const v = n.v!;
  const L = v.linked;
  const g = n.g;
  const st = n.st;
  const op = g?.inProgress ? gitOpName(context, g.inProgress) : '';
  const waitingReview = v.pending && d.imported;
  // The conflict's folder version imported from here: waiting for review now.
  const conflict = L.status === 'conflict' && !waitingReview;
  // This app <-> the linked folder
  let a: GitLink;
  if (g?.inProgress) a = { cls: 'none', text: context.t('waiting', 'en attente') };
  else if (conflict)
    a = {
      cls: 'bad',
      text: L.firstExport
        ? context.t(
            `${L.conflictCount} file(s) differ`,
            `${L.conflictCount} fichier(s) différent(s)`,
          )
        : context.t(
            `${L.conflictCount} file(s) changed on both sides`,
            `${L.conflictCount} fichier(s) modifié(s) des deux côtés`,
          ),
    };
  else if (L.status === 'exporting')
    a = { cls: 'none', text: context.t('updating the folder…', 'mise à jour du dossier…') };
  else if (waitingReview)
    a = {
      cls: 'todo',
      text: context.t('waiting for your review', 'en attente de votre examen'),
      dir: 'left',
    };
  else if (n.incoming > 0)
    a = {
      cls: 'todo',
      text: context.t(
        `${n.incoming} change(s) to bring in`,
        `${n.incoming} changement(s) à apporter`,
      ),
      dir: 'left',
    };
  else if (v.incoming?.refused)
    a = {
      cls: 'bad',
      text: context.t('can’t import yet', 'importation impossible pour l’instant'),
    };
  else if (!L.upToDate)
    a = {
      cls: 'todo',
      text: context.t('the folder needs an update', 'le dossier doit être mis à jour'),
      dir: 'right',
    };
  else a = { cls: 'ok', text: context.t('same version', 'même version') };
  // The linked folder <-> the remote
  const remoteName = n.remote ?? 'origin';
  let b: GitLink;
  if (!g)
    b = {
      cls: 'none',
      text:
        v.git.ok || v.git.reason !== 'no-git'
          ? context.t('no Git repository yet', 'pas encore de dépôt Git')
          : context.t('Git not found', 'Git introuvable'),
    };
  else if (g.inProgress) b = { cls: 'bad', text: context.t(`${op} in progress`, `${op} en cours`) };
  else if (st?.branch === null)
    b = { cls: 'bad', text: context.t('no branch checked out', 'aucune branche extraite') };
  else if (n.behind)
    b = {
      cls: 'todo',
      text:
        (st?.behind ?? 0) > 0
          ? context.t(
              `${remoteName} has ${st?.behind} new commit(s)`,
              `${remoteName} a ${st?.behind} nouvelle(s) validation(s)`,
            )
          : context.t(`${remoteName} has new commits`, `${remoteName} a de nouvelles validations`),
      dir: 'left',
    };
  else if (n.files > 0)
    b = {
      cls: 'todo',
      text: context.t(`${n.files} file(s) to commit`, `${n.files} fichier(s) à valider`),
      dir: n.remote ? 'right' : undefined,
    };
  else if (n.unpushed)
    b = {
      cls: 'todo',
      text:
        (st?.ahead ?? 0) > 0
          ? context.t(`${st?.ahead} commit(s) to push`, `${st?.ahead} validation(s) à pousser`)
          : context.t('never pushed', 'jamais poussée'),
      dir: 'right',
    };
  else if (!n.remote) b = { cls: 'ok', text: context.t('committed', 'validé') };
  else b = { cls: 'ok', text: context.t('pushed', 'poussé') };
  const app: GitTileState = conflict ? 'bad' : waitingReview || n.incoming > 0 ? 'behind' : 'ok';
  const folder: GitTileState =
    g?.inProgress || st?.branch === null || conflict
      ? 'bad'
      : !L.upToDate ||
          L.status === 'exporting' ||
          n.behind ||
          !!st?.initial ||
          (n.files > 0 && !n.remote)
        ? 'behind'
        : 'ok';
  const remote: GitTileState = !n.remote ? 'none' : n.files > 0 || n.unpushed ? 'behind' : 'ok';
  return { a, b, app, folder, remote };
}

export const gitOpName = (
  context: Translate,
  op: NonNullable<Extract<LinkedGitInfo, { ok: true }>['inProgress']>,
) =>
  op === 'merge'
    ? context.t('merge', 'fusion')
    : op === 'rebase'
      ? context.t('rebase', 'rebasage')
      : op === 'cherry-pick'
        ? context.t('cherry-pick', 'picorage')
        : context.t('revert', 'annulation');

/**
 * The steps whose card shows an error above its buttons (any other error shows
 * at the dialog's end).
 */
export const GIT_STEPS_WITH_ERROR = new Set<GitStep>([
  'not-linked',
  'missing',
  'export-error',
  'no-repo',
  'in-progress',
  'detached',
  'conflict',
  'update',
  'pull',
  'import',
  'commit',
  'push',
]);

/**
 * The "After that" list: one line per later step.
 */
export function gitStepLater(context: Translate, step: GitStep, d: GitDlg): string {
  const n = gitNeeds(d);
  const remote = n.remote ?? 'origin';
  switch (step) {
    case 'update':
      return context.t(
        'Update the folder with this app’s approved version.',
        'Mettre à jour le dossier avec la version approuvée de cette application.',
      );
    case 'pull':
      return context.t(
        `Pull the new commits from ${remote}.`,
        `Récupérer les nouvelles validations de ${remote}.`,
      );
    case 'review':
      return context.t(
        'Review and apply the imported changes.',
        'Examiner et appliquer les changements importés.',
      );
    case 'import':
      return context.t(
        'Bring the folder’s changes into this app (Import).',
        'Apporter les changements du dossier dans cette application (Importer).',
      );
    case 'commit':
      return n.commitPushes
        ? context.t('Commit and push.', 'Valider et pousser.')
        : context.t('Commit.', 'Valider.');
    case 'push':
      return context.t(`Push to ${remote}.`, `Pousser vers ${remote}.`);
    default:
      return '';
  }
}

export function gitPushFailText(
  context: Translate,
  p: Extract<NonNullable<LinkedGitResult['push']>, { ok: false }>,
): string {
  switch (p.reason) {
    case 'behind':
      return context.t(
        'The remote has commits this folder doesn’t have yet - pull them first. Tweakable never overwrites the remote.',
        'Le dépôt distant a des validations que ce dossier n’a pas encore - récupérez-les d’abord. Tweakable n’écrase jamais le dépôt distant.',
      );
    case 'auth':
      return context.t(
        'Git couldn’t sign in to the remote. Set up access once with your Git tool (an SSH key, or its credential manager), then try again.',
        'Git n’a pas pu se connecter au dépôt distant. Configurez l’accès une fois avec votre outil Git (une clé SSH, ou son gestionnaire d’identifiants), puis réessayez.',
      );
    case 'no-remote':
      return context.t(
        'This repository has no remote to push to. Add one with your Git tool (git remote add origin <address>), then try again.',
        'Ce dépôt n’a pas de dépôt distant où pousser. Ajoutez-en un avec votre outil Git (git remote add origin <adresse>), puis réessayez.',
      );
    case 'detached':
      return context.t(
        'No branch is checked out in this repository - check one out with your Git tool first.',
        'Aucune branche n’est extraite dans ce dépôt - extrayez-en une avec votre outil Git d’abord.',
      );
    default:
      return context.t('The push failed.', 'La poussée a échoué.');
  }
}

export function gitPullFailText(
  context: Translate,
  p: Extract<NonNullable<LinkedGitResult['pull']>, { ok: false }>,
): string {
  switch (p.reason) {
    case 'conflict':
      return context.t(
        'Git stopped the merge: the same lines changed on both sides. Finish it in your Git tool (or abort it: git merge --abort), then check again.',
        'Git a arrêté la fusion : les mêmes lignes ont changé des deux côtés. Terminez-la avec votre outil Git (ou annulez-la : git merge --abort), puis vérifiez de nouveau.',
      );
    case 'local-changes':
      return context.t(
        'Git refused the pull: it would overwrite edits in the folder that aren’t committed yet. Commit them first, then pull.',
        'Git a refusé la récupération : elle écraserait des modifications du dossier pas encore validées. Validez-les d’abord, puis récupérez.',
      );
    case 'auth':
      return context.t(
        'Git couldn’t sign in to the remote. Set up access once with your Git tool (an SSH key, or its credential manager), then try again.',
        'Git n’a pas pu se connecter au dépôt distant. Configurez l’accès une fois avec votre outil Git (une clé SSH, ou son gestionnaire d’identifiants), puis réessayez.',
      );
    case 'no-remote':
      return context.t(
        'This repository has no remote to pull from.',
        'Ce dépôt n’a pas de dépôt distant d’où récupérer.',
      );
    case 'detached':
      return context.t(
        'No branch is checked out in this repository - check one out with your Git tool first.',
        'Aucune branche n’est extraite dans ce dépôt - extrayez-en une avec votre outil Git d’abord.',
      );
    default:
      return context.t('The pull failed.', 'La récupération a échoué.');
  }
}

/**
 * Why an https remote refused to sign in (the fields of the step ask for a
 * username + token).
 */
export function gitAuthText(
  context: Translate,
  host: string,
  r: { refusedCredential?: boolean; error?: string },
  forgot: boolean | undefined,
): string {
  return (
    (forgot
      ? context.t(
          `${host} refused the remembered sign-in (its token may have expired or been revoked), so it was forgotten. Enter a new one below.`,
          `${host} a refusé la connexion mémorisée (son jeton a peut-être expiré ou été révoqué), elle a donc été oubliée. Saisissez-en une nouvelle ci-dessous.`,
        )
      : r.refusedCredential
        ? context.t(
            `${host} refused this username and token - check them and try again.`,
            `${host} a refusé ce nom d’utilisateur et ce jeton - vérifiez-les et réessayez.`,
          )
        : context.t(
            `Git has no sign-in for ${host} on this computer. Enter your username and a token below.`,
            `Git n’a pas de connexion pour ${host} sur cet ordinateur. Saisissez votre nom d’utilisateur et un jeton ci-dessous.`,
          )) + (r.error ? `\n\n${r.error}` : '')
  );
}

/**
 * The error line for a result, or '' when everything asked for succeeded (a
 * push refused as 'behind' is not an error here: the Pull step that comes next
 * explains it).
 */
export function gitResultError(context: Translate, r: LinkedGitResult): string {
  if (r.refused === 'not-ready') {
    return context.t(
      'The folder doesn’t hold the current version yet - update it first.',
      'Le dossier ne contient pas encore la version actuelle - mettez-le d’abord à jour.',
    );
  }
  if (r.refused === 'no-git') {
    return context.t(
      'Git can’t be found on this computer anymore.',
      'Git est introuvable sur cet ordinateur.',
    );
  }
  if (r.refused) {
    return context.t(
      'The linked folder can’t be used right now (moved, deleted, or on a drive that isn’t connected).',
      'Le dossier lié est inutilisable pour le moment (déplacé, supprimé, ou sur un disque non connecté).',
    );
  }
  if (r.pull && !r.pull.ok) {
    if (r.pull.reason === 'auth' && r.pull.origin)
      return gitAuthText(context, hostOf(r.pull.origin), r.pull, r.forgotSignIn);
    // A stopped merge: the card says what to do; git's fetch lines add nothing.
    if (r.pull.reason === 'conflict') return gitPullFailText(context, r.pull);
    return gitPullFailText(context, r.pull) + (r.pull.error ? `\n\n${r.pull.error}` : '');
  }
  if (r.commit && !r.commit.ok) {
    if (r.commit.reason === 'nothing') {
      return context.t(
        'Nothing to commit - the repository already holds this version.',
        'Rien à valider - le dépôt contient déjà cette version.',
      );
    }
    if (r.commit.reason === 'empty-message') {
      return context.t(
        'Write a commit message first.',
        'Écrivez d’abord un message de validation.',
      );
    }
    return context.t(
      `The commit failed:\n${r.commit.error ?? ''}`,
      `La validation a échoué :\n${r.commit.error ?? ''}`,
    );
  }
  if (r.push && !r.push.ok && r.push.reason !== 'behind') {
    const why =
      r.push.reason === 'auth' && r.push.origin
        ? gitAuthText(context, hostOf(r.push.origin), r.push, r.forgotSignIn)
        : gitPushFailText(context, r.push) + (r.push.error ? `\n\n${r.push.error}` : '');
    return r.commit?.ok
      ? context.t(
          `Committed ${shortOid(r.commit.oid)}, but it was not pushed. ${why}`,
          `Validé ${shortOid(r.commit.oid)}, mais pas poussé. ${why}`,
        )
      : why;
  }
  return '';
}

/**
 * The success line of a pull / commit / push.
 */
export function gitDoneText(
  context: Translate,
  d: GitDlg,
  r: LinkedGitResult,
  signIn: GitDlg['signIn'],
): string {
  const remote = d.view?.ok && d.view.git.ok ? (d.view.git.remote ?? 'origin') : 'origin';
  const c = r.commit?.ok ? shortOid(r.commit.oid) : '';
  const p = r.push?.ok ? r.push : null;
  const done = r.pull?.ok
    ? r.pull.upToDate
      ? context.t(
          `Already up to date - nothing new on ${remote}.`,
          `Déjà à jour - rien de nouveau sur ${remote}.`,
        )
      : context.t(
          `Pulled the new commits from ${remote}.`,
          `Nouvelles validations récupérées de ${remote}.`,
        )
    : c && p
      ? context.t(
          `Committed ${c} and pushed it to ${p.remote}/${p.branch}.`,
          `Validé ${c} et poussé vers ${p.remote}/${p.branch}.`,
        )
      : c && r.push && !r.push.ok
        ? context.t(
            `Committed ${c}, but ${remote} refused the push: it has commits this folder doesn’t have yet.`,
            `Validé ${c}, mais ${remote} a refusé la poussée : il a des validations que ce dossier n’a pas encore.`,
          )
        : c
          ? context.t(`Committed ${c}.`, `Validé ${c}.`)
          : p?.upToDate
            ? context.t(
                'Nothing to push - the remote is up to date.',
                'Rien à pousser - le dépôt distant est à jour.',
              )
            : p
              ? context.t(
                  `Pushed to ${p.remote}/${p.branch}.`,
                  `Poussé vers ${p.remote}/${p.branch}.`,
                )
              : '';
  return (
    done +
    (r.savedSignIn && signIn
      ? ' ' +
        context.t(
          `Sign-in for ${hostOf(signIn.origin)} remembered.`,
          `Connexion à ${hostOf(signIn.origin)} mémorisée.`,
        )
      : '')
  );
}
