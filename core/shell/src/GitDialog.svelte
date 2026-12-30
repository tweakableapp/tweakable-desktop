<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The Git dialog: a strip of the three copies (this app, the linked folder, the
  remote), then ONE "Next step" card - blockers, update the folder, Pull,
  Import, Commit, Push - with the later steps listed under it. It stays open and
  refreshes after each action, and when the folder or the pending changes move
  (it listens itself). What it decides and says: git-dialog.ts. App.svelte opens
  it (keyed, so each open starts fresh) above Settings, takes its last result on
  close and runs its "Review changes".
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { optionSep, sentenceGap } from '../../src/i18n';
  import FolderFiles from './FolderFiles.svelte';
  import {
    GIT_STEPS_WITH_ERROR,
    baseName,
    gitDoneText,
    gitNeeds,
    gitOpName,
    gitPlan,
    gitResultError,
    gitStepLater,
    gitStrip,
    hostOf,
    type GitDialogMode,
    type GitDlg,
    type GitLink,
    type GitOrigin,
    type GitStep,
    type GitTileState,
  } from './git-dialog';
  import { GLYPH_PATH, folderIcon, terminalIcon } from './icons.svelte';
  import IncomingDataChoice from './IncomingDataChoice.svelte';
  import { openTerminalHere, vcs } from './linked-folder.svelte';
  import {
    dataSizeText,
    dataSizeWarning,
    dataSizeRefusal,
    dataSkippedText,
    dataUsable,
    importFailText,
    importResultText,
    linkProblemText,
  } from './linked-folder-text';
  import Modal from './Modal.svelte';
  import ToggleRow from './ToggleRow.svelte';

  let {
    origin,
    hot,
    onclose,
    onreview,
    onran,
  }: {
    origin: GitOrigin;
    /**
     * Automatic apply is on: an import applies at once (its result line says
     * so).
     */
    hot: boolean;
    /**
     * Closed: its last action's result ('' = none), for where it was opened.
     */
    onclose: (notice: string) => void;
    /**
     * "Review changes" (the import's review step).
     */
    onreview: () => void;
    /**
     * A pull / commit / push ran (from Settings or the toolbar: the chat link's
     * offer is now stale).
     */
    onran: () => void;
  } = $props();

  const context = getAssistantContext();
  const gap = $derived(sentenceGap(context));

  const d: GitDlg = $state({
    view: null,
    message: '',
    draft: '',
    name: '',
    email: '',
    busy: '',
    error: '',
    errorStep: null,
    notice: '',
    noticeWarn: false,
    signIn: null,
    pushBehind: false,
    commitFirst: false,
    imported: false,
    overwriteConfirm: false,
    unfolded: [],
    dataChoice: null,
  });
  const v = $derived(d.view);
  /**
   * why "Open in terminal" failed
   */
  let gitTermError = $state('');
  /**
   * The Import button's label when it was clicked: the review step shows that
   * button again, done and inactive, with "Review changes" to its right - the
   * path from one step to the next.
   */
  let importLabel = $state('');

  async function loadGitDialog() {
    try {
      const view = await window.shell.getLinkedGit();
      const drafted = view.ok ? view.message : '';
      if (d.message === d.draft) d.message = drafted;
      d.draft = drafted;
      d.view = view;
      const incomingData = view.ok ? view.incoming?.data : null;
      if (!incomingData) d.dataChoice = null;
      else if (d.dataChoice === null) d.dataChoice = incomingData.suggested;
      // An error whose step is done or gone (a merge finished in the user's Git
      // tool) goes with it.
      if (d.error && d.errorStep && gitPlan(d)[0] !== d.errorStep) d.error = '';
      if (view.ok) {
        vcs.linked = view.linked; // Settings > Version control shows the same state
        if (!view.pending) d.imported = false;
      }
    } catch (e) {
      d.error = e instanceof Error ? e.message : String(e);
      d.errorStep = null;
    }
  }

  /**
   * Refresh while open (not mid-action): an export ended, an apply, the window
   * focused again.
   */
  function refresh() {
    if (!d.busy) void loadGitDialog();
  }

  onMount(() => {
    const offs = [
      // Back into view (or focused again): the folder may have changed
      // meanwhile.
      window.shell.onAssistantVisible((visible) => {
        if (visible) refresh();
      }),
      window.shell.onApplyState((s) => {
        if (d.view?.ok && d.view.pending !== s.pending) refresh();
      }),
      // An export just ended: the next step; still exporting: the folder side
      // only.
      window.shell.onLinkedFolderState((s) => {
        if (s.status !== 'exporting') refresh();
        else if (d.view?.ok && !d.busy) d.view.linked = s;
      }),
    ];
    void loadGitDialog();
    return () => offs.forEach((off) => off());
  });

  /**
   * Close (the X, Escape through App.svelte): the last result goes back where
   * the dialog was opened.
   */
  export function close() {
    if (d.busy) return;
    onclose(d.notice);
  }

  async function checkGitAgain() {
    if (d.busy) return;
    d.busy = 'check';
    d.error = '';
    d.notice = '';
    d.noticeWarn = false;
    try {
      await loadGitDialog();
    } finally {
      d.busy = '';
    }
  }

  /**
   * "Forget": drop the remembered sign-in of the remote's https origin, then
   * show the dialog again.
   */
  async function forgetGitSignIn(origin: string) {
    await window.shell.forgetLinkedGitSignIn(origin);
    await loadGitDialog();
  }

  async function runGitDialog(mode: GitDialogMode) {
    if (d.busy || !d.view?.ok || !d.view.git.ok) return;
    const step = gitPlan(d)[0] ?? null;
    d.errorStep = step;
    d.notice = '';
    d.noticeWarn = false;
    const askIdentity = mode !== 'push' && !d.view.git.identity;
    if (askIdentity && (!d.name.trim() || !d.email.trim())) {
      d.error = context.t(
        'Enter the name and email to sign your commits with.',
        'Saisissez le nom et le courriel avec lesquels signer vos validations.',
        'Gib den Namen und die E-Mail-Adresse ein, unter denen deine Commits erstellt werden.',
        'Escribe el nombre y el correo electrónico con los que firmar tus commits.',
        'コミットの署名に使う名前とメールアドレスを入力してください。',
      );
      return;
    }
    const signIn = mode !== 'commit' && d.signIn ? d.signIn : null;
    if (signIn && (!signIn.username.trim() || !signIn.token.trim())) {
      d.error = context.t(
        'Enter your username and the token to sign in with.',
        'Saisissez votre nom d’utilisateur et le jeton pour vous connecter.',
        'Gib deinen Benutzernamen und das Token für die Anmeldung ein.',
        'Escribe tu nombre de usuario y el token con el que iniciar sesión.',
        'サインインに使うユーザー名とトークンを入力してください。',
      );
      return;
    }
    d.busy = mode;
    d.error = '';
    try {
      const r = await window.shell.runLinkedGit(
        mode,
        d.message,
        askIdentity ? { name: d.name, email: d.email } : null,
        signIn
          ? { username: signIn.username, token: signIn.token, remember: signIn.remember }
          : null,
      );
      const err = gitResultError(context, r);
      const net = r.pull ?? r.push;
      // An https remote git couldn't sign in to: ask for a username + token
      // (keeping what was typed).
      if (net && !net.ok && net.reason === 'auth' && net.origin) {
        d.signIn = {
          origin: net.origin,
          username: d.signIn?.username ?? '',
          token: '',
          remember: d.signIn?.remember ?? true,
        };
      } else if (net?.ok) d.signIn = null;
      if (r.commit?.ok) {
        d.commitFirst = false;
        d.message = d.draft = ''; // the next refresh drafts the following commit's message
      }
      if (r.push && !r.push.ok && r.push.reason === 'behind') d.pushBehind = true;
      // A pull that reached the remote fetched it: git's own "behind" count is
      // current again.
      if (r.push?.ok || (r.pull && (r.pull.ok || r.pull.reason === 'conflict' || r.pull.reason === 'local-changes')))
        d.pushBehind = false;
      if (r.pull && !r.pull.ok && r.pull.reason === 'local-changes') d.commitFirst = true;
      if (!err) {
        d.notice = gitDoneText(context, d, r, signIn);
        d.noticeWarn = !!r.commit?.ok && !!r.push && !r.push.ok;
        const sizeWarning = r.commit?.ok ? dataSizeWarning(context, r.data) : '';
        if (sizeWarning) {
          d.notice = d.notice + gap + sizeWarning;
          d.noticeWarn = true;
        }
      }
      if (r.pull || r.commit?.ok || r.push) await loadGitDialog();
      if (err) {
        d.error = err;
        // A pull refused for uncommitted edits: the error goes with the Commit
        // step that comes next; a stopped merge with the "finish it in your Git
        // tool" card.
        d.errorStep = gitPlan(d)[0] ?? null;
      }
      if (origin !== 'chat') onran(); // the chat link's own offer is settled when the dialog closes
    } catch (e) {
      d.error = e instanceof Error ? e.message : String(e);
    } finally {
      d.busy = '';
    }
  }

  /**
   * Import: bring the folder's changes in as a pending change (the same as
   * Settings > Version control > Import); the review step comes next (or, with
   * automatic apply, they apply at once).
   */
  async function importFromGitDialog() {
    if (d.busy) return;
    d.errorStep = gitPlan(d)[0] ?? null;
    importLabel =
      d.errorStep === 'conflict'
        ? context.t('Import the folder’s version', 'Importer la version du dossier', 'Version des Ordners importieren', 'Importar la versión de la carpeta', 'フォルダーのバージョンをインポート')
        : importButtonText();
    d.busy = 'import';
    d.error = '';
    d.notice = '';
    d.noticeWarn = false;
    try {
      const data = d.view?.ok ? d.view.incoming?.data : null;
      const r = await window.shell.importLinkedFolder(dataUsable(data) ? d.dataChoice : null);
      if (!r.ok) d.error = importFailText(context, r);
      else {
        d.notice = importResultText(context, r, hot);
        d.imported = r.written + r.deleted > 0;
        d.dataChoice = null;
      }
      await loadGitDialog();
    } catch (e) {
      d.error = e instanceof Error ? e.message : String(e);
    } finally {
      d.busy = '';
    }
  }

  /**
   * "Update the folder now" (force = false) and the conflict's "Overwrite the
   * folder" (force = true).
   */
  async function exportFromGitDialog(force: boolean) {
    if (d.busy) return;
    d.errorStep = gitPlan(d)[0] ?? null;
    d.busy = force ? 'overwrite' : 'update';
    d.error = '';
    d.notice = '';
    d.noticeWarn = false;
    try {
      const st = await window.shell.exportLinkedFolder(force);
      vcs.linked = st;
      d.overwriteConfirm = false;
      if (st.status === 'ok') {
        const n = st.written + st.deleted;
        d.notice =
          n === 0
            ? context.t(
                'The folder already holds the current version.',
                'Le dossier contient déjà la version actuelle.',
                'Der Ordner enthält bereits die aktuelle Version.',
                'La carpeta ya contiene la versión actual.',
                'フォルダーにはすでに現在のバージョンがあります。',
              )
            : n === 1
              ? context.t(
                  'Folder updated: 1 file change.',
                  'Dossier mis à jour : 1 changement de fichier.',
                  'Ordner aktualisiert: 1 Dateiänderung.',
                  'Carpeta actualizada: 1 cambio de archivo.',
                  'フォルダーを更新しました：1件のファイル変更。',
                )
              : context.t(
                  `Folder updated: ${n} file changes.`,
                  `Dossier mis à jour : ${n} changements de fichier.`,
                  `Ordner aktualisiert: ${n} Dateiänderungen.`,
                  `Carpeta actualizada: ${n} cambios de archivo.`,
                  `フォルダーを更新しました：${n}件のファイル変更。`,
                );
      }
      await loadGitDialog();
    } catch (e) {
      d.error = e instanceof Error ? e.message : String(e);
    } finally {
      d.busy = '';
    }
  }

  /**
   * The Import button's label (idle): what the import brings in - changes, or
   * for data alone the data choice.
   */
  function importButtonText(): string {
    const inc = d.view?.ok ? d.view.incoming : null;
    const n = inc?.files.length ?? 0;
    if (n === 1) return context.t('Import 1 change', 'Importer 1 changement', '1 Änderung importieren', 'Importar 1 cambio', '1件の変更をインポート');
    if (n > 1) return context.t(`Import ${n} changes`, `Importer ${n} changements`, `${n} Änderungen importieren`, `Importar ${n} cambios`, `${n}件の変更をインポート`);
    if (!dataUsable(inc?.data)) return context.t('Import the data', 'Importer les données', 'Daten importieren', 'Importar los datos', 'データをインポート');
    return (d.dataChoice ?? inc?.data?.suggested) === 'replace'
      ? context.t('Replace my data', 'Remplacer mes données', 'Meine Daten ersetzen', 'Reemplazar mis datos', 'データを置き換え')
      : context.t('Keep my current data', 'Garder mes données actuelles', 'Meine aktuellen Daten behalten', 'Conservar mis datos actuales', '現在のデータを残す');
  }

  /**
   * "Review changes": the review panel sits under the dialog, so App.svelte
   * closes it; it opens again after that apply (App.svelte afterApply), showing
   * the next step.
   */
  function review() {
    if (d.busy) return;
    onreview();
  }
