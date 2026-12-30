<script lang="ts">
  //============================================================================
  // NotesList.svelte - the left panel: a stack of small note cards, each in its
  // note's color. Add a note (the dashed card on top: type a title, Enter),
  // search the notes (the box the header's magnifier opens), click one to
  // highlight it (on the board too), double-click it - or click the pencil that
  // shows on it - to edit it, drag one to a new place in the list (not while
  // searching: the hidden notes would have no clear place).
  //
  // It only DISPLAYS the notes it is given and reports what the user does
  // (onAdd / onSelect / onOpen / onRemove / onReorder); the home page
  // (src/routes/+page.svelte) owns the data and talks to the backend.
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { noteColorVars, type Note } from '$lib/common/notes';

  interface Props {
    notes: Note[];
    selectedId: number | null;
    /**
     * Create a note with this title; resolves true when it was saved.
     */
    onAdd: (title: string) => Promise<boolean>;
    onSelect: (id: number) => void;
    /**
     * Open this note in the editor (a double-click on it, or its pencil).
     */
    onOpen: (id: number) => void;
    onRemove: (id: number) => void;
    /**
     * A note was dragged to a new place: every note id, in the new order (top
     * first).
     */
    onReorder: (ids: number[]) => void;
    /**
     * Right-click on a note: the home page opens its context menu there.
     */
    onMenu: (e: MouseEvent, id: number) => void;
    /**
     * Whether the search box shows (the magnifier in the panel's header, on the
     * home page, toggles it). Closing it clears the search.
     */
    searchOpen: boolean;
    /**
     * The search box asks to be closed: Escape in it, or no note is left.
     */
    onSearchClose: () => void;
  }
  const {
    notes,
    selectedId,
    onAdd,
    onSelect,
    onOpen,
    onRemove,
    onReorder,
    onMenu,
    searchOpen,
    onSearchClose,
  }: Props = $props();

  const context = getAppContext();

  let newTitle = $state('');
  let query = $state('');
  let searchEl: HTMLInputElement | undefined = $state();

  // Opening the search box puts the cursor in it; closing it (or deleting the
  // last note, which hides it) brings the full list back.
  $effect(() => {
    if (!searchOpen) query = '';
    else if (notes.length === 0) onSearchClose();
    else searchEl?.focus();
  });

  /**
   * The line shown under a card's title: the first line of the note's text
   * that is not empty.
   */
  const snippet = (body: string) =>
    body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? '';

  /**
   * Case-insensitive search in the title and the text.
   */
  const visible = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) => `${n.title}\n${n.body}`.toLowerCase().includes(q));
  });

  // --- Drag and drop to reorder ---
  /**
   * A press on a note becomes a drag once the pointer moves past DRAG_THRESHOLD
   * pixels (less is a click: it highlights the note). While dragging, a line
   * shows where the note will land, and holding the pointer near the top or
   * bottom edge of the scrolling panel scrolls it. Escape cancels.
   */
  const DRAG_THRESHOLD = 4;
  /**
   * px from the panel's edge where a drag scrolls it
   */
  const EDGE = 28;
  /**
   * px per frame
   */
  const SCROLL_STEP = 8;

  let rowsEl: HTMLUListElement | undefined = $state();
  /**
   * The note being dragged (`from` = its index) and the gap it would drop into
   * (0 = above the first row, notes.length = below the last one).
   */
  let drag: { id: number; from: number; slot: number } | null = $state(null);
  /**
   * The gap a drag would drop into, or null when the drop would leave the note
   * where it is.
   */
  const dropSlotOf = (d: { from: number; slot: number }) =>
    d.slot !== d.from && d.slot !== d.from + 1 ? d.slot : null;
  /**
   * Where the line is drawn.
   */
  const dropSlot = $derived(drag ? dropSlotOf(drag) : null);
  /**
   * A drag ends with a click on the note it started on - that click must not
   * highlight the note.
   */
  let justDragged = false;

  function scrollParent(el: HTMLElement): HTMLElement | null {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const overflow = getComputedStyle(p).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return p;
    }
    return null;
  }

  /**
   * The gap under the pointer: how many rows have their middle above it.
   */
  function slotAt(y: number): number {
    const rows = rowsEl ? [...rowsEl.children] : [];
    return rows.filter((r) => {
      const box = r.getBoundingClientRect();
      return box.top + box.height / 2 < y;
    }).length;
  }

  function startDrag(e: PointerEvent, note: Note) {
    if (e.button !== 0 || query.trim() || !rowsEl) return;
    const el = e.currentTarget as HTMLElement;
    const from = notes.findIndex((n) => n.id === note.id);
    const scroller = scrollParent(rowsEl);
    const startY = e.clientY;
    let y = startY;
    let frame = 0;
    el.setPointerCapture(e.pointerId);

    const autoScroll = () => {
      if (scroller && drag) {
        const box = scroller.getBoundingClientRect();
        const step = y < box.top + EDGE ? -SCROLL_STEP : y > box.bottom - EDGE ? SCROLL_STEP : 0;
        if (step) {
          scroller.scrollTop += step;
          drag = { ...drag, slot: slotAt(y) };
        }
      }
      frame = requestAnimationFrame(autoScroll);
    };
    const move = (ev: PointerEvent) => {
      y = ev.clientY;
      if (!drag && Math.abs(y - startY) > DRAG_THRESHOLD) {
        drag = { id: note.id, from, slot: from };
        frame = requestAnimationFrame(autoScroll);
      }
      if (drag) drag = { ...drag, slot: slotAt(y) };
    };
    const end = (drop: boolean) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', onKey, true);
      cancelAnimationFrame(frame);
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      const done = drag;
      drag = null;
      if (!done) return;
      justDragged = true;
      setTimeout(() => (justDragged = false));
      if (!drop || dropSlotOf(done) === null) return;
      const ids = notes.map((n) => n.id);
      ids.splice(done.from, 1);
      ids.splice(done.slot > done.from ? done.slot - 1 : done.slot, 0, done.id);
      onReorder(ids);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !drag) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', onKey, true);
  }

  async function add() {
    const title = newTitle.trim();
    if (!title) return;
    if (await onAdd(title)) {
      newTitle = '';
      query = '';
    }
  }

  /**
   * The row buttons' names and tooltips.
   */
  const editLabel = $derived(
    context.t(
      'Edit the note',
      'Modifier la note',
      'Notiz bearbeiten',
      'Editar la nota',
      'メモを編集',
    ),
  );
  const deleteLabel = $derived(context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除'));
</script>

<div class="notes-list">
  <form
    class="new"
    class:filled={newTitle.trim() !== ''}
    onsubmit={(e) => (e.preventDefault(), void add())}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true"
      ><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg
    >
    <input
      placeholder={context.t(
        'New note title…',
        'Titre de la nouvelle note…',
        'Titel der neuen Notiz…',
        'Título de la nueva nota…',
        '新しいメモのタイトル…',
      )}
      aria-label={context.t(
        'New note title',
        'Titre de la nouvelle note',
        'Titel der neuen Notiz',
        'Título de la nueva nota',
        '新しいメモのタイトル',
      )}
      bind:value={newTitle}
    />
    {#if newTitle.trim() !== ''}
      <button class="ui-btn primary" type="submit"
        >{context.t('Add', 'Ajouter', 'Hinzufügen', 'Añadir', '追加')}</button
      >
    {/if}
  </form>

  {#if searchOpen && notes.length > 0}
    <div class="ui-search">
      <svg viewBox="0 0 24 24" aria-hidden="true"
        ><circle cx="11" cy="11" r="7" /><line x1="16.5" y1="16.5" x2="21" y2="21" /></svg
      >
      <input
        class="ui-input"
        type="search"
        placeholder={context.t(
          'Search notes…',
          'Rechercher des notes…',
          'Notizen durchsuchen…',
          'Buscar notas…',
          'メモを検索…',
        )}
        aria-label={context.t(
          'Search notes',
          'Rechercher des notes',
          'Notizen durchsuchen',
          'Buscar notas',
          'メモを検索',
        )}
        bind:value={query}
        bind:this={searchEl}
        onkeydown={(e) => e.key === 'Escape' && onSearchClose()}
      />
    </div>
  {/if}

  {#if notes.length === 0}
    <p class="empty">
      {context.t(
        'No notes yet. Add your first one above.',
        "Aucune note pour l'instant. Ajoutez la première ci-dessus.",
        'Noch keine Notizen. Füge oben deine erste hinzu.',
        'Aún no hay notas. Añade la primera arriba.',
        'まだメモがありません。上で最初のメモを追加してください。',
      )}
    </p>
  {:else if visible.length === 0}
    <p class="empty">
      {context.t(
        'No note matches.',
        'Aucune note ne correspond.',
        'Keine Notiz gefunden.',
        'Ninguna nota coincide.',
        '一致するメモがありません。',
      )}
    </p>
  {:else}
    <ul
      class="rows"
      class:reordering={drag !== null}
      aria-label={context.t(
        'Notes list',
        'Liste des notes',
        'Notizliste',
        'Lista de notas',
        'メモの一覧',
      )}
      bind:this={rowsEl}
    >
      {#each visible as note, i (note.id)}
        {@const preview = snippet(note.body)}
        <li
          class="row"
          class:selected={note.id === selectedId}
          class:dragging={drag?.id === note.id}
          class:drop-before={dropSlot === i}
          class:drop-after={dropSlot === visible.length && i === visible.length - 1}
          style={noteColorVars(note.color)}
          oncontextmenu={(e) => onMenu(e, note.id)}
        >
          <button
            class="pick"
            type="button"
            aria-current={note.id === selectedId ? 'true' : undefined}
            onpointerdown={(e) => startDrag(e, note)}
            onclick={() => justDragged || onSelect(note.id)}
            ondblclick={() => onOpen(note.id)}
          >
            <span class="title">{note.title}</span>
            {#if preview}<span class="snippet">{preview}</span>{/if}
          </button>
          <button
            class="ui-icon-btn over edit"
            type="button"
            aria-label={editLabel}
            title={editLabel}
            onclick={() => onOpen(note.id)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"
              ><path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1zM14.5 6.5l3 3" /></svg
            >
          </button>
          <button
            class="ui-icon-btn over remove"
            type="button"
            aria-label={deleteLabel}
            title={deleteLabel}
            onclick={() => onRemove(note.id)}>&times;</button
          >
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .notes-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  /*
   * The "new note" card: an empty, dashed card to write a title on. It turns
   * into a plain field while it is used.
   */
  .new {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
    padding: 0 4px 0 9px;
    border: 1.5px dashed var(--border-strong);
    border-radius: 8px;
    color: var(--muted);
  }
  .new:hover {
    border-color: var(--muted);
  }
  .new:focus-within,
  .new.filled {
    border-style: solid;
    border-color: var(--accent);
    background: var(--bg);
  }
  .new svg {
    flex: 0 0 auto;
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.2;
    stroke-linecap: round;
  }
  .new input {
    flex: 1 1 auto;
    min-width: 0;
    padding: 7px 0;
    font: inherit;
    font-size: 0.88rem;
    border: none;
    outline: none;
    background: transparent;
    color: var(--text);
  }
  .new input::placeholder {
    font-weight: 600;
    color: var(--muted);
  }
  .new .ui-btn {
    padding: 3px 9px;
    font-size: 0.8rem;
  }
  .empty {
    margin: 4px 0 0;
    font-size: 0.85rem;
    color: var(--muted);
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /*
   * A note's card, in the note's color (`--card` = the light one, or the dark
   * one in dark mode), like the cards on the board.
   */
  .row {
    --card: var(--note-bg);
    --card-shade: #000;
    position: relative;
    display: flex;
    background: var(--card);
    color: #1a1a1a;
    border: 1px solid rgba(0, 0, 0, 0.08);
    border-radius: 8px;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
  }
  .row:hover {
    box-shadow:
      0 1px 2px rgba(0, 0, 0, 0.14),
      0 2px 7px rgba(0, 0, 0, 0.12);
  }
  .row.selected {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  /* Drag and drop: the dragged note fades, a line shows where it will land. */
  .row.dragging {
    opacity: 0.45;
  }
  .row.drop-before::before,
  .row.drop-after::after {
    content: '';
    position: absolute;
    left: 4px;
    right: 4px;
    height: 2px;
    border-radius: 1px;
    background: var(--accent);
    pointer-events: none;
  }
  .row.drop-before::before {
    top: -5px;
  }
  .row.drop-after::after {
    bottom: -5px;
  }
  .reordering .pick {
    cursor: grabbing;
  }
  .pick {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 7px 10px 8px;
    font: inherit;
    text-align: left;
    border: none;
    border-radius: inherit;
    background: transparent;
    color: inherit;
    cursor: pointer;
    user-select: none;
  }
  .title,
  .snippet {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    font-size: 0.88rem;
    font-weight: 600;
  }
  .snippet {
    font-size: 0.78rem;
    opacity: 0.62;
  }
  /*
   * The pencil (edit) and the delete button show over the card's top-right
   * corner while the pointer is on the card (or the keyboard focus on one of
   * them).
   */
  .over {
    position: absolute;
    top: 4px;
    right: 4px;
    opacity: 0;
    background: var(--card);
    color: inherit;
  }
  .over.edit {
    right: 28px;
  }
  .edit svg {
    width: 13px;
    height: 13px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.1;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .row:hover .over,
  .over:focus-visible {
    opacity: 1;
  }
  .over:hover {
    background: color-mix(in srgb, var(--card) 86%, var(--card-shade));
    color: inherit;
  }
  @media (prefers-color-scheme: dark) {
    .row {
      --card: var(--note-bg-dark);
      --card-shade: #fff;
      color: #f0f0f2;
      border-color: rgba(255, 255, 255, 0.08);
    }
  }
</style>
