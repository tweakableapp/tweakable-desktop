<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The action strip under the titlebar: New chat, History (both drive the
  terminal agent's session in terminal mode), the terminal mode's "Git" button
  (the chat's "Git: ..." link can't show there), the app's Dev Tools, and the
  pending-changes button (Review changes, or Restart app when nothing is
  pending). Its labels collapse to icons in a narrow window.
-->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import { ai } from './ai.svelte';
  import { gitLogo } from './icons.svelte';
  import { panel } from './panel.svelte';
  import type { ApplyState } from '../../src/shell-bridge';

  let {
    applyState,
    agentBusy,
    gitBarOffer,
    gitBarNote,
    onnewchat,
    onhistory,
    ongit,
    onscreenshot,
    onpending,
  }: {
    applyState: ApplyState;
    /**
     * The assistant (or the terminal agent) is mid-turn: its pending edits are
     * incomplete, Review waits.
     */
    agentBusy: boolean;
    /**
     * Terminal mode: what the linked Git folder holds (null = nothing to
     * offer), and a commit's result note.
     */
    gitBarOffer: { commit: boolean; import: boolean } | null;
    gitBarNote: string;
    onnewchat: () => void;
    onhistory: () => void;
    ongit: () => void;
    /**
     * Terminal mode: the camera (the chat has its own, beside Attach).
     */
    onscreenshot: () => void;
    onpending: () => void;
  } = $props();

  const context = getAssistantContext();
</script>

<div class="a-toolbar">
  <button
    class="a-tool-action"
    type="button"
    aria-label={context.t('New conversation', 'Nouvelle conversation')}
    title={ai.terminalMode
      ? context.t(
          `Start a new ${ai.terminalAgentName} session`,
          `Démarrer une nouvelle session ${ai.terminalAgentName}`,
        )
      : context.t('New conversation', 'Nouvelle conversation')}
    disabled={ai.terminalMode && applyState.terminalBusy}
    onclick={onnewchat}>
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
    <span>{context.t('New chat', 'Nouvelle discussion')}</span>
  </button>
  <button
    class="a-tool-action"
    type="button"
    aria-label={context.t('Conversation history', 'Historique des conversations')}
    title={ai.terminalMode
      ? context.t(
          `Resume a past ${ai.terminalAgentName} session (${ai.terminalAgentName} lists them)`,
          `Reprendre une session ${ai.terminalAgentName} précédente (${ai.terminalAgentName} les liste)`,
        )
      : context.t('Conversation history', 'Historique des conversations')}
    disabled={ai.terminalMode && applyState.terminalBusy}
    onclick={onhistory}>
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
    <span class="a-label-wide">{context.t('History', 'Historique')}</span>
  </button>
  <!-- Terminal mode only (the chat's "Git: …" link can't show there): open the
       Git dialog to commit the linked Git folder or import its changes. Its
       result replaces it for a few seconds. -->
  <!-- Terminal mode only (the chat's composer has its own): a screenshot of the
       app for the agent, shown to the user first (ScreenshotDialog). -->
  {#if ai.terminalMode}
    <button
      class="a-tool-action"
      type="button"
      aria-label={context.t('Send a screenshot of the app', "Envoyer une capture d'écran de l'application")}
      title={context.t(
        `Send ${ai.terminalAgentName} a screenshot of the app (you see it first)`,
        `Envoyer à ${ai.terminalAgentName} une capture d'écran de l'application (vous la voyez d'abord)`,
      )}
      onclick={onscreenshot}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
        <circle cx="12" cy="13.5" r="3.5" />
      </svg>
      <span class="a-label-wide">{context.t('Screenshot', 'Capture')}</span>
    </button>
  {/if}
  {#if ai.terminalMode && gitBarNote}
    <span class="a-tool-note" role="status">{gitBarNote}</span>
  {:else if ai.terminalMode && gitBarOffer}
    <button
      class="a-tool-action a-tool-git"
      type="button"
      title={gitBarOffer.commit && gitBarOffer.import
        ? context.t(
            'Your linked Git folder has changes to commit, and changes this app doesn’t have yet - commit and push, or import them',
            'Votre dossier Git lié a des changements à valider, et des changements que cette application n’a pas encore - validez et poussez, ou importez-les',
          )
        : gitBarOffer.commit
          ? context.t(
              'Your linked Git folder has changes to commit - commit them and push them',
              'Votre dossier Git lié a des changements à valider - validez-les et poussez-les',
            )
          : context.t(
              'Your linked Git folder has changes this app doesn’t have yet - import them',
              'Votre dossier Git lié a des changements que cette application n’a pas encore - importez-les',
            )}
      onclick={ongit}>
      {@render gitLogo()}
      <span>Git</span>
    </button>
  {/if}
  {#if panel.devToolsButtonVisible}
    <button
      class="a-tool-action a-push-right"
      type="button"
      aria-label={context.t('App developer tools', "Outils de développement de l'application")}
      title={context.t(
        'Open the developer tools for the app you are building',
        "Ouvrir les outils de développement de l'application que vous construisez",
      )}
      onclick={() => window.shell.toggleAppDevTools()}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
        <line x1="14.5" y1="5" x2="9.5" y2="19" />
      </svg>
      <span>{context.t('Dev Tools', 'Outils dev')}</span>
    </button>
  {/if}
  <button
    class="a-tool-action"
    class:a-push-right={!panel.devToolsButtonVisible}
    class:pending={applyState.pending}
    type="button"
    disabled={applyState.pending && (agentBusy || applyState.applying)}
    aria-label={applyState.pending
      ? context.t('Review pending changes', 'Examiner les changements en attente')
      : context.t('Restart app', "Redémarrer l'application")}
    title={applyState.pending
      ? applyState.applying
        ? context.t(
            'Applying changes - the app is refreshing...',
            "Application des changements - l'application se recharge...",
          )
        : agentBusy
          ? context.t(
              'The assistant is still working - you can review the changes once it finishes',
              "L'assistant travaille encore - vous pourrez examiner les changements une fois terminé",
            )
          : context.t(
              'The assistant changed the app - review the pending changes, then apply or discard them',
              "L'assistant a modifié l'application - examinez les changements en attente, puis appliquez-les ou annulez-les",
            )
      : context.t(
          'Fully restart the app (close and reopen it) to be sure it is up to date',
          "Redémarrer complètement l'application (la fermer et la rouvrir) pour être sûr qu'elle est à jour",
        )}
    onclick={onpending}>
    {#if applyState.pending}
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
        <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z" />
      </svg>
    {:else}
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <polyline points="21 3 21 9 15 9" />
      </svg>
    {/if}
    <span>
      {#if applyState.pending}
        {#if applyState.applying}
          {context.t('Applying...', 'Application...')}
        {:else}
          {context.t('Review changes', 'Examiner')}{applyState.count >= 1
            ? ` (${applyState.count})`
            : ''}
        {/if}
      {:else}
        {context.t('Restart app', "Redémarrer l'app")}
      {/if}
    </span>
    {#if applyState.pending}
      <!-- Icon-only breakpoint exception: keep a short label (no count, no
           "changes") so the pending call to action stays legible; it becomes
           "Applying..." during the rebuild. -->
      <span class="a-label-narrow"
        >{applyState.applying
          ? context.t('Applying...', 'Application...')
          : context.t('Review', 'Examiner')}</span>
    {/if}
  </button>
</div>

<style>
  /*
   * Action toolbar: a thin strip under the titlebar, above the chat. Small
   * labelled icon buttons for quick actions (new chat, history, review changes
   * / restart the app, ...).
   * Scaled like the chat and the composer below it (ChatMessages.svelte,
   * Composer.svelte), not like the header.
   */
  .a-toolbar {
    zoom: 1.15;
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 5px 8px;
    background: var(--surface-sunken);
    border-bottom: 1px solid var(--border-subtle);
    /*
     * Lets the button labels below respond to the toolbar's own width, so a
     * narrow assistant window collapses them to icons instead of
     * crowding/wrapping.
     */
    container-type: inline-size;
    container-name: a-toolbar;
  }
  .a-tool-action {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 9px;
    font: inherit;
    font-size: 12px;
    color: light-dark(#43434e, #c4c4cc);
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    cursor: pointer;
  }
  /*
   * Terminal mode's "Git" button (the linked Git folder has changes to commit
   * or to import; it opens the Git dialog) + its result. It only shows when
   * there IS something to do, so it is visible at rest - an orange-tinted chip
   * (stronger on hover) - yet quieter than the solid orange "Review changes"
   * pill.
   */
  .a-tool-action.a-tool-git {
    color: var(--accent-ink);
    font-weight: 600;
    background: var(--accent-tint);
    border-color: var(--accent-tint-border);
  }
  .a-tool-action.a-tool-git:hover:not(:disabled) {
    background: var(--accent-tint-strong);
    border-color: var(--accent-tint-border-strong);
  }
  .a-tool-note {
    align-self: center;
    font-size: 11.5px;
    color: light-dark(#1a8a3a, #4ade80);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  /*
   * Pushes this button - and every button after it - to the right edge of the
   * toolbar, leaving New chat alone on the left.
   */
  .a-push-right {
    margin-left: auto;
  }
  .a-tool-action :global(svg) {
    width: 14px;
    height: 14px;
    flex: 0 0 auto;
  }
  .a-tool-action:hover:not(:disabled) {
    background: var(--hover-bg);
  }
  /*
   * Disabled (e.g. Review while the assistant is still working): read as
   * inactive - dimmed, no hover, not-allowed cursor. Overrides the pending
   * highlight's own colours below.
   */
  .a-tool-action:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  /*
   * Manual apply gate: the assistant wrote changes not yet applied. The
   * Restart-app button becomes THE call to action: a solid brand-orange pill
   * (the same look as the app titlebar's "Changes to review" pill), with a
   * short glow when it appears so the pending state is hard to miss. Same in
   * both themes - the brand orange reads on the light and the dark toolbar.
   */
  .a-tool-action.pending {
    padding: 4px 12px;
    color: #fff;
    background: var(--accent);
    border-color: var(--accent);
    border-radius: 999px;
    font-weight: 600;
    box-shadow: 0 1px 3px rgba(194, 84, 44, 0.45);
    animation: a-review-glow 1.6s ease-out 3;
  }
  .a-tool-action.pending:hover:not(:disabled) {
    background: #a8461f;
    border-color: #a8461f;
  }
  /*
   * Busy / applying: keep it orange but quiet (the base :disabled dims it) - no
   * glow.
   */
  .a-tool-action.pending:disabled {
    animation: none;
    box-shadow: none;
  }
  @keyframes a-review-glow {
    0% {
      box-shadow: 0 0 0 0 rgba(194, 84, 44, 0.55);
    }
    100% {
      box-shadow: 0 0 0 8px rgba(194, 84, 44, 0);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .a-tool-action.pending {
      animation: none;
    }
  }
  /*
   * The short "Review" label lives beside the full one on the pending button;
   * it only appears at the narrow breakpoint below.
   */
  .a-label-narrow {
    display: none;
  }
  /*
   * The History label is the first to go: with it, the longest row (French + a
   * pending review) needs ~520px, so it drops to the bare clock icon below
   * 540px, before the breakpoint below collapses every other label.
   */
  @container a-toolbar (max-width: 540px) {
    .a-tool-action .a-label-wide {
      display: none;
    }
    .a-tool-action:has(.a-label-wide) {
      padding: 4px 7px;
    }
  }
  /*
   * Too narrow to fit the labels: drop every button's text and keep just the
   * icon, tightening the padding to the icon-only size so the row stays on one
   * line. The one exception is the pending "Review" button, which keeps its
   * short label.
   */
  @container a-toolbar (max-width: 464px) {
    .a-tool-action span {
      display: none;
    }
    .a-tool-action .a-label-narrow {
      display: inline;
    }
    .a-tool-action {
      padding: 4px 7px;
    }
  }
</style>
