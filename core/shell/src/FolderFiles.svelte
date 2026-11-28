<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  A linked folder's file list: each path with what happened to it (added,
  deleted, changed on both sides...), folded after 6 rows behind "Show all N".
  The Git dialog's steps and Settings > Version control's Import question.
  `bothLabel` = name a file changed on both sides as such (off where a note
  below lists them). `leftOut` = the empty files of the tables "Commit the data
  too" leaves out: named as such, not as data.
-->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';

  let {
    files,
    all,
    onshowall,
    bothLabel = true,
    leftOut = [],
  }: {
    files: { path: string; kind: string; both?: boolean }[];
    /**
     * unfolded: every row
     */
    all: boolean;
    onshowall: () => void;
    bothLabel?: boolean;
    leftOut?: string[];
  } = $props();

  const context = getAssistantContext();
</script>

<ul class="a-hostlist a-gitc-files">
  {#each all ? files : files.slice(0, 6) as f (f.path)}
    {@const empty = !f.both && leftOut.includes(f.path) && (f.kind === 'added' || f.kind === 'modified')}
    <li class="a-host">
      <span class="a-host-name" class:a-gitc-left-out={empty}>{f.path}</span>
      <span class="a-gitc-kind" data-kind={f.both ? 'both' : empty ? 'left-out' : f.kind}
        >{empty
          ? f.kind === 'added'
            ? context.t('added - empty, left out', 'ajouté - vide, laissé de côté')
            : context.t('emptied - left out', 'vidé - laissé de côté')
          : f.both && bothLabel
          ? context.t(
              'changed on both sides - the folder’s version wins',
              'modifié des deux côtés - la version du dossier l’emporte',
            )
          : f.kind === 'added'
            ? context.t('added', 'ajouté')
            : f.kind === 'deleted'
              ? context.t('deleted', 'supprimé')
              : f.kind === 'renamed'
                ? context.t('renamed', 'renommé')
                : f.kind === 'conflict'
                  ? context.t('both changed', 'modifié des deux côtés')
                  : f.kind === 'differs'
                    ? context.t('different content', 'contenu différent')
                    : context.t('modified', 'modifié')}</span>
    </li>
  {/each}
</ul>
{#if files.length > 6 && !all}
  <button class="a-check-link a-gitc-more" type="button" onclick={onshowall}
    >{context.t(`Show all ${files.length}`, `Tout afficher (${files.length})`)}</button>
{/if}

<style>
  .a-gitc-more {
    align-self: flex-start;
    margin-top: -4px;
    color: light-dark(#c2542c, #7e838c);
  }
  .a-gitc-more:hover,
  .a-gitc-more:focus-visible {
    color: var(--accent-text);
  }
  /*
   * A file list inside the card: one light frame, rows split by hairlines (not
   * a box per file).
   */
  .a-gitc-files {
    border: 1px solid var(--border-faint);
    border-radius: 8px;
  }
  .a-gitc-files .a-host {
    padding: 5px 10px;
    border: none;
    border-radius: 0;
    background: none;
    font-size: 12.5px;
  }
  .a-gitc-files .a-host + .a-host {
    border-top: 1px solid light-dark(#efeff2, #34343a);
  }
  .a-gitc-kind {
    flex: none;
    font-size: 11px;
    color: var(--text-muted);
  }
  /* A left-out table's empty file: not data that goes in. */
  .a-gitc-left-out {
    font-style: italic;
  }
  .a-gitc-kind[data-kind='added'] {
    color: light-dark(#15803d, #4ade80);
  }
  .a-gitc-kind[data-kind='deleted'] {
    color: light-dark(#b00, #f87171);
  }
  .a-gitc-kind[data-kind='both'] {
    color: light-dark(#b45309, #fbbf24);
    font-weight: 600;
  }
</style>
