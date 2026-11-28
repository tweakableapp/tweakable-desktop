<script lang="ts">
  //============================================================================
  // WelcomeModal.svelte - shown once, on the app's first launch: what this app
  // is and what to do next (mainly: open the Assistant), with links to the
  // Quick Start + documentation on tweakable.app. The home page shows it
  // while the `welcomeSeen` setting is unset and calls onClose when it is
  // dismissed (which saves the setting). Reword it freely as the app grows into
  // something specific.
  //============================================================================

  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import AssistantMark from './AssistantMark.svelte';
  import { DOCS_PATH, QUICK_START_PATH, openInBrowser, tweakableSiteUrl } from './tweakableSite';

  interface Props {
    onClose: () => void;
  }
  const { onClose }: Props = $props();

  const context = getAppContext();
  const tw = () => (typeof window !== 'undefined' ? window.tweakable : undefined);

  let primary: HTMLButtonElement | undefined = $state();
  const quickStartUrl = $derived(tweakableSiteUrl(QUICK_START_PATH, context.getCurrentLang()));
  const docsUrl = $derived(tweakableSiteUrl(DOCS_PATH, context.getCurrentLang()));

  function openAssistant() {
    void tw()?.assistant?.summon();
    onClose();
  }

  onMount(() => {
    primary?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
</script>

<div class="scrim">
  <div
    class="welcome"
    role="dialog"
    aria-modal="true"
    aria-labelledby="welcome-title"
    tabindex="-1"
  >
    <h2 id="welcome-title">
      {context.t('Welcome to your new app', 'Bienvenue dans votre nouvelle application')}
    </h2>
    <p class="lead">
      {context.t(
        'This app is a starting point, and it is yours to reshape. No settings to hunt for: just say what you want.',
        "Cette application est un point de départ, et c'est à vous de la façonner. Pas de réglages à chercher : dites simplement ce que vous voulez.",
      )}
    </p>

    <ol class="steps">
      <li>
        <span class="mark" aria-hidden="true"><AssistantMark /></span>
        <span>
          {context.t(
            'Click the Assistant button at the top of the window.',
            'Cliquez sur le bouton Assistant en haut de la fenêtre.',
          )}
        </span>
      </li>
      <li>
        <span class="num" aria-hidden="true">2</span>
        <span>
          {context.t(
            'Connect an AI: the first time, the Assistant asks you to pick an AI provider and add its key, or to sign in with your subscription.',
            "Connectez une IA : la première fois, l'Assistant vous demande de choisir un fournisseur d'IA et d'ajouter sa clé, ou de vous connecter avec votre abonnement.",
          )}
        </span>
      </li>
      <li>
        <span class="num" aria-hidden="true">3</span>
        <span>
          {context.t(
            'Describe to the Assistant the change you want in your own words: a new feature, a new look, or a whole new purpose.',
            "Décrivez à l'Assistant le changement que vous voulez, dans vos mots : une nouvelle fonction, une nouvelle apparence, ou un tout autre usage.",
          )}
        </span>
      </li>
      <li>
        <span class="num" aria-hidden="true">4</span>
        <span>
          {context.t(
            'Every change is kept in the history, so you can always go back to an earlier version.',
            "Chaque changement est conservé dans l'historique : vous pouvez toujours revenir à une version précédente.",
          )}
        </span>
      </li>
    </ol>

    <p class="more">
      {context.t('Need a hand? Read the', "Besoin d'aide ? Lisez le")}
      <a
        class="ui-link"
        rel="external"
        href={quickStartUrl}
        onclick={(e) => openInBrowser(e, quickStartUrl)}
        >{context.t('Quick Start', 'Démarrage rapide')}</a
      >
      {context.t('or the', 'ou la')}
      <a class="ui-link" rel="external" href={docsUrl} onclick={(e) => openInBrowser(e, docsUrl)}
        >{context.t('documentation', 'documentation')}</a
      >
      {context.t('on tweakable.app.', 'sur tweakable.app.')}
    </p>

    <div class="actions">
      <button class="ui-btn" type="button" onclick={onClose}>
        {context.t('Explore first', "Explorer d'abord")}
      </button>
      <button class="ui-btn assistant" type="button" bind:this={primary} onclick={openAssistant}>
        <span class="btn-mark" aria-hidden="true"><AssistantMark /></span>
        {context.t('Open the Assistant', "Ouvrir l'Assistant")}
      </button>
    </div>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    /*
     * Start below the app's 32px titlebar, so the Assistant button there stays
     * visible + clickable (same as the Settings modal).
     */
    inset: 32px 0 0 0;
    z-index: 900;
    display: grid;
    place-items: center;
    padding: 16px;
    background: rgba(0, 0, 0, 0.45);
  }
  .welcome {
    width: min(500px, 100%);
    max-height: 100%;
    overflow: auto;
    box-sizing: border-box;
    padding: 22px 24px 18px;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    box-shadow: 0 16px 50px rgba(0, 0, 0, 0.45);
  }
  h2 {
    margin: 0 0 8px;
    font-size: 1.2rem;
    color: var(--heading);
  }
  .lead {
    margin: 0 0 16px;
    font-size: 0.92rem;
    line-height: 1.5;
  }
  .steps {
    list-style: none;
    margin: 0 0 16px;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    font-size: 0.9rem;
    line-height: 1.45;
  }
  .steps li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .num,
  .mark {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    font-size: 0.78rem;
    font-weight: 700;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .mark {
    background: var(--assistant);
    border-color: var(--assistant);
    color: #fff;
  }
  .mark :global(svg) {
    width: 15px;
    height: 15px;
  }
  /*
   * The line linking to the Quick Start + documentation on tweakable.app.
   */
  .more {
    margin: 0 0 18px;
    font-size: 0.85rem;
    line-height: 1.45;
    color: var(--muted);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .btn-mark {
    display: inline-flex;
  }
  .btn-mark :global(svg) {
    width: 15px;
    height: 15px;
  }
</style>
