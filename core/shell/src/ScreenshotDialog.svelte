<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The camera button's dialog: a screenshot of the app (the window the user last
  used - app-capture.ts), shown in full BEFORE it goes anywhere, so the user
  sees exactly what the Assistant will see and who receives it. Nothing is sent
  from here: "Attach" puts it in the composer as a pending attachment (the
  chat - sent with the next message, still removable), or pastes its file's path
  into the terminal agent's prompt (sent when the user presses Enter there).
  Cancel forgets it. App.svelte opens it.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { frOf } from './ai-text';
  import Modal from './Modal.svelte';
  import type { AppScreenshot } from '../../src/shell-bridge';

  let {
    terminalAgentName,
    recipient,
    onattach,
    oncancel,
  }: {
    /**
     * The terminal agent the shot goes to (Claude Code / Codex); null = the
     * chat.
     */
    terminalAgentName: string | null;
    /**
     * Who receives the image (the AI provider); null = a local model (it stays
     * on this computer).
     */
    recipient: string | null;
    onattach: (shot: Extract<AppScreenshot, { ok: true }>) => void;
    oncancel: () => void;
  } = $props();

  const context = getAssistantContext();
  let shot = $state<AppScreenshot | null>(null);
  let taking = $state(true);

  async function take(): Promise<void> {
    taking = true;
    try {
      shot = await window.shell.appScreenshot();
    } catch {
      shot = { ok: false, reason: 'failed' };
    } finally {
      taking = false;
    }
  }

  function cancel(): void {
    void window.shell.discardAppScreenshot();
    oncancel();
  }

  /**
   * Why there is no screenshot, and what to do.
   */
  function failureText(s: Extract<AppScreenshot, { ok: false }>): string {
    switch (s.reason) {
      case 'not-running':
        return context.t(
          'The app is not running, so there is nothing to take a screenshot of.',
          "L'application n'est pas lancée : il n'y a rien à capturer.",
        );
      case 'no-window':
        return context.t(
          "The app has no window on screen. Open it, then try again.",
          "L'application n'a aucune fenêtre à l'écran. Ouvrez-la, puis réessayez.",
        );
      case 'minimized':
        return context.t(
          "The app's window is minimized. Bring it back on screen, then try again.",
          "La fenêtre de l'application est réduite. Affichez-la à nouveau, puis réessayez.",
        );
      case 'empty':
        return context.t(
          "The app's window is not drawn yet. Wait a moment, then try again.",
          "La fenêtre de l'application n'est pas encore dessinée. Patientez un instant, puis réessayez.",
        );
      case 'too-large':
        return context.t(
          `The screenshot is larger than the attachment limit (${s.maxMB ?? 10} MB, Settings > Chat).`,
          `La capture dépasse la limite des pièces jointes (${s.maxMB ?? 10} Mo, Paramètres > Discussion).`,
        );
      default:
        return context.t(
          'The screenshot could not be taken. Try again in a moment.',
          "La capture d'écran n'a pas pu être prise. Réessayez dans un instant.",
        );
    }
  }

  onMount(() => {
    void take();
  });
</script>

<Modal small alert class="a-shot" labelledby="a-shot-title">
  <div class="a-leave-body">
    <h2 id="a-shot-title">
      {context.t('Send a screenshot of the app?', "Envoyer une capture d'écran de l'application ?")}
    </h2>
    {#if taking}
      <p class="a-help">{context.t('Taking the screenshot...', 'Capture en cours...')}</p>
    {:else if shot && shot.ok}
      <div class="a-shot-frame">
        <img src={shot.url} alt={context.t('Screenshot of the app', "Capture d'écran de l'application")} />
      </div>
      <p class="a-shot-meta">
        {shot.title ? `${shot.title} - ` : ''}{shot.width} x {shot.height}
      </p>
      <p>
        {recipient
          ? context.t(
              `The Assistant will see this picture of your app: it is sent to ${recipient}. Check that it shows nothing you want to keep private.`,
              `L'Assistant verra cette image de votre application : elle est envoyée à ${recipient}. Vérifiez qu'elle ne montre rien que vous voulez garder privé.`,
            )
          : context.t(
              'The Assistant will see this picture of your app. It stays on this computer: your AI runs locally.',
              "L'Assistant verra cette image de votre application. Elle reste sur cet ordinateur : votre IA fonctionne localement.",
            )}
      </p>
      <p class="a-help">
        {terminalAgentName
          ? context.t(
              `Its file is pasted into ${terminalAgentName}'s prompt: it is sent when you press Enter there.`,
              `Son fichier est collé dans l'invite ${frOf(terminalAgentName)} : il est envoyé quand vous y appuyez sur Entrée.`,
            )
          : context.t(
              'It is attached to your next message: you can still remove it before you send.',
              "Elle est jointe à votre prochain message : vous pouvez encore la retirer avant l'envoi.",
            )}
      </p>
    {:else if shot && !shot.ok}
      <p>{failureText(shot)}</p>
    {/if}
    <div class="a-btn-row a-leave-actions">
      {#if shot && shot.ok && !taking}
        {@const ok = shot}
        <button class="a-btn" type="button" onclick={() => onattach(ok)}
          >{terminalAgentName
            ? context.t(`Paste into ${terminalAgentName}`, `Coller dans ${terminalAgentName}`)
            : context.t('Attach to my message', 'Joindre à mon message')}</button>
        <button class="a-btn a-btn-ghost" type="button" onclick={() => void take()}
          >{context.t('Take it again', 'Reprendre la capture')}</button>
      {:else if shot && !taking}
        <button class="a-btn" type="button" onclick={() => void take()}
          >{context.t('Try again', 'Réessayer')}</button>
      {/if}
      <button class="a-btn a-btn-ghost" type="button" onclick={cancel}
        >{context.t('Cancel', 'Annuler')}</button>
    </div>
  </div>
</Modal>

<style>
  /* Wider than the other small dialogs: the picture is what the user checks. */
  :global(.a-settings.a-leave.a-shot) {
    width: min(760px, 100%);
  }
  .a-shot-frame {
    max-height: 55vh;
    overflow: auto;
    border: 1px solid var(--image-border);
    border-radius: 6px;
    background: var(--surface);
  }
  .a-shot-frame img {
    display: block;
    width: 100%;
    height: auto;
  }
  .a-shot-meta {
    margin: -4px 0 0;
    font-size: 11.5px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
