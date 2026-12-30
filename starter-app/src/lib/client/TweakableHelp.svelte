<script lang="ts">
  //============================================================================
  // TweakableHelp.svelte - the "Tweakable help" tab of the top pane: how to
  // reshape this app with the Assistant, as four numbered steps (connect an AI,
  // ask for a change, its own settings, the change history). It is about
  // Tweakable, not about this app's features (those are AppHelp.svelte), so it
  // stays true whatever the app becomes. Beside the steps: the welcome dialog
  // again, and the Quick Start + documentation on tweakable.app.
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { labelParts } from '$lib/common/i18n';
  import AssistantMark from './AssistantMark.svelte';
  import { DOCS_PATH, QUICK_START_PATH, openInBrowser, tweakableSiteUrl } from './tweakableSite';

  interface Props {
    /**
     * Show the first-launch welcome dialog again.
     */
    onShowWelcome: () => void;
  }
  const { onShowWelcome }: Props = $props();

  const context = getAppContext();
  const tw = () => (typeof window !== 'undefined' ? window.tweakable : undefined);
  const quickStartUrl = $derived(tweakableSiteUrl(QUICK_START_PATH, context.getCurrentLang()));
  const docsUrl = $derived(tweakableSiteUrl(DOCS_PATH, context.getCurrentLang()));

  /**
   * Between the sentences of a step (its bold lead, its text, its link): a
   * space, none in Japanese (its sentences follow each other with no space).
   */
  const gap = $derived(context.t(' ', ' ', ' ', ' ', ''));

  /**
   * Step 2's text, cut where the Assistant's mark goes (each language puts it
   * where its word order needs it).
   */
  const askParts = $derived(
    labelParts(
      context.t(
        'Click the {icon} Assistant button at the top, then describe the change you want, in your own words.',
        'Cliquez sur le bouton {icon} Assistant en haut, puis décrivez le changement que vous voulez, dans vos mots.',
        'Klicke oben auf die Schaltfläche {icon} „Assistent“ und beschreibe dann die gewünschte Änderung mit deinen eigenen Worten.',
        'Haz clic en el botón {icon} Asistente de arriba y luego describe el cambio que quieres, con tus propias palabras.',
        '上部の{icon}アシスタントボタンをクリックし、変更したい内容を自分の言葉で説明してください。',
      ),
    ),
  );

  /**
   * Open the Assistant's own Settings (on `section`, e.g. 'ai'; the first
   * section without it).
   */
  function openAssistantSettings(section?: string) {
    void tw()?.assistant?.openSettings?.(section);
  }
</script>

