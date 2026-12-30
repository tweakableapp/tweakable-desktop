<script lang="ts">
  //============================================================================
  // NoteEditor.svelte - the dialog a note is edited in: its title, text and
  // color, on a "paper" in the note's own color (like its card on the board),
  // with Delete + Close below. It opens with the cursor at the end of the
  // note's text, ready to type; a pencil at the end of the title line shows the
  // paper is there to be written on (a click on it puts the cursor in the
  // title). Escape, the x, Close or a click outside the dialog closes it.
  //
  // Changes save on their own: typing waits for a short pause, then calls
  // onSave with what changed (a color click saves at once). The home page keys
  // this component on the note id, so opening another note mounts a fresh
  // editor; a save still waiting is flushed when it unmounts.
  //============================================================================

  import { onDestroy, onMount } from 'svelte';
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
     * Close the editor; a save still waiting is flushed.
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
   * The note opens ready to type: the cursor goes to the end of its text. (This
   * editor is re-created per note, so it runs for each note opened.)
   */
  let bodyEl: HTMLTextAreaElement | undefined = $state();
  onMount(() => {
    if (bodyEl) {
      bodyEl.focus({ preventScroll: true });
      bodyEl.setSelectionRange(bodyEl.value.length, bodyEl.value.length);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  /**
   * The save state, shown after the creation date.
   */
  const statusText = $derived(
    titleMissing
      ? context.t(
          'A title is required.',
          'Un titre est requis.',
          'Ein Titel ist erforderlich.',
          'El título es obligatorio.',
          'タイトルは必須です。',
        )
      : status === 'pending' || status === 'saving'
        ? context.t('Saving…', 'Enregistrement…', 'Wird gespeichert…', 'Guardando…', '保存中…')
        : status === 'saved'
          ? context.t('Saved', 'Enregistré', 'Gespeichert', 'Guardado', '保存しました')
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

  /**
   * The labels several places show (a button's name and its tooltip, a field's
   * name and its placeholder).
   */
  const closeLabel = $derived(
    context.t(
      'Close the note',
      'Fermer la note',
      'Notiz schließen',
      'Cerrar la nota',
      'メモを閉じる',
    ),
  );
  const titleLabel = $derived(context.t('Title', 'Titre', 'Titel', 'Título', 'タイトル'));
</script>

<!-- A press on the dimmed area around the dialog (not in it) closes it. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" onpointerdown={(e) => e.target === e.currentTarget && onClose()}>
  <div
    class="editor"
    role="dialog"
    aria-modal="true"
    aria-labelledby="note-editor-title"
    tabindex="-1"
    style={noteColorVars(note.color)}
  >
    <header class="head">
      <h2 id="note-editor-title">
        {context.t(
          'Edit note',
          'Modifier la note',
          'Notiz bearbeiten',
          'Editar nota',
          'メモを編集',
        )}
      </h2>
      <button
        class="ui-icon-btn"
        type="button"
        aria-label={closeLabel}
        title={closeLabel}
        onclick={onClose}>&times;</button
      >
    </header>
    <div class="paper">
      <label class="title-line" class:invalid={titleMissing}>
        <input
          class="title"
          aria-label={titleLabel}
          placeholder={titleLabel}
          bind:value={title}
          oninput={onInput}
        />
        <svg class="pencil" viewBox="0 0 24 24" aria-hidden="true"
          ><path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1zM14.5 6.5l3 3" /></svg
        >
      </label>
      <textarea
        class="body"
        aria-label={context.t('Text', 'Texte', 'Text', 'Texto', 'テキスト')}
        placeholder={context.t(
          'Write something…',
          'Écrivez quelque chose…',
          'Schreib etwas…',
          'Escribe algo…',
          '何か書いてください…',
        )}
        bind:value={body}
        bind:this={bodyEl}
        oninput={onInput}></textarea>
    </div>

    <div class="bar">
      <div
        class="colors"
        role="radiogroup"
        aria-label={context.t('Color', 'Couleur', 'Farbe', 'Color', '色')}
      >
        {#each NOTE_COLORS as c (c.id)}
          {@const colorLabel = context.t(c.en, c.fr, c.de, c.es, c.ja)}
          <button
            class="swatch"
            type="button"
            role="radio"
            aria-checked={note.color === c.id}
            aria-label={colorLabel}
            title={colorLabel}
            style={noteColorVars(c.id)}
            onclick={() => pickColor(c.id)}
          ></button>
        {/each}
      </div>
      <span class="meta">
        {context.t(
          `Created ${created}`,
          `Créée le ${created}`,
          `Erstellt am ${created}`,
          `Creada el ${created}`,
          `作成日時：${created}`,
        )}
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
          {context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}
        </button>
        <button class="ui-btn" type="button" aria-label={closeLabel} onclick={onClose}>
          {context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
        </button>
      </div>
    </div>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    /*
     * Start below the app's 32px titlebar, so the Assistant button there stays
     * visible + clickable (same as the Settings modal).
     */
    inset: 32px 0 0 0;
    z-index: 900;
    display: grid;
    place-items: center;
    padding: 16px;
    background: rgba(0, 0, 0, 0.45);
  }
  .editor {
    width: min(620px, 100%);
    max-height: 100%;
    overflow: auto;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 18px 16px;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    box-shadow: 0 16px 50px rgba(0, 0, 0, 0.45);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .head h2 {
    margin: 0;
    font-size: 1rem;
    color: var(--heading);
  }
  /* The note itself: a sheet in its color, like its card on the board. */
  .paper {
    flex: 0 0 auto;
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
  /* Borderless fields on the paper; a lighter patch shows the one in use. */
  .title,
  .body {
    box-sizing: border-box;
    width: 100%;
    margin: 0;
    padding: 4px 6px;
    font: inherit;
    color: inherit;
    background-color: transparent;
    border: none;
    border-radius: var(--radius);
  }
  .title:focus,
  .body:focus {
    outline: none;
    background-color: rgba(255, 255, 255, 0.4);
  }
  .title::placeholder,
  .body::placeholder {
    color: inherit;
    opacity: 0.45;
  }
  /* The title line: the title, then a pencil - "this is yours to write". */
  .title-line {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
    padding-right: 6px;
    border: 1px solid transparent;
    border-radius: var(--radius);
    cursor: text;
  }
  .title-line.invalid {
    border-color: var(--danger);
  }
  .title {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 1.1rem;
    font-weight: 700;
  }
  .pencil {
    flex: 0 0 auto;
    width: 17px;
    height: 17px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.9;
    stroke-linecap: round;
    stroke-linejoin: round;
    opacity: 0.5;
  }
  .title-line:hover .pencil,
  .title-line:focus-within .pencil {
    opacity: 0.85;
  }
  .body {
    flex: 0 0 auto;
    height: 210px;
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
      background-color: rgba(0, 0, 0, 0.2);
    }
  }
</style>
