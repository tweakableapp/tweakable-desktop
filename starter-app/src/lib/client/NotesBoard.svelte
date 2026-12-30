<script lang="ts">
  //============================================================================
  // NotesBoard.svelte - the bottom pane: every note as a card on a board. Drag
  // a card to move it, drag its bottom-right grip to resize it (double-click
  // the grip: height fits the text again) - position + size are saved in the
  // app database. Click a card to highlight its note (in the list too), click
  // the empty board to clear that. Double-click a card - or click the pencil
  // that shows on it under the pointer or the keyboard focus - to edit its
  // note.
  //
  // The pane is zoomable (CSS zoom on a parent), so a drag converts the
  // pointer's screen movement into board pixels by dividing by `zoom`.
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { NOTE_CARD, noteColorVars, type Note } from '$lib/common/notes';

  interface Props {
    notes: Note[];
    selectedId: number | null;
    /**
     * The pane's current zoom factor (1 = 100%).
     */
    zoom: number;
    onSelect: (id: number | null) => void;
    /**
     * Open this note in the editor (a double-click on its card, or its pencil).
     */
    onOpen: (id: number) => void;
    onMove: (id: number, x: number, y: number) => void;
    /**
     * A null height means "fits its text".
     */
    onResize: (id: number, w: number, h: number | null) => void;
    /**
     * Right-click on a card: the home page opens its context menu there.
     */
    onMenu: (e: MouseEvent, id: number) => void;
  }
  const { notes, selectedId, zoom, onSelect, onOpen, onMove, onResize, onMenu }: Props = $props();

  const context = getAppContext();

  /**
   * A drag moves the card past this many board pixels before it counts as a
   * move, not a click.
   */
  const DRAG_THRESHOLD = 4;

  /**
   * The card being moved or resized, with its live geometry (the saved one only
   * changes on drop).
   */
  type Live = { id: number; x: number; y: number; w: number; h: number | null; moved: boolean };
  let live: Live | null = $state(null);

  /**
   * Draw the most recently changed card last, so a card you just moved or
   * edited sits on top.
   */
  const stacked = $derived([...notes].sort((a, b) => a.updated_at - b.updated_at || a.id - b.id));

  const geo = (n: Note) =>
    live && live.id === n.id ? live : { x: n.board_x, y: n.board_y, w: n.board_w, h: n.board_h };

  /**
   * The board grows to hold the farthest card (plus a margin), and at least
   * fills the pane.
   */
  const size = $derived({
    w: Math.max(0, ...notes.map((n) => geo(n).x + geo(n).w)) + NOTE_CARD.gap * 2,
    h:
      Math.max(0, ...notes.map((n) => geo(n).y + (geo(n).h ?? NOTE_CARD.height))) +
      NOTE_CARD.gap * 2,
  });

  /**
   * Follow one pointer drag (captured on `el`) until release: `onDelta` gets
   * the movement in board pixels, `onEnd` runs once on release.
   */
  function track(
    e: PointerEvent,
    el: HTMLElement,
    onDelta: (dx: number, dy: number) => void,
    onEnd: () => void,
  ) {
    const start = { x: e.clientX, y: e.clientY };
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) =>
      onDelta((ev.clientX - start.x) / zoom, (ev.clientY - start.y) / zoom);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      onEnd();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  function startMove(e: PointerEvent, note: Note) {
    if (e.button !== 0) return;
    e.preventDefault();
    const base = {
      id: note.id,
      x: note.board_x,
      y: note.board_y,
      w: note.board_w,
      h: note.board_h,
    };
    live = { ...base, moved: false };
    track(
      e,
      e.currentTarget as HTMLElement,
      (dx, dy) => {
        live = {
          ...base,
          x: Math.max(0, Math.round(base.x + dx)),
          y: Math.max(0, Math.round(base.y + dy)),
          moved: !!live?.moved || Math.hypot(dx, dy) > DRAG_THRESHOLD,
        };
      },
      () => {
        const done = live;
        live = null;
        if (done?.moved) onMove(note.id, done.x, done.y);
        else if (done) onSelect(note.id);
      },
    );
  }

  function startResize(e: PointerEvent, note: Note) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // the grip sits on the card: don't also start a move
    const grip = e.currentTarget as HTMLElement;
    // A "fits its text" card has no saved height: start from the height it is
    // drawn at.
    const drawnH = (grip.parentElement?.getBoundingClientRect().height ?? NOTE_CARD.height) / zoom;
    const base = { w: note.board_w, h: note.board_h ?? Math.round(drawnH) };
    const clamp = (v: number, min: number) =>
      Math.min(NOTE_CARD.maxSize, Math.max(min, Math.round(v)));
    live = { id: note.id, x: note.board_x, y: note.board_y, ...base, moved: false };
    track(
      e,
      grip,
      (dx, dy) => {
        live = {
          id: note.id,
          x: note.board_x,
          y: note.board_y,
          w: clamp(base.w + dx, NOTE_CARD.minWidth),
          h: clamp(base.h + dy, NOTE_CARD.minHeight),
          moved: true,
        };
      },
      () => {
        const done = live;
        live = null;
        if (done && (done.w !== note.board_w || done.h !== note.board_h)) {
          onResize(note.id, done.w, done.h);
        }
      },
    );
  }

  /**
   * On a card with the keyboard focus: Space highlights its note, Enter opens
   * it in the editor (like a double-click).
   */
  function onKey(e: KeyboardEvent, note: Note) {
    if (e.target !== e.currentTarget) return; // a key on the card's own buttons
    if (e.key === ' ') {
      e.preventDefault();
      onSelect(note.id);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onOpen(note.id);
    }
  }

  /**
   * The highlighted note's card comes into view (a note picked in the list may
   * be on a part of the board that is scrolled away).
   */
  let boardEl: HTMLDivElement | undefined = $state();
  $effect(() => {
    if (selectedId === null) return;
    boardEl
      ?.querySelector(`[data-note-id="${selectedId}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  /**
   * The pencil button's name and tooltip.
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
</script>

{#if notes.length === 0}
  <p class="empty">
    {context.t(
      'Your notes will appear here as cards you can move around.',
      'Vos notes apparaîtront ici sous forme de cartes que vous pourrez déplacer.',
      'Deine Notizen erscheinen hier als Karten, die du verschieben kannst.',
      'Tus notas aparecerán aquí como tarjetas que puedes mover.',
      'メモはここに、移動できるカードとして表示されます。',
    )}
  </p>
{:else}
  <!-- Clicking the empty board (not a card) clears the highlighted note. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="board"
    style="width: {size.w}px; height: {size.h}px"
    bind:this={boardEl}
    onclick={(e) => e.target === e.currentTarget && onSelect(null)}
  >
    {#each stacked as note (note.id)}
      {@const g = geo(note)}
      <div
        class="card"
        class:selected={note.id === selectedId}
        class:dragging={live?.id === note.id && live.moved}
        class:fixed={g.h !== null}
        role="button"
        tabindex="0"
        aria-label={note.title}
        aria-pressed={note.id === selectedId}
        data-note-id={note.id}
        style="left: {g.x}px; top: {g.y}px; width: {g.w}px; {g.h === null
          ? `min-height: ${NOTE_CARD.height}px`
          : `height: ${g.h}px`}; {noteColorVars(note.color)}"
        onpointerdown={(e) => startMove(e, note)}
        ondblclick={() => onOpen(note.id)}
        onkeydown={(e) => onKey(e, note)}
        oncontextmenu={(e) => onMenu(e, note.id)}
      >
        <!-- The pencil: shown while the pointer is on the card or the keyboard
             focus in it. Its own press must not start a drag of the card. -->
        <button
          class="card-edit"
          type="button"
          aria-label={editLabel}
          title={editLabel}
          onpointerdown={(e) => e.stopPropagation()}
          ondblclick={(e) => e.stopPropagation()}
          onclick={() => onOpen(note.id)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"
            ><path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1zM14.5 6.5l3 3" /></svg
          >
        </button>
        <strong class="card-title">{note.title}</strong>
        {#if note.body}
          <p class="card-body">{note.body}</p>
        {/if}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <span
          class="grip"
          title={context.t(
            'Drag to resize - double-click to fit the text',
            'Faites glisser pour redimensionner - double-cliquez pour ajuster au texte',
            'Ziehen, um die Größe zu ändern - Doppelklick passt sie an den Text an',
            'Arrastra para cambiar el tamaño - doble clic para ajustar al texto',
            'ドラッグでサイズ変更、ダブルクリックでテキストに合わせる',
          )}
          onpointerdown={(e) => startResize(e, note)}
          ondblclick={(e) => (e.stopPropagation(), onResize(note.id, note.board_w, null))}
        ></span>
      </div>
    {/each}
  </div>
{/if}

<style>
  .empty {
    margin: 0;
    font-size: 0.9rem;
    color: var(--muted);
  }
  .board {
    position: relative;
    /*
     * Fill the pane (the parent zoom layer is a flex column) and grow past it
     * as cards move.
     */
    flex: 1 0 auto;
    min-width: 100%;
    /*
     * A faint dot grid, so the board reads as a surface you can place things
     * on.
     */
    background-image: radial-gradient(var(--border-strong) 1px, transparent 1px);
    background-size: 20px 20px;
  }
  .card {
    position: absolute;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    background: var(--note-bg);
    color: #1a1a1a;
    border: 1px solid rgba(0, 0, 0, 0.08);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    cursor: grab;
    user-select: none;
    touch-action: none;
  }
  .card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .card.selected {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .card.dragging {
    cursor: grabbing;
    z-index: 10;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  }
  .card-title {
    font-size: 0.9rem;
    overflow-wrap: anywhere;
  }
  /*
   * The pencil in the card's top-right corner, on a patch of the card's own
   * color so it reads over the title.
   */
  .card-edit {
    position: absolute;
    top: 5px;
    right: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid rgba(0, 0, 0, 0.14);
    border-radius: 6px;
    background: var(--note-bg);
    color: inherit;
    cursor: pointer;
    opacity: 0;
  }
  .card:hover .card-edit,
  .card:focus .card-edit,
  .card-edit:focus-visible {
    opacity: 1;
  }
  .card.dragging .card-edit {
    opacity: 0;
  }
  .card-edit:hover {
    background: color-mix(in srgb, var(--note-bg) 86%, #000);
  }
  .card-edit svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .card-body {
    margin: 0;
    font-size: 0.8rem;
    line-height: 1.4;
    opacity: 0.85;
    white-space: pre-line;
    overflow-wrap: anywhere;
  }
  /*
   * A resized card keeps its size: text that does not fit is cut (enlarge the
   * card to see it).
   */
  .card.fixed {
    overflow: hidden;
  }
  .card.fixed .card-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }
  /* The resize grip: two short diagonal strokes in the bottom-right corner. */
  .grip {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 16px;
    height: 16px;
    cursor: nwse-resize;
    opacity: 0.35;
    background: linear-gradient(
      135deg,
      transparent 55%,
      currentColor 55% 62%,
      transparent 62% 72%,
      currentColor 72% 79%,
      transparent 79%
    );
  }
  .card:hover .grip,
  .grip:active {
    opacity: 0.7;
  }
  @media (prefers-color-scheme: dark) {
    .card {
      background: var(--note-bg-dark);
      color: #f0f0f2;
      border-color: rgba(255, 255, 255, 0.08);
    }
    .card-edit {
      background: var(--note-bg-dark);
      border-color: rgba(255, 255, 255, 0.18);
    }
    .card-edit:hover {
      background: color-mix(in srgb, var(--note-bg-dark) 82%, #fff);
    }
  }
</style>
