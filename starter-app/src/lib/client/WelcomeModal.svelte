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
  import { labelParts } from '$lib/common/i18n';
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

  /**
   * The help line under the steps, cut where its two links go (each language
   * puts them where its word order needs them).
   */
  const helpParts = $derived(
    labelParts(
      context.t(
        'Need a hand? Read the {quickStart} or the {docs} on tweakable.app.',
        "Besoin d'aide ? Lisez le {quickStart} ou la {docs} sur tweakable.app.",
        'Brauchst du Hilfe? Lies den {quickStart} oder die {docs} auf tweakable.app.',
        '¿Necesitas ayuda? Consulta el {quickStart} o la {docs} en tweakable.app.',
        'お困りですか？tweakable.appの{quickStart}または{docs}をお読みください。',
      ),
    ),
  );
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
      {context.t(
        'Welcome to your new app',
        'Bienvenue dans votre nouvelle application',
        'Willkommen in deiner neuen App',
        'Te damos la bienvenida a tu nueva app',
        '新しいアプリへようこそ',
      )}
    </h2>
    <p class="lead">
      {context.t(
        'This app is a starting point, and it is yours to reshape. No settings to hunt for: just say what you want.',
        "Cette application est un point de départ, et c'est à vous de la façonner. Pas de réglages à chercher : dites simplement ce que vous voulez.",
        'Diese App ist ein Ausgangspunkt, und du kannst sie ganz nach deinen Wünschen umgestalten. Keine Einstellungen, nach denen du suchen musst: Sag einfach, was du willst.',
        'Esta app es un punto de partida, y puedes transformarla a tu gusto. No hay ajustes que buscar: solo di lo que quieres.',
        'このアプリは出発点で、自由に作り変えられます。設定を探し回る必要はありません：望むことを伝えるだけです。',
      )}
    </p>

    <ol class="steps">
      <li>
        <span class="mark" aria-hidden="true"><AssistantMark /></span>
        <span>
          {context.t(
            'Click the Assistant button at the top of the window.',
            'Cliquez sur le bouton Assistant en haut de la fenêtre.',
            'Klicke oben im Fenster auf die Schaltfläche „Assistent“.',
            'Haz clic en el botón Asistente en la parte superior de la ventana.',
            'ウィンドウ上部のアシスタントボタンをクリックしてください。',
          )}
        </span>
      </li>
      <li>
        <span class="num" aria-hidden="true">2</span>
        <span>
          {context.t(
            'Connect an AI: the first time, the Assistant asks you to pick an AI provider and add its key, or to sign in with your subscription.',
            "Connectez une IA : la première fois, l'Assistant vous demande de choisir un fournisseur d'IA et d'ajouter sa clé, ou de vous connecter avec votre abonnement.",
            'Verbinde eine KI: Beim ersten Mal bittet dich der Assistent, einen KI-Anbieter zu wählen und dessen Schlüssel hinzuzufügen oder dich mit deinem Abo anzumelden.',
            'Conecta una IA: la primera vez, el asistente te pide que elijas un proveedor de IA y añadas su clave, o que inicies sesión con tu suscripción.',
            'AIを接続します：初回は、アシスタントがAIプロバイダーを選んでキーを追加するか、サブスクリプションでサインインするよう求めます。',
          )}
        </span>
      </li>
      <li>
        <span class="num" aria-hidden="true">3</span>
        <span>
          {context.t(
            'Describe to the Assistant the change you want in your own words: a new feature, a new look, or a whole new purpose.',
            "Décrivez à l'Assistant le changement que vous voulez, dans vos mots : une nouvelle fonction, une nouvelle apparence, ou un tout autre usage.",
            'Beschreibe dem Assistenten die gewünschte Änderung mit deinen eigenen Worten: eine neue Funktion, ein neues Aussehen oder einen ganz neuen Zweck.',
            'Describe al asistente el cambio que quieres con tus propias palabras: una nueva función, un nuevo aspecto o un propósito totalmente nuevo.',
            '望む変更をアシスタントに自分の言葉で説明してください：新しい機能、新しい見た目、またはまったく新しい用途。',
          )}
        </span>
      </li>
      <li>
        <span class="num" aria-hidden="true">4</span>
        <span>
          {context.t(
            'Every change is kept in the history, so you can always go back to an earlier version.',
            "Chaque changement est conservé dans l'historique : vous pouvez toujours revenir à une version précédente.",
            'Jede Änderung bleibt im Verlauf, sodass du jederzeit zu einer früheren Version zurückkehren kannst.',
            'Cada cambio se guarda en el historial, así que siempre puedes volver a una versión anterior.',
            'すべての変更が履歴に保存されるため、いつでも以前のバージョンに戻せます。',
          )}
        </span>
      </li>
    </ol>

    <p class="more">
      {#each helpParts as part, i (i)}
        {#if part.slot === 'quickStart'}
          <a
            class="ui-link"
            rel="external"
            href={quickStartUrl}
            onclick={(e) => openInBrowser(e, quickStartUrl)}
            >{context.t(
              'Quick Start',
              'Démarrage rapide',
              'Schnellstart',
              'Inicio rápido',
              'クイックスタート',
            )}</a
          >
        {:else if part.slot === 'docs'}
          <a
            class="ui-link"
            rel="external"
            href={docsUrl}
            onclick={(e) => openInBrowser(e, docsUrl)}
            >{context.t(
              'documentation',
              'documentation',
              'Dokumentation',
              'documentación',
              'ドキュメント',
            )}</a
          >
        {:else}{part.text}{/if}
      {/each}
    </p>

    <div class="actions">
      <button class="ui-btn" type="button" onclick={onClose}>
        {context.t(
          'Explore first',
          "Explorer d'abord",
          'Erst erkunden',
          'Explorar primero',
          'まず試してみる',
        )}
      </button>
      <button class="ui-btn assistant" type="button" bind:this={primary} onclick={openAssistant}>
        <span class="btn-mark" aria-hidden="true"><AssistantMark /></span>
        {context.t(
          'Open the Assistant',
          "Ouvrir l'Assistant",
          'Assistent öffnen',
          'Abrir el asistente',
          'アシスタントを開く',
        )}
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
