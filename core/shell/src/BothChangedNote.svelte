<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  An import takes the folder's version of a file the app changed too: said
  BEFORE the user imports, never only in the review (Settings > Version control
  > Import).
-->
<script lang="ts">
  import type { LinkedFolderIncoming } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';

  let { files }: { files: LinkedFolderIncoming['files'] } = $props();

  const context = getAssistantContext();
  const both = $derived(files.filter((f) => f.both));
</script>

{#if both.length > 0}
  <div class="a-status" data-kind="danger">
    {both.length === 1
      ? context.t(
          '1 file changed in this app too - the folder’s version replaces this app’s:',
          '1 fichier aussi modifié dans cette application - la version du dossier remplace celle de l’application :',
          '1 Datei auch in dieser App geändert - die Version des Ordners ersetzt die der App:',
          '1 archivo también cambió en esta app - la versión de la carpeta reemplaza la de esta app:',
          'このアプリでも変更された1件のファイル（フォルダーのバージョンでこのアプリのものが置き換えられます）：',
        )
      : context.t(
          `${both.length} files changed in this app too - the folder’s version replaces this app’s:`,
          `${both.length} fichiers aussi modifiés dans cette application - la version du dossier remplace celle de l’application :`,
          `${both.length} Dateien auch in dieser App geändert - die Version des Ordners ersetzt die der App:`,
          `${both.length} archivos también cambiaron en esta app - la versión de la carpeta reemplaza la de esta app:`,
          `このアプリでも変更された${both.length}件のファイル（フォルダーのバージョンでこのアプリのものが置き換えられます）：`,
        )}
    <ul class="a-hostlist">
      {#each both.slice(0, 20) as f (f.path)}
        <li class="a-host"><span class="a-host-name">{f.path}</span></li>
      {/each}
    </ul>
    {#if both.length > 20}
      {@const more = both.length - 20}
      <span class="a-help"
        >{context.t(
          `... and ${more} more.`,
          `... et ${more} de plus.`,
          `... und ${more} weitere.`,
          `... y ${more} más.`,
          `...ほか${more}件。`,
        )}</span>
    {/if}
  </div>
{/if}
