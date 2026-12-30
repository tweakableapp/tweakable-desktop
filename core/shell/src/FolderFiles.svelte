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
            ? context.t('added - empty, left out', 'ajouté - vide, laissé de côté', 'hinzugefügt - leer, ausgelassen', 'añadido - vacío, omitido', '追加（空のため除外）')
            : context.t('emptied - left out', 'vidé - laissé de côté', 'geleert - ausgelassen', 'vaciado - omitido', '空になったため除外')
          : f.both && bothLabel
          ? context.t(
              'changed on both sides - the folder’s version wins',
              'modifié des deux côtés - la version du dossier l’emporte',
              'auf beiden Seiten geändert - die Version des Ordners gewinnt',
              'cambiado en ambos lados - gana la versión de la carpeta',
              '両方で変更：フォルダーのバージョンが優先されます',
            )
          : f.kind === 'added'
            ? context.t('added', 'ajouté', 'hinzugefügt', 'añadido', '追加')
            : f.kind === 'deleted'
              ? context.t('deleted', 'supprimé', 'gelöscht', 'eliminado', '削除')
              : f.kind === 'renamed'
                ? context.t('renamed', 'renommé', 'umbenannt', 'renombrado', '名前を変更')
                : f.kind === 'conflict'
                  ? context.t('both changed', 'modifié des deux côtés', 'auf beiden Seiten geändert', 'cambiado en ambos lados', '両方で変更')
                  : f.kind === 'differs'
                    ? context.t('different content', 'contenu différent', 'anderer Inhalt', 'contenido distinto', '内容が異なる')
                    : context.t('modified', 'modifié', 'geändert', 'modificado', '変更')}</span>
    </li>
  {/each}
</ul>
{#if files.length > 6 && !all}
  <button class="a-check-link a-gitc-more" type="button" onclick={onshowall}
    >{context.t(
      `Show all ${files.length}`,
      `Tout afficher (${files.length})`,
      `Alle ${files.length} anzeigen`,
      `Mostrar todos (${files.length})`,
      `${files.length}件すべて表示`,
    )}</button>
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
