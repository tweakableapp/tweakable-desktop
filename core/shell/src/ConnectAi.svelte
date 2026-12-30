<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // ConnectAi.svelte - the "Connect an AI" screen: what a new user sees in the
  // assistant panel while no AI was ever chosen (App.svelte connectShown; also
  // opened from the setup banner and Settings > AI).
  // Connecting an AI is the hardest step for a non-technical user, so instead
  // of the full Settings > AI page it offers up to six paths in a fixed order,
  // each opening its few steps here:
  //   1. a Claude subscription through the Claude Code terminal - recommended,
  //      a free trial on each computer, then Tweakable Pro;
  //   2. a Claude API key - about US$5 of credit to start;
  //   3. a Grok subscription (an X Subscription plan) through the Grok Build
  //      terminal - no Tweakable Pro needed; shown only where the core offers
  //      that terminal (grok.ts GROK_PLATFORMS);
  //   4. a Google account through the Antigravity terminal - free with any
  //      Google account, no Tweakable Pro needed; shown only where the core
  //      offers that terminal (antigravity.ts ANTIGRAVITY_PLATFORMS) and it is
  //      not the free start;
  //   5. a Mistral account through the Mistral Vibe terminal - free with any
  //      Mistral account (limited use; a Vibe Pro or Team plan gives more), no
  //      Tweakable Pro needed; shown only where the core offers that terminal
  //      (vibe.ts VIBE_PLATFORMS);
  //   6. a FREE start (ai.svelte.ts freeStartKind): a ChatGPT account through
  //      the Codex terminal where the core offers Codex (Linux, macOS), else
  //      the Google account of path 4 (Windows - Codex cannot start in its
  //      cage yet: one card, tagged Free), else a free Google Gemini key.
  // The key paths never save a broken setup: the core tests the pasted key
  // first (assistant.ts connectWithKey) on a model it picks. Links open by NAME
  // in the browser (core web-links.ts).
  //============================================================================

  import { tick } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { antigravityMacWarning, claudeTrialNote } from './ai-text';
  import { isMac } from './platform';
  import type { FreeStartKind } from './ai.svelte';
  import type { AssistantPublicConfig, TerminalAgent } from '../../src/shell-bridge';

  type Path = 'subscription' | 'claude-key' | 'grok' | 'google' | 'mistral' | 'free';

  let {
    config,
    freeKind,
    claudeCodeAvailable,
    grokAvailable,
    antigravityAvailable,
    vibeAvailable,
    onPickTerminal,
    onConnected,
    onOpenSettings,
    onClose,
  }: {
    config: AssistantPublicConfig;
    /**
     * The free path on this computer (ai.svelte.ts freeStartKind); null while
     * the core has not said yet which terminals it offers.
     */
    freeKind: FreeStartKind | null;
    /**
     * Whether this core can run the Claude Code terminal here.
     */
    claudeCodeAvailable: boolean;
    /**
     * Whether this core offers the Grok Build terminal here (else its path is
     * not shown).
     */
    grokAvailable: boolean;
    /**
     * Whether this core offers the Antigravity terminal here (else its path is
     * not shown).
     */
    antigravityAvailable: boolean;
    /**
     * Whether this core offers the Mistral Vibe terminal here (else its path
     * is not shown).
     */
    vibeAvailable: boolean;
    onPickTerminal: (agent: TerminalAgent) => void;
    onConnected: () => void;
    onOpenSettings: (section: 'ai' | 'license') => void;
    onClose: () => void;
  } = $props();

  const context = getAssistantContext();

  let open = $state<Path | null>(null);
  let keyDraft = $state('');
  let busy = $state(false);
  let error = $state('');

  async function toggle(path: Path) {
    open = open === path ? null : path;
    keyDraft = '';
    error = '';
    if (open !== path) return;
    // An opened card's steps + key field can fall below the fold of a
    // default-size panel: bring the whole card into view.
    await tick();
    document.querySelector(`[data-path="${path}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  const openWeb = (id: Parameters<typeof window.assistant.openWeb>[0]) =>
    void window.assistant.openWeb(id);

  /**
   * Test the pasted key, saved by the core only when it works; the panel then
   * leaves this screen.
   */
  async function connect(provider: 'anthropic' | 'google') {
    if (busy || !keyDraft.trim()) return;
    busy = true;
    error = '';
    try {
      const res = await window.assistant.connectKey(provider, keyDraft.trim());
      if (res.ok) {
        keyDraft = '';
        onConnected();
      } else {
        error = res.error || context.t('The connection failed.', 'La connexion a échoué.', 'Die Verbindung ist fehlgeschlagen.', 'La conexión falló.', '接続に失敗しました。');
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }
</script>

{#snippet arrow(path: Path)}
  <svg class="cx-chevron" class:open={open === path} viewBox="0 0 24 24" aria-hidden="true">
    <path d="m9 6 6 6-6 6" />
  </svg>
{/snippet}

<!-- The Google account path (Antigravity terminal): its own card where the
     free start is another one, else the free start itself. -->
{#snippet googleCard()}
  <span class="cx-title">{context.t('A Google account', 'Un compte Google', 'Ein Google-Konto', 'Una cuenta de Google', 'Googleアカウント')}</span>
  <span class="cx-text">
    {context.t(
      'Free with any Google account, with a weekly limit: no key, no credit to buy.',
      'Gratuit avec tout compte Google, avec une limite hebdomadaire : ni clé, ni crédit à acheter.',
      'Kostenlos mit jedem Google-Konto, mit wöchentlichem Limit: kein Schlüssel, kein Guthaben nötig.',
      'Gratis con cualquier cuenta de Google, con un límite semanal: sin clave, sin crédito que comprar.',
      'Googleアカウントがあれば無料（週ごとの上限あり）：キーも、購入するクレジットも不要です。',
    )}
  </span>
{/snippet}

{#snippet googleSteps()}
  <div class="cx-steps">
    <p>
      {context.t(
        "The Assistant runs Antigravity, Google's own program. You sign in with your Google account and paste a code from your browser. Google may ask you to verify your account once. A Google AI Pro or Ultra plan adds more models.",
        "L'Assistant exécute Antigravity, le programme de Google. Vous vous connectez avec votre compte Google et collez un code affiché dans votre navigateur. Google peut vous demander de vérifier votre compte une fois. Un forfait Google AI Pro ou Ultra ajoute d'autres modèles.",
        'Der Assistent führt Antigravity aus, das eigene Programm von Google. Du meldest dich mit deinem Google-Konto an und fügst einen Code aus deinem Browser ein. Google bittet dich eventuell einmal, dein Konto zu bestätigen. Mit Google AI Pro oder Ultra erhältst du weitere Modelle.',
        'El asistente ejecuta Antigravity, el propio programa de Google. Inicias sesión con tu cuenta de Google y pegas un código desde tu navegador. Puede que Google te pida verificar tu cuenta una vez. Un plan Google AI Pro o Ultra añade más modelos.',
        'アシスタントは、Google独自のプログラムであるAntigravityを実行します。Googleアカウントでサインインし、ブラウザーに表示されるコードを貼り付けます。Googleから一度アカウントの確認を求められることがあります。Google AI ProまたはUltraプランでは、より多くのモデルを使えます。',
      )}
    </p>
    <!-- macOS: said before the choice too (an Antigravity already installed
         starts with no consent card, which also says it). -->
    {#if isMac}
      <div class="a-warn" role="note">{antigravityMacWarning(context)}</div>
    {/if}
    <div class="cx-row">
      <button class="a-btn" type="button" onclick={() => onPickTerminal('antigravity')}>
        {context.t('Use my Google account', 'Utiliser mon compte Google', 'Mein Google-Konto verwenden', 'Usar mi cuenta de Google', '自分のGoogleアカウントを使う')}
      </button>
    </div>
  </div>
{/snippet}

{#snippet keyForm(provider: 'anthropic' | 'google', keyLabel: string, placeholder: string)}
  <form
    class="cx-key"
    onsubmit={(e) => {
      e.preventDefault();
      void connect(provider);
    }}>
    <label class="cx-label" for="cx-key-{provider}">{keyLabel}</label>
    <input
      id="cx-key-{provider}"
      class="a-input"
      type="password"
      autocomplete="off"
      spellcheck="false"
      {placeholder}
      bind:value={keyDraft}
      disabled={busy} />
    <div class="cx-row">
      <button class="a-btn" type="submit" disabled={busy || !keyDraft.trim()}>
        {busy ? context.t('Connecting...', 'Connexion...', 'Wird verbunden...', 'Conectando...', '接続中...') : context.t('Connect', 'Connecter', 'Verbinden', 'Conectar', '接続')}
      </button>
      {#if busy}
        <span class="cx-note">
          {context.t(
            'Checking the key with a tiny request (up to a minute).',
            'Vérification de la clé avec une petite requête (jusqu’à une minute).',
            'Schlüssel wird mit einer winzigen Anfrage geprüft (bis zu einer Minute).',
            'Comprobando la clave con una solicitud mínima (hasta un minuto).',
            '小さなリクエストでキーを確認しています（最大1分）。',
          )}
        </span>
      {/if}
    </div>
    {#if error}
      <p class="cx-error" role="alert">{error}</p>
    {/if}
  </form>
{/snippet}

<section class="cx" aria-labelledby="cx-title">
  <div class="cx-head">
    <h2 id="cx-title">{context.t('Connect an AI', 'Connecter une IA', 'KI verbinden', 'Conectar una IA', 'AIを接続')}</h2>
    <button
      class="cx-close"
      type="button"
      title={context.t('Not now', 'Pas maintenant', 'Nicht jetzt', 'Ahora no', '今はしない')}
      aria-label={context.t('Not now', 'Pas maintenant', 'Nicht jetzt', 'Ahora no', '今はしない')}
      onclick={onClose}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
    </button>
  </div>
  <p class="cx-intro">
    {context.t(
      'The Assistant needs an AI to change your app. Pick one: you can switch at any time in Settings.',
      "L'Assistant a besoin d'une IA pour changer votre application. Choisissez-en une : vous pourrez en changer à tout moment dans les Paramètres.",
      'Der Assistent braucht eine KI, um deine App zu ändern. Wähle eine aus: Du kannst sie jederzeit in den Einstellungen wechseln.',
      'El asistente necesita una IA para cambiar tu app. Elige una: puedes cambiarla en cualquier momento en Ajustes.',
      'アシスタントがアプリを変更するにはAIが必要です。1つ選んでください：設定でいつでも切り替えられます。',
    )}
  </p>

  <ul class="cx-paths">
    <!-- 1. A Claude subscription (Claude Code terminal): the best results;
            a free trial, then Tweakable Pro. -->
    <li class="cx-path cx-recommended" data-path="subscription">
      <button
        class="cx-card"
        type="button"
        aria-expanded={open === 'subscription'}
        onclick={() => toggle('subscription')}>
        <span class="cx-tags">
          <span class="cx-tag">{context.t('Recommended', 'Recommandé', 'Empfohlen', 'Recomendado', '推奨')}</span>
          {#if config.claudeCode.state === 'expired'}<span class="cx-tag cx-tag-pro">{context.t(
            'Needs Pro',
            'Requiert Pro',
            'Erfordert Pro',
            'Requiere Pro',
            'Proが必要',
          )}</span>
          {:else if config.claudeCode.state === 'trial'}<span class="cx-tag cx-tag-pro">{claudeTrialNote(context, config.claudeCode)}</span>{/if}
        </span>
        <span class="cx-title">{context.t('A Claude subscription', 'Un abonnement Claude', 'Ein Claude-Abo', 'Una suscripción de Claude', 'Claudeのサブスクリプション')}</span>
        <span class="cx-text">
          {context.t(
            'The best results, with your Claude Pro or Max plan: no key, no credit to buy.',
            'Les meilleurs résultats, avec votre forfait Claude Pro ou Max : ni clé, ni crédit à acheter.',
            'Die besten Ergebnisse, mit deinem Claude-Pro- oder -Max-Abo: kein Schlüssel, kein Guthaben nötig.',
            'Los mejores resultados, con tu plan Claude Pro o Max: sin clave, sin crédito que comprar.',
            '最高の結果を、Claude ProまたはMaxプランで：キーもクレジットの購入も不要です。',
          )}
        </span>
        {@render arrow('subscription')}
      </button>
      {#if open === 'subscription'}
        <div class="cx-steps">
          {#if config.claudeCode.state === 'expired'}
            <p>
              {context.t(
                'The free trial of the Claude Code terminal is over on this computer: using a Claude subscription now needs Tweakable Pro, a single payment, no subscription.',
                "L'essai gratuit du terminal Claude Code est terminé sur cet ordinateur : utiliser un abonnement Claude requiert maintenant Tweakable Pro, un seul paiement, sans abonnement.",
                'Die kostenlose Testphase des Claude-Code-Terminals ist auf diesem Computer abgelaufen: Für ein Claude-Abo ist jetzt Tweakable Pro nötig, eine einmalige Zahlung, kein Abo.',
                'La prueba gratuita de la terminal de Claude Code terminó en este equipo: usar una suscripción de Claude ahora requiere Tweakable Pro, un pago único, sin suscripción.',
                'このコンピューターでのClaude Codeのターミナルの無料試用は終了しました：Claudeのサブスクリプションを使うには、今後はTweakable Pro（1回限りの支払い、サブスクリプションなし）が必要です。',
              )}
            </p>
            <div class="cx-row">
              <button class="a-btn" type="button" onclick={() => openWeb('pro')}>
                {context.t('Get Tweakable Pro', 'Obtenir Tweakable Pro', 'Tweakable Pro kaufen', 'Obtener Tweakable Pro', 'Tweakable Proを入手')}
              </button>
              <button class="a-btn a-btn-ghost" type="button" onclick={() => onOpenSettings('license')}>
                {context.t('I have a serial', "J'ai un numéro de série", 'Ich habe eine Seriennummer', 'Tengo un número de serie', 'シリアル番号をお持ちの場合')}
              </button>
            </div>
          {:else if !claudeCodeAvailable}
            <p>
              {context.t(
                'The Claude Code terminal is not available on this system yet. Pick another option.',
                "Le terminal Claude Code n'est pas encore disponible sur ce système. Choisissez une autre option.",
                'Das Claude-Code-Terminal ist auf diesem System noch nicht verfügbar. Wähle eine andere Option.',
                'La terminal de Claude Code aún no está disponible en este sistema. Elige otra opción.',
                'Claude Codeのターミナルは、このシステムではまだ利用できません。別のオプションを選んでください。',
              )}
            </p>
          {:else}
            <p>
              {context.t(
                "The Assistant runs Claude Code, Anthropic's own program, and you sign in with your Claude account. The free Claude plan does not include Claude Code: you need Pro or Max.",
                "L'Assistant exécute Claude Code, le programme d'Anthropic, et vous vous connectez avec votre compte Claude. Le forfait Claude gratuit n'inclut pas Claude Code : il faut Pro ou Max.",
                'Der Assistent führt Claude Code aus, das eigene Programm von Anthropic, und du meldest dich mit deinem Claude-Konto an. Der kostenlose Claude-Tarif enthält Claude Code nicht: Du brauchst Pro oder Max.',
                'El asistente ejecuta Claude Code, el propio programa de Anthropic, e inicias sesión con tu cuenta de Claude. El plan gratuito de Claude no incluye Claude Code: necesitas Pro o Max.',
                'アシスタントは、Anthropic独自のプログラムであるClaude Codeを実行し、Claudeアカウントでサインインします。無料のClaudeプランにはClaude Codeが含まれません：ProまたはMaxが必要です。',
              )}
            </p>
            {#if config.claudeCode.state === 'trial'}
              {@const n = config.claudeCode.daysLeft ?? 0}
              <p>
                {config.claudeCode.started
                  ? (n === 1 ? context.t(
                      `Its free trial on this computer has ${n} day left; after that, it needs Tweakable Pro: a single payment, no subscription.`,
                      `Son essai gratuit sur cet ordinateur a encore ${n} jour ; ensuite, il requiert Tweakable Pro : un seul paiement, sans abonnement.`,
                      `Seine kostenlose Testphase auf diesem Computer läuft noch ${n} Tag; danach braucht es Tweakable Pro: eine einmalige Zahlung, kein Abo.`,
                      `A su prueba gratuita en este equipo le queda ${n} día; después, necesita Tweakable Pro: un pago único, sin suscripción.`,
                      `このコンピューターでの無料試用は残り${n}日です。その後はTweakable Proが必要です：1回限りの支払いで、サブスクリプションはありません。`,
                    ) : context.t(
                      `Its free trial on this computer has ${n} days left; after that, it needs Tweakable Pro: a single payment, no subscription.`,
                      `Son essai gratuit sur cet ordinateur a encore ${n} jours ; ensuite, il requiert Tweakable Pro : un seul paiement, sans abonnement.`,
                      `Seine kostenlose Testphase auf diesem Computer läuft noch ${n} Tage; danach braucht es Tweakable Pro: eine einmalige Zahlung, kein Abo.`,
                      `A su prueba gratuita en este equipo le quedan ${n} días; después, necesita Tweakable Pro: un pago único, sin suscripción.`,
                      `このコンピューターでの無料試用は残り${n}日です。その後はTweakable Proが必要です：1回限りの支払いで、サブスクリプションはありません。`,
                    ))
                  : context.t(
                      `Free for ${n} days on this computer, counted from its first start; after that, it needs Tweakable Pro: a single payment, no subscription.`,
                      `Gratuit pendant ${n} jours sur cet ordinateur, à compter de son premier démarrage ; ensuite, il requiert Tweakable Pro : un seul paiement, sans abonnement.`,
                      `${n} Tage kostenlos auf diesem Computer, ab dem ersten Start gezählt; danach braucht es Tweakable Pro: eine einmalige Zahlung, kein Abo.`,
                      `Gratis durante ${n} días en este equipo, contados desde su primer inicio; después, necesita Tweakable Pro: un pago único, sin suscripción.`,
                      `このコンピューターで初回起動から${n}日間無料です。その後はTweakable Proが必要です：1回限りの支払いで、サブスクリプションはありません。`,
                    )}
              </p>
            {/if}
            <div class="cx-row">
              <button class="a-btn" type="button" onclick={() => onPickTerminal('claude-code')}>
                {context.t('Use my Claude subscription', 'Utiliser mon abonnement Claude', 'Mein Claude-Abo verwenden', 'Usar mi suscripción de Claude', '自分のClaudeサブスクリプションを使う')}
              </button>
              <button class="a-btn a-btn-ghost" type="button" onclick={() => openWeb('claude-plans')}>
                {context.t('Get a Claude plan', 'Prendre un forfait Claude', 'Claude-Abo abschließen', 'Obtener un plan de Claude', 'Claudeプランを入手')}
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </li>

    <!-- 2. A Claude API key: strong results, pay as you go. -->
    <li class="cx-path" data-path="claude-key">
      <button
        class="cx-card"
        type="button"
        aria-expanded={open === 'claude-key'}
        onclick={() => toggle('claude-key')}>
        <span class="cx-tags">
          <span class="cx-tag cx-tag-plain">{context.t(
            'About US$5 to start',
            'Environ 5 $ US pour commencer',
            'Etwa 5 US$ für den Anfang',
            'Unos US$5 para empezar',
            '最初は約US$5',
          )}</span>
        </span>
        <span class="cx-title">{context.t('A Claude API key', 'Une clé API Claude', 'Ein Claude-API-Schlüssel', 'Una clave de API de Claude', 'ClaudeのAPIキー')}</span>
        <span class="cx-text">
          {context.t(
            'Strong results, and you pay only for what you use, from prepaid credit.',
            "De bons résultats, et vous ne payez que ce que vous utilisez, avec du crédit prépayé.",
            'Starke Ergebnisse, und du zahlst nur, was du nutzt, aus vorausbezahltem Guthaben.',
            'Buenos resultados, y solo pagas lo que usas, con crédito prepago.',
            '高い性能で、前払いのクレジットから使った分だけ支払います。',
          )}
        </span>
        {@render arrow('claude-key')}
      </button>
      {#if open === 'claude-key'}
        <div class="cx-steps">
          <ol>
            <li>
              {context.t(
                'Sign up on the Claude Console, then add credit in Billing (US$5 is plenty to start).',
                'Inscrivez-vous sur la Claude Console, puis ajoutez du crédit dans Billing (5 $ US suffisent pour commencer).',
                'Registriere dich in der Claude Console und lade dann unter Billing Guthaben auf (5 US$ reichen für den Anfang).',
                'Regístrate en la Claude Console y luego añade crédito en Billing (US$5 es suficiente para empezar).',
                'Claude Consoleでサインアップし、Billingでクレジットを追加してください（始めるにはUS$5で十分です）。',
              )}
            </li>
            <li>
              {context.t(
                'In API keys, create a key and copy it (it shows only once).',
                "Dans API keys, créez une clé et copiez-la (elle ne s'affiche qu'une fois).",
                'Erstelle unter API keys einen Schlüssel und kopiere ihn (er wird nur einmal angezeigt).',
                'En API keys, crea una clave y cópiala (solo se muestra una vez).',
                '「API keys」でキーを作成してコピーしてください（表示されるのは一度だけです）。',
              )}
            </li>
            <li>{context.t(
              'Paste it below, then Connect.',
              'Collez-la ci-dessous, puis Connecter.',
              'Füge ihn unten ein und klicke dann auf „Verbinden“.',
              'Pégala abajo y luego haz clic en Conectar.',
              '下に貼り付けてから、「接続」をクリックしてください。',
            )}</li>
          </ol>
          <button class="a-btn a-btn-ghost cx-site" type="button" onclick={() => openWeb('claude-keys')}>
            {context.t('Open the Claude Console', 'Ouvrir la Claude Console', 'Claude Console öffnen', 'Abrir la Claude Console', 'Claude Consoleを開く')}
          </button>
          {@render keyForm('anthropic', context.t(
            'Claude API key',
            'Clé API Claude',
            'Claude-API-Schlüssel',
            'Clave de API de Claude',
            'ClaudeのAPIキー',
          ), 'sk-ant-...')}
        </div>
      {/if}
    </li>

    <!-- 3. A Grok subscription (Grok Build terminal): free in Tweakable, on
            the user's own xAI plan; only where the core offers it. -->
    {#if grokAvailable}
      <li class="cx-path" data-path="grok">
        <button
          class="cx-card"
          type="button"
          aria-expanded={open === 'grok'}
          onclick={() => toggle('grok')}>
          <span class="cx-tags">
            <span class="cx-tag cx-tag-plain">{context.t('No Pro needed', 'Sans Pro', 'Kein Pro nötig', 'No requiere Pro', 'Pro不要')}</span>
          </span>
          <span class="cx-title">{context.t('A Grok subscription', 'Un abonnement Grok', 'Ein Grok-Abo', 'Una suscripción a Grok', 'Grokのサブスクリプション')}</span>
          <span class="cx-text">
            {context.t(
              'With a paid X Subscription plan, or an older SuperGrok or X Premium+ one: no key, no credit to buy.',
              "Avec un forfait payant de l'abonnement X, ou un ancien forfait SuperGrok ou X Premium+ : ni clé, ni crédit à acheter.",
              'Mit einer kostenpflichtigen X Subscription oder einem älteren SuperGrok- oder X-Premium+-Abo: kein Schlüssel, kein Guthaben nötig.',
              'Con un plan de pago de X Subscription, o uno antiguo de SuperGrok o X Premium+: sin clave ni crédito que comprar.',
              '有料のX Subscriptionプラン、または以前のSuperGrokやX Premium+プランで使えます：キーもクレジットの購入も不要です。',
            )}
          </span>
          {@render arrow('grok')}
        </button>
        {#if open === 'grok'}
          <div class="cx-steps">
            <p>
              {context.t(
                "The Assistant runs Grok Build, xAI's own program. You sign in with your xAI account by confirming a code in your browser. The free Grok plan gives limited use.",
                "L'Assistant exécute Grok Build, le programme de xAI. Vous vous connectez avec votre compte xAI en confirmant un code dans votre navigateur. Le forfait Grok gratuit donne un usage limité.",
                'Der Assistent führt Grok Build aus, das eigene Programm von xAI. Du meldest dich mit deinem xAI-Konto an, indem du einen Code in deinem Browser bestätigst. Der kostenlose Grok-Tarif bietet begrenzte Nutzung.',
                'El asistente ejecuta Grok Build, el propio programa de xAI. Inicias sesión con tu cuenta de xAI confirmando un código en tu navegador. El plan gratuito de Grok da un uso limitado.',
                'アシスタントは、xAI独自のプログラムであるGrok Buildを実行します。ブラウザーでコードを確認して、xAIアカウントでサインインします。無料のGrokプランでは利用が制限されます。',
              )}
            </p>
            <div class="cx-row">
              <button class="a-btn" type="button" onclick={() => onPickTerminal('grok-build')}>
                {context.t('Use my Grok subscription', 'Utiliser mon abonnement Grok', 'Mein Grok-Abo verwenden', 'Usar mi suscripción de Grok', '自分のGrokサブスクリプションを使う')}
              </button>
            </div>
          </div>
        {/if}
      </li>
    {/if}

    <!-- 4. A Google account (Antigravity terminal): free in Tweakable and
            free at Google, within its weekly limit; only where the core
            offers it and it is not the free start (card 5 then). Not shown
            while that is unknown: a card must not vanish under the user. -->
    {#if antigravityAvailable && freeKind !== null && freeKind !== 'google'}
      <li class="cx-path" data-path="google">
        <button
          class="cx-card"
          type="button"
          aria-expanded={open === 'google'}
          onclick={() => toggle('google')}>
          <span class="cx-tags">
            <span class="cx-tag cx-tag-plain">{context.t('No Pro needed', 'Sans Pro', 'Kein Pro nötig', 'No requiere Pro', 'Pro不要')}</span>
          </span>
          {@render googleCard()}
          {@render arrow('google')}
        </button>
        {#if open === 'google'}
          {@render googleSteps()}
        {/if}
      </li>
    {/if}

    <!-- 5. A Mistral account (Mistral Vibe terminal): free in Tweakable and
            free at Mistral, with limited use; only where the core offers
            it. -->
    {#if vibeAvailable}
      <li class="cx-path" data-path="mistral">
        <button
          class="cx-card"
          type="button"
          aria-expanded={open === 'mistral'}
          onclick={() => toggle('mistral')}>
          <span class="cx-tags">
            <span class="cx-tag cx-tag-plain">{context.t('No Pro needed', 'Sans Pro', 'Kein Pro nötig', 'No requiere Pro', 'Pro不要')}</span>
          </span>
          <span class="cx-title">{context.t('A Mistral account', 'Un compte Mistral', 'Ein Mistral-Konto', 'Una cuenta de Mistral', 'Mistralアカウント')}</span>
          <span class="cx-text">
            {context.t(
              'Free with any Mistral account, with limited use; a Vibe Pro or Team plan allows more: no key, no credit to buy.',
              'Gratuit avec tout compte Mistral, avec un usage limité ; un forfait Vibe Pro ou Team en permet davantage : ni clé, ni crédit à acheter.',
              'Kostenlos mit jedem Mistral-Konto, mit begrenzter Nutzung; ein Vibe-Pro- oder Team-Abo erlaubt mehr: kein Schlüssel, kein Guthaben nötig.',
              'Gratis con cualquier cuenta de Mistral, con uso limitado; un plan Vibe Pro o Team permite más: sin clave, sin crédito que comprar.',
              'Mistralアカウントがあれば無料（利用量に制限あり）。Vibe ProまたはTeamプランならより多く使えます：キーも、購入するクレジットも不要です。',
            )}
          </span>
          {@render arrow('mistral')}
        </button>
        {#if open === 'mistral'}
          <div class="cx-steps">
            <p>
              {context.t(
                "The Assistant runs Mistral Vibe, Mistral's own program. You sign in with your Mistral account by confirming a code in your browser.",
                "L'Assistant exécute Mistral Vibe, le programme de Mistral. Vous vous connectez avec votre compte Mistral en confirmant un code dans votre navigateur.",
                'Der Assistent führt Mistral Vibe aus, das eigene Programm von Mistral. Du meldest dich mit deinem Mistral-Konto an, indem du einen Code in deinem Browser bestätigst.',
                'El asistente ejecuta Mistral Vibe, el propio programa de Mistral. Inicias sesión con tu cuenta de Mistral confirmando un código en tu navegador.',
                'アシスタントは、Mistral独自のプログラムであるMistral Vibeを実行します。ブラウザーでコードを確認して、Mistralアカウントでサインインします。',
              )}
            </p>
            <div class="cx-row">
              <button class="a-btn" type="button" onclick={() => onPickTerminal('vibe')}>
                {context.t('Use my Mistral account', 'Utiliser mon compte Mistral', 'Mein Mistral-Konto verwenden', 'Usar mi cuenta de Mistral', '自分のMistralアカウントを使う')}
              </button>
            </div>
          </div>
        {/if}
      </li>
    {/if}

    <!-- 6. The free start (ai.svelte.ts freeStartKind): a ChatGPT account
            (Codex terminal) where the core offers Codex, else the Google
            account of card 4 (Antigravity terminal), else a free Gemini
            key. -->
    <li class="cx-path" data-path="free">
      <button
        class="cx-card"
        type="button"
        aria-expanded={open === 'free'}
        disabled={freeKind === null}
        onclick={() => toggle('free')}>
        <span class="cx-tags">
          <span class="cx-tag cx-tag-plain">{context.t('Free', 'Gratuit', 'Kostenlos', 'Gratis', '無料')}</span>
        </span>
        {#if freeKind === 'google'}
          {@render googleCard()}
        {:else if freeKind === 'codex'}
          <span class="cx-title">{context.t(
            'A free ChatGPT account',
            'Un compte ChatGPT gratuit',
            'Ein kostenloses ChatGPT-Konto',
            'Una cuenta gratuita de ChatGPT',
            '無料のChatGPTアカウント',
          )}</span>
          <span class="cx-text">
            {context.t(
              'Sign in with ChatGPT and start for free, with a monthly limit.',
              'Connectez-vous avec ChatGPT et commencez gratuitement, avec une limite mensuelle.',
              'Melde dich mit ChatGPT an und starte kostenlos, mit einem monatlichen Limit.',
              'Inicia sesión con ChatGPT y empieza gratis, con un límite mensual.',
              'ChatGPTでサインインして無料で始められます（月間の上限あり）。',
            )}
          </span>
        {:else}
          <span class="cx-title">{context.t(
            'A free Google Gemini key',
            'Une clé Google Gemini gratuite',
            'Ein kostenloser Google-Gemini-Schlüssel',
            'Una clave gratuita de Google Gemini',
            '無料のGoogle Geminiキー',
          )}</span>
          <span class="cx-text">
            {context.t(
              'No card needed. Slower and limited: fine for small changes.',
              'Aucune carte requise. Plus lent et limité : bien pour les petits changements.',
              'Keine Kreditkarte nötig. Langsamer und begrenzt: gut für kleine Änderungen.',
              'Sin tarjeta. Más lento y limitado: suficiente para cambios pequeños.',
              'カードは不要です。遅く制限もありますが、小さな変更には十分です。',
            )}
          </span>
        {/if}
        {@render arrow('free')}
      </button>
      {#if open === 'free' && freeKind === 'google'}
        {@render googleSteps()}
      {:else if open === 'free' && freeKind === 'codex'}
        <div class="cx-steps">
          <p>
            {context.t(
              "The Assistant runs Codex, OpenAI's own program. Sign in inside it with your ChatGPT account, or create one there: OpenAI asks for a phone number once. A paid ChatGPT plan gives more use.",
              "L'Assistant exécute Codex, le programme d'OpenAI. Connectez-vous dans Codex avec votre compte ChatGPT, ou créez-en un : OpenAI demande un numéro de téléphone une fois. Un forfait ChatGPT payant donne plus d'usage.",
              'Der Assistent führt Codex aus, das eigene Programm von OpenAI. Melde dich darin mit deinem ChatGPT-Konto an oder erstelle dort eines: OpenAI fragt einmalig nach einer Telefonnummer. Ein kostenpflichtiges ChatGPT-Abo bietet mehr Nutzung.',
              'El asistente ejecuta Codex, el propio programa de OpenAI. Inicia sesión en él con tu cuenta de ChatGPT, o crea una allí: OpenAI pide un número de teléfono una vez. Un plan de pago de ChatGPT da más uso.',
              'アシスタントは、OpenAI独自のプログラムであるCodexを実行します。その中でChatGPTアカウントでサインインするか、そこでアカウントを作成してください：OpenAIから一度電話番号を求められます。有料のChatGPTプランでは、より多く使えます。',
            )}
          </p>
          <div class="cx-row">
            <button class="a-btn" type="button" onclick={() => onPickTerminal('codex')}>
              {context.t('Use my ChatGPT account', 'Utiliser mon compte ChatGPT', 'Mein ChatGPT-Konto verwenden', 'Usar mi cuenta de ChatGPT', '自分のChatGPTアカウントを使う')}
            </button>
          </div>
        </div>
      {:else if open === 'free'}
        <div class="cx-steps">
          <ol>
            <li>
              {context.t(
                'Open Google AI Studio and sign in with a Google account (no card).',
                'Ouvrez Google AI Studio et connectez-vous avec un compte Google (aucune carte).',
                'Öffne Google AI Studio und melde dich mit einem Google-Konto an (keine Karte nötig).',
                'Abre Google AI Studio e inicia sesión con una cuenta de Google (sin tarjeta).',
                'Google AI Studioを開き、Googleアカウントでサインインしてください（カード不要）。',
              )}
            </li>
            <li>{context.t(
              'Click Create API key, then copy it.',
              'Cliquez sur Create API key, puis copiez-la.',
              'Klicke auf „Create API key“ und kopiere dann den Schlüssel.',
              'Haz clic en Create API key y luego cópiala.',
              '「Create API key」をクリックして、キーをコピーしてください。',
            )}</li>
            <li>{context.t(
              'Paste it below, then Connect.',
              'Collez-la ci-dessous, puis Connecter.',
              'Füge ihn unten ein und klicke dann auf „Verbinden“.',
              'Pégala abajo y luego haz clic en Conectar.',
              '下に貼り付けてから、「接続」をクリックしてください。',
            )}</li>
          </ol>
          <button class="a-btn a-btn-ghost cx-site" type="button" onclick={() => openWeb('gemini-keys')}>
            {context.t('Open Google AI Studio', 'Ouvrir Google AI Studio', 'Google AI Studio öffnen', 'Abrir Google AI Studio', 'Google AI Studioを開く')}
          </button>
          <!-- No key prefix as the placeholder: AI Studio keys come in more
               than one format (AIza..., AQ....). -->
          {@render keyForm(
            'google',
            context.t('Gemini API key', 'Clé API Gemini', 'Gemini-API-Schlüssel', 'Clave de API de Gemini', 'Gemini APIキー'),
            context.t('Paste your key here', 'Collez votre clé ici', 'Füge deinen Schlüssel hier ein', 'Pega tu clave aquí', 'ここにキーを貼り付け'),
          )}
          <p class="cx-note">
            {context.t(
              'On the free tier, Google may use what you send to improve its products. For bigger changes, a Claude key or subscription does much better.',
              "Avec l'offre gratuite, Google peut utiliser ce que vous envoyez pour améliorer ses produits. Pour de plus gros changements, une clé ou un abonnement Claude fait bien mieux.",
              'Im kostenlosen Tarif kann Google nutzen, was du sendest, um seine Produkte zu verbessern. Für größere Änderungen ist ein Claude-Schlüssel oder -Abo deutlich besser.',
              'En el nivel gratuito, Google puede usar lo que envías para mejorar sus productos. Para cambios más grandes, una clave o suscripción de Claude funciona mucho mejor.',
              '無料枠では、Googleが送信内容を製品の改善に使う場合があります。大きな変更には、ClaudeのAPIキーかサブスクリプションのほうがはるかに適しています。',
            )}
          </p>
        </div>
      {/if}
    </li>
  </ul>

  <p class="cx-foot">
    <button class="cx-link" type="button" onclick={() => onOpenSettings('ai')}>
      {context.t('Other AIs and settings', 'Autres IA et paramètres', 'Andere KIs und Einstellungen', 'Otras IA y ajustes', 'ほかのAIと設定')}
    </button>
    <span aria-hidden="true">·</span>
    <button class="cx-link" type="button" onclick={() => openWeb('quick-start')}>
      {context.t('Step-by-step guide', 'Guide pas à pas', 'Schritt-für-Schritt-Anleitung', 'Guía paso a paso', 'ステップごとのガイド')}
    </button>
  </p>
</section>

<style>
  .cx {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px 20px 18px;
    color: light-dark(#222, #e6e6ea);
  }
  .cx-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .cx-head h2 {
    flex: 1 1 auto;
    margin: 0;
    font-size: 17px;
    font-weight: 700;
    color: light-dark(#143b37, #8fd1c7);
  }
  .cx-close {
    flex: 0 0 auto;
    display: inline-flex;
    padding: 4px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: light-dark(#777, #a0a0a8);
    cursor: pointer;
  }
  .cx-close:hover {
    background: var(--hover-bg);
    color: light-dark(#222, #f0f0f2);
  }
  .cx-close svg {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
  }
  .cx-intro {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-dim);
  }
  .cx-paths {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 4px 0 0;
    padding: 0;
    list-style: none;
  }
  .cx-path {
    border: 1px solid light-dark(#ddd8d0, #3a3a40);
    border-radius: 10px;
    background: light-dark(#fff, #232327);
    overflow: hidden;
  }
  .cx-recommended {
    border-color: light-dark(#1f6f66, #3aa89c);
    box-shadow: 0 0 0 3px light-dark(rgba(31, 111, 102, 0.12), rgba(58, 168, 156, 0.15));
  }
  .cx-card {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 4px;
    width: 100%;
    padding: 12px 40px 12px 14px;
    border: 0;
    background: transparent;
    font: inherit;
    text-align: left;
    color: inherit;
    cursor: pointer;
  }
  .cx-card:hover:not(:disabled) {
    background: light-dark(rgba(31, 111, 102, 0.05), rgba(58, 168, 156, 0.08));
  }
  .cx-card:disabled {
    cursor: default;
    opacity: 0.6;
  }
  .cx-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .cx-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .cx-tag {
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: light-dark(#1f6f66, #8fd1c7);
    background: light-dark(rgba(31, 111, 102, 0.12), rgba(58, 168, 156, 0.18));
  }
  .cx-tag-pro {
    color: light-dark(#b34a22, #f0a07e);
    background: light-dark(rgba(194, 84, 44, 0.12), rgba(232, 121, 79, 0.18));
  }
  .cx-tag-plain {
    color: light-dark(#666, #b0b0b8);
    background: light-dark(rgba(0, 0, 0, 0.06), rgba(255, 255, 255, 0.08));
  }
  .cx-title {
    font-size: 14px;
    font-weight: 700;
    color: var(--text);
  }
  .cx-text {
    font-size: 12.5px;
    line-height: 1.45;
    color: light-dark(#5a5a5a, #a8a8b0);
  }
  .cx-chevron {
    position: absolute;
    top: 50%;
    right: 14px;
    width: 16px;
    height: 16px;
    margin-top: -8px;
    fill: none;
    stroke: #888;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
    transition: transform 0.15s ease;
  }
  .cx-chevron.open {
    transform: rotate(90deg);
  }
  .cx-steps {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 2px 14px 14px;
    font-size: 12.5px;
    line-height: 1.5;
    color: light-dark(#333, #d6d6dc);
  }
  .cx-steps p {
    margin: 0;
  }
  .cx-steps ol {
    margin: 0;
    padding-left: 20px;
  }
  .cx-steps ol li + li {
    margin-top: 2px;
  }
  .cx-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .cx-key {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 2px;
  }
  .cx-label {
    font-weight: 600;
  }
  .cx-site {
    align-self: flex-start;
  }
  .cx-note {
    font-size: 12px;
    color: light-dark(#666, #a8a8b0);
  }
  .cx-error {
    margin: 0;
    padding: 7px 9px;
    border-radius: 6px;
    font-size: 12.5px;
    color: light-dark(#8a1c24, #dcb0b4);
    background: light-dark(#fdecee, #2d2324);
    border: 1px solid light-dark(#f1b9bf, #4d3437);
  }
  .cx-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 4px 0 0;
    font-size: 12.5px;
    color: #888;
  }
  .cx-link {
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    color: light-dark(#b34a22, #f0a07e);
    text-decoration: underline;
    cursor: pointer;
  }
</style>
