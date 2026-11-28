<script lang="ts">
  //============================================================================
  // NoteEditor.svelte - the top pane while a note is selected: edit its title,
  // text and color, on a "paper" in the note's own color (like its card on the
  // board), with Delete + Close below.
  //
  // Changes save on their own: typing waits for a short pause, then calls
  // onSave with what changed (a color click saves at once). The home page keys
  // this component on the note id, so picking another note mounts a fresh
  // editor; a save still waiting is flushed when it unmounts.
  //============================================================================

  import { onDestroy } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { NOTE_COLORS, noteColorVars, type Note, type NoteInput } from '$lib/common/notes';

  interface Props {
    note: Note;
    /**
     * Persist these fields; rejects with a (localized) Error when the backend
     * refuses them.
     */
    onSave: (patch: NoteInput) => Promise<void>;
    onRemove: () => void;
    /**
     * Close the editor (back to the tab shown before); a save still waiting is
     * flushed.
     */
    onClose: () => void;
  }
  const { note, onSave, onRemove, onClose }: Props = $props();

  const context = getAppContext();
  const SAVE_DELAY_MS = 600;

  /**
   * The fields being edited, seeded once from the note (this editor is
   * re-created per note, so reading the prop once here is intentional).
   */
  // svelte-ignore state_referenced_locally
  let title = $state(note.title);
  // svelte-ignore state_referenced_locally
  let body = $state(note.body);

  type Status = 'idle' | 'pending' | 'saving' | 'saved' | 'error';
  let status = $state<Status>('idle');
  let errorMsg = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;

  const titleMissing = $derived(title.trim() === '');

  async function save(patch: NoteInput) {
    status = 'saving';
    try {
      await onSave(patch);
      status = 'saved';
    } catch (e) {
      errorMsg = e instanceof Error ? e.message : String(e);
      status = 'error';
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    // A note always needs a title: while it is empty, keep the last saved one.
    if (status === 'pending' && !titleMissing) void save({ title, body });
  }

  function onInput() {
    status = 'pending';
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY_MS);
  }

  /**
   * A color click saves at once, taking any text still waiting along with it.
   */
  function pickColor(color: string) {
    clearTimeout(timer);
    timer = undefined;
    void save(titleMissing ? { color } : { title, body, color });
  }

  onDestroy(flush);

  /**
   * The save state, shown after the creation date.
   */
  const statusText = $derived(
    titleMissing
      ? context.t('A title is required.', 'Un titre est requis.')
      : status === 'pending' || status === 'saving'
        ? context.t('Saving…', 'Enregistrement…')
        : status === 'saved'
          ? context.t('Saved', 'Enregistré')
          : status === 'error'
            ? errorMsg
            : '',
  );

  const created = $derived(
    new Date(note.created_at).toLocaleString(context.getCurrentLang(), {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
  );
</script>

<div class="editor" style={noteColorVars(note.color)}>
  <div class="paper">
    <input
      class="title"
      class:invalid={titleMissing}
      aria-label={context.t('Title', 'Titre')}
      placeholder={context.t('Title', 'Titre')}
      bind:value={title}
      oninput={onInput}
    />
    <textarea
      class="body"
      aria-label={context.t('Text', 'Texte')}
      placeholder={context.t('Write something…', 'Écrivez quelque chose…')}
      bind:value={body}
      oninput={onInput}></textarea>
  </div>

  <div class="bar">
    <div class="colors" role="radiogroup" aria-label={context.t('Color', 'Couleur')}>
      {#each NOTE_COLORS as c (c.id)}
        <button
          class="swatch"
          type="button"
          role="radio"
          aria-checked={note.color === c.id}
          aria-label={context.t(c.en, c.fr)}
          title={context.t(c.en, c.fr)}
          style={noteColorVars(c.id)}
          onclick={() => pickColor(c.id)}
        ></button>
      {/each}
    </div>
    <span class="meta">
      {context.t('Created', 'Créée le')}
      {created}
      <span
        class="status"
        class:err={status === 'error' || titleMissing}
        class:shown={statusText !== ''}
        aria-live="polite">{statusText}</span
      >
    </span>
    <div class="actions">
      <button class="ui-btn danger" type="button" onclick={onRemove}>
        <svg viewBox="0 0 24 24" aria-hidden="true"
          ><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg
        >
        {context.t('Delete', 'Supprimer')}
      </button>
      <button
        class="ui-btn"
        type="button"
        aria-label={context.t('Close the note', 'Fermer la note')}
        onclick={onClose}
      >
        {context.t('Close', 'Fermer')}
      </button>
    </div>
  </div>
</div>

<style>
  .editor {
    height: 100%;
    min-height: 160px;
    max-width: 860px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  /* The note itself: a sheet in its color, like its card on the board. */
  .paper {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 14px 8px;
    background: var(--note-bg);
    color: #1a1a1a;
    border: 1px solid rgba(0, 0, 0, 0.08);
    border-radius: 10px;
    box-shadow: var(--shadow);
  }
  /* Borderless fields on the paper; a soft ring shows the one being edited. */
  .title,
  .body {
    box-sizing: border-box;
    width: 100%;
    margin: 0;
    padding: 4px 6px;
    font: inherit;
    color: inherit;
    background: transparent;
    border: 1px solid transparent;
    border-radius: var(--radius);
  }
  .title:focus,
  .body:focus {
    outline: none;
    background: rgba(255, 255, 255, 0.35);
    border-color: rgba(0, 0, 0, 0.12);
  }
  .title::placeholder,
  .body::placeholder {
    color: inherit;
    opacity: 0.45;
  }
  .title {
    font-size: 1.1rem;
    font-weight: 700;
  }
  .title.invalid {
    border-color: var(--danger);
  }
  .body {
    flex: 1 1 auto;
    min-height: 40px;
    resize: none;
    font-size: 0.92rem;
    line-height: 1.55;
  }
  /*
   * Below the paper: the colors, when it was created + the save state, then the
   * actions.
   */
  .bar {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .colors {
    display: flex;
    gap: 6px;
  }
  .swatch {
    width: 20px;
    height: 20px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid rgba(0, 0, 0, 0.25);
    background: var(--note-bg);
    cursor: pointer;
  }
  .swatch[aria-checked='true'] {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .meta {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.78rem;
    color: var(--muted);
  }
  /*
   * A dot between the date and the save state (drawn here, so it is not part of
   * the status text).
   */
  .status.shown::before {
    content: '·';
    margin: 0 6px;
    color: var(--muted);
  }
  .status.err {
    color: var(--danger);
  }
  .actions {
    flex: 0 0 auto;
    display: flex;
    gap: 6px;
  }
  .actions svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  @media (prefers-color-scheme: dark) {
    .paper {
      background: var(--note-bg-dark);
      color: #f0f0f2;
      border-color: rgba(255, 255, 255, 0.08);
    }
    .title:focus,
    .body:focus {
      background: rgba(0, 0, 0, 0.18);
      border-color: rgba(255, 255, 255, 0.14);
    }
  }
</style>
