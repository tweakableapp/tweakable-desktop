<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  A choice that needs Tweakable Pro, picked without it (core src/ai-pro.ts; the
  Extended containment level): nothing switched. Names what works without Pro
  and the way to unlock it.
-->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import Modal from './Modal.svelte';

  let {
    pro,
    terminalAvailable,
    grokAvailable,
    antigravityAvailable,
    vibeAvailable,
    onserial,
    onclose,
  }: {
    /**
     * An AI choice (its shown name; `trialEnded` = the Claude Code terminal,
     * its free trial over), or the Extended level.
     */
    pro: { kind: 'ai'; choice: string; trialEnded?: boolean } | { kind: 'extended' };
    /**
     * The Codex terminal can be offered on this computer.
     */
    terminalAvailable: boolean;
    /**
     * The Grok Build terminal can be offered on this computer (xAI's free
     * option).
     */
    grokAvailable: boolean;
    /**
     * The Antigravity terminal can be offered on this computer (Google's
     * other free option, beside its API key).
     */
    antigravityAvailable: boolean;
    /**
     * The Mistral Vibe terminal can be offered on this computer (Mistral's
     * free option).
     */
    vibeAvailable: boolean;
    /**
     * "Enter a Pro serial": Settings > License.
     */
    onserial: () => void;
    onclose: () => void;
  } = $props();

  const context = getAssistantContext();
</script>

<Modal small alert labelledby="a-aipro-title">
  <div class="a-leave-body">
    <h2 id="a-aipro-title">
      {context.t('A Tweakable Pro feature', 'Une fonctionnalité de Tweakable Pro')}
      <span class="a-pro-pill">Pro</span>
    </h2>
    {#if pro.kind === 'extended'}
      <p class="a-help">
        {context.t(
          'The Extended level, which lets the assistant read folders you share, needs Tweakable Pro. Without Pro, the assistant can run:',
          "Le niveau Étendu, qui permet à l'assistant de lire des dossiers que vous partagez, demande Tweakable Pro. Sans Pro, l'assistant peut fonctionner :",
        )}
      </p>
      <ul class="a-leave-list">
        <li>
          {context.t(
            'Confined - the app folder only',
            "Confiné - le dossier de l'application seulement",
          )}
        </li>
        <li>
          {context.t(
            'Unconfined - no sandbox, full access to your computer',
            'Non confiné - aucun bac à sable, accès complet à votre ordinateur',
          )}
        </li>
      </ul>
    {:else}
      <p class="a-help">
        {pro.trialEnded
          ? context.t(
              'The free trial of the Claude Code terminal is over on this computer: it now needs Tweakable Pro. Without Pro, the assistant can use:',
              "L'essai gratuit du terminal Claude Code est terminé sur cet ordinateur : il demande maintenant Tweakable Pro. Sans Pro, l'assistant peut utiliser :",
            )
          : context.t(
              `${pro.choice} needs Tweakable Pro. Without Pro, the assistant can use:`,
              `${pro.choice} demande Tweakable Pro. Sans Pro, l'assistant peut utiliser :`,
            )}
      </p>
      <ul class="a-leave-list">
        <li>
          {terminalAvailable
            ? context.t(
                'OpenAI - your API key, or the Codex terminal with a ChatGPT plan',
                'OpenAI - votre clé API, ou le terminal Codex avec un forfait ChatGPT',
              )
            : context.t('OpenAI - your API key', 'OpenAI - votre clé API')}
        </li>
        <li>{context.t('Claude (Anthropic) - your API key', 'Claude (Anthropic) - votre clé API')}</li>
        <li>
          {antigravityAvailable
            ? context.t(
                'Google Gemini - your API key, or the Antigravity terminal with a Google account',
                'Google Gemini - votre clé API, ou le terminal Antigravity avec un compte Google',
              )
            : context.t('Google Gemini - your API key', 'Google Gemini - votre clé API')}
        </li>
        {#if grokAvailable}
          <li>
            {context.t(
              'xAI Grok - the Grok Build terminal with an X Subscription plan',
              "xAI Grok - le terminal Grok Build avec un forfait de l'abonnement X",
            )}
          </li>
        {/if}
        {#if vibeAvailable}
          <li>
            {context.t(
              'Mistral - the Mistral Vibe terminal with a Mistral account',
              'Mistral - le terminal Mistral Vibe avec un compte Mistral',
            )}
          </li>
        {/if}
      </ul>
    {/if}
    <p class="a-help">
      {context.t(
        'Tweakable Pro unlocks every option: a single payment on tweakable.app, no subscription.',
        'Tweakable Pro débloque toutes les options : un seul paiement sur tweakable.app, sans abonnement.',
      )}
    </p>
    <div class="a-btn-row a-leave-actions">
      <button class="a-btn" type="button" onclick={onserial}
        >{context.t('Enter a Pro serial', 'Saisir un numéro de série Pro')}</button>
      <button class="a-btn a-btn-ghost" type="button" onclick={onclose}
        >{context.t('Close', 'Fermer')}</button>
    </div>
  </div>
</Modal>
