<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts" module>
  import type { ToastType } from '@yusufceng1z/ding';

  /**
   * What a toast says: `ok` = an action worked (a green check), `error` = it
   * failed (red), `info` = it is under way ("Restarting…", "Installing…") - a
   * spinner, replaced by the outcome.
   */
  export type ToastKind = 'ok' | 'error' | 'info';

  /**
   * Our kinds as Ding's toast types: a step under way is Ding's `loading` (a
   * spinner, no close control).
   */
  export const DING_TYPE: Record<ToastKind, ToastType> = {
    ok: 'success',
    error: 'error',
    info: 'loading',
  };

  const KIND: Partial<Record<ToastType, ToastKind>> = {
    success: 'ok',
    error: 'error',
    loading: 'info',
  };
</script>

<script lang="ts">
  //============================================================================
  // Toaster.svelte - the assistant's toasts, drawn by Ding
  // (@yusufceng1z/ding: a pill with spring physics that morphs from one
  // message into the next). Ding's engine runs the store, the motion and the
  // timers (createToaster / bindToast); this component renders its DOM
  // contract (.tst-viewport > .tst-slot > .tst ..., the classes its stylesheet
  // and bindToast expect). Ding's own Svelte adapter is not used: it injects
  // the CSS as an inline <style>, which the window's `style-src 'self'` CSP
  // refuses - build-core.mjs writes shell/ding.css instead.
  // Two places, each with its own toaster instance:
  //  - `pane`: the Settings toast (panel.svelte.ts showToast), floating at the
  //    top of the Settings pane whatever its scroll position;
  //  - `chat`: the "Copied" confirmation, near the bottom of the chat.
  // The Settings toast rules: ONE toast at a time (a newer one morphs the shown
  // one), a close control on every toast but a step under way (on macOS a red
  // traffic-light dot), the live toast tagged `.a-toast` + `data-kind`.
  // Screen readers hear it through Ding's two persistent live regions (an
  // error assertive, anything else polite).
  //============================================================================

  import { bindToast, ICONS, type Toaster, type ToasterState } from '@yusufceng1z/ding';
  import { getAssistantContext } from './context.svelte';

  let {
    toaster,
    place,
    isMac = false,
    closable = true,
  }: {
    toaster: Toaster;
    place: 'pane' | 'chat';
    isMac?: boolean;
    closable?: boolean;
  } = $props();

  const context = getAssistantContext();

  let view = $state.raw<ToasterState | null>(null);
  const toasts = $derived(view?.toasts ?? []);

  $effect(() => {
    view = toaster.getState();
    return toaster.subscribe(() => (view = toaster.getState()));
  });

  /**
   * Hands a toast's slot to Ding's motion (springs, morph, swipe to dismiss).
   */
  function bind(node: HTMLElement, id: string) {
    return { destroy: bindToast(node, id, toaster) };
  }
</script>

<!-- `pane`: a zero-height sticky layer, so the toast stays at the top of the
     scrolling pane without pushing the content down. -->
