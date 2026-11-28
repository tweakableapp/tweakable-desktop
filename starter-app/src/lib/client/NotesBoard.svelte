<script lang="ts">
  //============================================================================
  // NotesBoard.svelte - the bottom pane: every note as a card on a board. Drag
  // a card to move it, drag its bottom-right grip to resize it (double-click
  // the grip: height fits the text again) - position + size are saved in the
  // app database. Click a card to edit it in the top pane, click the empty
  // board to close it again (the top pane goes back to its tab).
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
  const { notes, selectedId, zoom, onSelect, onMove, onResize, onMenu }: Props = $props();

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

  function onKey(e: KeyboardEvent, note: Note) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(note.id);
    }
  }
</script>

{#if notes.length === 0}
  <p class="empty">
    {context.t(
      'Your notes will appear here as cards you can move around.',
      'Vos notes apparaîtront ici sous forme de cartes que vous pourrez déplacer.',
    )}
  </p>
{:else}
  <!-- Clicking the empty board (not a card) closes the open note. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="board"
    style="width: {size.w}px; height: {size.h}px"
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
        style="left: {g.x}px; top: {g.y}px; width: {g.w}px; {g.h === null
          ? `min-height: ${NOTE_CARD.height}px`
          : `height: ${g.h}px`}; {noteColorVars(note.color)}"
        onpointerdown={(e) => startMove(e, note)}
        onkeydown={(e) => onKey(e, note)}
        oncontextmenu={(e) => onMenu(e, note.id)}
      >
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
  }
</style>