</script>

<Modal
  small
  class="a-gitc"
  labelledby="a-gitc-title"
  title="Git"
  titleId="a-gitc-title"
  onclose={close}
  closeDisabled={!!d.busy}>
  <div class="a-leave-body">
    <!-- A file list that folds after 6 rows ("Show all N"); `key` remembers
         which lists are unfolded. -->
    {#snippet gitFiles(key: string, files: { path: string; kind: string; both?: boolean }[])}
      <FolderFiles
        {files}
        all={d.unfolded.includes(key)}
        onshowall={() => d.unfolded.push(key)}
        leftOut={(d.view?.ok && d.view.data?.skippedFiles) || []} />
    {/snippet}
    <!-- git's error (or a refusal) right above the buttons of the step it
         concerns. -->
    {#snippet gitError(step: GitStep | null)}
      {#if d.error && d.errorStep === step}<pre class="a-gitc-out a-gitc-err" role="alert">{d.error}</pre>{/if}
    {/snippet}
    {#snippet checkAgainRow(step: GitStep, terminal = true)}
      {@render gitError(step)}
      <div class="a-row">
        {#if terminal}
          <button
            class="a-btn a-icon-btn"
            type="button"
            onclick={async () => {
              gitTermError = '';
              gitTermError = await openTerminalHere(context);
            }}>{@render terminalIcon()}{context.t(
              'Open in terminal',
              'Ouvrir dans le terminal',
              'Im Terminal öffnen',
              'Abrir en la terminal',
              'ターミナルで開く',
            )}</button>
        {/if}
        <button class="a-btn a-btn-ghost" type="button" disabled={!!d.busy} onclick={checkGitAgain}
          >{d.busy === 'check'
            ? context.t('Checking…', 'Vérification…', 'Wird geprüft…', 'Comprobando…', 'チェック中…')
            : context.t('Check again', 'Vérifier de nouveau', 'Erneut prüfen', 'Volver a comprobar', '再チェック')}</button>
      </div>
    {/snippet}
    <!-- Who signs a commit (a pull's merge commit too) when git doesn't know
         yet. -->
    {#snippet identityFields()}
      {#if v?.ok && v.git.ok && !v.git.identity}
        <span class="a-gitc-fl">{context.t(
          'Sign your commits as',
          'Signer vos validations en tant que',
          'Deine Commits erstellen als',
          'Firmar tus commits como',
          'コミットの署名者',
        )}</span>
        <span class="a-help"
          >{context.t(
            'Git doesn’t know who you are yet. Saved in this repository’s own settings only.',
            'Git ne sait pas encore qui vous êtes. Enregistré dans les réglages de ce dépôt seulement.',
            'Git weiß noch nicht, wer du bist. Wird nur in den Einstellungen dieses Repositorys gespeichert.',
            'Git aún no sabe quién eres. Se guarda solo en los ajustes propios de este repositorio.',
            'Gitにはまだユーザー情報がありません。このリポジトリ自体の設定にのみ保存されます。',
          )}</span>
        <div class="a-row">
          <input
            class="a-input a-grow"
            type="text"
            autocomplete="name"
            placeholder={context.t('Your name', 'Votre nom', 'Dein Name', 'Tu nombre', '名前')}
            aria-label={context.t('Your name', 'Votre nom', 'Dein Name', 'Tu nombre', '名前')}
            bind:value={d.name} />
          <input
            class="a-input a-grow"
            type="email"
            autocomplete="email"
            placeholder={context.t('Your email', 'Votre courriel', 'Deine E-Mail', 'Tu correo electrónico', 'メールアドレス')}
            aria-label={context.t('Your email', 'Votre courriel', 'Deine E-Mail', 'Tu correo electrónico', 'メールアドレス')}
            bind:value={d.email} />
        </div>
      {/if}
    {/snippet}
    <!-- An https remote: the username + token git asked for (a remembered one
         shows in the footer). -->
    {#snippet signInFields()}
      {#if v?.ok && v.git.ok && v.git.remote}
        {#if d.signIn}
          {@const si = d.signIn}
          {@const host = hostOf(si.origin)}
          <div class="a-gitc-signin">
            <span class="a-gitc-fl"
              >{context.t(
                `Sign in to ${host}`,
                `Se connecter à ${host}`,
                `Bei ${host} anmelden`,
                `Iniciar sesión en ${host}`,
                `${host}にサインイン`,
              )}</span>
            <span class="a-help"
              >{context.t(
                'Use a personal access token (GitHub, GitLab) or an app password (Bitbucket) with permission to push - not your account password. It goes to Git for this run only; the assistant can never see it.',
                'Utilisez un jeton d’accès personnel (GitHub, GitLab) ou un mot de passe d’application (Bitbucket) autorisé à pousser - pas le mot de passe de votre compte. Il est transmis à Git pour cette opération seulement ; l’assistant ne peut jamais le voir.',
                'Verwende ein persönliches Zugriffstoken (GitHub, GitLab) oder ein App-Passwort (Bitbucket) mit Push-Berechtigung - nicht dein Kontopasswort. Es geht nur für diesen Vorgang an Git; der Assistent kann es nie sehen.',
                'Usa un token de acceso personal (GitHub, GitLab) o una contraseña de app (Bitbucket) con permiso para hacer push - no la contraseña de tu cuenta. Se pasa a Git solo para esta ejecución; el asistente nunca puede verlo.',
                'プッシュ権限のある個人アクセストークン（GitHub、GitLab）またはアプリパスワード（Bitbucket）を使ってください（アカウントのパスワードではありません）。今回の実行でのみGitに渡され、アシスタントが見ることはできません。',
              )}</span>
            <div class="a-row">
              <input
                class="a-input a-grow"
                type="text"
                autocomplete="username"
                spellcheck="false"
                placeholder={context.t('Username', 'Nom d’utilisateur', 'Benutzername', 'Nombre de usuario', 'ユーザー名')}
                aria-label={context.t('Username', 'Nom d’utilisateur', 'Benutzername', 'Nombre de usuario', 'ユーザー名')}
                bind:value={si.username} />
              <input
                class="a-input a-grow"
                type="password"
                autocomplete="off"
                placeholder={context.t('Token', 'Jeton', 'Token', 'Token', 'トークン')}
                aria-label={context.t('Token', 'Jeton', 'Token', 'Token', 'トークン')}
                bind:value={si.token} />
            </div>
            <ToggleRow
              label={context.t('Remember on this computer', 'Mémoriser sur cet ordinateur', 'Auf diesem Computer merken', 'Recordar en este equipo', 'このコンピューターに記憶')}
              help={v.vaultEncrypted
                ? context.t(
                    `Kept encrypted in Tweakable’s secret vault and used for every pull and push to ${host}, until it is refused.`,
                    `Conservé chiffré dans le coffre de secrets de Tweakable et utilisé pour chaque récupération et poussée vers ${host}, jusqu’à ce qu’il soit refusé.`,
                    `Verschlüsselt im Geheimnistresor von Tweakable gespeichert und für jeden Pull und Push bei ${host} verwendet, bis es abgelehnt wird.`,
                    `Se guarda cifrado en el almacén de secretos de Tweakable y se usa para cada pull y push a ${host}, hasta que sea rechazado.`,
                    `Tweakableのシークレット保管庫に暗号化して保存され、拒否されるまで${host}へのすべてのプルとプッシュに使われます。`,
                  )
                : context.t(
                    'This computer offers no system keychain, so it would be stored unencrypted in Tweakable’s private data.',
                    'Cet ordinateur n’offre pas de trousseau système, il serait donc conservé non chiffré dans les données privées de Tweakable.',
                    'Dieser Computer bietet keinen System-Schlüsselbund, daher würde es unverschlüsselt in den privaten Daten von Tweakable gespeichert.',
                    'Este equipo no ofrece un llavero del sistema, así que se guardaría sin cifrar en los datos privados de Tweakable.',
                    'このコンピューターにはシステムのキーチェーンがないため、Tweakableの非公開データに暗号化されずに保存されます。',
                  )}
              bind:checked={si.remember}
              ariaLabel={context.t('Remember on this computer', 'Mémoriser sur cet ordinateur', 'Auf diesem Computer merken', 'Recordar en este equipo', 'このコンピューターに記憶')} />
          </div>
        {/if}
      {/if}
    {/snippet}
    {#snippet gitTile(
      kind: 'app' | 'folder' | 'remote',
      state: GitTileState,
      label: string,
      name: string,
      sub: string,
      line: string,
    )}
      <div class="a-gitc-tile" data-state={state} class:is-app={kind === 'app'}>
        <div class="a-gitc-tile-hd">
          {#if kind === 'app'}
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={GLYPH_PATH} fill="currentColor" />
              <circle cx="14.75" cy="10" r="1.48" fill="currentColor" />
            </svg>
          {:else if kind === 'folder'}
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="#f05133"
                d="M15.7 7.3 8.7.3a1 1 0 0 0-1.4 0L5.8 1.8l1.8 1.8a1.2 1.2 0 0 1 1.5 1.5l1.7 1.7a1.2 1.2 0 1 1-.7.7L8.5 5.9v4.3a1.2 1.2 0 1 1-1-.1V5.8a1.2 1.2 0 0 1-.6-1.6L5.1 2.4.3 7.3a1 1 0 0 0 0 1.4l7 7a1 1 0 0 0 1.4 0l7-7a1 1 0 0 0 0-1.4" />
            </svg>
          {:else}
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
              <circle cx="8" cy="8" r="6.25" />
              <path
                d="M1.75 8h12.5M8 1.75c1.9 1.7 2.9 3.8 2.9 6.25S9.9 12.55 8 14.25M8 1.75C6.1 3.45 5.1 5.55 5.1 8s1 4.55 2.9 6.25" />
            </svg>
          {/if}
          <span class="a-gitc-tile-k">{label}</span>
        </div>
        <div class="a-gitc-tile-v">{name}</div>
        {#if sub}<div class="a-gitc-tile-p">{sub}</div>{/if}
        {#if line}<div class="a-gitc-tile-st">{line}</div>{/if}
      </div>
    {/snippet}
    {#snippet gitLink(l: GitLink)}
      <div class="a-gitc-link" data-cls={l.cls} data-dir={l.dir ?? ''}>
        {#if !l.dir && l.cls === 'ok'}
          <svg class="a-gitc-mark" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="11" fill="currentColor" />
            <path
              d="M7 12.5l3.2 3.2L17 9"
              fill="none"
              stroke="#fff"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round" />
          </svg>
        {:else if !l.dir && l.cls === 'bad'}
          <svg class="a-gitc-mark" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="11" fill="currentColor" />
            <path d="M12 6.5v7" stroke="#fff" stroke-width="2.4" stroke-linecap="round" />
            <circle cx="12" cy="17.2" r="1.4" fill="#fff" />
          </svg>
        {:else}
          <div class="a-gitc-bar"></div>
        {/if}
        <span class="a-gitc-chip">{l.text}</span>
      </div>
    {/snippet}

    {#if !v}
      {#if d.error}
        <pre class="a-gitc-out a-gitc-err" role="alert">{d.error}</pre>
      {:else}
        <p class="a-help">{context.t('Checking the folder…', 'Vérification du dossier…', 'Ordner wird geprüft…', 'Comprobando la carpeta…', 'フォルダーをチェックしています…')}</p>
      {/if}
    {:else if !v.ok}
      <!-- No usable folder (gone, unlinked, refused): say so, how to fix it,
           and check again. -->
      <div class="a-gitc-step is-attention">
        <span class="a-gitc-eyebrow">{context.t(
          'Needs your attention',
          'Demande votre attention',
          'Erfordert deine Aufmerksamkeit',
          'Requiere tu atención',
          '要対応',
        )}</span>
        <h3>
          {v.problem?.reason === 'missing'
            ? context.t('The linked folder can’t be found', 'Le dossier lié est introuvable', 'Der verknüpfte Ordner wurde nicht gefunden', 'No se encuentra la carpeta vinculada', 'リンクされたフォルダーが見つかりません')
            : v.reason === 'not-linked'
              ? context.t('No folder is linked', 'Aucun dossier n’est lié', 'Kein Ordner verknüpft', 'No hay ninguna carpeta vinculada', 'リンクされたフォルダーがありません')
              : context.t('The linked folder can’t be used', 'Le dossier lié est inutilisable', 'Der verknüpfte Ordner kann nicht verwendet werden', 'No se puede usar la carpeta vinculada', 'リンクされたフォルダーを使用できません')}
        </h3>
        <p>
          {v.problem?.reason === 'missing'
            ? context.t(
                'It was moved, deleted, or is on a drive that isn’t connected. Put it back (or plug the drive in) and check again - or unlink it in Settings > Version control.',
                'Il a été déplacé, supprimé, ou se trouve sur un disque non connecté. Remettez-le en place (ou branchez le disque) et vérifiez de nouveau - ou déliez-le dans Paramètres > Gestion de versions.',
                'Er wurde verschoben, gelöscht oder liegt auf einem nicht verbundenen Laufwerk. Lege ihn zurück (oder schließe das Laufwerk an) und prüfe erneut - oder hebe die Verknüpfung unter Einstellungen > Versionsverwaltung auf.',
                'Se movió, se eliminó o está en una unidad que no está conectada. Vuelve a ponerla en su sitio (o conecta la unidad) y vuelve a comprobarlo, o desvincúlala en Ajustes > Control de versiones.',
                '移動または削除されたか、接続されていないドライブ上にあります。元に戻して（またはドライブを接続して）もう一度確認するか、設定 > バージョン管理でリンクを解除してください。',
              )
            : v.problem
              ? linkProblemText(context, v.problem)
              : context.t(
                  'Link a folder in Settings > Version control.',
                  'Liez un dossier dans Paramètres > Gestion de versions.',
                  'Verknüpfe einen Ordner unter Einstellungen > Versionsverwaltung.',
                  'Vincula una carpeta en Ajustes > Control de versiones.',
                  '設定 > バージョン管理でフォルダーをリンクしてください。',
                )}
        </p>
        {#if v.reason !== 'not-linked'}{@render checkAgainRow('not-linked', false)}{/if}
      </div>
    {:else}
      {@const n = gitNeeds(d)}
      {@const plan = gitPlan(d)}
      {@const step = plan[0] ?? null}
      {@const s = gitStrip(context, d)}
      {@const L = v.linked}
      {@const g = n.g}
      {@const st = n.st}
      {@const remoteName = n.remote ?? 'origin'}
      {@const later = plan.slice(1).map((p) => gitStepLater(context, p, d)).filter(Boolean)}
      {@const total = plan.length}
      <!-- Imported from here: the review is the import's SECOND step, so it is
           counted that way (and the import's result shows inside its card, as
           step 1 done) - not a fresh "1 of N" in the same place. -->
      {@const afterImport = step === 'review' && d.imported}
      {@const eyebrow = afterImport
        ? context.t(`Step 2 of ${total + 1}`, `Étape 2 sur ${total + 1}`, `Schritt 2 von ${total + 1}`, `Paso 2 de ${total + 1}`, `ステップ2/${total + 1}`)
        : total > 1
          ? context.t(`Next step · 1 of ${total}`, `Prochaine étape · 1 sur ${total}`, `Nächster Schritt · 1 von ${total}`, `Siguiente paso · 1 de ${total}`, `次のステップ（1/${total}）`)
          : context.t('Next step', 'Prochaine étape', 'Nächster Schritt', 'Siguiente paso', '次のステップ')}
      <!-- Where the three copies stand. -->
      <div class="a-gitc-strip" aria-label={context.t(
        'Where the copies stand',
        'Où en sont les copies',
        'Stand der Kopien',
        'Estado de las copias',
        'コピーの状態',
      )}>
        {@render gitTile(
          'app',
          s.app,
          context.t('This app', 'Cette application', 'Diese App', 'Esta app', 'このアプリ'),
          v.appName || context.t('This app', 'Cette application', 'Diese App', 'Esta app', 'このアプリ'),
          v.pending
            ? context.t('changes waiting for your review', 'changements en attente de votre examen', 'Änderungen, die auf deine Prüfung warten', 'cambios esperando tu revisión', '確認待ちの変更')
            : context.t('running, approved version', 'en cours, version approuvée', 'läuft, genehmigte Version', 'versión aprobada en ejecución', '実行中の承認済みバージョン'),
          s.app === 'ok'
            ? context.t('✓ Up to date', '✓ À jour', '✓ Aktuell', '✓ Actualizado', '✓ 最新')
            : s.app === 'behind'
              ? context.t('Needs an update', 'À mettre à jour', 'Update nötig', 'Requiere una actualización', '更新が必要')
              : context.t('Needs your attention', 'Demande votre attention', 'Erfordert deine Aufmerksamkeit', 'Requiere tu atención', '要対応'),
        )}
        {@render gitLink(s.a)}
        {@render gitTile(
          'folder',
          s.folder,
          context.t('Linked folder', 'Dossier lié', 'Verknüpfter Ordner', 'Carpeta vinculada', 'リンクされたフォルダー'),
          baseName(L.folder),
          L.folder,
          s.folder === 'ok'
            ? context.t('✓ Up to date', '✓ À jour', '✓ Aktuell', '✓ Actualizado', '✓ 最新')
            : s.folder === 'behind'
              ? context.t('Needs an update', 'À mettre à jour', 'Update nötig', 'Requiere una actualización', '更新が必要')
              : context.t('Needs your attention', 'Demande votre attention', 'Erfordert deine Aufmerksamkeit', 'Requiere tu atención', '要対応'),
        )}
        {@render gitLink(s.b)}
        {#if n.remote && g}
          {@render gitTile(
            'remote',
            s.remote,
            n.remote,
            g.remoteUrl ? baseName(g.remoteUrl) : n.remote,
            g.remoteUrl ?? '',
            s.remote === 'ok'
              ? context.t('✓ Up to date', '✓ À jour', '✓ Aktuell', '✓ Actualizado', '✓ 最新')
              : context.t('Needs an update', 'À mettre à jour', 'Update nötig', 'Requiere una actualización', '更新が必要'),
          )}
        {:else}
          {@render gitTile(
            'remote',
            'none',
            context.t('Remote', 'Dépôt distant', 'Remote', 'Remoto', 'リモート'),
            g ? context.t('none yet', 'aucun pour l’instant', 'noch keines', 'ninguno aún', 'まだなし') : context.t('none', 'aucun', 'keines', 'ninguno', 'なし'),
            g ? context.t(
              'commits stay on this computer',
              'les validations restent sur cet ordinateur',
              'Commits bleiben auf diesem Computer',
              'los commits se quedan en este equipo',
              'コミットはこのコンピューターに残ります',
            ) : '',
            g ? context.t('Add one to push', 'Ajoutez-en un pour pousser', 'Füge eines hinzu, um zu pushen', 'Añade uno para hacer push', 'プッシュするには追加してください') : '',
          )}
        {/if}
      </div>

      {#if d.notice && !afterImport}
        <p class="a-gitc-done" class:is-warn={d.noticeWarn} role="status">
          {#if !d.noticeWarn}<span aria-hidden="true">✓</span>{/if}
          {d.notice}
        </p>
      {/if}

      {#if step === null}
        <div class="a-gitc-sync">
          <svg class="a-gitc-sync-ck" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="11" fill="currentColor" />
            <path
              d="M7 12.5l3.2 3.2L17 9"
              fill="none"
              stroke="#fff"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round" />
          </svg>
          <div>
            <strong>{context.t('Everything is in sync', 'Tout est synchronisé', 'Alles ist synchron', 'Todo está sincronizado', 'すべて同期済み')}</strong>
            <span
              >{n.remote
                ? context.t(
                    `This app, the folder and ${remoteName} hold the same version. Nothing to import, commit or push.`,
                    `Cette application, le dossier et ${remoteName} contiennent la même version. Rien à importer, valider ou pousser.`,
                    `Diese App, der Ordner und ${remoteName} enthalten dieselbe Version. Nichts zu importieren, zu committen oder zu pushen.`,
                    `Esta app, la carpeta y ${remoteName} tienen la misma versión. No hay nada que importar ni de lo que hacer commit o push.`,
                    `このアプリ、フォルダー、${remoteName}は同じバージョンです。インポート、コミット、プッシュするものはありません。`,
                  )
                : context.t(
                    'This app and the folder hold the same version, and it is committed. Nothing to import or commit.',
                    'Cette application et le dossier contiennent la même version, et elle est validée. Rien à importer ni à valider.',
                    'Diese App und der Ordner enthalten dieselbe Version, und sie ist committet. Nichts zu importieren oder zu committen.',
                    'Esta app y la carpeta tienen la misma versión, y ya tiene su commit. No hay nada que importar ni de lo que hacer commit.',
                    'このアプリとフォルダーは同じバージョンで、コミット済みです。インポートやコミットするものはありません。',
                  )}</span>
          </div>
        </div>
      {:else if step === 'missing'}
        <div class="a-gitc-step is-attention">
          <span class="a-gitc-eyebrow">{context.t(
            'Needs your attention',
            'Demande votre attention',
            'Erfordert deine Aufmerksamkeit',
            'Requiere tu atención',
            '要対応',
          )}</span>
          <h3>{context.t('The linked folder can’t be found', 'Le dossier lié est introuvable', 'Der verknüpfte Ordner wurde nicht gefunden', 'No se encuentra la carpeta vinculada', 'リンクされたフォルダーが見つかりません')}</h3>
          <p>
            {context.t(
              'It was moved, deleted, or is on a drive that isn’t connected. Put it back (or plug the drive in), then check again.',
              'Il a été déplacé, supprimé, ou se trouve sur un disque non connecté. Remettez-le en place (ou branchez le disque), puis vérifiez de nouveau.',
              'Er wurde verschoben, gelöscht oder liegt auf einem nicht verbundenen Laufwerk. Lege ihn zurück (oder schließe das Laufwerk an) und prüfe dann erneut.',
              'Se movió, se eliminó o está en una unidad que no está conectada. Vuelve a ponerla en su sitio (o conecta la unidad) y vuelve a comprobarlo.',
              '移動または削除されたか、接続されていないドライブ上にあります。元に戻して（またはドライブを接続して）から、もう一度確認してください。',
            )}
          </p>
          {@render checkAgainRow('missing', false)}
        </div>
      {:else if step === 'export-error'}
        <div class="a-gitc-step is-attention">
          <span class="a-gitc-eyebrow">{context.t(
            'Needs your attention',
            'Demande votre attention',
            'Erfordert deine Aufmerksamkeit',
            'Requiere tu atención',
            '要対応',
          )}</span>
          <h3>{context.t(
            'The folder could not be updated',
            'Le dossier n’a pas pu être mis à jour',
            'Der Ordner konnte nicht aktualisiert werden',
            'No se pudo actualizar la carpeta',
            'フォルダーを更新できませんでした',
          )}</h3>
          {#if L.problem}
            <p>{linkProblemText(context, L.problem)}</p>
          {:else}
            <pre class="a-gitc-out">{L.error}</pre>
          {/if}
          {@render gitError('export-error')}
          <div class="a-row">
            <button class="a-btn" type="button" disabled={!!d.busy} onclick={() => exportFromGitDialog(false)}
              >{d.busy === 'update'
                ? context.t('Updating…', 'Mise à jour…', 'Wird aktualisiert…', 'Actualizando…', '更新しています…')
                : context.t('Try again', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')}</button>
          </div>
        </div>
      {:else if step === 'no-repo' && !v.git.ok}
        {@const why = v.git}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          <h3>
            {why.reason === 'no-git'
              ? context.t('Install Git', 'Installez Git', 'Installiere Git', 'Instalar Git', 'Gitをインストール')
              : why.reason === 'not-a-repo'
                ? context.t('Make the folder a Git repository', 'Faites du dossier un dépôt Git', 'Mache den Ordner zu einem Git-Repository', 'Convertir la carpeta en un repositorio de Git', 'フォルダーをGitリポジトリにする')
                : why.reason === 'not-repo-top'
                  ? context.t(
                      'The folder isn’t the top of its Git repository',
                      'Le dossier n’est pas la racine de son dépôt Git',
                      'Der Ordner ist nicht die oberste Ebene seines Git-Repositorys',
                      'La carpeta no es la raíz de su repositorio Git',
                      'フォルダーがGitリポジトリの最上位ではありません',
                    )
                  : context.t('Git reported an error', 'Git a signalé une erreur', 'Git hat einen Fehler gemeldet', 'Git informó de un error', 'Gitがエラーを報告しました')}
          </h3>
          <p>
            {why.reason === 'no-git'
              ? context.t(
                  'Git isn’t installed on this computer (or Tweakable can’t find it). Install it, then check again - or keep committing with your own tool.',
                  'Git n’est pas installé sur cet ordinateur (ou Tweakable ne le trouve pas). Installez-le, puis vérifiez de nouveau - ou continuez à valider avec votre propre outil.',
                  'Git ist auf diesem Computer nicht installiert (oder Tweakable findet es nicht). Installiere es und prüfe dann erneut - oder committe weiter mit deinem eigenen Werkzeug.',
                  'Git no está instalado en este equipo (o Tweakable no lo encuentra). Instálalo y vuelve a comprobarlo, o sigue haciendo commit con tu propia herramienta.',
                  'このコンピューターにGitがインストールされていません（またはTweakableが見つけられません）。インストールしてからもう一度確認するか、引き続き自分のツールでコミットしてください。',
                )
              : why.reason === 'not-a-repo'
                ? context.t(
                    'Run git init in it, or clone your remote repository there (on GitHub, create the repository empty: no README, license or .gitignore). Other version control tools (SVN, Mercurial…) work too; commit with your own tool.',
                    'Lancez git init dans le dossier, ou clonez-y votre dépôt distant (sur GitHub, créez le dépôt vide : sans README, licence ni .gitignore). Les autres outils de gestion de versions (SVN, Mercurial…) fonctionnent aussi ; validez avec votre propre outil.',
                    'Führe darin git init aus oder klone dein Remote-Repository dorthin (erstelle das Repository auf GitHub leer: ohne README, Lizenz oder .gitignore). Andere Versionsverwaltungen (SVN, Mercurial…) funktionieren auch; committe mit deinem eigenen Werkzeug.',
                    'Ejecuta git init en ella, o clona allí tu repositorio remoto (en GitHub, crea el repositorio vacío: sin README, licencia ni .gitignore). Otras herramientas de control de versiones (SVN, Mercurial…) también funcionan; haz commit con tu propia herramienta.',
                    'その中でgit initを実行するか、リモートリポジトリをそこにクローンしてください（GitHubでは、README、ライセンス、.gitignoreなしの空のリポジトリを作成してください）。ほかのバージョン管理ツール（SVN、Mercurial…）も使えます。コミットは自分のツールで行ってください。',
                  )
                : why.reason === 'not-repo-top'
                  ? context.t(
                      `It is inside the Git repository at ${why.top}. So that nothing else of that repository ends up in this app’s commits, Tweakable only commits a folder that is a repository’s top - commit with your own tool here.`,
                      `Il se trouve dans le dépôt Git ${why.top}. Pour que rien d’autre de ce dépôt ne se retrouve dans les validations de cette application, Tweakable ne valide qu’un dossier qui est la racine d’un dépôt - validez avec votre propre outil ici.`,
                      `Er liegt im Git-Repository unter ${why.top}. Damit nichts anderes aus diesem Repository in den Commits dieser App landet, committet Tweakable nur einen Ordner, der die oberste Ebene eines Repositorys ist - committe hier mit deinem eigenen Werkzeug.`,
                      `Está dentro del repositorio de Git en ${why.top}. Para que nada más de ese repositorio acabe en los commits de esta app, Tweakable solo hace commit de una carpeta que sea la raíz de un repositorio: aquí, haz commit con tu propia herramienta.`,
                      `これは${why.top}にあるGitリポジトリの中にあります。そのリポジトリのほかの内容がこのアプリのコミットに入らないよう、Tweakableはリポジトリの最上位のフォルダーしかコミットしません。ここでは自分のツールでコミットしてください。`,
                    )
                  : ''}
          </p>
          {#if why.reason === 'error' && why.error}<pre class="a-gitc-out">{why.error}</pre>{/if}
          {@render checkAgainRow('no-repo', why.reason !== 'no-git')}
        </div>
      {:else if step === 'in-progress' && g?.inProgress}
        {@const op = gitOpName(context, g.inProgress)}
        <div class="a-gitc-step is-attention">
          <span class="a-gitc-eyebrow">{context.t(
            'Finish this in your Git tool',
            'À terminer avec votre outil Git',
            'Schließe das in deinem Git-Werkzeug ab',
            'Termina esto en tu herramienta de Git',
            'Gitツールでこれを完了してください',
          )}</span>
          <h3>
            {context.t(
              `A ${op} is stopped half-way in the folder`,
              `Une opération Git (${op}) est arrêtée à mi-chemin dans le dossier`,
              `Eine Git-Operation (${op}) ist im Ordner auf halbem Weg angehalten`,
              `Una operación (${op}) quedó a medias en la carpeta`,
              `フォルダーで${op}が途中で止まっています`,
            )}
          </h3>
          <p>
            {st?.unmerged
              ? context.t(
                  'Some files still hold conflict markers. ',
                  'Des fichiers contiennent encore des marqueurs de conflit. ',
                  'Einige Dateien enthalten noch Konfliktmarkierungen. ',
                  'Algunos archivos aún contienen marcadores de conflicto. ',
                  '一部のファイルにまだ競合マーカーが残っています。',
                )
              : ''}{context.t(
              `Finish or abort the ${op} in your Git tool. Nothing is imported or committed meanwhile, so half-merged files never reach this app.`,
              `Terminez ou annulez l’opération (${op}) avec votre outil Git. Rien n’est importé ni validé entre-temps : des fichiers à moitié fusionnés n’atteignent jamais cette application.`,
              `Schließe den Vorgang (${op}) in deinem Git-Werkzeug ab oder brich ihn ab. Bis dahin wird nichts importiert oder committet, sodass halb zusammengeführte Dateien nie in diese App gelangen.`,
              `Termina o cancela la operación (${op}) en tu herramienta de Git. Mientras tanto no se importa nada ni se hace commit de nada, así que los archivos a medio fusionar nunca llegan a esta app.`,
              `Gitツールで${op}を完了するか中止してください。その間はインポートもコミットも一切行われないため、マージ途中のファイルがこのアプリに入ることはありません。`,
            )}
          </p>
          {@render checkAgainRow('in-progress')}
        </div>
      {:else if step === 'detached'}
        <div class="a-gitc-step is-attention">
          <span class="a-gitc-eyebrow">{context.t(
            'Finish this in your Git tool',
            'À terminer avec votre outil Git',
            'Schließe das in deinem Git-Werkzeug ab',
            'Termina esto en tu herramienta de Git',
            'Gitツールでこれを完了してください',
          )}</span>
          <h3>{context.t('No branch is checked out', 'Aucune branche n’est extraite', 'Kein Branch ausgecheckt', 'No hay ninguna rama activa', 'チェックアウトされたブランチがありません')}</h3>
          <p>
            {context.t(
              'The folder’s repository is on a detached HEAD. Check out a branch with your Git tool, then check again.',
              'Le dépôt du dossier est sur une HEAD détachée. Extrayez une branche avec votre outil Git, puis vérifiez de nouveau.',
              'Das Repository des Ordners ist auf einem losgelösten HEAD. Checke mit deinem Git-Werkzeug einen Branch aus und prüfe dann erneut.',
              'El repositorio de la carpeta está en un HEAD desacoplado. Cambia a una rama con tu herramienta de Git y vuelve a comprobarlo.',
              'フォルダーのリポジトリがdetached HEADの状態です。Gitツールでブランチをチェックアウトしてから、もう一度確認してください。',
            )}
          </p>
          {@render checkAgainRow('detached')}
        </div>
      {:else if step === 'exporting'}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          <h3>{context.t('Updating the folder…', 'Mise à jour du dossier…', 'Ordner wird aktualisiert…', 'Actualizando la carpeta…', 'フォルダーを更新しています…')}</h3>
          <p>
            {context.t(
              'Tweakable is writing this app’s approved version into the folder. The next step shows when it is done.',
              'Tweakable écrit la version approuvée de cette application dans le dossier. L’étape suivante s’affiche une fois terminé.',
              'Tweakable schreibt die genehmigte Version dieser App in den Ordner. Der nächste Schritt erscheint, sobald das erledigt ist.',
              'Tweakable está escribiendo la versión aprobada de esta app en la carpeta. El siguiente paso aparece cuando termine.',
              'Tweakableはこのアプリの承認済みバージョンをフォルダーに書き込んでいます。完了すると次の手順が表示されます。',
            )}
          </p>
        </div>
      {:else if step === 'conflict'}
        {@const cfiles = L.conflicts.map((p) => ({ path: p, kind: L.firstExport ? 'differs' : 'conflict' }))}
        <div class="a-gitc-step is-attention">
          <span class="a-gitc-eyebrow">{context.t(
            'Needs your choice',
            'Demande votre choix',
            'Erfordert deine Entscheidung',
            'Requiere tu elección',
            '選択が必要',
          )}</span>
          {#if L.firstExport}
            <h3>
              {L.conflictCount === 1
                ? context.t(
                    '1 file already in the folder differs from this app’s',
                    '1 fichier déjà dans le dossier diffère de celui de cette application',
                    '1 Datei im Ordner weicht von der dieser App ab',
                    '1 archivo que ya está en la carpeta difiere del de esta app',
                    'フォルダーにすでにある1件のファイルがこのアプリのものと異なります',
                  )
                : context.t(
                    `${L.conflictCount} files already in the folder differ from this app’s`,
                    `${L.conflictCount} fichiers déjà dans le dossier diffèrent de ceux de cette application`,
                    `${L.conflictCount} Dateien im Ordner weichen von denen dieser App ab`,
                    `${L.conflictCount} archivos que ya están en la carpeta difieren de los de esta app`,
                    `フォルダーにすでにある${L.conflictCount}件のファイルがこのアプリのものと異なります`,
                  )}
            </h3>
            <p>
              {context.t(
                'They have the same name as files of this app but a different content. Overwrite them with this app’s version, or unlink in Settings and choose another folder.',
                'Ils portent le même nom que des fichiers de cette application mais avec un contenu différent. Remplacez-les par la version de cette application, ou déliez dans les Paramètres et choisissez un autre dossier.',
                'Sie haben denselben Namen wie Dateien dieser App, aber einen anderen Inhalt. Überschreibe sie mit der Version dieser App oder hebe die Verknüpfung in den Einstellungen auf und wähle einen anderen Ordner.',
                'Tienen el mismo nombre que archivos de esta app, pero un contenido diferente. Sobrescríbelos con la versión de esta app, o desvincula la carpeta en Ajustes y elige otra.',
                'これらはこのアプリのファイルと同じ名前ですが、内容が異なります。このアプリのバージョンで上書きするか、設定でリンクを解除して別のフォルダーを選んでください。',
              )}
            </p>
          {:else}
            <h3>
              {#if L.conflictCount === 1 && L.conflicts[0]}
                <code>{L.conflicts[0]}</code>
                {context.t(
                  'was changed in the folder and in this app',
                  'a été modifié dans le dossier et dans cette application',
                  'wurde im Ordner und in dieser App geändert',
                  'se cambió en la carpeta y en esta app',
                  'フォルダーとこのアプリの両方で変更されました',
                )}
              {:else}
                {context.t(
                  `${L.conflictCount} files were changed in the folder and in this app`,
                  `${L.conflictCount} fichiers ont été modifiés dans le dossier et dans cette application`,
                  `${L.conflictCount} Dateien wurden im Ordner und in dieser App geändert`,
                  `${L.conflictCount} archivos se cambiaron en la carpeta y en esta app`,
                  `${L.conflictCount}件のファイルがフォルダーとこのアプリの両方で変更されました`,
                )}
              {/if}
            </h3>
            <p>
              {context.t(
                'Tweakable never mixes two versions of a file. Keep one side:',
                'Tweakable ne mélange jamais deux versions d’un fichier. Gardez un côté :',
                'Tweakable mischt nie zwei Versionen einer Datei. Behalte eine Seite:',
                'Tweakable nunca mezcla dos versiones de un archivo. Conserva uno de los dos lados:',
                'Tweakableはファイルの2つのバージョンを混ぜることはありません。どちらか一方を残してください：',
              )}
            </p>
          {/if}
          {#if L.conflictCount > 1 || L.firstExport}
            {@render gitFiles('conflict', cfiles)}
            {#if L.conflictCount > L.conflicts.length && d.unfolded.includes('conflict')}
              <span class="a-help"
                >{context.t(
                  `... and ${L.conflictCount - L.conflicts.length} more.`,
                  `... et ${L.conflictCount - L.conflicts.length} de plus.`,
                  `... und ${L.conflictCount - L.conflicts.length} weitere.`,
                  `... y ${L.conflictCount - L.conflicts.length} más.`,
                  `...ほか${L.conflictCount - L.conflicts.length}件。`,
                )}</span>
            {/if}
          {/if}
          {@render gitError('conflict')}
          {#snippet overwriteButtons()}
            <div class="a-row">
              {#if d.overwriteConfirm}
                <span class="a-gitc-confirm"
                  >{context.t(
                    'Edits in these files you haven’t committed are lost. Overwrite?',
                    'Les modifications de ces fichiers que vous n’avez pas validées sont perdues. Remplacer ?',
                    'Nicht committete Änderungen in diesen Dateien gehen verloren. Überschreiben?',
                    'Se perderán las ediciones sin commit de estos archivos. ¿Sobrescribir?',
                    'これらのファイルのコミットしていない編集は失われます。上書きしますか？',
                  )}</span>
                <button
                  class="a-btn a-btn-danger"
                  type="button"
                  disabled={!!d.busy || !L.pro}
                  onclick={() => exportFromGitDialog(true)}
                  >{d.busy === 'overwrite'
                    ? context.t('Overwriting…', 'Remplacement…', 'Wird überschrieben…', 'Sobrescribiendo…', '上書きしています…')
                    : context.t('Overwrite', 'Remplacer', 'Überschreiben', 'Sobrescribir', '上書き')}</button>
                <button class="a-btn a-btn-ghost" type="button" onclick={() => (d.overwriteConfirm = false)}
                  >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
              {:else}
                <button
                  class="a-btn a-btn-ghost"
                  type="button"
                  disabled={!!d.busy || !L.pro}
                  onclick={() => (d.overwriteConfirm = true)}
                  >{context.t('Overwrite the folder…', 'Remplacer le contenu du dossier…', 'Ordner überschreiben…', 'Sobrescribir la carpeta…', 'フォルダーを上書き…')}</button>
              {/if}
            </div>
          {/snippet}
          {#if L.firstExport}
            {@render overwriteButtons()}
          {:else}
            <div class="a-gitc-choices">
              <div class="a-gitc-choice">
                <h4>{context.t('Keep the folder’s version', 'Garder la version du dossier', 'Version des Ordners behalten', 'Conservar la versión de la carpeta', 'フォルダーのバージョンを残す')}</h4>
                <p>
                  {context.t(
                    'It replaces this app’s newer change. You review it before it runs.',
                    'Elle remplace le changement plus récent de cette application. Vous l’examinez avant qu’elle s’exécute.',
                    'Sie ersetzt die neuere Änderung dieser App. Du prüfst sie, bevor sie ausgeführt wird.',
                    'Reemplaza el cambio más reciente de esta app. Lo revisas antes de que se ejecute.',
                    'このアプリの新しい変更を置き換えます。実行前に確認できます。',
                  )}
                </p>
                {#if v.pending}
                  <p>
                    {context.t(
                      'This app has changes waiting for review - apply or discard them first.',
                      'Cette application a des changements en attente de revue - appliquez-les ou abandonnez-les d’abord.',
                      'Diese App hat Änderungen, die auf Prüfung warten - übernimm oder verwirf sie zuerst.',
                      'Esta app tiene cambios esperando revisión - aplícalos o descártalos primero.',
                      'このアプリには確認待ちの変更があります：先に適用するか破棄してください。',
                    )}
                  </p>
                {/if}
                <div class="a-row">
                  <button
                    class="a-btn"
                    type="button"
                    disabled={!!d.busy || v.pending}
                    onclick={importFromGitDialog}
                    >{d.busy === 'import'
                      ? context.t('Importing…', 'Importation…', 'Wird importiert…', 'Importando…', 'インポートしています…')
                      : context.t(
                          'Import the folder’s version',
                          'Importer la version du dossier',
                          'Version des Ordners importieren',
                          'Importar la versión de la carpeta',
                          'フォルダーのバージョンをインポート',
                        )}</button>
                </div>
              </div>
              <div class="a-gitc-choice">
                <h4>{context.t(
                  'Keep this app’s version',
                  'Garder la version de cette application',
                  'Version dieser App behalten',
                  'Conservar la versión de esta app',
                  'このアプリのバージョンを残す',
                )}</h4>
                <p>
                  {context.t(
                    'It is written over the folder’s. Edits you haven’t committed there are lost.',
                    'Elle est écrite par-dessus celle du dossier. Les modifications que vous n’y avez pas validées sont perdues.',
                    'Sie wird über die des Ordners geschrieben. Änderungen, die du dort nicht committet hast, gehen verloren.',
                    'Se escribe encima de la de la carpeta. Se perderán las ediciones sin commit que haya ahí.',
                    'フォルダーのバージョンを上書きします。そこでコミットしていない編集は失われます。',
                  )}
                </p>
                {@render overwriteButtons()}
              </div>
            </div>
            <p>
              {context.t(
                'To keep both: commit the folder’s edit, overwrite, then merge the two versions with your Git tool and import the result.',
                'Pour garder les deux : validez la modification du dossier, remplacez, puis fusionnez les deux versions avec votre outil Git et importez le résultat.',
                'Um beides zu behalten: Committe die Bearbeitung des Ordners, überschreibe, führe dann die beiden Versionen mit deinem Git-Werkzeug zusammen und importiere das Ergebnis.',
                'Para conservar ambas: haz commit de la edición de la carpeta, sobrescribe, luego fusiona las dos versiones con tu herramienta de Git e importa el resultado.',
                '両方を残すには：フォルダーの編集をコミットしてから上書きし、Gitツールで2つのバージョンをマージして結果をインポートしてください。',
              )}
            </p>
          {/if}
        </div>
      {:else if step === 'update'}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          <h3>
            {context.t(
              'Update the folder with this app’s approved version',
              'Mettez à jour le dossier avec la version approuvée de cette application',
              'Aktualisiere den Ordner mit der genehmigten Version dieser App',
              'Actualizar la carpeta con la versión aprobada de esta app',
              'このアプリの承認済みバージョンでフォルダーを更新',
            )}
          </h3>
          <p>
            {L.exportOnApply
              ? context.t(
                  'The folder doesn’t hold the version this app runs yet.',
                  'Le dossier ne contient pas encore la version que cette application exécute.',
                  'Der Ordner enthält die Version, die diese App ausführt, noch nicht.',
                  'La carpeta aún no contiene la versión que ejecuta esta app.',
                  'フォルダーには、このアプリが実行しているバージョンがまだありません。',
                )
              : context.t(
                  'Automatic updates are off (Settings > Version control), so the folder doesn’t hold the version this app runs yet.',
                  'Les mises à jour automatiques sont désactivées (Paramètres > Gestion de versions), le dossier ne contient donc pas encore la version que cette application exécute.',
                  'Automatische Updates sind aus (Einstellungen > Versionsverwaltung), daher enthält der Ordner noch nicht die Version, die diese App ausführt.',
                  'Las actualizaciones automáticas están desactivadas (Ajustes > Control de versiones), así que la carpeta aún no tiene la versión que ejecuta esta app.',
                  '自動更新がオフ（設定 > バージョン管理）のため、フォルダーにはまだこのアプリが実行しているバージョンがありません。',
                )}
          </p>
          {@render gitError('update')}
          <div class="a-row">
            <button
              class="a-btn"
              type="button"
              disabled={!!d.busy || !L.pro}
              onclick={() => exportFromGitDialog(false)}
              >{d.busy === 'update'
                ? context.t('Updating…', 'Mise à jour…', 'Wird aktualisiert…', 'Actualizando…', '更新しています…')
                : context.t(
                    'Update the folder now',
                    'Mettre à jour le dossier maintenant',
                    'Ordner jetzt aktualisieren',
                    'Actualizar la carpeta ahora',
                    '今すぐフォルダーを更新',
                  )}</button>
          </div>
        </div>
      {:else if step === 'pull'}
        {@const nb = st?.behind ?? 0}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          <h3>
            {nb > 1
              ? context.t(
                  `Get the ${nb} new commits from ${remoteName}`,
                  `Récupérez les ${nb} nouvelles validations de ${remoteName}`,
                  `Hole die ${nb} neuen Commits von ${remoteName}`,
                  `Obtener los ${nb} commits nuevos de ${remoteName}`,
                  `${remoteName}から${nb}件の新しいコミットを取得`,
                )
              : nb === 1
              ? context.t(
                  `Get the new commit from ${remoteName}`,
                  `Récupérez la nouvelle validation de ${remoteName}`,
                  `Hole den neuen Commit von ${remoteName}`,
                  `Obtener el commit nuevo de ${remoteName}`,
                  `${remoteName}から1件の新しいコミットを取得`,
                )
              : context.t(
                  `Get the new commits from ${remoteName}`,
                  `Récupérez les nouvelles validations de ${remoteName}`,
                  `Hole die neuen Commits von ${remoteName}`,
                  `Obtener los nuevos commits de ${remoteName}`,
                  `${remoteName}から新しいコミットを取得`,
                )}
          </h3>
          <p>
            {d.pushBehind
              ? context.t(
                  'Another computer pushed while you worked here, so your push was refused. ',
                  'Un autre ordinateur a poussé pendant que vous travailliez ici, votre poussée a donc été refusée. ',
                  'Ein anderer Computer hat gepusht, während du hier gearbeitet hast, daher wurde dein Push abgelehnt. ',
                  'Otro equipo hizo push mientras trabajabas aquí, así que se rechazó tu push. ',
                  'ここで作業している間にほかのコンピューターがプッシュしたため、プッシュは拒否されました。',
                )
              : context.t(
                  `${remoteName} had commits this folder doesn’t have at your last fetch. `,
                  `${remoteName} avait des validations que ce dossier n’a pas lors de votre dernière récupération. `,
                  `${remoteName} hatte bei deinem letzten Fetch Commits, die dieser Ordner nicht hat. `,
                  `En tu último fetch, ${remoteName} tenía commits que esta carpeta no tiene. `,
                  `前回のフェッチ時、${remoteName}にはこのフォルダーにないコミットがありました。`,
                )}{context.t(
              'Pull merges them into your folder with your own Git. It never overwrites anything; if both sides changed the same lines, Git stops and you finish the merge in your Git tool.',
              'Récupérer les fusionne dans votre dossier avec votre propre Git. Rien n’est jamais écrasé ; si les mêmes lignes ont changé des deux côtés, Git s’arrête et vous terminez la fusion avec votre outil Git.',
              '„Pullen“ führt sie mit deinem eigenen Git in deinen Ordner zusammen. Es überschreibt nie etwas; wenn beide Seiten dieselben Zeilen geändert haben, hält Git an und du schließt das Zusammenführen in deinem Git-Werkzeug ab.',
              'Al hacer pull, se fusionan en tu carpeta con tu propio Git. Nunca se sobrescribe nada; si ambos lados cambiaron las mismas líneas, Git se detiene y terminas la fusión en tu herramienta de Git.',
              'プルすると、お使いのGitでそれらがフォルダーにマージされます。何も上書きしません。両方で同じ行が変更されていた場合はGitが停止するので、Gitツールでマージを完了してください。',
            )}
          </p>
          {@render identityFields()}
          {@render gitError('pull')}
          {@render signInFields()}
          <div class="a-row">
            <button class="a-btn" type="button" disabled={!!d.busy} onclick={() => runGitDialog('pull')}
              >{d.busy === 'pull'
                ? context.t('Pulling…', 'Récupération…', 'Wird gepullt…', 'Haciendo pull…', 'プルしています…')
                : d.signIn
                  ? context.t('Sign in and pull', 'Se connecter et récupérer', 'Anmelden und pullen', 'Iniciar sesión y hacer pull', 'サインインしてプル')
                  : context.t('Pull', 'Récupérer', 'Pullen', 'Hacer pull', 'プル')}</button>
          </div>
        </div>
      {:else if step === 'review'}
        <div class="a-gitc-step">
          {#if afterImport}
            <p class="a-gitc-prev" class:is-warn={d.noticeWarn} role="status">
              <span class="a-gitc-prev-ck" aria-hidden="true">✓</span>
              <span
                ><strong>{context.t(
                  'Step 1 done',
                  'Étape 1 terminée',
                  'Schritt 1 erledigt',
                  'Paso 1 hecho',
                  'ステップ1完了',
                )}</strong>{#if d.notice}{optionSep(context)}{d.notice}{/if}</span>
            </p>
          {/if}
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          {#if d.imported}
            <h3>{context.t(
              'Review and apply the imported changes',
              'Examinez et appliquez les changements importés',
              'Prüfe und übernimm die importierten Änderungen',
              'Revisar y aplicar los cambios importados',
              'インポートした変更を確認して適用',
            )}</h3>
            <p>
              {context.t(
                'They are in this app as changes waiting for your review - nothing from the folder runs before you apply it. Review and apply them, then this dialog shows the next step.',
                'Ils sont dans cette application comme changements en attente de votre examen - rien du dossier ne s’exécute avant que vous l’appliquiez. Examinez-les et appliquez-les, puis ce dialogue affiche l’étape suivante.',
                'Sie liegen in dieser App als Änderungen vor, die auf deine Prüfung warten - nichts aus dem Ordner läuft, bevor du es übernimmst. Prüfe und übernimm sie, dann zeigt dieser Dialog den nächsten Schritt.',
                'Están en esta app como cambios esperando tu revisión - nada de la carpeta se ejecuta antes de que lo apliques. Revísalos y aplícalos; después, este cuadro de diálogo muestra el siguiente paso.',
                'これらは確認待ちの変更としてこのアプリに入っています：適用するまで、フォルダーからのものは何も実行されません。確認して適用すると、このダイアログに次の手順が表示されます。',
              )}
            </p>
          {:else}
            <h3>
              {context.t(
                'Review the changes waiting in this app first',
                'Examinez d’abord les changements en attente dans cette application',
                'Prüfe zuerst die Änderungen, die in dieser App warten',
                'Revisa primero los cambios pendientes en esta app',
                '先にこのアプリで待機中の変更を確認',
              )}
            </h3>
            <p>
              {context.t(
                'This app has changes waiting for review. Apply or discard them, then import the folder’s changes.',
                'Cette application a des changements en attente de revue. Appliquez-les ou abandonnez-les, puis importez les changements du dossier.',
                'Diese App hat Änderungen, die auf Prüfung warten. Übernimm oder verwirf sie und importiere dann die Änderungen des Ordners.',
                'Esta app tiene cambios esperando revisión. Aplícalos o descártalos y luego importa los cambios de la carpeta.',
                'このアプリには確認待ちの変更があります。適用するか破棄してから、フォルダーの変更をインポートしてください。',
              )}
            </p>
          {/if}
          <div class="a-row" class:a-gitc-path={afterImport && importLabel}>
            {#if afterImport && importLabel}
              <!-- Step 1's button stays where it was, done and inactive; the
                   arrow leads to step 2's. -->
              <button class="a-btn" type="button" disabled
                ><span class="a-gitc-path-ck" aria-hidden="true">✓</span> {importLabel}</button>
              <span class="a-gitc-path-arrow" aria-hidden="true">➙</span>
            {/if}
            <button class="a-btn a-gitc-path-next" type="button" disabled={!!d.busy} onclick={review}
              >{context.t('Review changes', 'Examiner les changements', 'Änderungen prüfen', 'Revisar cambios', '変更を確認')}</button>
          </div>
        </div>
      {:else if step === 'import' && v.incoming?.refused}
        <div class="a-gitc-step is-attention">
          <span class="a-gitc-eyebrow">{context.t(
            'Needs your attention',
            'Demande votre attention',
            'Erfordert deine Aufmerksamkeit',
            'Requiere tu atención',
            '要対応',
          )}</span>
          <h3>{context.t(
            'The folder’s changes can’t be imported yet',
            'Les changements du dossier ne peuvent pas encore être importés',
            'Die Änderungen des Ordners können noch nicht importiert werden',
            'Los cambios de la carpeta aún no se pueden importar',
            'フォルダーの変更はまだインポートできません',
          )}</h3>
          <p>{importFailText(context, v.incoming.refused)}</p>
          {@render checkAgainRow('import')}
        </div>
      {:else if step === 'import' && v.incoming}
        {@const inc = v.incoming.files}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          {#if inc.length === 0}
            <!-- Data only: nothing to review, a replace goes in at once. -->
            <h3>{context.t(
              'Bring your folder’s data into this app',
              'Apportez les données de votre dossier dans cette application',
              'Hol die Daten deines Ordners in diese App',
              'Traer a esta app los datos de tu carpeta',
              'フォルダーのデータをこのアプリに取り込む',
            )}</h3>
            <p>
              {context.t(
                'The folder holds data for this app that differs from the data here - saved on your other computer, or from an older commit you checked out. There is no code to review: if you replace your data, it goes in at once and the app restarts.',
                'Le dossier contient des données de cette application différentes de celles d’ici - enregistrées sur votre autre ordinateur, ou venant d’une ancienne validation que vous avez extraite. Il n’y a aucun code à examiner : si vous remplacez vos données, elles entrent tout de suite et l’application redémarre.',
                'Der Ordner enthält Daten dieser App, die sich von den Daten hier unterscheiden - auf deinem anderen Computer gespeichert oder aus einem älteren Commit, den du ausgecheckt hast. Es gibt keinen Code zu prüfen: Wenn du deine Daten ersetzt, werden sie sofort eingespielt und die App startet neu.',
                'La carpeta contiene datos de esta app distintos de los de aquí - guardados en tu otro equipo, o de un commit anterior que sacaste con checkout. No hay código que revisar: si reemplazas tus datos, entran al instante y la app se reinicia.',
                'フォルダーには、ここにあるデータとは異なるこのアプリのデータがあります（別のコンピューターで保存されたもの、またはチェックアウトした古いコミットのもの）。確認するコードはありません：データを置き換えると、すぐに取り込まれてアプリが再起動します。',
              )}
            </p>
          {:else}
            <h3>{context.t(
              'Bring your folder’s changes into this app',
              'Apportez les changements de votre dossier dans cette application',
              'Hol die Änderungen deines Ordners in diese App',
              'Traer a esta app los cambios de tu carpeta',
              'フォルダーの変更をこのアプリに取り込む',
            )}</h3>
            <p>
              {context.t(
                'Changes made in the folder that this app doesn’t have yet - your own edits, a pull, a branch switch. You review them before they run.',
                'Des changements faits dans le dossier que cette application n’a pas encore - vos propres modifications, une récupération, un changement de branche. Vous les examinez avant qu’ils s’exécutent.',
                'Im Ordner gemachte Änderungen, die diese App noch nicht hat - deine eigenen Bearbeitungen, ein Pull, ein Branch-Wechsel. Du prüfst sie, bevor sie laufen.',
                'Cambios hechos en la carpeta que esta app aún no tiene - tus propias ediciones, un pull, un cambio de rama. Los revisas antes de que se ejecuten.',
                'フォルダーで行われた、このアプリにまだない変更（自分で行った編集、プル、ブランチの切り替え）です。実行される前に確認します。',
              )}
            </p>
          {/if}
          {#if inc.length > 0}{@render gitFiles('import', inc)}{/if}
          {#if v.incoming.data}
            <IncomingDataChoice
              data={v.incoming.data}
              choice={d.dataChoice ?? v.incoming.data.suggested}
              onchoice={(c) => (d.dataChoice = c)}
              where="git"
              alone={inc.length === 0} />
          {/if}
          {@render gitError('import')}
          <div class="a-row">
            <button class="a-btn" type="button" disabled={!!d.busy} onclick={importFromGitDialog}
              >{d.busy === 'import' ? context.t(
                'Importing…',
                'Importation…',
                'Wird importiert…',
                'Importando…',
                'インポートしています…',
              ) : importButtonText()}</button>
          </div>
        </div>
      {:else if step === 'commit' && g && st}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          <h3>
            {st.initial
              ? context.t(
                  'Commit this app to your repository',
                  'Validez cette application dans votre dépôt',
                  'Committe diese App in dein Repository',
                  'Hacer commit de esta app en tu repositorio',
                  'このアプリをリポジトリにコミット',
                )
              : n.commitPushes
                ? context.t('Commit and push the changes', 'Validez et poussez les changements', 'Committe und pushe die Änderungen', 'Hacer commit y push de los cambios', '変更をコミットしてプッシュ')
                : context.t('Commit the changes', 'Validez les changements', 'Committe die Änderungen', 'Hacer commit de los cambios', '変更をコミット')}
          </h3>
          <p>
            {st.initial
              ? context.t(
                  'The folder is a new Git repository. This first commit holds the whole app.',
                  'Le dossier est un nouveau dépôt Git. Cette première validation contient toute l’application.',
                  'Der Ordner ist ein neues Git-Repository. Dieser erste Commit enthält die ganze App.',
                  'La carpeta es un repositorio Git nuevo. Este primer commit contiene toda la app.',
                  'フォルダーは新しいGitリポジトリです。この最初のコミットにはアプリ全体が含まれます。',
                )
              : context.t(
                  'Everything changed in the folder is committed - your own files there too.',
                  'Tout ce qui a changé dans le dossier est validé - vos propres fichiers aussi.',
                  'Alles, was sich im Ordner geändert hat, wird committet - auch deine eigenen Dateien dort.',
                  'Se hace commit de todo lo que cambió en la carpeta, también de tus propios archivos que haya ahí.',
                  'フォルダー内で変更されたものはすべてコミットされます（そこにある自分のファイルも含みます）。',
                )}{n.remote && n.behind
              ? gap +
                context.t(
                  `Only a commit for now: ${remoteName} has new commits, so a push would be refused - pull them next.`,
                  `Seulement une validation pour l’instant : ${remoteName} a de nouvelles validations, une poussée serait donc refusée - récupérez-les ensuite.`,
                  `Vorerst nur ein Commit: ${remoteName} hat neue Commits, daher würde ein Push abgelehnt - pulle sie als Nächstes.`,
                  `Por ahora solo un commit: ${remoteName} tiene commits nuevos, así que un push se rechazaría - haz pull de ellos a continuación.`,
                  `今回はコミットのみです：${remoteName}に新しいコミットがあるため、プッシュは拒否されます。次にそれらをプルしてください。`,
                )
              : ''}
          </p>
          {@render gitFiles('commit', st.files)}
          {#if d.view?.ok && d.view.data}
            {@const data = d.view.data}
            <!-- Pro "Commit the data too": what this commit does with the app's
                 data in tweakable-data/. -->
            {#if data.action === 'error'}
              <p class="a-help a-host-err"
                >{context.t(
                  `The data could not be written to tweakable-data/: ${data.error}`,
                  `Les données n'ont pas pu être écrites dans tweakable-data/ : ${data.error}`,
                  `Die Daten konnten nicht in tweakable-data/ geschrieben werden: ${data.error}`,
                  `No se pudieron escribir los datos en tweakable-data/: ${data.error}`,
                  `データをtweakable-data/に書き込めませんでした：${data.error}`,
                )}</p>
            {:else if data.action === 'removed'}
              <p class="a-help"
                >{context.t(
                  '“Commit the data too” is off: tweakable-data/ was removed from the folder, and this commit removes it from the repository (older snapshots stay in its history).',
                  '« Valider aussi les données » est désactivé : tweakable-data/ a été retiré du dossier, et cette validation le retire du dépôt (les anciennes copies restent dans son historique).',
                  '„Auch die Daten committen“ ist aus: tweakable-data/ wurde aus dem Ordner entfernt, und dieser Commit entfernt es aus dem Repository (ältere Stände bleiben in seinem Verlauf).',
                  '“Hacer commit también de los datos” está desactivado: tweakable-data/ se quitó de la carpeta, y este commit lo quita del repositorio (las instantáneas anteriores quedan en su historial).',
                  '「データもコミット」がオフです：tweakable-data/はフォルダーから削除され、このコミットでリポジトリからも削除されます（以前のスナップショットは履歴に残ります）。',
                )}</p>
            {:else if data.total !== null}
              {@const size = dataSizeText(context, data.total)}
              <p class="a-help{data.verdict === 'ok' ? '' : ' a-host-err'}"
                >{context.t(
                  `Your data is committed too: ${size} in tweakable-data/.`,
                  `Vos données sont validées aussi : ${size} dans tweakable-data/.`,
                  `Deine Daten werden auch committet: ${size} in tweakable-data/.`,
                  `Tus datos también van en el commit: ${size} en tweakable-data/.`,
                  `データもコミットされます（tweakable-data/内の${size}）。`,
                )}{data.skipped?.length
                  ? gap + dataSkippedText(context, data.skipped)
                  : ''}{data.verdict === 'refuse'
                  ? gap + dataSizeRefusal(context, data)
                  : data.verdict === 'warn'
                    ? gap + dataSizeWarning(context, data)
                    : ''}</p>
            {/if}
          {/if}
          {@render identityFields()}
          <label class="a-gitc-fl" for="a-gitc-msg">{context.t(
            'Commit message',
            'Message de validation',
            'Commit-Nachricht',
            'Mensaje de commit',
            'コミットメッセージ',
          )}</label>
          <textarea
            id="a-gitc-msg"
            class="a-input a-gitc-msg"
            rows={Math.min(8, Math.max(2, d.message.split('\n').length + 1))}
            bind:value={d.message}></textarea>
          {@render gitError('commit')}
          {#if n.commitPushes}{@render signInFields()}{/if}
          <div class="a-row">
            {#if n.commitPushes}
              <button class="a-btn" type="button" disabled={!!d.busy} onclick={() => runGitDialog('commit-push')}
                >{d.busy === 'commit-push'
                  ? context.t('Committing and pushing…', 'Validation et poussée…', 'Wird committet und gepusht…', 'Haciendo commit y push…', 'コミットしてプッシュしています…')
                  : d.signIn
                    ? context.t('Commit, sign in and push', 'Valider, se connecter et pousser', 'Committen, anmelden und pushen', 'Hacer commit, iniciar sesión y hacer push', 'コミットしてサインインし、プッシュ')
                    : context.t('Commit and push', 'Valider et pousser', 'Committen und pushen', 'Hacer commit y push', 'コミットしてプッシュ')}</button>
              <button class="a-btn a-btn-ghost" type="button" disabled={!!d.busy} onclick={() => runGitDialog('commit')}
                >{d.busy === 'commit'
                  ? context.t('Committing…', 'Validation…', 'Wird committet…', 'Haciendo commit…', 'コミットしています…')
                  : context.t('Commit only', 'Valider seulement', 'Nur committen', 'Solo hacer commit', 'コミットのみ')}</button>
            {:else}
              <button class="a-btn" type="button" disabled={!!d.busy} onclick={() => runGitDialog('commit')}
                >{d.busy === 'commit' ? context.t('Committing…', 'Validation…', 'Wird committet…', 'Haciendo commit…', 'コミットしています…') : context.t(
                  'Commit',
                  'Valider',
                  'Committen',
                  'Hacer commit',
                  'コミット',
                )}</button>
            {/if}
          </div>
        </div>
      {:else if step === 'push' && st}
        {@const ahead = st.ahead ?? 0}
        <div class="a-gitc-step">
          <span class="a-gitc-eyebrow">{eyebrow}</span>
          <h3>{context.t(`Push to ${remoteName}`, `Poussez vers ${remoteName}`, `Nach ${remoteName} pushen`, `Hacer push a ${remoteName}`, `${remoteName}にプッシュ`)}</h3>
          <p>
            {st.upstream === null
              ? context.t(
                  `The branch ${st.branch} was never pushed. The first push sets its upstream.`,
                  `La branche ${st.branch} n’a jamais été poussée. La première poussée définit sa branche amont.`,
                  `Der Branch ${st.branch} wurde nie gepusht. Der erste Push legt seinen Upstream fest.`,
                  `Nunca se hizo push de la rama ${st.branch}. El primer push configura su upstream.`,
                  `ブランチ${st.branch}は一度もプッシュされていません。最初のプッシュでアップストリームが設定されます。`,
                )
              : ahead === 1
              ? context.t(
                  `1 commit on ${st.branch} not pushed yet.`,
                  `1 validation sur ${st.branch} pas encore poussée.`,
                  `1 Commit auf ${st.branch} noch nicht gepusht.`,
                  `1 commit en ${st.branch} aún sin push.`,
                  `${st.branch}に未プッシュのコミットが1件あります。`,
                )
              : context.t(
                  `${ahead} commits on ${st.branch} not pushed yet.`,
                  `${ahead} validations sur ${st.branch} pas encore poussées.`,
                  `${ahead} Commits auf ${st.branch} noch nicht gepusht.`,
                  `${ahead} commits en ${st.branch} aún sin push.`,
                  `${st.branch}に未プッシュのコミットが${ahead}件あります。`,
                )}
          </p>
          {@render gitError('push')}
          {@render signInFields()}
          <div class="a-row">
            <button class="a-btn" type="button" disabled={!!d.busy || n.behind} onclick={() => runGitDialog('push')}
              >{d.busy === 'push'
                ? context.t('Pushing…', 'Poussée…', 'Wird gepusht…', 'Haciendo push…', 'プッシュしています…')
                : d.signIn
                  ? context.t('Sign in and push', 'Se connecter et pousser', 'Anmelden und pushen', 'Iniciar sesión y hacer push', 'サインインしてプッシュ')
                  : context.t('Push', 'Pousser', 'Pushen', 'Hacer push', 'プッシュ')}</button>
          </div>
        </div>
      {/if}

      {#if later.length > 0}
        <div class="a-gitc-then">
          <span class="a-gitc-then-k">{context.t('After that', 'Ensuite', 'Danach', 'Después de eso', 'その後')}</span>
          <!-- Numbered on from the step card's "1 of N" / "2 of N", so the
               count reads as one sequence. -->
          <ol start={afterImport ? 3 : 2}>
            {#each later as item, i (i)}<li>{item}</li>{/each}
          </ol>
        </div>
      {/if}
      {#if g && !n.remote && (step === null || step === 'commit')}
        <p class="a-gitc-note">
          {context.t(
            'No remote yet, so commits stay on this computer. To push, add one with your Git tool: git remote add origin <address>',
            'Pas encore de dépôt distant, les validations restent donc sur cet ordinateur. Pour pousser, ajoutez-en un avec votre outil Git : git remote add origin <adresse>',
            'Noch kein Remote, daher bleiben Commits auf diesem Computer. Um zu pushen, füge mit deinem Git-Werkzeug eines hinzu: git remote add origin <Adresse>',
            'Aún no hay ningún remoto, así que los commits se quedan en este equipo. Para hacer push, añade uno con tu herramienta de Git: git remote add origin <dirección>',
            'リモートがまだないため、コミットはこのコンピューターに残ります。プッシュするには、Gitツールでリモートを追加してください：git remote add origin <address>',
          )}
        </p>
      {/if}
      {#if d.error && !(d.errorStep === step && step && GIT_STEPS_WITH_ERROR.has(step))}
        <!-- An error no card shows (its step is not the one on screen, or that
             card has no buttons) shows at the end. -->
        <pre class="a-gitc-out a-gitc-err" role="alert">{d.error}</pre>
      {/if}
    {/if}
  </div>
  <!-- The folder in the system file manager or the user's terminal (their own
       Git tool), whenever it is usable; and a remembered https sign-in with its
       Forget. -->
  {#if v?.ok}
  <footer class="a-gitc-foot">
    <button class="a-btn a-btn-ghost a-icon-btn" type="button" onclick={() => window.shell.openLinkedFolder()}
      >{@render folderIcon()}{context.t('Open folder', 'Ouvrir le dossier', 'Ordner öffnen', 'Abrir carpeta', 'フォルダーを開く')}</button>
    <button
      class="a-btn a-btn-ghost a-icon-btn"
      type="button"
      onclick={async () => {
        gitTermError = '';
        gitTermError = await openTerminalHere(context);
      }}>{@render terminalIcon()}{context.t('Open in terminal', 'Ouvrir dans le terminal', 'Im Terminal öffnen', 'Abrir en la terminal', 'ターミナルで開く')}</button>
    {#if v?.ok && v.origin && v.savedSignIn && !d.signIn}
      {@const origin = v.origin}
      {@const host = hostOf(origin)}
      <span class="a-help a-gitc-saved">
        {context.t(
          `Signed in to ${host} as ${v.savedSignIn.username} (remembered on this computer).`,
          `Connecté à ${host} en tant que ${v.savedSignIn.username} (mémorisé sur cet ordinateur).`,
          `Bei ${host} als ${v.savedSignIn.username} angemeldet (auf diesem Computer gespeichert).`,
          `Sesión iniciada en ${host} como ${v.savedSignIn.username} (recordada en este equipo).`,
          `${host}に${v.savedSignIn.username}としてサインイン済み（このコンピューターに記憶済み）。`,
        )}
        <button class="a-check-link" type="button" disabled={!!d.busy} onclick={() => forgetGitSignIn(origin)}
          >{context.t('Forget', 'Oublier', 'Vergessen', 'Olvidar', '削除')}</button>
      </span>
    {/if}
    {#if gitTermError}<p class="a-help a-error-line" role="alert">{gitTermError}</p>{/if}
  </footer>
  {/if}
</Modal>

<style>
  /*
   * The Git dialog: as tall as its content (up to the window; the body
   * scrolls), Open folder / Open in terminal in a footer.
   */
  :global(.a-gitc) .a-leave-body {
    flex: 1 1 auto;
    min-height: 0;
    padding: 18px 22px 20px;
    gap: 14px;
  }
  .a-gitc-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 22px 14px;
    border-top: 1px solid var(--border-faint);
  }
  .a-gitc-saved {
    margin-left: auto;
  }
  .a-gitc-foot .a-error-line {
    flex-basis: 100%;
    margin: 0;
  }
  /*
   * The strip: this app - the linked folder - the remote, on a recessed band,
   * so it reads as a diagram of where the copies stand - never as one more card
   * like the step below it.
   */
  .a-gitc-strip {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(150px, auto) minmax(0, 1fr) minmax(150px, auto) minmax(0, 1fr);
    align-items: center;
    padding: 14px;
    border-radius: 10px;
    background: light-dark(#e6e6ea, #19191c);
  }
  .a-gitc-tile {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    padding: 9px 11px 10px;
    border: 2px solid var(--border);
    border-radius: 10px;
    background: var(--surface-sunken);
  }
  .a-gitc-tile.is-app {
    background: light-dark(#fbeee8, #3a261d);
  }
  .a-gitc-tile-hd {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .a-gitc-tile-hd svg {
    width: 16px;
    height: 16px;
    flex: none;
  }
  .a-gitc-tile-k {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .a-gitc-tile.is-app .a-gitc-tile-k,
  .a-gitc-tile.is-app .a-gitc-tile-hd svg {
    color: var(--accent-text);
  }
  .a-gitc-tile-v {
    font-size: 14px;
    font-weight: 700;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .a-gitc-tile-p {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 10.5px;
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }
  .a-gitc-tile-st {
    font-size: 11px;
    font-weight: 600;
  }
  /*
   * A tile's state, the same for all three: solid green = up to date; dashed
   * amber + italic name = needs an update (the arrow points at it); red = needs
   * your attention; dashed grey = there is none.
   */
  .a-gitc-tile[data-state='ok'] {
    border-color: light-dark(#1a7f37, #4ac26b);
    color: light-dark(#1a1a1a, #4ac26b);
  }
  .a-gitc-tile[data-state='ok'] .a-gitc-tile-st {
    color: light-dark(#1a7f37, #4ac26b);
  }
  .a-gitc-tile[data-state='behind'] {
    border-style: dashed;
    border-color: light-dark(#9a5b00, #f0b75a);
    color: light-dark(#1a1a1a, #f0b75a);
  }
  .a-gitc-tile[data-state='behind'] .a-gitc-tile-st {
    color: light-dark(#9a5b00, #f0b75a);
  }
  .a-gitc-tile[data-state='behind'] .a-gitc-tile-v {
    font-style: italic;
  }
  .a-gitc-tile[data-state='bad'] {
    border-color: light-dark(#9a2020, #ff8a8a);
    color: light-dark(#1a1a1a, #ff8a8a);
  }
  .a-gitc-tile[data-state='bad'] .a-gitc-tile-st {
    color: light-dark(#9a2020, #ff8a8a);
  }
  .a-gitc-tile[data-state='none'] {
    border-style: dashed;
  }
  .a-gitc-tile[data-state='none'] .a-gitc-tile-st {
    color: var(--text-muted);
  }
  /*
   * Between two tiles: a short bar with an arrowhead at the copy that is behind
   * (or a check / "!" circle when nothing moves), and a bold pill label below
   * it.
   */
  .a-gitc-link {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    min-width: 0;
    padding: 0 10px;
    color: var(--text-muted);
  }
  .a-gitc-link[data-cls='ok'] {
    color: light-dark(#1a7f37, #4ac26b);
  }
  .a-gitc-link[data-cls='todo'] {
    color: light-dark(#9a5b00, #f0b75a);
  }
  .a-gitc-link[data-cls='bad'] {
    color: light-dark(#9a2020, #ff8a8a);
  }
  .a-gitc-bar {
    position: relative;
    width: 56px;
    max-width: 100%;
    height: 3px;
    border-radius: 2px;
    background: var(--border);
  }
  .a-gitc-link:not([data-cls='none']) .a-gitc-bar {
    background: currentColor;
  }
  .a-gitc-bar::after {
    content: '';
    position: absolute;
    top: 50%;
    width: 0;
    height: 0;
    border-top: 7px solid transparent;
    border-bottom: 7px solid transparent;
    transform: translateY(-50%);
  }
  .a-gitc-link[data-dir='left'] .a-gitc-bar::after {
    left: -4px;
    border-right: 11px solid currentColor;
  }
  .a-gitc-link[data-dir='right'] .a-gitc-bar::after {
    right: -4px;
    border-left: 11px solid currentColor;
  }
  .a-gitc-mark {
    width: 24px;
    height: 24px;
    flex: none;
  }
  .a-gitc-chip {
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12.5px;
    font-weight: 700;
    line-height: 1.3;
    text-align: center;
    white-space: nowrap;
    background: light-dark(#e7e7ea, #34343a);
  }
  @media (max-width: 860px) {
    .a-gitc-chip {
      white-space: normal;
    }
  }
  .a-gitc-link[data-cls='ok'] .a-gitc-chip {
    background: var(--ok-bg);
  }
  .a-gitc-link[data-cls='todo'] .a-gitc-chip {
    background: light-dark(#fdf3e2, #2c2721);
  }
  .a-gitc-link[data-cls='bad'] .a-gitc-chip {
    background: light-dark(#fbeeee, #2d2323);
  }
  @media (max-width: 640px) {
    .a-gitc-strip {
      grid-template-columns: minmax(0, 1fr);
      gap: 8px;
    }
    .a-gitc-bar {
      display: none;
    }
  }
  /*
   * The one "Next step" card (red-edged when it needs the user's attention or
   * choice).
   */
  .a-gitc-step {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    border: 1px solid var(--border-subtle);
    border-radius: 10px;
    background: var(--surface);
  }
  /*
   * The import's review step: the Import button stays (done, inactive), and an
   * arrow + "Review changes" slide in at its right - the path from step 1 to
   * step 2.
   */
  .a-gitc-path {
    align-items: center;
  }
  .a-gitc-path-ck {
    font-weight: 700;
  }
  .a-gitc-path-arrow {
    font-size: 18px;
    line-height: 1;
    color: light-dark(#c2542c, #e8794f);
  }
  .a-gitc-path .a-gitc-path-arrow,
  .a-gitc-path .a-gitc-path-next {
    animation: a-gitc-next 0.35s ease-out both;
  }
  .a-gitc-path .a-gitc-path-next {
    animation-delay: 0.12s;
  }
  @keyframes a-gitc-next {
    from {
      opacity: 0;
      transform: translateX(-10px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .a-gitc-path .a-gitc-path-arrow,
    .a-gitc-path .a-gitc-path-next {
      animation: none;
    }
  }
  .a-gitc-step .a-gitc-prev {
    max-width: none;
    display: flex;
    align-items: baseline;
    gap: 7px;
    margin: 0 0 4px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border-subtle);
    font-size: 12.5px;
    color: var(--text-muted);
  }
  .a-gitc-prev strong {
    color: light-dark(#1a7f37, #4ac26b);
  }
  .a-gitc-prev-ck {
    font-weight: 700;
    color: light-dark(#1a7f37, #4ac26b);
  }
  .a-gitc-prev.is-warn strong,
  .a-gitc-prev.is-warn .a-gitc-prev-ck {
    color: light-dark(#9a5b00, #f0b75a);
  }
  .a-gitc-step.is-attention {
    border-color: light-dark(#9a2020, #ff8a8a);
  }
  .a-gitc-eyebrow {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--accent-text);
  }
  .a-gitc-step h3 {
    margin: 0;
    font-size: 15px;
    text-wrap: balance;
  }
  .a-gitc-step :global(p) {
    margin: 0;
    font-size: 12.5px;
    color: var(--text-muted);
    max-width: 78ch;
  }
  .a-gitc-fl {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
  }
  .a-gitc-confirm {
    font-size: 12px;
    color: var(--confirm-text);
  }
  .a-gitc-signin {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .a-gitc-choices {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  @media (max-width: 640px) {
    .a-gitc-choices {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .a-gitc-choice {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 11px 12px;
    border: 1px solid var(--border-subtle);
    border-radius: 8px;
    background: var(--surface-sunken);
  }
  .a-gitc-choice h4 {
    margin: 0;
    font-size: 13px;
  }
  .a-gitc-choice p {
    font-size: 12px;
  }
  .a-gitc-choice .a-row {
    margin-top: auto;
  }
  .a-gitc-then {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .a-gitc-then-k {
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .a-gitc-then ol {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding-left: 18px;
    font-size: 12.5px;
    color: var(--text-muted);
  }
  .a-gitc-sync {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 14px 16px;
    border-radius: 10px;
    background: var(--ok-bg);
    color: light-dark(#1a7f37, #4ac26b);
  }
  .a-gitc-sync-ck {
    width: 26px;
    height: 26px;
    flex: none;
  }
  .a-gitc-sync strong {
    display: block;
  }
  .a-gitc-sync span {
    font-size: 12.5px;
  }
  .a-gitc-done {
    margin: 0;
    font-size: 12.5px;
    font-weight: 600;
    color: light-dark(#1a7f37, #4ac26b);
  }
  .a-gitc-done.is-warn {
    color: light-dark(#9a5b00, #f0b75a);
  }
  .a-gitc-note {
    margin: 0;
    padding: 8px 10px;
    border-radius: 6px;
    font-size: 12px;
    background: var(--info-bg);
    color: var(--info-text);
  }
  .a-gitc-msg {
    resize: vertical;
  }
  .a-gitc-out {
    margin: 0;
    max-height: 300px;
    overflow: auto;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--surface-alt);
    color: var(--code-text);
    border: 1px solid var(--code-border);
    font-size: 11.5px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .a-gitc-out.a-gitc-err {
    color: light-dark(#b00, #f87171);
    font-family: inherit;
    font-size: 12px;
  }
</style>