<div class="tw-help">
  <ol class="steps">
    <li>
      <span class="num" aria-hidden="true">1</span>
      <p>
        <strong
          >{context.t(
            'Connect an AI.',
            'Connectez une IA.',
            'Verbinde eine KI.',
            'Conecta una IA.',
            'AIを接続します。',
          )}</strong
        >{gap}{context.t(
          'The Assistant needs one to work: pick an AI provider and add its key, or sign in with your subscription.',
          'L’Assistant en a besoin pour fonctionner : choisissez un fournisseur d’IA et ajoutez sa clé, ou connectez-vous avec votre abonnement.',
          'Der Assistent braucht eine, um zu funktionieren: Wähle einen KI-Anbieter und füge dessen Schlüssel hinzu, oder melde dich mit deinem Abo an.',
          'El asistente necesita una para funcionar: elige un proveedor de IA y añade su clave, o inicia sesión con tu suscripción.',
          'アシスタントが動作するにはAIが必要です：AIプロバイダーを選んでキーを追加するか、サブスクリプションでサインインしてください。',
        )}{gap}<button
          class="ui-link assistant"
          type="button"
          onclick={() => openAssistantSettings('ai')}
        >
          {context.t(
            'Open the AI settings ➙',
            'Ouvrir les paramètres de l’IA ➙',
            'KI-Einstellungen öffnen ➙',
            'Abrir los ajustes de IA ➙',
            'AI設定を開く ➙',
          )}
        </button>
      </p>
    </li>
    <li>
      <span class="num" aria-hidden="true">2</span>
      <p>
        <strong
          >{context.t(
            'Ask for a change.',
            'Demandez un changement.',
            'Bitte um eine Änderung.',
            'Pide un cambio.',
            '変更を依頼します。',
          )}</strong
        >{gap}{#each askParts as part, i (i)}{#if part.slot}<span
              class="ui-inline-mark"
              aria-hidden="true"><AssistantMark /></span
            >{:else}{part.text}{/if}{/each}
      </p>
    </li>
    <li>
      <span class="num" aria-hidden="true">3</span>
      <p>
        <strong
          >{context.t(
            "Explore the Assistant's settings.",
            'Explorez les paramètres de l’Assistant.',
            'Entdecke die Einstellungen des Assistenten.',
            'Explora los ajustes del asistente.',
            'アシスタントの設定を見てみましょう。',
          )}</strong
        >{gap}{context.t(
          "The Assistant has its own settings, separate from this app's (the gear in its window). A lot of the magic happens there - the AI it uses, how technical its replies are, how your changes are applied.",
          'L’Assistant a ses propres paramètres, distincts de ceux de cette application (l’engrenage de sa fenêtre). C’est là que se passe une bonne partie de la magie : l’IA utilisée, le niveau technique de ses réponses, la façon dont vos changements sont appliqués.',
          'Der Assistent hat eigene Einstellungen, getrennt von denen dieser App (das Zahnrad in seinem Fenster). Dort passiert ein Großteil der Magie - welche KI er nutzt, wie technisch seine Antworten sind, wie deine Änderungen übernommen werden.',
          'El asistente tiene sus propios ajustes, separados de los de esta app (el engranaje de su ventana). Gran parte de la magia ocurre allí: la IA que usa, lo técnicas que son sus respuestas, cómo se aplican tus cambios.',
          'アシスタントには、このアプリとは別に独自の設定があります（そのウィンドウ内の歯車）。多くの魔法はそこで起こります：使用するAI、返答の技術的な詳しさ、変更の適用方法などです。',
        )}{gap}<button
          class="ui-link assistant"
          type="button"
          onclick={() => openAssistantSettings()}
        >
          {context.t(
            "Open the Assistant's settings ➙",
            'Ouvrir les paramètres de l’Assistant ➙',
            'Einstellungen des Assistenten öffnen ➙',
            'Abrir los ajustes del asistente ➙',
            'アシスタントの設定を開く ➙',
          )}
        </button>
      </p>
    </li>
    <li>
      <span class="num" aria-hidden="true">4</span>
      <p>
        <strong
          >{context.t(
            'Go back anytime.',
            'Revenez en arrière à tout moment.',
            'Du kannst jederzeit zurück.',
            'Vuelve atrás cuando quieras.',
            'いつでも戻せます。',
          )}</strong
        >{gap}{context.t(
          'Every change is kept in the history, so you can always return to an earlier version.',
          'Chaque changement est conservé dans l’historique : vous pouvez toujours revenir à une version précédente.',
          'Jede Änderung bleibt im Verlauf, sodass du jederzeit zu einer früheren Version zurückkehren kannst.',
          'Cada cambio se guarda en el historial, así que siempre puedes regresar a una versión anterior.',
          'すべての変更が履歴に保存されるため、いつでも以前のバージョンに戻せます。',
        )}
      </p>
    </li>
  </ol>

  <div class="side">
    <button class="ui-btn" type="button" onclick={onShowWelcome}>
      {context.t(
        'Show the welcome screen again',
        'Revoir l’écran de bienvenue',
        'Willkommensbildschirm erneut anzeigen',
        'Mostrar de nuevo la pantalla de bienvenida',
        'ようこそ画面をもう一度表示',
      )}
    </button>
    <nav class="site" aria-labelledby="tw-help-site">
      <span id="tw-help-site" class="site-label"
        >{context.t(
          'On tweakable.app',
          'Sur tweakable.app',
          'Auf tweakable.app',
          'En tweakable.app',
          'tweakable.appで',
        )}</span
      >
      <a
        class="ui-link"
        rel="external"
        href={quickStartUrl}
        onclick={(e) => openInBrowser(e, quickStartUrl)}
      >
        {context.t(
          'Quick Start ➙',
          'Démarrage rapide ➙',
          'Schnellstart ➙',
          'Inicio rápido ➙',
          'クイックスタート ➙',
        )}
      </a>
      <a class="ui-link" rel="external" href={docsUrl} onclick={(e) => openInBrowser(e, docsUrl)}>
        {context.t(
          'Tweakable Desktop docs ➙',
          'Docs de Tweakable Desktop ➙',
          'Tweakable-Desktop-Doku ➙',
          'Documentación de Tweakable Desktop ➙',
          'Tweakable Desktopのドキュメント ➙',
        )}
      </a>
    </nav>
  </div>
</div>

<style>
  /*
   * The steps card, with the welcome button + the website links at its right
   * (below it on a narrow pane).
   */
  .tw-help {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 12px;
  }
  .side {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
  }
  /*
   * The tweakable.app links, one per line under a small label.
   */
  .site {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 0.85rem;
  }
  .site-label {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--muted);
  }
  /*
   * The steps: numbered rows in one card, split by hairlines. Capped (not the
   * pane's full width), so the lines stay easy to read.
   */
  .steps {
    flex: 1 1 480px;
    max-width: 860px;
    list-style: none;
    margin: 0;
    padding: 2px 14px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .steps li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 7px 0;
  }
  .steps li + li {
    border-top: 1px solid var(--border);
  }
  .num {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    margin-top: 1px;
    border-radius: 50%;
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--muted);
    background: var(--bg);
    border: 1px solid var(--border);
  }
  .steps p {
    margin: 0;
    font-size: 0.85rem;
    line-height: 1.5;
  }
  .steps strong {
    color: var(--heading);
  }
</style>
