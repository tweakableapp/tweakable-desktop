<script lang="ts" module>
  /**
   * One entry of a context menu: an action, or a separator line.
   */
  export type MenuItem =
    { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean } | 'separator';
</script>

<script lang="ts">
  //============================================================================
  // ContextMenu.svelte - a right-click menu, drawn by the app itself (plain
  // HTML, so it is reshaped like any other UI: add an entry to the `items` a
  // caller passes and it shows up). The home page opens it for a note in the
  // left list or on the board (see openNoteMenu in +page.svelte).
  //
  // It opens at the pointer (`x`, `y` in window pixels), moved back inside the
  // window if it would overflow, and closes on a pick, a click elsewhere,
  // Escape, scrolling, resizing or the window losing focus. Keyboard: Up/Down
  // move between entries, Enter picks, Escape closes.
  //============================================================================

  import { onMount, tick } from 'svelte';

  interface Props {
    x: number;
    y: number;
    items: MenuItem[];
    /**
     * An accessible name for the menu (e.g. the note's title).
     */
    label: string;
    onClose: () => void;
  }
  const { x, y, items, label, onClose }: Props = $props();

  let menuEl: HTMLElement | undefined = $state();
  /**
   * Where it is drawn: the pointer, until measured; then nudged inside the
   * window.
   */
  // svelte-ignore state_referenced_locally
  let left = $state(x);
  // svelte-ignore state_referenced_locally
  let top = $state(y);

  const buttons = () => [
    ...(menuEl?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
  ];

  function pick(item: Exclude<MenuItem, 'separator'>) {
    onClose();
    item.onSelect();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === 'ArrowDown' ? (i + 1) % list.length : (i - 1 + list.length) % list.length;
    list[next]?.focus();
  }

  onMount(() => {
    void tick().then(() => {
      if (!menuEl) return;
      const r = menuEl.getBoundingClientRect();
      const margin = 4;
      left = Math.max(margin, Math.min(x, window.innerWidth - r.width - margin));
      top = Math.max(margin, Math.min(y, window.innerHeight - r.height - margin));
      buttons()[0]?.focus();
    });
    // Close on any press outside the menu, and when the view moves under it.
    const onDown = (e: PointerEvent) => {
      if (!menuEl?.contains(e.target as Node)) onClose();
    };
    const close = () => onClose();
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    document.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
      document.removeEventListener('scroll', close, true);
    };
  });
</script>

<div
  class="menu"
  role="menu"
  tabindex="-1"
  aria-label={label}
  style="left: {left}px; top: {top}px"
  bind:this={menuEl}
  onkeydown={onKey}
  oncontextmenu={(e) => e.preventDefault()}
>
  {#each items as item, i (i)}
    {#if item === 'separator'}
      <div class="sep" role="separator"></div>
    {:else}
      <button
        class="item"
        class:danger={item.danger}
        type="button"
        role="menuitem"
        disabled={item.disabled}
        onclick={() => pick(item)}>{item.label}</button
      >
    {/if}
  {/each}
</div>

<style>
  .menu {
    position: fixed;
    z-index: 1100;
    min-width: 170px;
    padding: 4px;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
    font-size: 0.85rem;
  }
  .item {
    padding: 6px 12px;
    font: inherit;
    text-align: left;
    color: inherit;
    background: transparent;
    border: none;
    border-radius: 4px;
    cursor: pointer;
  }
  .item:hover:not(:disabled),
  .item:focus-visible {
    background: var(--hover);
    outline: none;
  }
  .item:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .item.danger {
    color: var(--danger);
  }
  .sep {
    height: 1px;
    margin: 4px 6px;
    background: var(--border);
  }
</style>
