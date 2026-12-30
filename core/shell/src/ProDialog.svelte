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
      {context.t('A Tweakable Pro feature', 'Une fonctionnalité de Tweakable Pro', 'Eine Tweakable-Pro-Funktion', 'Una función de Tweakable Pro', 'Tweakable Pro機能')}
      <span class="a-pro-pill">Pro</span>
    </h2>
    {#if pro.kind === 'extended'}
      <p class="a-help">
        {context.t(
          'The Extended level, which lets the assistant read folders you share, needs Tweakable Pro. Without Pro, the assistant can run:',
          "Le niveau Étendu, qui permet à l'assistant de lire des dossiers que vous partagez, demande Tweakable Pro. Sans Pro, l'assistant peut fonctionner :",
          'Die Stufe „Erweitert“, mit der der Assistent von dir freigegebene Ordner lesen kann, erfordert Tweakable Pro. Ohne Pro kann der Assistent so laufen:',
          'El nivel Ampliado, que permite al asistente leer las carpetas que compartes, necesita Tweakable Pro. Sin Pro, el asistente puede ejecutar:',
          '共有したフォルダーをアシスタントが読める拡張レベルには、Tweakable Proが必要です。Proがない場合、アシスタントが実行できるのは次のとおりです：',
        )}
      </p>
      <ul class="a-leave-list">
        <li>
          {context.t(
            'Confined - the app folder only',
            "Confiné - le dossier de l'application seulement",
            'Isoliert - nur der App-Ordner',
            'Aislado - solo la carpeta de la app',
            '隔離（アプリフォルダーのみ）',
          )}
        </li>
        <li>
          {context.t(
            'Unconfined - no sandbox, full access to your computer',
            'Non confiné - aucun bac à sable, accès complet à votre ordinateur',
            'Nicht isoliert - keine Sandbox, voller Zugriff auf deinen Computer',
            'Sin aislar - sin sandbox, acceso total a tu equipo',
            '隔離なし：サンドボックスなし、コンピューターへのフルアクセス',
          )}
        </li>
      </ul>
    {:else}
      <p class="a-help">
        {pro.trialEnded
          ? context.t(
              'The free trial of the Claude Code terminal is over on this computer: it now needs Tweakable Pro. Without Pro, the assistant can use:',
              "L'essai gratuit du terminal Claude Code est terminé sur cet ordinateur : il demande maintenant Tweakable Pro. Sans Pro, l'assistant peut utiliser :",
              'Die kostenlose Testphase des Claude-Code-Terminals ist auf diesem Computer abgelaufen: Es erfordert jetzt Tweakable Pro. Ohne Pro kann der Assistent Folgendes nutzen:',
              'La prueba gratuita de la terminal de Claude Code terminó en este equipo: ahora necesita Tweakable Pro. Sin Pro, el asistente puede usar:',
              'このコンピューターでのClaude Codeのターミナルの無料試用は終了しました：今後はTweakable Proが必要です。Proがない場合、アシスタントが使えるのは次のとおりです：',
            )
          : context.t(
              `${pro.choice} needs Tweakable Pro. Without Pro, the assistant can use:`,
              `${pro.choice} demande Tweakable Pro. Sans Pro, l'assistant peut utiliser :`,
              `${pro.choice} erfordert Tweakable Pro. Ohne Pro kann der Assistent Folgendes nutzen:`,
              `${pro.choice} necesita Tweakable Pro. Sin Pro, el asistente puede usar:`,
              `${pro.choice}にはTweakable Proが必要です。Proがない場合、アシスタントが使えるのは次のとおりです：`,
            )}
      </p>
      <ul class="a-leave-list">
        <li>
          {terminalAvailable
            ? context.t(
                'OpenAI - your API key, or the Codex terminal with a ChatGPT plan',
                'OpenAI - votre clé API, ou le terminal Codex avec un forfait ChatGPT',
                'OpenAI - dein API-Schlüssel oder das Codex-Terminal mit einem ChatGPT-Abo',
                'OpenAI - tu clave de API, o la terminal de Codex con un plan de ChatGPT',
                'OpenAI：APIキー、またはChatGPTプランで使うCodexのターミナル',
              )
            : context.t('OpenAI - your API key', 'OpenAI - votre clé API', 'OpenAI - dein API-Schlüssel', 'OpenAI - tu clave de API', 'OpenAI：APIキー')}
        </li>
        <li>{context.t(
          'Claude (Anthropic) - your API key',
          'Claude (Anthropic) - votre clé API',
          'Claude (Anthropic) - dein API-Schlüssel',
          'Claude (Anthropic) - tu clave de API',
          'Claude（Anthropic）：APIキー',
        )}</li>
        <li>
          {antigravityAvailable
            ? context.t(
                'Google Gemini - your API key, or the Antigravity terminal with a Google account',
                'Google Gemini - votre clé API, ou le terminal Antigravity avec un compte Google',
                'Google Gemini - dein API-Schlüssel oder das Antigravity-Terminal mit einem Google-Konto',
                'Google Gemini - tu clave de API, o la terminal de Antigravity con una cuenta de Google',
                'Google Gemini：APIキー、またはGoogleアカウントで使うAntigravityのターミナル',
              )
            : context.t('Google Gemini - your API key', 'Google Gemini - votre clé API', 'Google Gemini - dein API-Schlüssel', 'Google Gemini - tu clave de API', 'Google Gemini：APIキー')}
        </li>
        {#if grokAvailable}
          <li>
            {context.t(
              'xAI Grok - the Grok Build terminal with an X Subscription plan',
              "xAI Grok - le terminal Grok Build avec un forfait de l'abonnement X",
              'xAI Grok - das Grok-Build-Terminal mit einem X-Abo',
              'xAI Grok - la terminal de Grok Build con un plan de X Subscription',
              'xAI Grok：X Subscriptionプランで使うGrok Buildのターミナル',
            )}
          </li>
        {/if}
        {#if vibeAvailable}
          <li>
            {context.t(
              'Mistral - the Mistral Vibe terminal with a Mistral account',
              'Mistral - le terminal Mistral Vibe avec un compte Mistral',
              'Mistral - das Mistral-Vibe-Terminal mit einem Mistral-Konto',
              'Mistral - la terminal de Mistral Vibe con una cuenta de Mistral',
              'Mistral：Mistralアカウントで使うMistral Vibeのターミナル',
            )}
          </li>
        {/if}
      </ul>
    {/if}
    <p class="a-help">
      {context.t(
        'Tweakable Pro unlocks every option: a single payment on tweakable.app, no subscription.',
        'Tweakable Pro débloque toutes les options : un seul paiement sur tweakable.app, sans abonnement.',
        'Tweakable Pro schaltet alle Optionen frei: eine einmalige Zahlung auf tweakable.app, kein Abo.',
        'Tweakable Pro desbloquea todas las opciones: un único pago en tweakable.app, sin suscripción.',
        'Tweakable Proですべてのオプションがロック解除されます：tweakable.appでの1回限りの支払いで、サブスクリプションはありません。',
      )}
    </p>
    <div class="a-btn-row a-leave-actions">
      <button class="a-btn" type="button" onclick={onserial}
        >{context.t('Enter a Pro serial', 'Saisir un numéro de série Pro', 'Pro-Seriennummer eingeben', 'Escribe un número de serie Pro', 'Proシリアル番号を入力')}</button>
      <button class="a-btn a-btn-ghost" type="button" onclick={onclose}
        >{context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}</button>
    </div>
  </div>
</Modal>
