<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  A list of changed files beside the selected one's diff (the change review and
  a version's changes). The first text file opens at once; when `files` changes,
  the selected file stays selected if it is still there (and its diff is read
  again). `loadDiff` reads a file's two versions; `tag` adds a chip to a row.
  Too narrow for both side by side (the `a-rv` container, set by the parent):
  the list stacks on top.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { untrack } from 'svelte';
  // jsdiff builds a unified diff from the two versions; diff2html renders it as
  // HTML (no network, no inline styles - its CSS is bundled, so the panel's
  // `style-src 'self'` CSP holds).
  import { createTwoFilesPatch } from 'diff';
  import { html as diffToHtml } from 'diff2html';
  import 'diff2html/bundles/css/diff2html.min.css';
  import type { ChangedFile } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';

  let {
    files,
    loadDiff,
    tag,
  }: {
    files: ChangedFile[];
    loadDiff: (path: string) => Promise<{ old: string | null; new: string | null } | null>;
    tag?: Snippet<[ChangedFile]>;
  } = $props();

  const context = getAssistantContext();

  let selectedPath = $state<string | null>(null);
  let html = $state('');
  let binary = $state(false);
  /**
   * a newer click supersedes a diff still loading
   */
  let seq = 0;

  $effect(() => {
    const list = files;
    untrack(() => {
      const keep =
        list.find((f) => f.path === selectedPath) ?? list.find((f) => f.text) ?? list[0];
      if (keep) void select(keep);
      else selectedPath = null;
    });
  });

  async function select(file: ChangedFile) {
    const mine = ++seq;
    selectedPath = file.path;
    binary = !file.text;
    html = '';
    if (!file.text) return;
    const res = await loadDiff(file.path);
    if (!res || mine !== seq) return;
    const patch = createTwoFilesPatch(
      `a/${file.path}`,
      `b/${file.path}`,
      res.old ?? '',
      res.new ?? '',
      undefined,
      undefined,
      { context: 3 },
    );
    html = diffToHtml(patch, { drawFileList: false, outputFormat: 'line-by-line', matching: 'lines' });
  }

  const statusLabel = (s: ChangedFile['status']) =>
    s === 'added'
      ? context.t('Added', 'Ajouté', 'Hinzugefügt', 'Añadido', '追加')
      : s === 'deleted'
        ? context.t('Deleted', 'Supprimé', 'Gelöscht', 'Eliminado', '削除済み')
        : context.t('Modified', 'Modifié', 'Geändert', 'Modificado', '変更済み');
</script>

<div class="a-rv-split">
  <ul class="a-rv-list">
    {#each files as f (f.path)}
      <li>
        <button
          class="a-rv-file"
          class:current={f.path === selectedPath}
          type="button"
          onclick={() => select(f)}>
          <span class="a-rv-badge a-rv-{f.status}" title={statusLabel(f.status)}>
            {f.status === 'added' ? 'A' : f.status === 'deleted' ? 'D' : 'M'}
          </span>
          <span class="a-rv-path">{f.path}</span>
          {@render tag?.(f)}
        </button>
      </li>
    {/each}
  </ul>
  <div class="a-rv-diff">
    {#if binary}
      <p class="a-help">
        {context.t(
          'Binary file - no text diff to show.',
          'Fichier binaire - aucun diff texte à afficher.',
          'Binärdatei - kein Text-Diff anzuzeigen.',
          'Archivo binario - no hay diferencias de texto que mostrar.',
          'バイナリファイルです。表示できるテキストの差分はありません。',
        )}
      </p>
    {:else if html}
      <!-- diff2html output: static markup (no scripts), styled by the bundled
           diff2html CSS, so `script-src` / `style-src 'self'` both hold. -->
      <div class="a-rv-d2h">{@html html}</div>
    {:else if selectedPath}
      <p class="a-help">{context.t('Loading diff…', 'Chargement du diff…', 'Diff wird geladen…', 'Cargando diff…', '差分を読み込んでいます…')}</p>
    {:else}
      <p class="a-help">
        {context.t(
          'Select a file to see its changes.',
          'Sélectionnez un fichier pour voir ses changements.',
          'Wähle eine Datei, um ihre Änderungen zu sehen.',
          'Selecciona un archivo para ver sus cambios.',
          'ファイルを選択すると、その変更が表示されます。',
        )}
      </p>
    {/if}
  </div>
</div>

<style>
  .a-rv-split {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
  }
  .a-rv-list {
    flex: 0 0 240px;
    margin: 0;
    padding: 6px;
    list-style: none;
    overflow: auto;
    border-right: 1px solid var(--border);
  }
  .a-rv-list li {
    margin: 0;
  }
  .a-rv-file {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 6px 8px;
    background: transparent;
    border: none;
    border-radius: 5px;
    cursor: pointer;
    text-align: left;
    color: var(--text-soft);
    font-size: 12px;
  }
  .a-rv-file:hover {
    background: var(--row-hover);
  }
  .a-rv-file.current {
    background: light-dark(#dbe7ff, #24304a);
  }
  .a-rv-badge {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 700;
    color: #fff;
  }
  .a-rv-added {
    background: #1a7f37;
  }
  .a-rv-modified {
    background: #bf8700;
  }
  .a-rv-deleted {
    background: #cf2331;
  }
  .a-rv-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl; /* keep the filename (right side) visible when the path is long */
    text-align: left;
  }
  .a-rv-diff {
    flex: 1 1 auto;
    min-width: 0;
    overflow: auto;
    /*
     * diff2html's line-number column is `position: absolute`: this box must be
     * its containing block, or the numbers neither scroll nor get clipped with
     * the code (they ran down past the dialog's bottom).
     */
    position: relative;
    /*
     * Always a light "code surface" (in both panel themes) so the bundled
     * diff2html light CSS renders consistently - its own text colours too: the
     * code inherits this one.
     */
    background: #fff;
    color: #1a1a1a;
  }
  .a-rv-diff .a-help {
    padding: 14px;
    color: #6b6b73;
  }
  .a-rv-d2h {
    font-size: 12px;
  }
  .a-rv-d2h :global(.d2h-file-header) {
    display: none; /* the left list already names the file */
  }
  .a-rv-d2h :global(.d2h-file-wrapper) {
    border: none;
    margin: 0;
  }
  /*
   * Too narrow for a 240px list beside the diff: stack them. The file list
   * becomes a short scrollable strip across the top and the diff claims the
   * full modal width beneath it, so code lines stop overflowing into a
   * horizontal scroll.
   */
  @container a-rv (max-width: 640px) {
    .a-rv-split {
      flex-direction: column;
    }
    .a-rv-list {
      flex: 0 0 auto;
      max-height: 30%;
      border-right: none;
      border-bottom: 1px solid var(--border);
    }
  }
</style>
