<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  "Choose file by file" for a new official version that could not be combined
  with the user's changes on its own (Banners.svelte): for each conflicted
  file, keep the user's version or take the new version's. Each starts on the
  new version (it brings the fixes); Update hands the choices to the core,
  which leaves the result for the usual review.
-->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import Modal from './Modal.svelte';
  import { choiceLabels, conflictKindText } from './official-update-text';
  import type { OfficialUpdateState } from '../../src/shell-bridge';

  let {
    update,
    busy,
    error,
    onconfirm,
    oncancel,
  }: {
    update: OfficialUpdateState;
    busy: boolean;
    error: string;
    onconfirm: (choices: Record<string, 'mine' | 'new'>) => void;
    oncancel: () => void;
  } = $props();

  const context = getAssistantContext();

  // svelte-ignore state_referenced_locally
  let choices = $state<Record<string, 'mine' | 'new'>>(
    Object.fromEntries(update.conflicts.map((c) => [c.path, 'new' as const])),
  );
</script>

<Modal small alert labelledby="a-upd-choices-title">
  <div class="a-leave-body">
    <h2 id="a-upd-choices-title">
      {context.t('Choose file by file', 'Choisir fichier par fichier', 'Dateiweise auswählen', 'Elegir archivo por archivo', 'ファイルごとに選択')}
    </h2>
    <p class="a-help">
      {context.t(
        "For each file, keep your version or take the new version's. The other side's changes in that file are dropped; everything else is combined. You review the result before it is applied.",
        'Pour chaque fichier, gardez votre version ou prenez celle de la nouvelle version. Les changements de l’autre côté dans ce fichier sont abandonnés ; tout le reste est combiné. Vous vérifiez le résultat avant qu’il soit appliqué.',
        'Behalte für jede Datei deine Version oder nimm die der neuen Version. Die Änderungen der anderen Seite in dieser Datei werden verworfen; alles andere wird zusammengeführt. Du prüfst das Ergebnis, bevor es übernommen wird.',
        'Para cada archivo, conserva tu versión o toma la de la nueva versión. Los cambios del otro lado en ese archivo se descartan; todo lo demás se combina. Revisas el resultado antes de que se aplique.',
        'ファイルごとに、自分のバージョンを残すか、新しいバージョンを使うかを選んでください。そのファイルでの相手側の変更は破棄され、それ以外はすべて結合されます。結果は適用前に確認できます。',
      )}
    </p>
    <ul class="a-upd-files">
      {#each update.conflicts as c (c.path)}
        {@const labels = choiceLabels(context, c.kind)}
        <li>
          <code class="a-upd-path">{c.path}</code>
          <span class="a-upd-why">{conflictKindText(context, c.kind)}</span>
          <label class="a-radio"
            ><input
              type="radio"
              name={`upd-${c.path}`}
              checked={choices[c.path] === 'new'}
              disabled={busy}
              onchange={() => (choices[c.path] = 'new')} />{labels.new}</label>
          <label class="a-radio"
            ><input
              type="radio"
              name={`upd-${c.path}`}
              checked={choices[c.path] === 'mine'}
              disabled={busy}
              onchange={() => (choices[c.path] = 'mine')} />{labels.mine}</label>
        </li>
      {/each}
    </ul>
    {#if error}<p class="a-error">{error}</p>{/if}
    <div class="a-btn-row a-leave-actions">
      <button class="a-btn" type="button" disabled={busy} onclick={() => onconfirm({ ...choices })}
        >{busy ? context.t('Updating...', 'Mise à jour...', 'Wird aktualisiert...', 'Actualizando...', '更新しています...') : context.t('Update', 'Mettre à jour', 'Aktualisieren', 'Actualizar', '更新')}</button>
      <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={oncancel}
        >{context.t('Back', 'Retour', 'Zurück', 'Atrás', '戻る')}</button>
    </div>
  </div>
</Modal>

<style>
  .a-upd-files {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .a-upd-files li {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .a-upd-path {
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }
  .a-upd-why {
    font-size: 12.5px;
    color: var(--text-muted);
  }
</style>
