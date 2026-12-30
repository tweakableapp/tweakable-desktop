<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Leaving a Settings section that holds a change not saved (or, for Containment,
  not applied) yet: save / apply it, discard it, or keep editing (guardLeave,
  panel.svelte.ts; Settings.svelte shows it).
-->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import Modal from './Modal.svelte';

  let {
    apply,
    items,
    busy,
    error,
    saveDisabled,
    blockedHint,
    onsave,
    ondiscard,
    onstay,
  }: {
    /**
     * Containment: the change is applied by a restart (not saved).
     */
    apply: boolean;
    /**
     * What is pending, one line each.
     */
    items: string[];
    busy: boolean;
    error: string;
    saveDisabled: boolean;
    /**
     * Why it cannot be applied right now ('' = it can).
     */
    blockedHint: string;
    onsave: () => void;
    ondiscard: () => void;
    onstay: () => void;
  } = $props();

  const context = getAssistantContext();
</script>

<Modal small alert labelledby="a-leave-title">
  <div class="a-leave-body">
    <h2 id="a-leave-title">
      {apply
        ? context.t('Apply this change?', 'Appliquer ce changement ?', 'Diese Änderung übernehmen?', '¿Aplicar este cambio?', 'この変更を適用しますか？')
        : context.t('Save your changes?', 'Enregistrer vos modifications ?', 'Deine Änderungen speichern?', '¿Guardar los cambios?', '変更を保存しますか？')}
    </h2>
    <p class="a-help">
      {apply
        ? context.t(
            'This change is not applied yet - it is lost if you leave without applying it:',
            "Ce changement n'est pas encore appliqué - il sera perdu si vous partez sans l'appliquer :",
            'Diese Änderung ist noch nicht übernommen - sie geht verloren, wenn du sie nicht vor dem Verlassen übernimmst:',
            'Este cambio aún no se ha aplicado - se perderá si sales sin aplicarlo:',
            'この変更はまだ適用されていません。適用せずに離れると失われます：',
          )
        : context.t(
            'These changes are not saved yet - they are lost if you leave without saving them:',
            'Ces modifications ne sont pas encore enregistrées - elles seront perdues si vous partez sans les enregistrer :',
            'Diese Änderungen sind noch nicht gespeichert - sie gehen verloren, wenn du sie nicht vor dem Verlassen speicherst:',
            'Estos cambios aún no se han guardado - se perderán si sales sin guardarlos:',
            'これらの変更はまだ保存されていません。保存せずに離れると失われます：',
          )}
    </p>
    <ul class="a-leave-list">
      {#each items as item}<li>{item}</li>{/each}
    </ul>
    {#if error}<p class="a-error">{error}</p>{/if}
    <div class="a-btn-row a-leave-actions">
      <button class="a-btn" type="button" disabled={busy || saveDisabled} onclick={onsave}
        >{apply
          ? context.t('Restart to apply', 'Redémarrer pour appliquer', 'Zum Übernehmen neu starten', 'Reiniciar para aplicar', '再起動して適用')
          : context.t('Save', 'Enregistrer', 'Speichern', 'Guardar', '保存')}</button>
      <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={ondiscard}
        >{context.t('Discard changes', 'Abandonner les modifications', 'Änderungen verwerfen', 'Descartar cambios', '変更を破棄')}</button>
      <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={onstay}
        >{context.t('Keep editing', 'Continuer à modifier', 'Weiter bearbeiten', 'Seguir editando', '編集を続ける')}</button>
    </div>
    {#if blockedHint}<p class="a-help">{blockedHint}</p>{/if}
  </div>
</Modal>
