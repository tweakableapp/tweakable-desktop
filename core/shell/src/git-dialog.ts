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
import { sentenceGap } from '../../src/i18n';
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

/**
 * The link's text when the folder's files collide with this app's: the same
 * names with another content (a first export), or files changed on both sides.
 */
function conflictText(context: Translate, n: number, firstExport: boolean): string {
  if (firstExport)
    return n === 1
      ? context.t(
          '1 file differs',
          '1 fichier différent',
          '1 Datei unterschiedlich',
          '1 archivo difiere',
          '1件のファイルが異なります',
        )
      : context.t(
          `${n} files differ`,
          `${n} fichiers différents`,
          `${n} Dateien unterschiedlich`,
          `${n} archivos difieren`,
          `${n}件のファイルが異なります`,
        );
  return n === 1
    ? context.t(
        '1 file changed on both sides',
        '1 fichier modifié des deux côtés',
        '1 Datei auf beiden Seiten geändert',
        '1 archivo cambiado en ambos lados',
        '両方で変更されたファイル：1件',
      )
    : context.t(
        `${n} files changed on both sides`,
        `${n} fichiers modifiés des deux côtés`,
        `${n} Dateien auf beiden Seiten geändert`,
        `${n} archivos cambiados en ambos lados`,
        `両方で変更されたファイル：${n}件`,
      );
}

