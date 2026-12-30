<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The Claude Code terminal picked on Windows without its one-time admin
  permission: nothing switched yet.
  Allow = the UAC prompt, then the pick goes through (App.svelte
  claudeAdminFirst).
-->
<script lang="ts">
  import { claudeAdminExplanation } from './claudeAdmin';
  import { getAssistantContext } from './context.svelte';
  import Modal from './Modal.svelte';

  let {
    folders,
    busy,
    error,
    onallow,
    oncancel,
  }: {
    /**
     * The folders the permission covers (above the app folder, e.g. C:\Users).
     */
    folders: string[];
    /**
     * Windows is asking (the UAC prompt is up).
     */
    busy: boolean;
    /**
     * The last attempt failed: why ('' = none).
     */
    error: string;
    onallow: () => void;
    oncancel: () => void;
  } = $props();

  const context = getAssistantContext();
</script>

<Modal small alert labelledby="a-ccadmin-title">
  <div class="a-leave-body">
    <h2 id="a-ccadmin-title">
      {context.t('One-time Windows permission', 'Permission Windows unique', 'Einmalige Windows-Berechtigung', 'Permiso único de Windows', '1回限りのWindowsの権限')}
    </h2>
    <p class="a-help">{claudeAdminExplanation(context, folders)}</p>
    <p class="a-help">
      {context.t(
        'Without it, the Claude Code terminal cannot be used, and your current AI choice stays as it is.',
        "Sans elle, le terminal Claude Code ne peut pas être utilisé, et votre choix d'IA actuel reste tel quel.",
        'Ohne sie kann das Claude-Code-Terminal nicht verwendet werden, und deine aktuelle KI-Wahl bleibt, wie sie ist.',
        'Sin esto, no se puede usar la terminal de Claude Code, y tu elección de IA actual se mantiene.',
        'これがないとClaude Codeのターミナルは使えず、現在のAIの選択はそのままです。',
      )}
    </p>
    {#if error}<p class="a-error">{error}</p>{/if}
    <div class="a-btn-row a-leave-actions">
      <button class="a-btn" type="button" disabled={busy} onclick={onallow}
        >{busy
          ? context.t('Waiting for Windows...', 'En attente de Windows...', 'Warten auf Windows...', 'Esperando a Windows...', 'Windowsを待っています...')
          : error
            ? context.t('Try again', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')
            : context.t('Allow (administrator)', 'Autoriser (administrateur)', 'Erlauben (Administrator)', 'Permitir (administrador)', '許可（管理者）')}</button>
      <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={oncancel}
        >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
    </div>
  </div>
</Modal>
