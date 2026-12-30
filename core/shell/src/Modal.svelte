<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  A dialog over the assistant panel: a dimmed scrim and a floating card. With a
  `title`, the card gets a header (the title + a close control: an X, or the red
  dot on macOS); without one it is bare and the content brings its own heading
  (the small "alert" dialogs). `small` = a dialog sized to its content, stacked
  above Settings and every panel; `over` = a panel opened from Settings (above
  it). The macOS close dot keeps its real size at every window zoom
  (panel.zoom).
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { isMac } from './platform';
  import { panel } from './panel.svelte';

  let {
    label,
    labelledby,
    alert = false,
    small = false,
    over = false,
    class: cardClass = '',
    title,
    titleId,
    titleTooltip,
    onclose,
    closeLabel,
    closeDisabled = false,
    children,
  }: {
    label?: string;
    labelledby?: string;
    alert?: boolean;
    small?: boolean;
    over?: boolean;
    class?: string;
    title?: string | Snippet;
    titleId?: string;
    titleTooltip?: string;
    /**
     * No close control without it (e.g. Settings while the license gate holds
     * it open).
     */
    onclose?: () => void;
    closeLabel?: string;
    closeDisabled?: boolean;
    children: Snippet;
  } = $props();

  const context = getAssistantContext();
</script>

<div
  class="a-set-scrim"
  class:a-leave-scrim={small}
  class:a-vd-scrim={over}
  style="--set-zoom: {panel.zoom}">
  <div
    class="a-settings {cardClass}"
    class:a-leave={small}
    role={alert ? 'alertdialog' : 'dialog'}
    aria-modal="true"
    aria-label={label}
    aria-labelledby={labelledby}>
    {#if title}
      <header class="a-set-top" class:is-mac={isMac}>
        <h2 class="a-set-title" id={titleId} title={titleTooltip}>
          {#if typeof title === 'string'}{title}{:else}{@render title()}{/if}
        </h2>
        {#if onclose}
          <button
            class="a-set-x"
            type="button"
            disabled={closeDisabled}
            aria-label={closeLabel ?? context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
            onclick={onclose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        {/if}
      </header>
    {/if}
    {@render children()}
  </div>
</div>

<style>
  /*
   * A floating card over a dimmed backdrop. The chat stays rendered behind the
   * scrim so it clearly reads as a modal on top of the content.
   */
  .a-set-scrim {
    position: fixed;
    inset: 32px 0 0 0;
    z-index: 100;
    display: grid;
    place-items: center;
    padding: 12px;
    background: rgba(0, 0, 0, 0.45);
  }
  /* A panel opened from inside Settings (the version diff) stacks above it. */
  .a-set-scrim.a-vd-scrim {
    z-index: 120;
  }
  /*
   * The small dialogs (an unsaved change, the Git dialog, ...) sit above
   * Settings and its panels.
   */
  .a-set-scrim.a-leave-scrim {
    z-index: 140;
  }
  .a-settings {
    width: min(1024px, 100%);
    height: min(600px, 100%);
    display: flex;
    flex-direction: column;
    background: var(--surface-sunken);
    color: var(--text);
    border: 1px solid light-dark(#c4c4cc, #3a3a40);
    border-radius: 10px;
    box-shadow: 0 16px 50px rgba(0, 0, 0, 0.55);
    overflow: hidden;
  }
  /*
   * The Settings modal itself fills the whole area below the titlebar, with a
   * ~32px margin all around (the scrim's 12px padding + 20px of its own).
   */
  .a-settings.a-set-full,
  /*
   * The change review (and the version-diff overlay, same layout) too: a diff
   * needs all the room it can get, and a fixed size that does not jump with the
   * file shown.
   */
  .a-settings.a-rv {
    width: calc(100% - 40px);
    height: calc(100% - 40px);
  }
  /* A small dialog: sized to its content. */
  .a-settings.a-leave {
    width: min(480px, 100%);
    height: auto;
    max-height: 100%;
  }
  /* The Git dialog: as wide as its strip of the three copies needs. */
  .a-settings.a-leave.a-gitc {
    width: min(920px, 100%);
  }
  /* A data request: room for the rows it would change. */
  .a-settings.a-leave.a-dr {
    width: min(720px, 100%);
  }
  .a-set-top {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
  }
  /*
   * macOS puts window/close controls on the left, so on Mac the modal's close
   * control moves to the top-left and becomes a red traffic-light dot
   * (mirroring the native window buttons) instead of the top-right X. The
   * darker × glyph appears only on hover, exactly like the real macOS close
   * button.
   */
  .a-set-top.is-mac {
    justify-content: flex-start;
    /*
     * The dot is a fixed REAL size, so give the title a fixed real gap + a
     * touch of left inset from it, both counter-scaled, so the text keeps a
     * constant clearance at every zoom.
     */
    gap: calc(9px / var(--set-zoom, 1));
    padding-left: calc(14px / var(--set-zoom, 1));
  }
  .a-set-top.is-mac .a-set-x {
    order: -1;
    /*
     * Like the native traffic lights, the dot must NOT scale with the window
     * zoom: dividing every dimension by --set-zoom (the webFrame zoom factor)
     * holds a CONSTANT ~13 REAL-px dot at any zoom. Vertical centering is
     * automatic - the flex header is align-items: center.
     */
    flex: 0 0 auto;
    width: calc(13px / var(--set-zoom, 1));
    height: calc(13px / var(--set-zoom, 1));
    border-radius: 50%;
    background: #ff5f57;
    border: calc(0.5px / var(--set-zoom, 1)) solid rgba(0, 0, 0, 0.15);
    color: rgba(60, 0, 0, 0.6);
  }
  .a-set-top.is-mac .a-set-x svg {
    width: calc(9px / var(--set-zoom, 1));
    height: calc(9px / var(--set-zoom, 1));
    stroke-width: 2.6;
    opacity: 0;
  }
  .a-set-top.is-mac .a-set-x:hover {
    background: #ff5f57;
    color: rgba(60, 0, 0, 0.65);
  }
  .a-set-top.is-mac .a-set-x:hover svg {
    opacity: 1;
  }
  /*
   * A long title (a version's) ends with an ellipsis; its full text is the
   * tooltip.
   */
  .a-set-title {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
    color: var(--text-strong);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .a-set-x {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text-muted);
    border-radius: 4px;
    cursor: pointer;
  }
  .a-set-x svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
  }
  .a-set-x:hover {
    background: var(--hover-bg);
    color: var(--text);
  }
  /* The Git dialog cannot be closed while git runs (it shows the result). */
  .a-set-x:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
</style>