<div class="a-toast-layer" class:is-pane={place === 'pane'}>
  <div
    class="tst-viewport"
    class:is-pane={place === 'pane'}
    class:is-chat={place === 'chat'}
    class:is-mac={isMac}
    role="region"
    aria-label={context.t('Notifications', 'Notifications', 'Benachrichtigungen', 'Notificaciones', '通知')}
    data-position={place === 'pane' ? 'top-center' : 'bottom-center'}
    onpointerenter={() => toaster.pause()}
    onpointerleave={() => toaster.resume()}
    onfocusin={(e) => (e.target as Element).matches(':focus-visible') && toaster.pause()}
    onfocusout={() => toaster.resume()}>
    <div class="tst-sr" role="status">{view?.status}</div>
    <div class="tst-sr" role="alert">{view?.alert}</div>
    {#each toasts as t, idx (t.id)}
      {@const live = t.phase === 'enter' || t.phase === 'open'}
      <div
        class="tst-slot"
        tabindex="-1"
        style:--tst-i={toasts.length - 1 - idx}
        use:bind={t.id}>
        <div
          class="tst"
          class:a-toast={live}
          data-kind={live ? KIND[t.type] : undefined}
          data-phase={t.phase}
          data-type={t.type}
          style:--tst-life="{t.duration}ms">
          <div class="tst-icon">
            <div class="tst-badge">
              <svg class="tst-svg" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                {#each ICONS[t.type] as d (d)}
                  <path {d} pathLength="1" />
                {/each}
              </svg>
            </div>
          </div>
          <div class="tst-body">
            <div class="tst-copy">
              <div class="tst-title">
                {t.title}{#if t.count > 1}<span class="tst-count">×{t.count}</span>{/if}
              </div>
            </div>
            {#if closable && t.type !== 'loading'}
              <button
                type="button"
                class="tst-close"
                aria-label={context.t('Close the message', 'Fermer le message', 'Meldung schließen', 'Cerrar el mensaje', 'メッセージを閉じる')}
                tabindex={t.phase === 'open' ? 0 : -1}
                onclick={() => toaster.dismiss(t.id)}>
                <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            {/if}
          </div>
        </div>
      </div>
    {/each}
  </div>
</div>

<style>
  /*
   * The panel's own look: its font, and its theme (Ding's viewport would
   * otherwise follow the system's light / dark, not Settings > Appearance).
   */
  .tst-viewport {
    color-scheme: inherit;
    font-family: inherit;
    font-size: 13px;
  }
  .tst-title {
    white-space: pre-line;
  }

  /* `chat`: no box of its own in the chat's layout (the viewport is fixed). */
  .a-toast-layer:not(.is-pane) {
    display: contents;
  }

  /*
   * `pane`: placed in the sticky layer instead of over the whole window, and
   * as wide as the pane at most (container units, not Ding's 100vw).
   */
  .a-toast-layer.is-pane {
    position: sticky;
    top: 8px; /* when the pane scrolls; at rest it sits at the pane's top padding */
    z-index: 20;
    height: 0;
    container-type: inline-size;
  }
  .tst-viewport.is-pane {
    position: absolute;
    inset: 0 0 auto;
    height: 0;
    z-index: auto;
  }
  .tst-viewport.is-pane .tst-slot {
    top: 0;
  }
  .tst-viewport.is-pane .tst-body {
    max-width: calc(100cqw - var(--tst-size) - 16px);
  }
  .tst-viewport.is-pane .tst-copy {
    max-width: min(460px, calc(100cqw - 120px));
  }

  /*
   * `chat`: above the composer, under the panel's own overlays (an image
   * preview, a dialog).
   */
  .tst-viewport.is-chat {
    z-index: 40;
  }
  .tst-viewport.is-chat .tst-slot {
    bottom: 84px;
  }

  /*
   * macOS: the close control is a red traffic-light dot whose × shows on
   * hover, like the native close button and the Settings modal's own
   * (Modal.svelte). Like those, the dot keeps a constant real size at every
   * window zoom (--set-zoom, set on the Settings scrim).
   */
  .tst-viewport.is-mac .tst-close,
  .tst-viewport.is-mac .tst-close:hover {
    align-self: center;
    width: calc(13px / var(--set-zoom, 1));
    height: calc(13px / var(--set-zoom, 1));
    margin-inline: 4px 2px;
    border-radius: 50%;
    background: #ff5f57;
    border: calc(0.5px / var(--set-zoom, 1)) solid rgba(0, 0, 0, 0.15);
    color: rgba(60, 0, 0, 0.65);
  }
  .tst-viewport.is-mac .tst-close svg {
    width: calc(9px / var(--set-zoom, 1));
    height: calc(9px / var(--set-zoom, 1));
    stroke-width: 2.6;
    opacity: 0;
  }
  .tst-viewport.is-mac .tst-close:hover svg,
  .tst-viewport.is-mac .tst-close:focus-visible svg {
    opacity: 1;
  }
</style>
