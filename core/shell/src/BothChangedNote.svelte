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
    {context.t(
      `${both.length} file(s) changed in this app too - the folder’s version replaces this app’s:`,
      `${both.length} fichier(s) aussi modifié(s) dans cette application - la version du dossier remplace celle de l’application :`,
    )}
    <ul class="a-hostlist">
      {#each both.slice(0, 20) as f (f.path)}
        <li class="a-host"><span class="a-host-name">{f.path}</span></li>
      {/each}
    </ul>
    {#if both.length > 20}
      <span class="a-help"
        >{context.t(`... and ${both.length - 20} more.`, `... et ${both.length - 20} de plus.`)}</span>
    {/if}
  </div>
{/if}
