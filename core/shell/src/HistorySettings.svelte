<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Changes history: for a copy of an official app, a line naming the
  official version it is based on and the user's own changes; then the list of
  APPLIED VERSIONS, newest first, paged ("Load more"), then pinned at the
  bottom: for such a copy updated since its first install, "Official version X"
  (the newest official version received, without the user's changes - restore
  only), and the pristine base ("First installed version" for a copy of an
  official app, else "Original version") - star, rename (the pencil that shows
  on the row's hover, or a double-click on the title), view what a version
  changed, "Undo just this" (a task for the assistant) or restore it
  (non-destructive: a new version on top). The "what changed" overlay and the
  chat side (the undo request, the restore's log line) are App.svelte's.
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { HistoryVersion } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';
  import { flashSaved, panel, toastError, toastOk } from './panel.svelte';
  import { timeAgo } from './format';
  import { versionLabel } from './history-text';
  import { officialBasisText } from './official-update-text';
  import InlineRename from './InlineRename.svelte';
  import { pencilIcon } from './icons.svelte';

  let {
    onviewchanges,
    onundo,
    onrestored,
  }: {
    /**
     * App.svelte's "what changed" overlay
     */
    onviewchanges: (entry: HistoryVersion) => void;
    /**
     * "Undo just this": a task for the assistant
     */
    onundo: (entry: HistoryVersion) => void;
    /**
     * a restore landed: App.svelte logs it into the conversation
     */
    onrestored: (label: string) => void;
  } = $props();

  const context = getAssistantContext();

  // --- Change history: the list of APPLIED VERSIONS + non-destructive restore.
  // Each entry is one version the app ran (an Apply), titled by the assistant.
  // Restore reinstates an older version as a NEW version on top (nothing lost).
  // Star/name are user-owned metadata; "View changes" shows what that version
  // changed (reusing the diff2html renderer). ---
  /**
   * loaded milestone pages (newest-first)
   */
  let historyEntries = $state<HistoryVersion[]>([]);
  /**
   * the pristine base ("First installed version" / "Original version"), pinned
   * bottom
   */
  let historyBase = $state<HistoryVersion | null>(null);
  /**
   * "Official version X": the official version the app is based on, without
   * the user's changes, pinned above the base (null: none, or the first
   * install)
   */
  let historyOfficialRow = $state<HistoryVersion | null>(null);
  /**
   * more milestones older than what is loaded
   */
  let historyHasMore = $state(false);
  /**
   * a "Load more" fetch is in flight
   */
  let historyLoadingMore = $state(false);
  let historyAppliedOid = $state<string | null>(null);
  /**
   * the official version the app is based on + the user's own changes (the
   * line at the top); null when it is not a copy of an official app
   */
  let historyOfficial = $state<{ version: string; changes: number } | null>(null);
  let historyLoading = $state(false);
  /**
   * a restore is in flight
   */
  let historyBusy = $state(false);
  /**
   * versions fetched per "Load more"
   */
  const HISTORY_PAGE = 50;
  let confirmRestoreOid = $state<string | null>(null);
  let renamingOid = $state<string | null>(null);


  /**
   * Load the first page of versions (newest 50). The official row and the base
   * are returned separately and pinned to the bottom of the list, independent
   * of pagination.
   */
  async function loadHistory() {
    historyLoading = true;
    try {
      const res = await window.shell.getHistory(0, HISTORY_PAGE);
      historyEntries = res.entries;
      historyBase = res.base;
      historyOfficialRow = res.officialRow;
      historyHasMore = res.hasMore;
      historyAppliedOid = res.applied;
      historyOfficial = res.official;
    } catch {
      historyOfficial = null;
      historyEntries = [];
      historyBase = null;
      historyOfficialRow = null;
      historyHasMore = false;
    } finally {
      historyLoading = false;
    }
  }

  /**
   * Fetch the next page of older versions and append them (the base stays
   * pinned at the bottom).
   */
  async function loadMoreHistory() {
    if (historyLoadingMore) return;
    historyLoadingMore = true;
    try {
      const res = await window.shell.getHistory(historyEntries.length, HISTORY_PAGE);
      historyEntries = [...historyEntries, ...res.entries];
      historyHasMore = res.hasMore;
    } finally {
      historyLoadingMore = false;
    }
  }


  /**
   * Restore a version (non-destructive). The core lays that version's tree back
   * and commits a new milestone on top, then rebuilds + relaunches. We log it
   * into the conversation so the assistant treats the restored code as the
   * current state, then reload the list.
   */
  async function doRestore(entry: HistoryVersion) {
    historyBusy = true;
    confirmRestoreOid = null;
    // The new milestone's title = a localized "Restore: <label>" (the base
    // entry becomes "Restore: Original version", the official row "Restore:
    // Official version X"). Built here since the shell knows the display label
    // + language.
    const label = versionLabel(context, entry);
    const title = context.t(
      `Restore: ${label}`,
      `Restauration : ${label}`,
      `Wiederherstellung: ${label}`,
      `Restaurar: ${label}`,
      `復元：${label}`,
    );
    try {
      const res = await window.shell.restoreVersion(entry.oid, title);
      if (res.ok) {
        onrestored(label);
        toastOk(
          context.t(
            `Restored "${label}". The app now runs that version.`,
            `Version « ${label} » restaurée. L'application utilise maintenant cette version.`,
            `„${label}“ wiederhergestellt. Die App läuft jetzt mit dieser Version.`,
            `Se restauró “${label}”. La app ahora ejecuta esa versión.`,
            `「${label}」を復元しました。アプリは現在そのバージョンで動作しています。`,
          ),
        );
      } else {
        toastError(
          res.error || context.t(
            'The version could not be restored.',
            "La version n'a pas pu être restaurée.",
            'Die Version konnte nicht wiederhergestellt werden.',
            'No se pudo restaurar la versión.',
            'バージョンを復元できませんでした。',
          ),
        );
      }
      await loadHistory();
    } finally {
      historyBusy = false;
    }
  }

  async function toggleStar(entry: HistoryVersion) {
    const next = !entry.starred;
    entry.starred = next; // optimistic
    await window.shell.setVersionMeta(entry.oid, { starred: next });
    flashSaved(context);
  }

  /**
   * An empty name drops the custom one (back to the assistant's title).
   */
  async function renameVersion(oid: string, name: string) {
    renamingOid = null;
    await window.shell.setVersionMeta(oid, { name });
    await loadHistory();
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => void loadHistory());
  });

  // A milestone's AI change-title landed after its apply (the core generates it
  // off the apply path, so the apply never waits for the model): swap the
  // placeholder label for the real one in place, so the open list upgrades live
  // without a re-fetch. (A closed one re-reads it on next load.)
  onMount(() =>
    window.shell.onHistoryUpdated(({ oid, title }) => {
      const i = historyEntries.findIndex((e) => e.oid === oid);
      if (i >= 0) historyEntries[i] = { ...historyEntries[i], title };
    }),
  );
