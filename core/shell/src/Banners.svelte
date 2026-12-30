<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The strips below the toolbar, in this order: crash recovery (the app is down),
  "Restart to finish the update" (a newer core was installed over this running
  one), a new official version of the app waiting for the user's decision (its
  conflicts with the user's changes; then "Update done" when that decision left
  nothing to review), a data request waiting for the user (a change to the app's
  data an agent proposes, or rows of it an agent asks to see - the built-in
  assistant or a terminal one, which has no chat to show it in; then "Your data
  was changed", with its Undo), the AI is not configured yet, and the first-run
  technical-level question. Before the data requests: changes to the app that
  wait for the user although the apply mode is automatic, because the assistant
  made them after reading text from outside (the outside-text guard, core
  outside-guard.ts). Crash recovery and the core update are followed here
  (seed + the core's pushes); `crashState` is bindable because App keeps the
  other banners and Connect an AI away while the app is down.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { ai } from './ai.svelte';
  import { panel, saveConfig } from './panel.svelte';
  import UpdateChoices from './UpdateChoices.svelte';
  import DataRequest from './DataRequest.svelte';
  import {
    doneHeadline,
    doneTitleLine,
    effectSummary,
    requestHeadline,
    seriesUndoNote,
  } from './data-request-text';
  import { updateFailureText } from './official-update-text';
  import { hotHeldText } from './outside-guard-text';
  import type {
    DataRequestsState,
    OfficialUpdateBrief,
    OfficialUpdateState,
    RecoveryState,
  } from '../../src/shell-bridge';

  let {
    crashState = $bindable(null),
    aiReady,
    connectShown,
    hotHeld = false,
    reviewBusy = false,
    onreview,
    onaisettings,
    onguidedsetup,
    onassistupdate,
  }: {
    /**
     * The app's crash / failed start; null = the app is fine.
     */
    crashState?: RecoveryState | null;
    /**
     * Is an AI usable (App's checkAiReady)? null = not checked yet.
     */
    aiReady: boolean | null;
    /**
     * The "Connect an AI" screen is up: it replaces the setup banner.
     */
    connectShown: boolean;
    /**
     * The apply mode is automatic, and changes wait for Apply all the same
     * (the outside-text guard); `reviewBusy` = they cannot be reviewed yet (the
     * assistant is still at work, an apply is running).
     */
    hotHeld?: boolean;
    reviewBusy?: boolean;
    onreview?: () => void;
    onaisettings: () => void;
    onguidedsetup: () => void;
    /**
     * The core laid the update out for the Assistant: send it the request.
     */
    onassistupdate: (brief: OfficialUpdateBrief) => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * Crash recovery: the banner persists inside the assistant even after the
   * native recovery dialog is dismissed, keeping the one-click roll back
   * reachable.
   */
  let restoringCrash = $state(false);
  let restoreCrashError = $state('');
  /**
   * A newer core was installed over this running one (install-swap.ts): the
   * banner asks for a restart, the only way to run the new core (and, on Linux,
   * to give the terminal agent a working cage again).
   */
  let coreUpdated = $state(false);
  let restartingCore = $state(false);

  /**
   * A new official version of the app waiting for the user's decision on its
   * conflicts with their changes (null = none): the Assistant combines them,
   * the user chooses file by file (UpdateChoices), or the update is dropped.
   */
  let officialUpdate = $state<OfficialUpdateState | null>(null);
  let updateBusy = $state(false);
  let updateError = $state('');
  let choosingFiles = $state(false);
  /**
   * The words of an update decided with nothing left to review (the choices
   * kept the app's code as it is - core app-update.ts keptUpdateMilestone):
   * applied at once, said here until OK ('' = none).
   */
  let updateRecorded = $state('');

  /**
   * The data requests (core data-request-flow.ts): a change an agent proposes
   * or rows it asks to see, waiting for the user, and the last change that ran
   * while it can be undone.
   * `dataDialog` = which dialog is open over them.
   */
  let dataRequests = $state<DataRequestsState>({ pending: null, done: null });
  let dataDialog = $state<'request' | 'undo' | null>(null);

  async function assistUpdate() {
    if (updateBusy) return;
    updateBusy = true;
    updateError = '';
    try {
      const res = await window.shell.assistOfficialUpdate();
      if (res.ok && res.brief) onassistupdate(res.brief);
      else updateError = updateFailureText(context, res);
    } catch {
      updateError = updateFailureText(context, { ok: false, reason: 'error' });
    } finally {
      updateBusy = false;
    }
  }

  async function chooseUpdate(choices: Record<string, 'mine' | 'new'>) {
    if (updateBusy) return;
    updateBusy = true;
    updateError = '';
    try {
      const res = await window.shell.chooseOfficialUpdate(choices);
      if (res.ok) {
        choosingFiles = false;
        updateRecorded = res.recorded ?? '';
      } else updateError = updateFailureText(context, res);
    } catch {
      updateError = updateFailureText(context, { ok: false, reason: 'error' });
    } finally {
      updateBusy = false;
    }
  }

  async function cancelUpdate() {
    if (updateBusy) return;
    await window.shell.cancelOfficialUpdate();
  }

  async function restoreLastWorkingVersion() {
    if (restoringCrash) return;
    restoringCrash = true;
    restoreCrashError = '';
    try {
      const res = await window.shell.restoreLastGood();
      // On success the relaunch clears the banner via onAppCrashed(null); on
      // failure keep the banner up and surface why (the app is still down, so
      // the message must not vanish silently).
      if (!res.ok) restoreCrashError = res.error || context.t(
        'Restore failed.',
        'La restauration a échoué.',
        'Wiederherstellen fehlgeschlagen.',
        'Error al restaurar.',
        '復元に失敗しました。',
      );
    } catch {
      restoreCrashError = context.t('Restore failed.', 'La restauration a échoué.', 'Wiederherstellen fehlgeschlagen.', 'Error al restaurar.', '復元に失敗しました。');
    } finally {
      restoringCrash = false;
    }
  }

  onMount(() => {
    // Seed the crash banner (a first-launch crash can precede this listener) +
    // follow the live pushes. A push clears restoreCrashError so a stale
    // failure never lingers on a new crash.
    void window.shell.getRecoveryState().then((s) => (crashState = s));
    const offCrash = window.shell.onAppCrashed((s) => {
      crashState = s;
      restoreCrashError = '';
    });
    void window.shell.getCoreUpdated().then((u) => (coreUpdated = u));
    const offUpdated = window.shell.onCoreUpdated(() => (coreUpdated = true));
    void window.shell.getOfficialUpdate().then((u) => (officialUpdate = u));
    const offOfficial = window.shell.onOfficialUpdate((u) => {
      officialUpdate = u;
      updateError = '';
      if (!u) choosingFiles = false;
      else updateRecorded = '';
    });
    void window.shell.getDataRequests().then((s) => (dataRequests = s));
    const offData = window.shell.onDataRequests((s) => {
      dataRequests = s;
      if (dataDialog === 'undo' && !s.done) dataDialog = null;
    });
    return () => {
      offCrash();
      offUpdated();
      offOfficial();
      offData();
    };
  });
</script>

{#if crashState}
  <!-- Crash recovery: the app crashed / failed to start. This persists inside
       the assistant after the native recovery dialog is dismissed, keeping the
       one-click roll back reachable. Cleared by the core (onAppCrashed null)
       once a window shows. -->
  <div class="a-crash" role="alert">
    <div class="a-crash-head">
      <span class="a-crash-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
          <path
            d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
        </svg>
      </span>
      <div class="a-crash-text">
        <strong>{context.t('The app is not running', "L'application ne fonctionne pas", 'Die App läuft nicht', 'La app no está en ejecución', 'アプリが実行されていません')}</strong>
        <span>{crashState.message}</span>
        {#if restoreCrashError}<span class="a-crash-err">{restoreCrashError}</span>{/if}
      </div>
    </div>
    <div class="a-crash-actions">
      {#if crashState.canRestore}
        <button
          class="a-btn"
          type="button"
          disabled={restoringCrash}
          onclick={restoreLastWorkingVersion}>
          {restoringCrash
            ? context.t('Restoring...', 'Restauration...', 'Wird wiederhergestellt...', 'Restaurando...', '復元しています...')
            : context.t(
                'Restore the last working version',
                'Restaurer la dernière version fonctionnelle',
                'Letzte funktionierende Version wiederherstellen',
                'Restaurar la última versión que funcionaba',
                '最後に動作したバージョンを復元',
              )}
        </button>
      {:else}
        <span class="a-crash-hint">
          {context.t(
            'No earlier working version is available - open the change history to roll back, or ask the assistant to fix it.',
            "Aucune version fonctionnelle antérieure n'est disponible - ouvrez l'historique des changements pour revenir en arrière, ou demandez à l'assistant de corriger.",
            'Keine frühere funktionierende Version verfügbar - öffne den Änderungsverlauf, um zurückzusetzen, oder bitte den Assistenten, es zu beheben.',
            'No hay ninguna versión anterior que funcione - abre el historial de cambios para revertir, o pide al asistente que lo arregle.',
            '以前の動作していたバージョンがありません。変更履歴を開いて戻すか、アシスタントに修正を依頼してください。',
          )}
        </span>
      {/if}
    </div>
  </div>
{/if}

{#if coreUpdated}
  <!-- A newer core was installed over this running one (install-swap.ts). This
       one keeps running its old files, but it is stale, and on Linux its
       terminal agent's cage no longer covers the new core folder (its hooks
       fail with "Permission denied"): only a restart fixes it. Never cleared -
       the restart is the way out. -->
  <div class="a-setup" role="alert">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 3v6h-6" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>{context.t(
          'Restart to finish the update',
          'Redémarrez pour terminer la mise à jour',
          'Neu starten, um das Update abzuschließen',
          'Reiniciar para terminar la actualización',
          '再起動してアップデートを完了',
        )}</strong>
        <span>
          {context.t(
            'A new version of Tweakable was installed while this one was running. Until you restart, the assistant may fail to run some commands.',
            "Une nouvelle version de Tweakable a été installée pendant que celle-ci était ouverte. Tant que vous ne redémarrez pas, l'assistant risque de ne pas pouvoir exécuter certaines commandes.",
            'Eine neue Version von Tweakable wurde installiert, während diese lief. Bis du neu startest, kann der Assistent einige Befehle möglicherweise nicht ausführen.',
            'Se instaló una nueva versión de Tweakable mientras esta estaba en ejecución. Hasta que reinicies, puede que el asistente no logre ejecutar algunos comandos.',
            '実行中にTweakableの新しいバージョンがインストールされました。再起動するまで、アシスタントが一部のコマンドを実行できないことがあります。',
          )}
        </span>
      </div>
    </div>
    <div class="a-setup-actions">
      <button
        class="a-btn"
        type="button"
        disabled={restartingCore}
        onclick={() => {
          restartingCore = true;
          void window.shell.restartAfterCoreUpdate();
        }}>
        {restartingCore
          ? context.t('Restarting...', 'Redémarrage...', 'Wird neu gestartet...', 'Reiniciando...', '再起動しています...')
          : context.t('Restart now', 'Redémarrer maintenant', 'Jetzt neu starten', 'Reiniciar ahora', '今すぐ再起動')}
      </button>
    </div>
  </div>
{/if}

{#if officialUpdate && !crashState}
  <!-- A new official version of this app and the user's changes touch the
       same places in some files (app-update.ts updateCopyKeepingChanges):
       the rest is combined; the user decides how to finish. Each way leaves
       a pending change for the usual review. Cleared by the core's push. -->
  <div class="a-setup a-setup-info" role="alert">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M6 3v12" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>
          {context.t(
            `Version ${officialUpdate.version ?? '?'}: a decision is needed`,
            `Version ${officialUpdate.version ?? '?'} : une décision est nécessaire`,
            `Version ${officialUpdate.version ?? '?'}: Eine Entscheidung ist nötig`,
            `Versión ${officialUpdate.version ?? '?'}: hace falta una decisión`,
            `バージョン${officialUpdate.version ?? '?'}：判断が必要です`,
          )}
        </strong>
        <span>
          {officialUpdate.conflicts.length === 1
            ? context.t(
                'The new version and your changes touch the same places in 1 file. Everything else is combined. Choose how to finish - you review the result before it is applied.',
                "La nouvelle version et vos modifications touchent les mêmes endroits dans 1 fichier. Tout le reste est combiné. Choisissez comment terminer - vous vérifiez le résultat avant qu'il soit appliqué.",
                'Die neue Version und deine Änderungen betreffen dieselben Stellen in 1 Datei. Alles andere wird zusammengeführt. Wähle, wie es abgeschlossen werden soll - du prüfst das Ergebnis, bevor es übernommen wird.',
                'La nueva versión y tus cambios tocan los mismos lugares en 1 archivo. Todo lo demás se combina. Elige cómo terminar - revisas el resultado antes de que se aplique.',
                '新しいバージョンとあなたの変更が、1個のファイルで同じ箇所を変更しています。それ以外はすべて統合されました。完了方法を選んでください：結果は適用前に確認できます。',
              )
            : context.t(
                `The new version and your changes touch the same places in ${officialUpdate.conflicts.length} files. Everything else is combined. Choose how to finish - you review the result before it is applied.`,
                `La nouvelle version et vos modifications touchent les mêmes endroits dans ${officialUpdate.conflicts.length} fichiers. Tout le reste est combiné. Choisissez comment terminer - vous vérifiez le résultat avant qu'il soit appliqué.`,
                `Die neue Version und deine Änderungen betreffen dieselben Stellen in ${officialUpdate.conflicts.length} Dateien. Alles andere wird zusammengeführt. Wähle, wie es abgeschlossen werden soll - du prüfst das Ergebnis, bevor es übernommen wird.`,
                `La nueva versión y tus cambios tocan los mismos lugares en ${officialUpdate.conflicts.length} archivos. Todo lo demás se combina. Elige cómo terminar - revisas el resultado antes de que se aplique.`,
                `新しいバージョンとあなたの変更が、${officialUpdate.conflicts.length}個のファイルで同じ箇所を変更しています。それ以外はすべて統合されました。完了方法を選んでください：結果は適用前に確認できます。`,
              )}
        </span>
        {#if aiReady !== true && !ai.terminalMode}
          <span>
            {context.t(
              'Connect an AI and the assistant can combine them for you.',
              "Connectez une IA et l'assistant pourra les combiner pour vous.",
              'Verbinde eine KI, dann kann der Assistent sie für dich zusammenführen.',
              'Conecta una IA y el asistente puede combinarlos por ti.',
              'AIを接続すると、アシスタントが統合してくれます。',
            )}
          </span>
        {/if}
        {#if updateError && !choosingFiles}<span class="a-crash-err">{updateError}</span>{/if}
      </div>
    </div>
    <div class="a-setup-actions">
      <button
        class="a-btn"
        type="button"
        disabled={updateBusy || (aiReady !== true && !ai.terminalMode)}
        onclick={assistUpdate}>
        {context.t('Let the assistant combine them', "Laisser l'assistant les combiner", 'Vom Assistenten zusammenführen lassen', 'Dejar que el asistente los combine', 'アシスタントに統合させる')}
      </button>
      <button
        class="a-btn a-btn-ghost"
        type="button"
        disabled={updateBusy}
        onclick={() => {
          updateError = '';
          choosingFiles = true;
        }}>
        {context.t('Choose file by file', 'Choisir fichier par fichier', 'Dateiweise auswählen', 'Elegir archivo por archivo', 'ファイルごとに選択')}
      </button>
      <button class="a-btn a-btn-ghost" type="button" disabled={updateBusy} onclick={cancelUpdate}>
        {context.t('Cancel the update', 'Annuler la mise à jour', 'Update abbrechen', 'Cancelar la actualización', 'アップデートをキャンセル')}
      </button>
    </div>
  </div>
  {#if choosingFiles}
    <UpdateChoices
      update={officialUpdate}
      busy={updateBusy}
      error={updateError}
      onconfirm={chooseUpdate}
      oncancel={() => (choosingFiles = false)} />
  {/if}
{/if}

{#if hotHeld}
  <!-- The user chose "Apply automatically", and these changes wait for them
       all the same: the assistant made them after reading text a stranger may
       have written (core outside-guard.ts). Cleared by the core's push, once
       they are applied or discarded. -->
  <div class="a-setup a-setup-info a-hot-held" role="alert">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M12 3 4 6v6c0 4.5 3.2 8 8 9 4.8-1 8-4.5 8-9V6l-8-3Z" />
          <path d="M12 9v4" />
          <path d="M12 16h.01" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>{hotHeldText(context).title}</strong>
        <span>{hotHeldText(context).body}</span>
      </div>
    </div>
    <div class="a-setup-actions">
      <button class="a-btn" type="button" disabled={reviewBusy} onclick={() => onreview?.()}>
        {context.t('Review changes', 'Examiner les changements', 'Änderungen prüfen', 'Revisar cambios', '変更を確認')}
      </button>
    </div>
  </div>
{/if}

{#if dataRequests.pending}
  <!-- An agent proposes a change to the app's data, which it cannot make
       itself, or asks to see rows of it, which it cannot open
       (data-request-flow.ts). The words in quotes are the AI's. Nothing
       happens until the user opens it and chooses. Cleared by the core's
       push, once it is decided or replaced. -->
  <div class="a-setup a-setup-info a-data-request" role="alert">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <ellipse cx="12" cy="5" rx="8" ry="3" />
          <path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
          <path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>
          {requestHeadline(context, dataRequests.pending)}
        </strong>
        <span>
          {context.t(
            `"${dataRequests.pending.title}"`, `« ${dataRequests.pending.title} »`, `„${dataRequests.pending.title}“`, `“${dataRequests.pending.title}”`, `「${dataRequests.pending.title}」`,
          )}
        </span>
        <span>
          {dataRequests.pending.kind === 'read'
            ? context.t(
                'Nothing is shared until you decide.',
                "Rien n'est partagé tant que vous n'avez pas décidé.",
                'Nichts wird geteilt, bis du entscheidest.',
                'Nada se comparte hasta que tú lo decidas.',
                '決めるまでは何も共有されません。',
              )
            : context.t(
                'Nothing changes until you decide.',
                "Rien ne change tant que vous n'avez pas décidé.",
                'Nichts ändert sich, bis du entscheidest.',
                'Nada cambia hasta que tú lo decidas.',
                '決めるまでは何も変わりません。',
              )}
        </span>
      </div>
    </div>
    <div class="a-setup-actions">
      <button class="a-btn" type="button" onclick={() => (dataDialog = 'request')}>
        {context.t('Review the request', 'Voir la demande', 'Anfrage prüfen', 'Revisar la solicitud', 'リクエストを確認')}
      </button>
    </div>
  </div>
{/if}

{#if dataRequests.done && !dataRequests.done.hidden}
  <!-- The last data request that ran: said until OK, with its Undo (which
       stays in Settings > Containment afterwards, for 30 days). One the user
       let run without asking says so, and several in a row are one banner:
       the Undo takes them all back. -->
  <div class="a-setup a-setup-info a-data-done" role="status">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>{doneHeadline(context, dataRequests.done)}</strong>
        <span>{doneTitleLine(context, dataRequests.done)}</span>
        <span>{effectSummary(context, dataRequests.done.tables)}</span>
        {#if dataRequests.done.count > 1}
          <span>{seriesUndoNote(context, dataRequests.done)}</span>
        {/if}
      </div>
    </div>
    <div class="a-setup-actions">
      <button class="a-btn a-btn-ghost" type="button" onclick={() => (dataDialog = 'undo')}>
        {context.t('Undo...', 'Annuler...', 'Rückgängig...', 'Deshacer...', '元に戻す...')}
      </button>
      <button
        class="a-btn a-btn-ghost"
        type="button"
        onclick={() => {
          if (dataRequests.done) void window.shell.hideDataRequestDone(dataRequests.done.id);
        }}>
        {context.t('OK', 'OK', 'OK', 'Aceptar', 'OK')}
      </button>
    </div>
  </div>
{/if}

{#if dataDialog === 'request'}
  <DataRequest request={dataRequests.pending} onclose={() => (dataDialog = null)} />
{:else if dataDialog === 'undo' && dataRequests.done}
  <DataRequest undo={dataRequests.done} onclose={() => (dataDialog = null)} />
{/if}

{#if updateRecorded && !officialUpdate && !crashState}
  <!-- The update decided above left the app's code as it is: there was
       nothing to review, so it was recorded and applied at once. Say so
       (otherwise the banner would just vanish), until OK. -->
  <div class="a-setup a-setup-info" role="status">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>{context.t('Update done', 'Mise à jour effectuée', 'Update abgeschlossen', 'Actualización completada', 'アップデート完了')}</strong>
        <span>{updateRecorded}</span>
      </div>
    </div>
    <div class="a-setup-actions">
      <button class="a-btn a-btn-ghost" type="button" onclick={() => (updateRecorded = '')}>
        {context.t('OK', 'OK', 'OK', 'Aceptar', 'OK')}
      </button>
    </div>
  </div>
{/if}

{#if aiReady === false && !crashState && !ai.terminalMode && !connectShown}
  <!-- AI-not-configured guard: no provider/model has a working key or
       subscription yet, so the assistant cannot talk to any model. Surface it
       prominently (a first-run user would otherwise only find out by sending a
       message and getting an error) with a one-click path into the AI settings.
       Cleared automatically once a credential is in place (checkAiReady flips
       ready). -->
  <div class="a-setup" role="alert">
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8h.01" />
          <path d="M11 12h1v4h1" />
        </svg>
      </span>
      <div class="a-setup-text">
        {#if ai.claudeTrialEnded}
          <!-- The Claude Code terminal's free trial is over (core
               src/ai-pro.ts): say so, and name the free options. -->
          <strong
            >{panel.config?.claudeCode.clockBehind
              ? context.t(
                  'Your Claude Code trial is on hold',
                  'Votre essai de Claude Code est en pause',
                  'Deine Claude-Code-Testphase ist pausiert',
                  'Tu prueba de Claude Code está en pausa',
                  'Claude Codeの試用期間は一時停止中です',
                )
              : context.t(
                  'Your Claude Code trial has ended',
                  'Votre essai de Claude Code est terminé',
                  'Deine Claude-Code-Testphase ist beendet',
                  'Tu prueba de Claude Code terminó',
                  'Claude Codeの試用期間が終了しました',
                )}</strong>
          <span>
            {panel.config?.claudeCode.clockBehind
              ? context.t(
                  "This computer's date is set before the last time the Claude Code terminal ran: set the right date to get its remaining days back, or register your Pro serial in the License settings.",
                  "La date de cet ordinateur est antérieure à la dernière utilisation du terminal Claude Code : remettez la bonne date pour retrouver ses jours restants, ou enregistrez votre numéro de série Pro dans les paramètres de licence.",
                  'Das Datum dieses Computers liegt vor dem letzten Start des Claude-Code-Terminals: Stelle das richtige Datum ein, um die verbleibenden Tage zurückzubekommen, oder registriere deine Pro-Seriennummer in den Lizenz-Einstellungen.',
                  'La fecha de este equipo es anterior a la última vez que se ejecutó la terminal de Claude Code: pon la fecha correcta para recuperar los días que le quedan, o registra tu número de serie Pro en los ajustes de Licencia.',
                  'このコンピューターの日付が、Claude Codeのターミナルを最後に実行した日時より前に設定されています：正しい日付に設定すると残り日数が戻ります。または、ライセンス設定でProシリアル番号を登録してください。',
                )
              : context.t(
                  'To keep using the Claude Code terminal, register your Pro serial in the License settings. Without Pro, the assistant can use OpenAI, Claude with an API key or Google Gemini: pick one in the AI settings.',
                  "Pour continuer à utiliser le terminal Claude Code, enregistrez votre numéro de série Pro dans les paramètres de licence. Sans Pro, l'assistant peut utiliser OpenAI, Claude avec une clé API ou Google Gemini : choisissez-en un dans les paramètres de l'IA.",
                  'Um das Claude-Code-Terminal weiter zu nutzen, registriere deine Pro-Seriennummer in den Lizenz-Einstellungen. Ohne Pro kann der Assistent OpenAI, Claude mit einem API-Schlüssel oder Google Gemini nutzen: Wähle eines davon in den KI-Einstellungen.',
                  'Para seguir usando la terminal de Claude Code, registra tu número de serie Pro en los ajustes de Licencia. Sin Pro, el asistente puede usar OpenAI, Claude con una clave de API o Google Gemini: elige uno en los ajustes de IA.',
                  'Claude Codeのターミナルを使い続けるには、ライセンス設定でProシリアル番号を登録してください。Proがない場合、アシスタントはOpenAI、APIキーを使ったClaude、またはGoogle Geminiを使えます：AI設定で1つ選んでください。',
                )}
          </span>
        {:else if ai.aiLocked}
          <!-- The chosen AI option needs Tweakable Pro (core src/ai-pro.ts):
               say so, and name the free ones. -->
          <strong
            >{context.t(
              'This AI option needs Tweakable Pro',
              "Cette option d'IA demande Tweakable Pro",
              'Diese KI-Option erfordert Tweakable Pro',
              'Esta opción de IA requiere Tweakable Pro',
              'このAIオプションにはTweakable Proが必要です',
            )}</strong>
          <span>
            {context.t(
              'Without Pro, the assistant can use OpenAI, Claude with an API key or Google Gemini: pick one in the AI settings, or register your Pro serial in the License settings.',
              "Sans Pro, l'assistant peut utiliser OpenAI, Claude avec une clé API ou Google Gemini : choisissez-en un dans les paramètres de l'IA, ou enregistrez votre numéro de série Pro dans les paramètres de licence.",
              'Ohne Pro kann der Assistent OpenAI, Claude mit API-Schlüssel oder Google Gemini verwenden: Wähle eines davon in den KI-Einstellungen oder registriere deine Pro-Seriennummer in den Lizenz-Einstellungen.',
              'Sin Pro, el asistente puede usar OpenAI, Claude con una clave de API o Google Gemini: elige uno en los ajustes de IA, o registra tu número de serie Pro en los ajustes de Licencia.',
              'Proがない場合、アシスタントはOpenAI、APIキーを使ったClaude、またはGoogle Geminiを使えます：AI設定で1つ選ぶか、ライセンス設定でProシリアル番号を登録してください。',
            )}
          </span>
        {:else}
          <strong>{context.t(
            'Configure the AI to get started',
            "Configurez l'IA pour commencer",
            'Richte die KI ein, um loszulegen',
            'Configura la IA para empezar',
            'AIを設定して始めましょう',
          )}</strong>
          <span>
            {context.t(
              'The selected AI model is not set up yet. Choose a provider and add an API key before you can chat with the assistant.',
              "Le modèle d'IA sélectionné n'est pas encore configuré. Choisissez un fournisseur et ajoutez une clé API avant de pouvoir discuter avec l'assistant.",
              'Das ausgewählte KI-Modell ist noch nicht eingerichtet. Wähle einen Anbieter und füge einen API-Schlüssel hinzu, bevor du mit dem Assistenten chatten kannst.',
              'El modelo de IA seleccionado aún no está configurado. Elige un proveedor y añade una clave de API para poder chatear con el asistente.',
              '選択したAIモデルはまだ設定されていません。アシスタントとチャットするには、プロバイダーを選んでAPIキーを追加してください。',
            )}
          </span>
        {/if}
      </div>
    </div>
    <div class="a-setup-actions">
      <button class="a-btn" type="button" onclick={onaisettings}>
        {context.t('Configure the AI', "Configurer l'IA", 'KI einrichten', 'Configurar la IA', 'AIを設定')}
      </button>
      <button class="a-btn a-btn-ghost" type="button" onclick={onguidedsetup}>
        {context.t('Guided setup', 'Configuration guidée', 'Geführte Einrichtung', 'Configuración guiada', 'ガイド付きセットアップ')}
      </button>
    </div>
  </div>
{/if}

{#if panel.config && !panel.config.techLevelChosen && aiReady === true && !crashState && !ai.terminalMode}
  <!-- First-run technical-level question: the users who most need
       "Non-technical" are the least likely to find it in Settings, so ask ONCE
       (until a level is picked) as soon as the AI is usable. Same layout as the
       setup banner, in a calm info tone; any answer saves it and the card goes
       away. -->
  <div
    class="a-setup a-setup-info"
    role="group"
    aria-label={context.t('Technical level', 'Niveau technique', 'Technisches Niveau', 'Nivel técnico', '技術レベル')}>
    <div class="a-setup-head">
      <span class="a-setup-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round">
          <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
        </svg>
      </span>
      <div class="a-setup-text">
        <strong>{context.t(
          'How comfortable are you with code?',
          'Êtes-vous à l’aise avec le code ?',
          'Wie vertraut bist du mit Code?',
          '¿Cuánto sabes de código?',
          'コードにはどのくらい慣れていますか？',
        )}</strong>
        <span>
          {context.t(
            'So the assistant explains things in words that suit you. You can change it anytime in Settings > Assistant.',
            "Pour que l'assistant vous explique les choses avec des mots qui vous conviennent. Vous pouvez le changer à tout moment dans Paramètres > Assistant.",
            'Damit der Assistent dir Dinge mit Worten erklärt, die zu dir passen. Du kannst das jederzeit unter Einstellungen > Assistent ändern.',
            'Para que el asistente te explique las cosas con palabras adecuadas para ti. Puedes cambiarlo cuando quieras en Ajustes > Asistente.',
            'アシスタントがあなたに合った言葉で説明するためです。設定 > アシスタントでいつでも変更できます。',
          )}
        </span>
      </div>
    </div>
    <div class="a-setup-actions">
      <button class="a-btn a-btn-ghost" type="button" onclick={() => saveConfig(context, { techLevel: 'beginner' }, false)}>
        {context.t('Not at all', 'Pas du tout', 'Gar nicht', 'Nada', 'まったく慣れていない')}
      </button>
      <button class="a-btn a-btn-ghost" type="button" onclick={() => saveConfig(context, { techLevel: 'standard' }, false)}>
        {context.t('A little', 'Un peu', 'Ein wenig', 'Un poco', '少し')}
      </button>
      <button class="a-btn a-btn-ghost" type="button" onclick={() => saveConfig(context, { techLevel: 'developer' }, false)}>
        {context.t('I write code', 'Je programme', 'Ich programmiere', 'Escribo código', 'コードを書く')}
      </button>
    </div>
  </div>
{/if}

<style>
  /*
   * Crash-recovery banner: the app is down. A prominent red strip below the
   * toolbar with the one-click roll back, so recovery stays reachable inside
   * the assistant after the native dialog is dismissed.
   */
  .a-crash {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 8px 12px 0;
    padding: 12px 14px;
    border-radius: 8px;
    background: light-dark(#fdecea, #2d2323);
    border: 1px solid light-dark(#f0b4b4, #4d3434);
  }
  .a-crash-head {
    display: flex;
    gap: 10px;
    align-items: flex-start;
  }
  .a-crash-icon {
    flex: 0 0 auto;
    color: light-dark(#cf2331, #e0a3a3);
  }
  .a-crash-icon svg {
    width: 20px;
    height: 20px;
    display: block;
  }
  .a-crash-text {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 12.5px;
    line-height: 1.45;
    color: light-dark(#7a1c1c, #dcb4b4);
  }
  .a-crash-text strong {
    font-size: 13px;
  }
  .a-crash-err {
    color: light-dark(#cf2331, #e0a3a3);
    font-weight: 600;
  }
  .a-crash-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .a-crash-hint {
    font-size: 12px;
    color: light-dark(#7a1c1c, #dcb4b4);
    opacity: 0.85;
  }
  /*
   * The "action needed" banners (the AI is not configured, "Restart to finish
   * the update"): a prominent amber (attention, not error) strip below the
   * toolbar, styled like the crash banner.
   */
  .a-setup {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 8px 12px 0;
    padding: 12px 14px;
    border-radius: 8px;
    background: var(--warn-bg);
    border: 1px solid var(--warn-border);
  }
  .a-setup-head {
    display: flex;
    gap: 10px;
    align-items: flex-start;
  }
  .a-setup-icon {
    flex: 0 0 auto;
    color: var(--warn-icon);
  }
  .a-setup-icon svg {
    width: 20px;
    height: 20px;
    display: block;
  }
  .a-setup-text {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 12.5px;
    line-height: 1.45;
    color: var(--warn-text);
  }
  .a-setup-text strong {
    font-size: 13px;
  }
  .a-setup-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  /*
   * The calm info variant of the setup card (a question, not a problem), in the
   * deep teal brand tone.
   */
  .a-setup-info {
    background: light-dark(#eef5f4, #212a29);
    border-color: light-dark(#b9d6d1, #344341);
  }
  .a-setup-info .a-setup-icon {
    color: light-dark(#1f6f66, #9fc4be);
  }
  .a-setup-info .a-setup-text {
    color: light-dark(#143b37, #b8cfcb);
  }
</style>
