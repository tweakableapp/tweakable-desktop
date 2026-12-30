<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The conversation history: the saved chats of this app, newest first - open one
  (it becomes the conversation on screen), rename it in place, delete one or
  all. What touches the chat on screen is App.svelte's (the callbacks).
-->
<script lang="ts">
  import type { ConversationMeta } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';
  import { dateTimeText, timeAgo } from './format';
  import InlineRename from './InlineRename.svelte';
  import { pencilIcon } from './icons.svelte';
  import Modal from './Modal.svelte';

  let {
    currentId,
    onopen,
    onrenamed,
    ondeleted,
    ondeletedall,
    onclose,
  }: {
    /**
     * The conversation on screen (null = a new one, not saved yet).
     */
    currentId: string | null;
    /**
     * Make it the conversation on screen; false = not found (deleted
     * elsewhere), so the list reloads.
     */
    onopen: (id: string) => Promise<boolean>;
    onrenamed: (id: string, title: string) => void;
    ondeleted: (id: string) => void;
    ondeletedall: () => void;
    onclose: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * null = loading
   */
  let conversations = $state<ConversationMeta[] | null>(null);
  let renamingId = $state<string | null>(null);
  let confirmDeleteId = $state<string | null>(null);
  let confirmDeleteAll = $state(false);

  async function reload() {
    conversations = await window.assistant.listConversations();
  }
  void reload();

  async function open(id: string) {
    if (!(await onopen(id))) await reload();
  }

  /**
   * An empty name changes nothing.
   */
  async function rename(id: string, title: string) {
    renamingId = null;
    if (!title) return;
    await window.assistant.renameConversation(id, title);
    onrenamed(id, title);
    await reload();
  }

  async function remove(id: string) {
    await window.assistant.deleteConversation(id);
    confirmDeleteId = null;
    ondeleted(id);
    await reload();
  }

  async function removeAll() {
    await window.assistant.deleteAllConversations();
    confirmDeleteAll = false;
    ondeletedall();
    conversations = [];
  }
</script>

<Modal
  label={context.t('Conversation history', 'Historique des conversations', 'Unterhaltungsverlauf', 'Historial de conversaciones', '会話の履歴')}
  title={context.t('Conversation history', 'Historique des conversations', 'Unterhaltungsverlauf', 'Historial de conversaciones', '会話の履歴')}
  {onclose}>
  <div class="a-set-body a-hist-body">
    {#if conversations === null}
    <!-- loading -->
  {:else if conversations.length === 0}
      <p class="a-help">
        {context.t(
          'No conversations yet. Your chats are saved here automatically.',
          'Aucune conversation pour le moment. Vos discussions sont enregistrées ici automatiquement.',
          'Noch keine Unterhaltungen. Deine Chats werden hier automatisch gespeichert.',
          'Aún no hay conversaciones. Tus chats se guardan aquí automáticamente.',
          'まだ会話がありません。チャットはここに自動的に保存されます。',
        )}
      </p>
    {:else}
      <ul class="a-hist-list">
        {#each conversations as c (c.id)}
          <li class="a-hist-item" class:current={c.id === currentId}>
            {#if renamingId === c.id}
              <InlineRename
                value={c.title}
                label={context.t('Conversation name', 'Nom de la conversation', 'Name der Unterhaltung', 'Nombre de la conversación', '会話の名前')}
                oncommit={(title) => rename(c.id, title)}
                oncancel={() => (renamingId = null)} />
            {:else}
              <button
                class="a-hist-open"
                type="button"
                title={dateTimeText(context, c.updatedAt)}
                onclick={() => open(c.id)}>
                <span class="a-hist-title">{c.title}</span>
                <span class="a-hist-date">{timeAgo(context, c.updatedAt, true)}</span>
              </button>
              {#if confirmDeleteId === c.id}
                <span class="a-hist-confirm">{context.t('Delete?', 'Supprimer ?', 'Löschen?', '¿Eliminar?', '削除しますか？')}</span>
                <button
                  class="a-btn a-btn-danger"
                  type="button"
                  onclick={() => remove(c.id)}>{context.t('Yes', 'Oui', 'Ja', 'Sí', 'はい')}</button>
                <button
                  class="a-btn a-btn-ghost"
                  type="button"
                  onclick={() => (confirmDeleteId = null)}>{context.t('No', 'Non', 'Nein', 'No', 'いいえ')}</button>
              {:else}
                <button
                  class="a-row-act"
                  type="button"
                  aria-label={context.t('Rename', 'Renommer', 'Umbenennen', 'Cambiar nombre', '名前を変更')}
                  title={context.t('Rename', 'Renommer', 'Umbenennen', 'Cambiar nombre', '名前を変更')}
                  onclick={() => (renamingId = c.id)}>
                  {@render pencilIcon()}
                </button>
                <button
                  class="a-row-act"
                  type="button"
                  aria-label={context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}
                  title={context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}
                  onclick={() => (confirmDeleteId = c.id)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    <path d="M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14" />
                  </svg>
                </button>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
      <div class="a-hist-footer">
        {#if confirmDeleteAll}
          <span class="a-hist-confirm"
            >{context.t('Delete ALL conversations?', 'Supprimer TOUTES les conversations ?', 'ALLE Unterhaltungen löschen?', '¿Eliminar TODAS las conversaciones?', 'すべての会話を削除しますか？')}</span>
          <button
            class="a-btn a-btn-ghost"
            type="button"
            onclick={() => (confirmDeleteAll = false)}>{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
          <button class="a-btn a-btn-danger" type="button" onclick={removeAll}
            >{context.t('Delete all', 'Tout supprimer', 'Alle löschen', 'Eliminar todo', 'すべて削除')}</button>
        {:else}
          <button
            class="a-hist-clear"
            type="button"
            onclick={() => (confirmDeleteAll = true)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6h18" />
              <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              <path d="M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14" />
            </svg>
            <span>{context.t('Delete all', 'Tout supprimer', 'Alle löschen', 'Eliminar todo', 'すべて削除')}</span>
          </button>
        {/if}
      </div>
    {/if}
  </div>
</Modal>

<style>
  /* --- History view --- */
  .a-hist-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 14px 14px;
  }
  .a-hist-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .a-hist-item {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 2px;
    border-radius: 8px;
  }
  .a-hist-item.current {
    background: light-dark(#f2ece9, #2f2a28);
  }
  .a-hist-open {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 7px 9px;
    font: inherit;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 6px;
    cursor: pointer;
  }
  .a-hist-open:hover {
    background: var(--hover-bg);
  }
  .a-hist-title {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .a-hist-date {
    flex: 0 0 auto;
    font-size: 11px;
    color: #8a8f98;
    font-variant-numeric: tabular-nums;
  }
  .a-hist-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
    padding-top: 12px;
    border-top: 1px solid var(--border-pale);
  }
  /*
   * Confirm state: a warning-tinted prompt on the left, buttons pinned right.
   * Reads as an intentional inline alert rather than stray red text.
   */
  .a-hist-footer .a-hist-confirm {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    margin-right: auto;
    padding: 6px 11px;
    font-size: 13px;
    font-weight: 500;
    color: var(--confirm-text);
    background: light-dark(rgba(207, 35, 49, 0.08), rgba(207, 35, 49, 0.16));
    border-radius: 6px;
  }
  .a-hist-footer .a-hist-confirm::before {
    content: '';
    flex: 0 0 auto;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #cf2331;
  }
  /*
   * Destructive secondary button: a real bordered button with a danger-tinted
   * outline that fills red on hover. Clearly a button, but quieter than a solid
   * primary.
   */
  .a-hist-clear {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 7px 12px;
    font: inherit;
    font-size: 13px;
    color: light-dark(#c21f2d, #f08a8f);
    background: linear-gradient(var(--btn-ghost-top), var(--btn-ghost-bottom));
    border: 1px solid light-dark(#e0b2b7, #6a3236);
    border-radius: 6px;
    box-shadow: var(--btn-ghost-shadow);
    cursor: pointer;
  }
  .a-hist-clear:hover {
    color: #fff;
    background: linear-gradient(#d83341, #c02130);
    border-color: #a91c28;
  }
  .a-hist-clear svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