export function gitStrip(context: Translate, d: GitDlg) {
  const n = gitNeeds(d);
  const v = n.v!;
  const L = v.linked;
  const g = n.g;
  const st = n.st;
  const behind = st?.behind ?? 0;
  const ahead = st?.ahead ?? 0;
  const op = g?.inProgress ? gitOpName(context, g.inProgress) : '';
  const waitingReview = v.pending && d.imported;
  // The conflict's folder version imported from here: waiting for review now.
  const conflict = L.status === 'conflict' && !waitingReview;
  // This app <-> the linked folder
  let a: GitLink;
  if (g?.inProgress)
    a = { cls: 'none', text: context.t('waiting', 'en attente', 'wartet', 'en espera', '待機中') };
  else if (conflict)
    a = {
      cls: 'bad',
      text: conflictText(context, L.conflictCount, L.firstExport),
    };
  else if (L.status === 'exporting')
    a = {
      cls: 'none',
      text: context.t(
        'updating the folder…',
        'mise à jour du dossier…',
        'Ordner wird aktualisiert…',
        'actualizando la carpeta…',
        'フォルダーを更新しています…',
      ),
    };
  else if (waitingReview)
    a = {
      cls: 'todo',
      text: context.t(
        'waiting for your review',
        'en attente de votre examen',
        'wartet auf deine Prüfung',
        'esperando tu revisión',
        '確認待ち',
      ),
      dir: 'left',
    };
  else if (n.incoming > 0)
    a = {
      cls: 'todo',
      text:
        n.incoming === 1
          ? context.t(
              '1 change to bring in',
              '1 changement à apporter',
              '1 Änderung einzuspielen',
              '1 cambio por traer',
              '取り込む変更：1件',
            )
          : context.t(
              `${n.incoming} changes to bring in`,
              `${n.incoming} changements à apporter`,
              `${n.incoming} Änderungen einzuspielen`,
              `${n.incoming} cambios por traer`,
              `取り込む変更：${n.incoming}件`,
            ),
      dir: 'left',
    };
  else if (v.incoming?.refused)
    a = {
      cls: 'bad',
      text: context.t(
        'can’t import yet',
        'importation impossible pour l’instant',
        'noch kein Import möglich',
        'aún no se puede importar',
        'まだインポートできません',
      ),
    };
  else if (!L.upToDate)
    a = {
      cls: 'todo',
      text: context.t(
        'the folder needs an update',
        'le dossier doit être mis à jour',
        'der Ordner muss aktualisiert werden',
        'la carpeta necesita una actualización',
        'フォルダーの更新が必要です',
      ),
      dir: 'right',
    };
  else
    a = {
      cls: 'ok',
      text: context.t(
        'same version',
        'même version',
        'gleiche Version',
        'misma versión',
        '同じバージョン',
      ),
    };
  // The linked folder <-> the remote
  const remoteName = n.remote ?? 'origin';
  let b: GitLink;
  if (!g)
    b = {
      cls: 'none',
      text:
        v.git.ok || v.git.reason !== 'no-git'
          ? context.t(
              'no Git repository yet',
              'pas encore de dépôt Git',
              'noch kein Git-Repository',
              'aún no hay repositorio Git',
              'Gitリポジトリはまだありません',
            )
          : context.t(
              'Git not found',
              'Git introuvable',
              'Git nicht gefunden',
              'Git no encontrado',
              'Gitが見つかりません',
            ),
    };
  else if (g.inProgress)
    b = {
      cls: 'bad',
      text: context.t(
        `${op} in progress`,
        `${op} en cours`,
        `${op} läuft`,
        `${op} en curso`,
        `${op}中`,
      ),
    };
  else if (st?.branch === null)
    b = {
      cls: 'bad',
      text: context.t(
        'no branch checked out',
        'aucune branche extraite',
        'kein Branch ausgecheckt',
        'ninguna rama activa',
        'チェックアウトされたブランチがありません',
      ),
    };
  else if (n.behind)
    b = {
      cls: 'todo',
      text:
        behind > 1
          ? context.t(
              `${remoteName} has ${behind} new commits`,
              `${remoteName} a ${behind} nouvelles validations`,
              `${remoteName} hat ${behind} neue Commits`,
              `${remoteName} tiene ${behind} commits nuevos`,
              `${remoteName}に新しいコミットが${behind}件あります`,
            )
          : behind === 1
            ? context.t(
                `${remoteName} has 1 new commit`,
                `${remoteName} a 1 nouvelle validation`,
                `${remoteName} hat 1 neuen Commit`,
                `${remoteName} tiene 1 commit nuevo`,
                `${remoteName}に新しいコミットが1件あります`,
              )
            : context.t(
                `${remoteName} has new commits`,
                `${remoteName} a de nouvelles validations`,
                `${remoteName} hat neue Commits`,
                `${remoteName} tiene commits nuevos`,
                `${remoteName}に新しいコミットがあります`,
              ),
      dir: 'left',
    };
  else if (n.files > 0)
    b = {
      cls: 'todo',
      text:
        n.files === 1
          ? context.t(
              '1 file to commit',
              '1 fichier à valider',
              '1 Datei zu committen',
              '1 archivo para hacer commit',
              'コミットするファイル：1件',
            )
          : context.t(
              `${n.files} files to commit`,
              `${n.files} fichiers à valider`,
              `${n.files} Dateien zu committen`,
              `${n.files} archivos para hacer commit`,
              `コミットするファイル：${n.files}件`,
            ),
      dir: n.remote ? 'right' : undefined,
    };
  else if (n.unpushed)
    b = {
      cls: 'todo',
      text:
        ahead > 1
          ? context.t(
              `${ahead} commits to push`,
              `${ahead} validations à pousser`,
              `${ahead} Commits zum Pushen`,
              `${ahead} commits para hacer push`,
              `プッシュするコミット：${ahead}件`,
            )
          : ahead === 1
            ? context.t(
                '1 commit to push',
                '1 validation à pousser',
                '1 Commit zum Pushen',
                '1 commit para hacer push',
                'プッシュするコミット：1件',
              )
            : context.t(
                'never pushed',
                'jamais poussée',
                'nie gepusht',
                'nunca se hizo push',
                '未プッシュ',
              ),
      dir: 'right',
    };
  else if (!n.remote)
    b = {
      cls: 'ok',
      text: context.t('committed', 'validé', 'committet', 'commit hecho', 'コミット済み'),
    };
  else
    b = { cls: 'ok', text: context.t('pushed', 'poussé', 'gepusht', 'push hecho', 'プッシュ済み') };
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
    ? context.t('merge', 'fusion', 'Merge', 'merge', 'マージ')
    : op === 'rebase'
      ? context.t('rebase', 'rebasage', 'Rebase', 'rebase', 'リベース')
      : op === 'cherry-pick'
        ? context.t('cherry-pick', 'picorage', 'Cherry-Pick', 'cherry-pick', 'チェリーピック')
        : context.t('revert', 'annulation', 'Revert', 'revert', 'リバート');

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
        'Den Ordner mit der genehmigten Version dieser App aktualisieren.',
        'Actualizar la carpeta con la versión aprobada de esta app.',
        'このアプリの承認済みバージョンでフォルダーを更新します。',
      );
    case 'pull':
      return context.t(
        `Pull the new commits from ${remote}.`,
        `Récupérer les nouvelles validations de ${remote}.`,
        `Die neuen Commits von ${remote} pullen.`,
        `Hacer pull de los commits nuevos de ${remote}.`,
        `${remote}から新しいコミットをプルします。`,
      );
    case 'review':
      return context.t(
        'Review and apply the imported changes.',
        'Examiner et appliquer les changements importés.',
        'Die importierten Änderungen prüfen und übernehmen.',
        'Revisar y aplicar los cambios importados.',
        'インポートした変更を確認して適用します。',
      );
    case 'import':
      return context.t(
        'Bring the folder’s changes into this app (Import).',
        'Apporter les changements du dossier dans cette application (Importer).',
        'Die Änderungen des Ordners in diese App holen (Importieren).',
        'Traer a esta app los cambios de la carpeta (Importar).',
        'フォルダーの変更をこのアプリに取り込みます（インポート）。',
      );
    case 'commit':
      return n.commitPushes
        ? context.t(
            'Commit and push.',
            'Valider et pousser.',
            'Committen und pushen.',
            'Hacer commit y push.',
            'コミットしてプッシュします。',
          )
        : context.t('Commit.', 'Valider.', 'Committen.', 'Hacer commit.', 'コミットします。');
    case 'push':
      return context.t(
        `Push to ${remote}.`,
        `Pousser vers ${remote}.`,
        `Nach ${remote} pushen.`,
        `Hacer push a ${remote}.`,
        `${remote}にプッシュします。`,
      );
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
        'Das Remote hat Commits, die dieser Ordner noch nicht hat - pulle sie zuerst. Tweakable überschreibt das Remote nie.',
        'El remoto tiene commits que esta carpeta aún no tiene - haz pull primero. Tweakable nunca sobrescribe el remoto.',
        'リモートには、このフォルダーにまだないコミットがあります：先にプルしてください。Tweakableがリモートを上書きすることはありません。',
      );
    case 'auth':
      return context.t(
        'Git couldn’t sign in to the remote. Set up access once with your Git tool (an SSH key, or its credential manager), then try again.',
        'Git n’a pas pu se connecter au dépôt distant. Configurez l’accès une fois avec votre outil Git (une clé SSH, ou son gestionnaire d’identifiants), puis réessayez.',
        'Git konnte sich nicht beim Remote anmelden. Richte den Zugang einmal mit deinem Git-Werkzeug ein (ein SSH-Schlüssel oder seine Anmeldedatenverwaltung) und versuche es dann erneut.',
        'Git no pudo iniciar sesión en el remoto. Configura el acceso una vez con tu herramienta de Git (una clave SSH o su gestor de credenciales) y vuelve a intentarlo.',
        'Gitがリモートにサインインできませんでした。Gitツールで一度アクセスを設定してから（SSHキー、または資格情報マネージャー）、もう一度お試しください。',
      );
    case 'no-remote':
      return context.t(
        'This repository has no remote to push to. Add one with your Git tool (git remote add origin <address>), then try again.',
        'Ce dépôt n’a pas de dépôt distant où pousser. Ajoutez-en un avec votre outil Git (git remote add origin <adresse>), puis réessayez.',
        'Dieses Repository hat kein Remote zum Pushen. Füge mit deinem Git-Werkzeug eines hinzu (git remote add origin <Adresse>) und versuche es dann erneut.',
        'Este repositorio no tiene ningún remoto al que hacer push. Añade uno con tu herramienta de Git (git remote add origin <dirección>) y vuelve a intentarlo.',
        'このリポジトリにはプッシュ先のリモートがありません。Gitツールで追加してから（git remote add origin <address>）、もう一度お試しください。',
      );
    case 'detached':
      return context.t(
        'No branch is checked out in this repository - check one out with your Git tool first.',
        'Aucune branche n’est extraite dans ce dépôt - extrayez-en une avec votre outil Git d’abord.',
        'In diesem Repository ist kein Branch ausgecheckt - checke zuerst einen mit deinem Git-Werkzeug aus.',
        'No hay ninguna rama activa en este repositorio - activa una primero con tu herramienta de Git (checkout).',
        'このリポジトリではブランチがチェックアウトされていません。先にGitツールでチェックアウトしてください。',
      );
    default:
      return context.t(
        'The push failed.',
        'La poussée a échoué.',
        'Der Push ist fehlgeschlagen.',
        'El push falló.',
        'プッシュに失敗しました。',
      );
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
        'Git hat den Merge gestoppt: Auf beiden Seiten wurden dieselben Zeilen geändert. Schließe ihn in deinem Git-Werkzeug ab (oder brich ihn ab: git merge --abort) und prüfe dann erneut.',
        'Git detuvo la fusión: las mismas líneas cambiaron en ambos lados. Termínala en tu herramienta de Git (o cancélala: git merge --abort) y vuelve a comprobarlo.',
        'Gitがマージを停止しました：両側で同じ行が変更されています。Gitツールでマージを完了してから（または中止：git merge --abort）、もう一度確認してください。',
      );
    case 'local-changes':
      return context.t(
        'Git refused the pull: it would overwrite edits in the folder that aren’t committed yet. Commit them first, then pull.',
        'Git a refusé la récupération : elle écraserait des modifications du dossier pas encore validées. Validez-les d’abord, puis récupérez.',
        'Git hat den Pull abgelehnt: Er würde noch nicht committete Änderungen im Ordner überschreiben. Committe sie zuerst und pulle dann.',
        'Git rechazó el pull: sobrescribiría ediciones de la carpeta a las que aún no se ha hecho commit. Haz commit primero y luego haz pull.',
        'Gitがプルを拒否しました：フォルダー内のまだコミットされていない編集が上書きされるためです。先にそれらをコミットしてから、プルしてください。',
      );
    case 'auth':
      return context.t(
        'Git couldn’t sign in to the remote. Set up access once with your Git tool (an SSH key, or its credential manager), then try again.',
        'Git n’a pas pu se connecter au dépôt distant. Configurez l’accès une fois avec votre outil Git (une clé SSH, ou son gestionnaire d’identifiants), puis réessayez.',
        'Git konnte sich nicht beim Remote anmelden. Richte den Zugang einmal mit deinem Git-Werkzeug ein (ein SSH-Schlüssel oder seine Anmeldedatenverwaltung) und versuche es dann erneut.',
        'Git no pudo iniciar sesión en el remoto. Configura el acceso una vez con tu herramienta de Git (una clave SSH o su gestor de credenciales) y vuelve a intentarlo.',
        'Gitがリモートにサインインできませんでした。Gitツールで一度アクセスを設定してから（SSHキー、または資格情報マネージャー）、もう一度お試しください。',
      );
    case 'no-remote':
      return context.t(
        'This repository has no remote to pull from.',
        'Ce dépôt n’a pas de dépôt distant d’où récupérer.',
        'Dieses Repository hat kein Remote zum Pullen.',
        'Este repositorio no tiene ningún remoto del que hacer pull.',
        'このリポジトリにはプル元のリモートがありません。',
      );
    case 'detached':
      return context.t(
        'No branch is checked out in this repository - check one out with your Git tool first.',
        'Aucune branche n’est extraite dans ce dépôt - extrayez-en une avec votre outil Git d’abord.',
        'In diesem Repository ist kein Branch ausgecheckt - checke zuerst einen mit deinem Git-Werkzeug aus.',
        'No hay ninguna rama activa en este repositorio - activa una primero con tu herramienta de Git (checkout).',
        'このリポジトリではブランチがチェックアウトされていません。先にGitツールでチェックアウトしてください。',
      );
    default:
      return context.t(
        'The pull failed.',
        'La récupération a échoué.',
        'Der Pull ist fehlgeschlagen.',
        'El pull falló.',
        'プルに失敗しました。',
      );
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
          `${host} hat die gespeicherte Anmeldung abgelehnt (ihr Token ist vielleicht abgelaufen oder wurde widerrufen), daher wurde sie vergessen. Gib unten eine neue ein.`,
          `${host} rechazó el inicio de sesión recordado (puede que su token haya caducado o se haya revocado), así que se olvidó. Escribe uno nuevo abajo.`,
          `${host}が保存されたサインイン情報を拒否したため（トークンの期限切れまたは取り消しの可能性があります）、削除しました。下に新しいものを入力してください。`,
        )
      : r.refusedCredential
        ? context.t(
            `${host} refused this username and token - check them and try again.`,
            `${host} a refusé ce nom d’utilisateur et ce jeton - vérifiez-les et réessayez.`,
            `${host} hat diesen Benutzernamen und dieses Token abgelehnt - prüfe beides und versuche es erneut.`,
            `${host} rechazó este nombre de usuario y token - compruébalos y vuelve a intentarlo.`,
            `${host}がこのユーザー名とトークンを拒否しました：確認して、もう一度お試しください。`,
          )
        : context.t(
            `Git has no sign-in for ${host} on this computer. Enter your username and a token below.`,
            `Git n’a pas de connexion pour ${host} sur cet ordinateur. Saisissez votre nom d’utilisateur et un jeton ci-dessous.`,
            `Git hat auf diesem Computer keine Anmeldung für ${host}. Gib unten deinen Benutzernamen und ein Token ein.`,
            `Git no tiene ningún inicio de sesión para ${host} en este equipo. Escribe tu nombre de usuario y un token abajo.`,
            `このコンピューターのGitには${host}のサインイン情報がありません。下にユーザー名とトークンを入力してください。`,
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
      'Der Ordner enthält die aktuelle Version noch nicht - aktualisiere ihn zuerst.',
      'La carpeta aún no contiene la versión actual - actualízala primero.',
      'フォルダーにはまだ現在のバージョンがありません：先に更新してください。',
    );
  }
  if (r.refused === 'no-git') {
    return context.t(
      'Git can’t be found on this computer anymore.',
      'Git est introuvable sur cet ordinateur.',
      'Git ist auf diesem Computer nicht mehr zu finden.',
      'Ya no se encuentra Git en este equipo.',
      'このコンピューターでGitが見つからなくなりました。',
    );
  }
  if (r.refused) {
    return context.t(
      'The linked folder can’t be used right now (moved, deleted, or on a drive that isn’t connected).',
      'Le dossier lié est inutilisable pour le moment (déplacé, supprimé, ou sur un disque non connecté).',
      'Der verknüpfte Ordner kann gerade nicht verwendet werden (verschoben, gelöscht oder auf einem nicht verbundenen Laufwerk).',
      'La carpeta vinculada no se puede usar ahora mismo (movida, eliminada o en una unidad que no está conectada).',
      'リンクされたフォルダーは現在使用できません（移動または削除されたか、接続されていないドライブ上にあります）。',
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
        'Nichts zu committen - das Repository enthält bereits diese Version.',
        'No hay nada para hacer commit - el repositorio ya tiene esta versión.',
        'コミットするものはありません：リポジトリにはすでにこのバージョンがあります。',
      );
    }
    if (r.commit.reason === 'empty-message') {
      return context.t(
        'Write a commit message first.',
        'Écrivez d’abord un message de validation.',
        'Schreibe zuerst eine Commit-Nachricht.',
        'Escribe primero un mensaje de commit.',
        '先にコミットメッセージを書いてください。',
      );
    }
    return context.t(
      `The commit failed:
${r.commit.error ?? ''}`,
      `La validation a échoué :
${r.commit.error ?? ''}`,
      `Der Commit ist fehlgeschlagen:
${r.commit.error ?? ''}`,
      `El commit falló:
${r.commit.error ?? ''}`,
      `コミットに失敗しました：
${r.commit.error ?? ''}`,
    );
  }
  if (r.push && !r.push.ok && r.push.reason !== 'behind') {
    const why =
      r.push.reason === 'auth' && r.push.origin
        ? gitAuthText(context, hostOf(r.push.origin), r.push, r.forgotSignIn)
        : gitPushFailText(context, r.push) + (r.push.error ? `\n\n${r.push.error}` : '');
    if (!r.commit?.ok) return why;
    const oid = shortOid(r.commit.oid);
    return context.t(
      `Committed ${oid}, but it was not pushed. ${why}`,
      `Validé ${oid}, mais pas poussé. ${why}`,
      `${oid} committet, aber nicht gepusht. ${why}`,
      `Se hizo commit de ${oid}, pero no se hizo push. ${why}`,
      `${oid}をコミットしましたが、プッシュされませんでした。${why}`,
    );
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
          `Bereits aktuell - nichts Neues auf ${remote}.`,
          `Ya está actualizado - nada nuevo en ${remote}.`,
          `すでに最新です。${remote}に新しいものはありません。`,
        )
      : context.t(
          `Pulled the new commits from ${remote}.`,
          `Nouvelles validations récupérées de ${remote}.`,
          `Die neuen Commits von ${remote} gepullt.`,
          `Se hizo pull de los commits nuevos de ${remote}.`,
          `${remote}から新しいコミットをプルしました。`,
        )
    : c && p
      ? context.t(
          `Committed ${c} and pushed it to ${p.remote}/${p.branch}.`,
          `Validé ${c} et poussé vers ${p.remote}/${p.branch}.`,
          `${c} committet und nach ${p.remote}/${p.branch} gepusht.`,
          `Se hizo commit de ${c} y push a ${p.remote}/${p.branch}.`,
          `${c}をコミットし、${p.remote}/${p.branch}にプッシュしました。`,
        )
      : c && r.push && !r.push.ok
        ? context.t(
            `Committed ${c}, but ${remote} refused the push: it has commits this folder doesn’t have yet.`,
            `Validé ${c}, mais ${remote} a refusé la poussée : il a des validations que ce dossier n’a pas encore.`,
            `${c} committet, aber ${remote} hat den Push abgelehnt: Dort gibt es Commits, die dieser Ordner noch nicht hat.`,
            `Se hizo commit de ${c}, pero ${remote} rechazó el push: tiene commits que esta carpeta aún no tiene.`,
            `${c}をコミットしましたが、${remote}にプッシュを拒否されました。リモートには、このフォルダーにまだないコミットがあります。`,
          )
        : c
          ? context.t(
              `Committed ${c}.`,
              `Validé ${c}.`,
              `${c} committet.`,
              `Se hizo commit de ${c}.`,
              `${c}をコミットしました。`,
            )
          : p?.upToDate
            ? context.t(
                'Nothing to push - the remote is up to date.',
                'Rien à pousser - le dépôt distant est à jour.',
                'Nichts zu pushen - das Remote ist auf dem neuesten Stand.',
                'No hay nada para hacer push - el remoto está al día.',
                'プッシュするものはありません：リモートは最新です。',
              )
            : p
              ? context.t(
                  `Pushed to ${p.remote}/${p.branch}.`,
                  `Poussé vers ${p.remote}/${p.branch}.`,
                  `Nach ${p.remote}/${p.branch} gepusht.`,
                  `Se hizo push a ${p.remote}/${p.branch}.`,
                  `${p.remote}/${p.branch}にプッシュしました。`,
                )
              : '';
  if (!r.savedSignIn || !signIn) return done;
  const host = hostOf(signIn.origin);
  return (
    done +
    sentenceGap(context) +
    context.t(
      `Sign-in for ${host} remembered.`,
      `Connexion à ${host} mémorisée.`,
      `Anmeldung für ${host} gespeichert.`,
      `Inicio de sesión en ${host} recordado.`,
      `${host}のサインイン情報を記憶しました。`,
    )
  );
}