</script>

{#if historyOfficial}
  <p class="a-vh-official">{officialBasisText(context, historyOfficial)}</p>
{/if}
<p class="a-help">
  {context.t(
    'Every time you apply changes, the assistant saves a version you can come back to. Restoring is safe - it brings an older version back as a new one on top, so nothing is lost.',
    "Chaque fois que vous appliquez des changements, l'assistant enregistre une version à laquelle vous pouvez revenir. Restaurer est sans risque : la version plus ancienne revient comme une nouvelle version par-dessus, rien n'est perdu.",
    'Jedes Mal, wenn du Änderungen übernimmst, speichert der Assistent eine Version, zu der du zurückkehren kannst. Wiederherstellen ist sicher - eine ältere Version kommt als neue Version obendrauf zurück, sodass nichts verloren geht.',
    'Cada vez que aplicas cambios, el asistente guarda una versión a la que puedes volver. Restaurar es seguro: trae una versión anterior como una nueva encima, así que no se pierde nada.',
    '変更を適用するたびに、アシスタントは後で戻れるバージョンを保存します。復元は安全です：古いバージョンを新しいバージョンとして上に重ねて戻すため、何も失われません。',
  )}
</p>
<p class="a-help a-vh-tip">
  {context.t(
    'Tip: to undo one change while keeping the rest, just ask the assistant in chat instead of restoring a whole version.',
    "Astuce : pour annuler un seul changement en gardant les autres, demandez-le simplement à l'assistant dans la discussion plutôt que de restaurer toute une version.",
    'Tipp: Um eine Änderung rückgängig zu machen und den Rest zu behalten, bitte einfach den Assistenten im Chat darum, statt eine ganze Version wiederherzustellen.',
    'Consejo: para deshacer un cambio y conservar el resto, pídeselo al asistente en el chat en lugar de restaurar una versión entera.',
    'ヒント：1つの変更だけを元に戻して残りを保つには、バージョン全体を復元するのではなく、チャットでアシスタントに頼んでください。',
  )}
</p>

<!-- One version row, shared by the paginated milestone list and the pinned base
     entry.
     View changes / file-count are driven off the data (a base or a no-diff row
     has neither), not the list index, so pagination doesn't affect them. -->
{#snippet versionRow(entry: HistoryVersion)}
  {@const isCurrent = entry.oid === historyAppliedOid}
  {@const isOfficial = entry.official !== undefined}
  <!-- The official row is the app already when its code is that version. -->
  {@const isOfficialNow = isOfficial && !!entry.officialApplied}
  {@const diffable = !entry.base && entry.files > 0}
  <li class="a-vh-item" class:current={isCurrent}>
    <div class="a-vh-main">
      <!-- The official row is no version of the user's: no star, no rename. -->
      {#if isOfficial}
        <span class="a-vh-star a-vh-star-space" aria-hidden="true"></span>
      {:else}
      <button
        type="button"
        class="a-vh-star"
        class:on={entry.starred}
        aria-pressed={entry.starred}
        title={entry.starred
          ? context.t('Remove bookmark', 'Retirer le favori', 'Lesezeichen entfernen', 'Quitar marcador', 'ブックマークを削除')
          : context.t('Bookmark this version', 'Marquer cette version', 'Diese Version markieren', 'Marcar esta versión', 'このバージョンをブックマーク')}
        onclick={() => toggleStar(entry)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
        </svg>
      </button>
      {/if}
      <div class="a-vh-text">
        {#if isOfficial}
          <div class="a-vh-titleline">
            <span class="a-vh-title">{versionLabel(context, entry)}</span>
          </div>
        {:else if renamingOid === entry.oid}
          <InlineRename
            value={versionLabel(context, entry)}
            label={context.t('Version name', 'Nom de la version', 'Versionsname', 'Nombre de la versión', 'バージョン名')}
            oncommit={(name) => renameVersion(entry.oid, name)}
            oncancel={() => (renamingOid = null)} />
        {:else}
          <!-- Rename: the pencil right of the title (it shows while the row is
               hovered or has the keyboard focus), or a double-click on the
               title. No onclick competes: only the "View changes" button opens
               the diff. -->
          <div class="a-vh-titleline">
            <button
              type="button"
              class="a-vh-title"
              title={context.t('Double-click to rename', 'Double-cliquez pour renommer', 'Zum Umbenennen doppelklicken', 'Haz doble clic para cambiar el nombre', 'ダブルクリックして名前を変更')}
              ondblclick={() => (renamingOid = entry.oid)}>{versionLabel(context, entry)}</button>
            <button
              type="button"
              class="a-row-act a-vh-rename"
              aria-label={context.t('Rename', 'Renommer', 'Umbenennen', 'Cambiar nombre', '名前を変更')}
              title={context.t('Rename', 'Renommer', 'Umbenennen', 'Cambiar nombre', '名前を変更')}
              onclick={() => (renamingOid = entry.oid)}>
              {@render pencilIcon()}
            </button>
          </div>
        {/if}
        <div class="a-vh-meta">
          {#if isCurrent}
            <span class="a-vh-badge a-vh-current">{context.t('Current', 'Actuelle', 'Aktuell', 'Actual', '現在')}</span>
          {/if}
          {#if isOfficial}
            <span class="a-vh-badge a-vh-official-badge">{context.t(
              'Official',
              'Officielle',
              'Offiziell',
              'Oficial',
              '公式',
            )}</span>
            <span
              >{isOfficialNow
                ? context.t('Your app is this version', 'Votre application est cette version', 'Deine App läuft mit dieser Version', 'Tu app está en esta versión', 'アプリはこのバージョンです')
                : context.t('Without your changes', 'Sans vos modifications', 'Ohne deine Änderungen', 'Sin tus cambios', '変更なし')}</span>
            <span class="a-vh-dot">-</span>
          {:else if entry.base && entry.installedVersion !== undefined}
            <span class="a-vh-badge a-vh-base">{context.t(
              'First install',
              '1re installation',
              'Erstinstallation',
              'Primera instalación',
              '初回インストール',
            )}</span>
            {#if entry.installedVersion}
              <span>{entry.installedVersion}</span>
              <span class="a-vh-dot">-</span>
            {/if}
          {:else if entry.base}
            <span class="a-vh-badge a-vh-base">{context.t('Original', 'Origine', 'Original', 'Original', 'オリジナル')}</span>
          {/if}
          <span>{timeAgo(context, entry.timestamp)}</span>
          {#if entry.files > 0}
            <span class="a-vh-dot">-</span>
            <span
              >{entry.files === 1
                ? context.t(
                    `${entry.files} file changed`,
                    `${entry.files} fichier modifié`,
                    `${entry.files} Datei geändert`,
                    `${entry.files} archivo cambiado`,
                    `${entry.files}件のファイルを変更`,
                  )
                : context.t(
                    `${entry.files} files changed`,
                    `${entry.files} fichiers modifiés`,
                    `${entry.files} Dateien geändert`,
                    `${entry.files} archivos cambiados`,
                    `${entry.files}件のファイルを変更`,
                  )}</span>
          {/if}
        </div>
      </div>
    </div>
    <div class="a-vh-actions">
      {#if !isOfficial}
        <button
          type="button"
          class="a-vh-act"
          onclick={() => onviewchanges(entry)}
          disabled={!diffable}>
          {context.t('View changes', 'Voir les changements', 'Änderungen anzeigen', 'Ver cambios', '変更を表示')}
        </button>
      {/if}
      {#if !entry.base && !isOfficial}
        <!-- The base and the official row are not changes, so there is nothing
             to undo. -->
        <button
          type="button"
          class="a-vh-act"
          onclick={() => onundo(entry)}
          title={context.t(
            'Ask the assistant to undo only this change',
            "Demander à l'assistant d'annuler seulement ce changement",
            'Den Assistenten bitten, nur diese Änderung rückgängig zu machen',
            'Pedir al asistente que deshaga solo este cambio',
            'この変更だけを元に戻すようアシスタントに依頼',
          )}>
          {context.t('Undo just this', 'Annuler seulement ceci', 'Nur dies rückgängig machen', 'Deshacer solo esto', 'これだけ元に戻す')}
        </button>
      {/if}
      {#if !isCurrent && !isOfficialNow}
        {#if confirmRestoreOid === entry.oid}
          <span class="a-vh-confirm">
            <button
              type="button"
              class="a-btn"
              disabled={historyBusy}
              onclick={() => void doRestore(entry)}>
              {context.t('Restore', 'Restaurer', 'Wiederherstellen', 'Restaurar', '復元')}
            </button>
            <button
              type="button"
              class="a-vh-act"
              onclick={() => (confirmRestoreOid = null)}>
              {context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}
            </button>
          </span>
        {:else}
          <button
            type="button"
            class="a-vh-act a-vh-restore"
            disabled={historyBusy}
            onclick={() => (confirmRestoreOid = entry.oid)}>
            {context.t('Restore this version', 'Restaurer cette version', 'Diese Version wiederherstellen', 'Restaurar esta versión', 'このバージョンを復元')}
          </button>
        {/if}
      {/if}
    </div>
    {#if confirmRestoreOid === entry.oid}
      <p class="a-vh-note">
        {#if isOfficial}
          {context.t(
            `This restarts your app as version ${entry.official} is published, without your changes. It is safe: your changes stay in the list, so you can bring them back. Your data (saved content) is not changed.`,
            `Cela redémarre votre application telle que la version ${entry.official} est publiée, sans vos modifications. Sans risque : vos modifications restent dans la liste, vous pourrez les retrouver. Vos données (contenu enregistré) ne sont pas modifiées.`,
            `Das startet deine App mit Version ${entry.official} neu, so wie sie veröffentlicht wurde, ohne deine Änderungen. Es ist sicher: Deine Änderungen bleiben in der Liste, sodass du sie zurückholen kannst. Deine Daten (gespeicherte Inhalte) werden nicht verändert.`,
            `Esto reinicia tu app con la versión ${entry.official} tal como se publicó, sin tus cambios. Es seguro: tus cambios se quedan en la lista, así que puedes recuperarlos. Tus datos (el contenido guardado) no cambian.`,
            `公開されているバージョン${entry.official}で、変更なしでアプリを再起動します。安全です：変更は一覧に残るので、元に戻せます。データ（保存した内容）は変更されません。`,
          )}
        {:else}
          {context.t(
            'This restarts your app with this older version. It is safe: the current version stays in the list, so you can come back to it. Your data (saved content) is not changed.',
            "Cela redémarre votre application avec cette version plus ancienne. Sans risque : la version actuelle reste dans la liste, vous pourrez y revenir. Vos données (contenu enregistré) ne sont pas modifiées.",
            'Das startet deine App mit dieser älteren Version neu. Es ist sicher: Die aktuelle Version bleibt in der Liste, sodass du zu ihr zurückkehren kannst. Deine Daten (gespeicherte Inhalte) werden nicht verändert.',
            'Esto reinicia tu app con esta versión anterior. Es seguro: la versión actual se queda en la lista, así que puedes volver a ella. Tus datos (el contenido guardado) no cambian.',
            'この古いバージョンでアプリを再起動します。安全です：現在のバージョンは一覧に残るので、いつでも戻れます。データ（保存した内容）は変更されません。',
          )}
        {/if}
      </p>
    {/if}
  </li>
{/snippet}

{#if historyLoading && historyEntries.length === 0 && !historyBase}
  <p class="a-empty">{context.t('Loading history...', "Chargement de l'historique...", 'Verlauf wird geladen...', 'Cargando el historial...', '履歴を読み込んでいます...')}</p>
{:else if historyEntries.length === 0 && !historyBase}
  <p class="a-empty">
    {context.t(
      'No versions yet. Ask the assistant to change something, then apply it - the version will show up here.',
      "Aucune version pour l'instant. Demandez un changement à l'assistant puis appliquez-le : la version apparaîtra ici.",
      'Noch keine Versionen. Bitte den Assistenten, etwas zu ändern, und übernimm es dann - die Version erscheint hier.',
      'Aún no hay versiones. Pide al asistente que cambie algo y luego aplícalo - la versión aparecerá aquí.',
      'まだバージョンがありません。アシスタントに何かの変更を依頼して適用すると、そのバージョンがここに表示されます。',
    )}
  </p>
{:else}
  <ul class="a-vh-list">
    {#each historyEntries as entry (entry.oid)}
      {@render versionRow(entry)}
    {/each}
    {#if historyHasMore}
      <li class="a-vh-more">
        <button
          type="button"
          class="a-vh-act"
          disabled={historyLoadingMore}
          onclick={loadMoreHistory}>
          {historyLoadingMore
            ? context.t('Loading...', 'Chargement...', 'Wird geladen...', 'Cargando...', '読み込んでいます...')
            : context.t('Load older versions', 'Charger les versions plus anciennes', 'Ältere Versionen laden', 'Cargar versiones anteriores', '古いバージョンを読み込む')}
        </button>
      </li>
    {/if}
    {#if historyOfficialRow}
      {@render versionRow(historyOfficialRow)}
    {/if}
    {#if historyBase}
      {@render versionRow(historyBase)}
    {/if}
  </ul>
{/if}

<style>
  /* --- Change history pane: the list of applied versions. --- */
  .a-vh-official {
    margin: 0 0 10px;
    font-weight: 600;
  }
  .a-vh-tip {
    font-style: italic;
    opacity: 0.85;
  }
  .a-vh-list {
    margin: 14px 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .a-vh-more {
    display: flex;
    justify-content: center;
    padding: 2px 0;
  }
  .a-vh-item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding: 10px 12px;
    border: 1px solid var(--border-faint);
    border-radius: 8px;
    background: light-dark(#fff, #26262b);
  }
  /*
   * The current version: a light brand-orange tint (the core's accent; no blue
   * anywhere).
   */
  .a-vh-item.current {
    border-color: light-dark(rgba(194, 84, 44, 0.45), #6b3a26);
    background: light-dark(#fdf3ee, #33241e);
  }
  .a-vh-main {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    flex: 1 1 220px;
    min-width: 0;
  }
  .a-vh-star {
    flex: 0 0 auto;
    display: inline-flex;
    padding: 2px;
    margin-top: 1px;
    background: transparent;
    border: none;
    cursor: pointer;
    color: #b8b8bf;
  }
  .a-vh-star svg {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linejoin: round;
  }
  .a-vh-star.on {
    color: #e6a817;
  }
  .a-vh-star.on svg {
    fill: currentColor;
    stroke: currentColor;
  }
  .a-vh-text {
    min-width: 0;
    flex: 1 1 auto;
  }
  .a-vh-title {
    display: block;
    max-width: 100%;
    padding: 0;
    background: transparent;
    border: none;
    cursor: default;
    text-align: left;
    color: var(--text-soft);
    font-size: 13px;
    font-weight: 600;
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /*
   * The title, then its Rename pencil: hidden until the row is hovered or holds
   * the keyboard focus (always shown where nothing hovers - a touch screen).
   */
  .a-vh-titleline {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    margin: -4px 0;
  }
  .a-vh-titleline .a-vh-title {
    min-width: 0;
  }
  .a-vh-rename {
    width: 24px;
    height: 24px;
    opacity: 0;
  }
  .a-vh-item:hover .a-vh-rename,
  .a-vh-item:focus-within .a-vh-rename {
    opacity: 1;
  }
  @media (hover: none) {
    .a-vh-rename {
      opacity: 1;
    }
  }
  .a-vh-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 3px;
    font-size: 11px;
    color: light-dark(#6b7280, #a0a0aa);
  }
  .a-vh-dot {
    opacity: 0.6;
  }
  .a-vh-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
  .a-vh-current {
    background: var(--accent);
    color: #fff;
  }
  .a-vh-base {
    background: #6b7280;
    color: #fff;
  }
  /*
   * "Official": the brand orange, outlined (the Restore chip's look), so it
   * reads apart from the grey base badge.
   */
  .a-vh-official-badge {
    border: 1px solid light-dark(rgba(194, 84, 44, 0.45), rgba(232, 131, 90, 0.45));
    color: var(--accent-ink);
  }
  /*
   * The official row's empty star slot: keeps its title aligned with the
   * starred rows'.
   */
  .a-vh-star-space {
    width: 20px;
    height: 20px;
    cursor: default;
  }
  .a-vh-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin-left: auto;
  }
  .a-vh-act {
    padding: 4px 9px;
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 6px;
    cursor: pointer;
    color: light-dark(#333, #d8d8dc);
    font-size: 11.5px;
  }
  .a-vh-act:hover:not(:disabled) {
    background: var(--row-hover);
  }
  .a-vh-act:disabled {
    opacity: 0.4;
    cursor: default;
  }
  /*
   * Restore: the brand-orange outlined chip (the look of the toolbar's Git
   * button).
   */
  .a-vh-restore {
    border-color: light-dark(rgba(194, 84, 44, 0.45), rgba(232, 131, 90, 0.45));
    color: var(--accent-ink);
    font-weight: 600;
  }
  .a-vh-act.a-vh-restore:hover:not(:disabled) {
    background: light-dark(rgba(194, 84, 44, 0.08), rgba(232, 131, 90, 0.14));
  }
  .a-vh-confirm {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .a-vh-note {
    flex: 1 1 100%;
    margin: 2px 0 0;
    padding: 8px 10px;
    border-radius: 6px;
    background: light-dark(#fff7ed, #2c2721);
    border: 1px solid light-dark(#fed7aa, #4a3f30);
    color: light-dark(#7c2d12, #dcc8b0);
    font-size: 11.5px;
    line-height: 1.4;
  }
</style>
