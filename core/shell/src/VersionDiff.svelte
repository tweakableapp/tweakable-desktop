<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  What one applied version changed compared to the one before it (Settings >
  History > a version's "Changes"): read-only, the change review's layout.
  Opened from within Settings, so it stacks above it.
-->
<script lang="ts">
  import type { ChangedFile, HistoryVersion } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';
  import FileDiffs from './FileDiffs.svelte';
  import Modal from './Modal.svelte';

  let {
    version,
    label,
    onclose,
  }: {
    version: HistoryVersion;
    /**
     * The version's shown name (its custom name, "Original version", or its
     * title).
     */
    label: string;
    onclose: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * null = loading
   */
  let files = $state<ChangedFile[] | null>(null);

  $effect(() => {
    const oid = version.oid;
    files = null;
    void window.shell.getHistoryChanges(oid).then((res) => {
      if (version.oid === oid) files = res.files;
    });
  });
</script>

<Modal
  over
  class="a-rv"
  label={context.t('Version changes', 'Changements de la version', 'Änderungen der Version', 'Cambios de la versión', 'バージョンの変更')}
  title={label}
  titleTooltip={label}
  {onclose}>
  <div class="a-set-body a-rv-body">
    {#if files === null}
      <p class="a-help">{context.t('Loading changes…', 'Chargement des changements…', 'Änderungen werden geladen…', 'Cargando cambios…', '変更を読み込んでいます…')}</p>
    {:else if files.length === 0}
      <p class="a-help">
        {context.t(
          'No file changes recorded for this version.',
          'Aucun changement de fichier enregistré pour cette version.',
          'Für diese Version wurden keine Dateiänderungen aufgezeichnet.',
          'No hay cambios de archivos registrados para esta versión.',
          'このバージョンにはファイルの変更が記録されていません。',
        )}
      </p>
    {:else}
      <p class="a-help a-rv-intro">
        {context.t(
          'What this version changed compared to the one before it.',
          'Ce que cette version a changé par rapport à la précédente.',
          'Was diese Version gegenüber der vorherigen geändert hat.',
          'Lo que cambió esta versión respecto a la anterior.',
          'このバージョンで、1つ前のバージョンから変わった点です。',
        )}
      </p>
      <FileDiffs {files} loadDiff={(path) => window.shell.getHistoryFileDiff(version.oid, path)} />
    {/if}
  </div>
</Modal>
