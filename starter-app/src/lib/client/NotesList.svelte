<script lang="ts">
  //============================================================================
  // NotesList.svelte - the left panel: add a note, search the notes, pick one
  // to edit, drag one to a new place in the list (not while searching: the
  // hidden notes would have no clear place).
  //
  // It only DISPLAYS the notes it is given and reports what the user does
  // (onAdd / onSelect / onRemove / onReorder); the home page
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
  }
  const { notes, selectedId, onAdd, onSelect, onRemove, onReorder, onMenu }: Props = $props();

  const context = getAppContext();

  let newTitle = $state('');
  let query = $state('');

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
   * pixels (less is a click: it opens the note). While dragging, a line shows
   * where the note will land, and holding the pointer near the top or bottom
   * edge of the scrolling panel scrolls it. Escape cancels.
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
   * open the note.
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
</script>

<div class="notes-list">
  <form class="add" onsubmit={(e) => (e.preventDefault(), void add())}>
    <input
      class="ui-input"
      placeholder={context.t('New note title…', 'Titre de la nouvelle note…')}
      bind:value={newTitle}
    />
    <button class="ui-btn primary" type="submit">{context.t('Add', 'Ajouter')}</button>
  </form>

  {#if notes.length > 0}
    <div class="ui-search">
      <svg viewBox="0 0 24 24" aria-hidden="true"
        ><circle cx="11" cy="11" r="7" /><line x1="16.5" y1="16.5" x2="21" y2="21" /></svg
      >
      <input
        class="ui-input"
        type="search"
        placeholder={context.t('Search notes…', 'Rechercher des notes…')}
        aria-label={context.t('Search notes', 'Rechercher des notes')}
        bind:value={query}
      />
    </div>
  {/if}

  {#if notes.length === 0}
    <p class="empty">
      {context.t(
        'No notes yet. Add your first one above.',
        "Aucune note pour l'instant. Ajoutez la première ci-dessus.",
      )}
    </p>
  {:else if visible.length === 0}
    <p class="empty">{context.t('No note matches.', 'Aucune note ne correspond.')}</p>
  {:else}
    <ul
      class="rows"
      class:reordering={drag !== null}
      aria-label={context.t('Notes list', 'Liste des notes')}
      bind:this={rowsEl}
    >
      {#each visible as note, i (note.id)}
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
          >
            <span class="dot" aria-hidden="true"></span>
            <span class="title">{note.title}</span>
          </button>
          <button
            class="ui-icon-btn"
            type="button"
            aria-label={context.t('Delete', 'Supprimer')}
            title={context.t('Delete', 'Supprimer')}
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
  .add {
    display: flex;
    gap: 6px;
  }
  .add .ui-input {
    flex: 1 1 auto;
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
    gap: 3px;
  }
  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 4px;
    padding-right: 4px;
    border: 1px solid transparent;
    border-radius: var(--radius);
  }
  .row:hover {
    background: var(--hover);
  }
  .row.selected {
    background: var(--bg);
    border-color: var(--border-strong);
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
    top: -3px;
  }
  .row.drop-after::after {
    bottom: -3px;
  }
  .reordering .pick {
    cursor: grabbing;
  }
  .pick {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    font: inherit;
    font-size: 0.88rem;
    text-align: left;
    border: none;
    background: transparent;
    color: var(--text);
    cursor: pointer;
    user-select: none;
  }
  .dot {
    flex: 0 0 auto;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--note-bg);
    border: 1px solid rgba(0, 0, 0, 0.25);
  }
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row.selected .title {
    font-weight: 600;
  }
  /*
   * The dot keeps the light (pastel) color in dark mode too - it reads better
   * on a dark row.
   */
  @media (prefers-color-scheme: dark) {
    .dot {
      border-color: transparent;
    }
  }
</style>
